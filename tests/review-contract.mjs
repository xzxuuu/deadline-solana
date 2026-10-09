// Adversarial checks through RPC simulation only: no transaction is broadcast.
// Run after `npm run chain:deploy`; the validator and market must already exist.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { buybackInstruction, decodeState, winnerAccountFor } from '../chain/instructions.mjs';
import { DEFAULT_LOCAL_RPC, localDirFrom } from '../chain/network.mjs';
import { refuseWhileLabAppRuns } from './lab-guard.mjs';

await refuseWhileLabAppRuns();
const local = localDirFrom(process.env);
const rpc = process.env.SOLANA_RPC_URL || DEFAULT_LOCAL_RPC;
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(rpc).hostname));
const connection = new Connection(rpc, 'confirmed');
const config = JSON.parse(fs.readFileSync(path.join(local, 'market.json'), 'utf8'));
const load = name => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(local, 'keys', `${name}.json`), 'utf8'))));
const trader = load('trader-a');
const creator = load('creator');
const treasury = load('treasury');
const buyback = load('buyback');
const programId = new PublicKey(config.programId);
const mint = new PublicKey(config.mint);
const pool = new PublicKey(config.pool);
const [vault] = PublicKey.findProgramAddressSync([Buffer.from('onebuy-state')], programId);
// A trade, settle, or buyback after a round has ended must name the leader as the winner account, or the creator when there is
// none. The checks read it once, so they hold whether the market is quiet or holds an expired round with a leader. A trade
// that lands while this suite runs would change the leader, so run it against a quiet market.
const info = await connection.getAccountInfo(vault);
const market = decodeState(info.data);
const winner = new PublicKey(winnerAccountFor(market));
const traderAta = getAssociatedTokenAddressSync(mint, trader.publicKey);
const creatorAta = getAssociatedTokenAddressSync(mint, creator.publicKey);
const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
const instruction = (tag, keys, ...values) => {
  const data = Buffer.alloc(1 + 8 * values.length);
  data[0] = tag;
  values.forEach((value, index) => data.writeBigUInt64LE(BigInt(value), 1 + index * 8));
  return new TransactionInstruction({ programId, keys, data });
};

let checks = 0;
// The failing instruction must be the last one in the transaction, and its error must match exactly.
// expectFailure requires the last instruction to fail. expectRefusal accepts any index, for cases where
// an earlier instruction in the same transaction can be the one that refuses (see the settlement check).
async function expectFailure(name, instructions, signer, expected, { anyIndex = false } = {}) {
  const { blockhash } = await connection.getLatestBlockhash();
  const transaction = new Transaction({ feePayer: signer.publicKey, recentBlockhash: blockhash }).add(...instructions);
  transaction.sign(signer);
  const { value } = await connection.simulateTransaction(transaction);
  assert.ok(value.err, `${name}: simulation unexpectedly succeeded`);
  const index = value.err?.InstructionError?.[0];
  if (anyIndex) assert.ok(Number.isInteger(index) && index >= 0 && index < instructions.length, `${name}: no valid failing index (${index})`);
  else assert.equal(index, instructions.length - 1, `${name}: the failing instruction index was ${index}`);
  const actual = value.err?.InstructionError?.[1];
  assert.deepEqual(actual, expected, `${name}: ${JSON.stringify(value.err)}\n${value.logs?.join('\n')}`);
  checks += 1;
  console.log(`PASS ${name}`);
}

function buyKeys(overrides = {}) {
  const accounts = {
    wallet: trader.publicKey, vault, mint, pool, user: traderAta, winner,
    system: SystemProgram.programId, token: TOKEN_PROGRAM_ID, walletSigner: true, ...overrides,
  };
  return [meta(accounts.wallet, true, accounts.walletSigner), meta(accounts.vault, true), meta(accounts.mint), meta(accounts.pool, true),
    meta(accounts.user, true), meta(accounts.winner, true), meta(accounts.system), meta(accounts.token)];
}
const makeAta = createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, traderAta, trader.publicKey, mint);
const buy = (overrides, minOut = 0n) => instruction(1, buyKeys(overrides), 10_000_000n, minOut);

await expectFailure('substituted mint is rejected', [makeAta, buy({ mint: pool })], trader, { Custom: 1 });
await expectFailure('substituted pool is rejected', [makeAta, buy({ pool: creatorAta })], trader, { Custom: 1 });
await expectFailure('substituted vault is rejected', [makeAta, buy({ vault: creator.publicKey })], trader, { Custom: 2 });
await expectFailure('substituted token program is rejected', [makeAta, buy({ token: SystemProgram.programId })], trader, { Custom: 1 });
await expectFailure('substituted system program is rejected', [makeAta, buy({ system: TOKEN_PROGRAM_ID })], trader, { Custom: 1 });
await expectFailure('another wallet token account is rejected', [buy({ user: creatorAta })], trader, { Custom: 1 });
await expectFailure('missing trade signer is rejected', [buy({ user: creatorAta, walletSigner: false })], creator, 'MissingRequiredSignature');
await expectFailure('unreachable minimum output rejects the trade', [makeAta, buy({}, 18_446_744_073_709_551_615n)], trader, { Custom: 6 });
// Only the buyback authority may trigger a buyback. A trading wallet, the treasury, or an unsigned authority is rejected.
// The instruction is 17 bytes: tag 4, the amount, and min_burned. The builder makes the authority a signer; the unsigned
// case clears that flag, so only the missing signature can be the reason for the refusal.
const buybackWith = (authority, { amount = 1n, minBurned = 0n, signed = true, data } = {}) => {
  const built = buybackInstruction({ programId, authority, mint, pool, winner, amount, minBurned });
  built.keys[0].isSigner = signed;
  if (data) built.data = data;
  return built;
};
await expectFailure('trader-signed buyback is rejected', [buybackWith(trader.publicKey)], trader, { Custom: 7 });
await expectFailure('treasury-signed buyback is rejected', [buybackWith(treasury.publicKey)], treasury, { Custom: 7 });
await expectFailure('buyback without the authority signature is rejected', [buybackWith(buyback.publicKey, { signed: false })], creator, 'MissingRequiredSignature');
// A buyback whose data is not exactly 17 bytes is not a buyback: the 9-byte form without min_burned, and any extra byte.
await expectFailure('a 9-byte buyback (no min_burned) is rejected as invalid instruction data', [buybackWith(buyback.publicKey, { data: Uint8Array.of(4, 1, 0, 0, 0, 0, 0, 0, 0) })], buyback, 'InvalidInstructionData');
await expectFailure('an 18-byte buyback is rejected as invalid instruction data', [buybackWith(buyback.publicKey, { data: new Uint8Array(18).fill(0).map((_, i) => (i === 0 ? 4 : 0)) })], buyback, 'InvalidInstructionData');

// Any first settlement either succeeds in simulation or fails because the round is
// active. A repeated settlement in the same transaction must never pay twice.
// The buyback key is the only buyback signer, and it never trades. A trade it signs is refused, even though it can pay fees.
const buybackAta = getAssociatedTokenAddressSync(mint, buyback.publicKey);
const makeBuybackAta = createAssociatedTokenAccountIdempotentInstruction(buyback.publicKey, buybackAta, buyback.publicKey, mint);
const buybackBuy = instruction(1, [meta(buyback.publicKey, true, true), meta(vault, true), meta(mint), meta(pool, true), meta(buybackAta, true), meta(winner, true), meta(SystemProgram.programId), meta(TOKEN_PROGRAM_ID)], 10_000_000n, 0n);
await expectFailure('a trade signed by the buyback key is rejected', [makeBuybackAta, buybackBuy], buyback, { Custom: 7 });
const settle = instruction(3, [meta(vault, true), meta(winner, true)]);
// If the round is still active, the first settle refuses (index 0). If it has expired, the first settle would pay and the second refuses (index 1). Both must refuse with ROUND_ACTIVE (3).
await expectFailure('active or repeated settlement is rejected', [settle, settle], trader, { Custom: 3 }, { anyIndex: true });
// min_burned is the buyback price guard. When the market holds a reserve, an unreachable minimum must fail with SLIPPAGE (6).
// With an empty reserve the amount check fires first, so this case needs a reserve and is skipped otherwise.
if (market.reserve > 0n) {
  await expectFailure('buyback with an unreachable min_burned fails with SLIPPAGE', [buybackInstruction({ programId, authority: buyback.publicKey, mint, pool, winner, amount: market.reserve, minBurned: 18_446_744_073_709_551_615n })], buyback, { Custom: 6 });
} else {
  console.log('SKIP buyback slippage check: the reserve is empty, so the amount check fires first. contract.integration.mjs covers it.');
}
console.log(`${checks} adversarial simulations passed; no transactions broadcast.`);
