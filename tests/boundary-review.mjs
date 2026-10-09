// Read-only regression checks for settlement combined with token/System CPIs.
// Requires an already deployed, initialized, expired round with a real winner.
// Every case runs as RPC simulation; nothing is broadcast or committed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, VersionedTransaction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { buybackInstruction } from '../chain/instructions.mjs';
import { DEFAULT_LOCAL_RPC, localDirFrom } from '../chain/network.mjs';

const local = localDirFrom(process.env);
const rpc = process.env.SOLANA_RPC_URL || DEFAULT_LOCAL_RPC;
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(rpc).hostname));
const connection = new Connection(rpc, 'confirmed');
const config = JSON.parse(fs.readFileSync(path.join(local, 'market.json'), 'utf8'));
const programId = new PublicKey(config.programId);
const [vault] = PublicKey.findProgramAddressSync([Buffer.from('onebuy-state')], programId);
const mint = new PublicKey(config.mint), pool = new PublicKey(config.pool);
const keyNames = ['trader-a', 'trader-b', 'trader-c', 'trader-d', 'creator', 'treasury'];
const keys = keyNames.map(name => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(local, 'keys', `${name}.json`), 'utf8')))));
// The buyback authority is its own key, separate from the six trading wallets and from the treasury.
const buybackKey = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(local, 'keys', 'buyback.json'), 'utf8'))));
const STATE_SIZE = 352; // Layout 1BUYV002
const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
const ix = (tag, accounts, ...values) => {
  const data = Buffer.alloc(1 + 8 * values.length); data[0] = tag;
  values.forEach((v, i) => data.writeBigUInt64LE(BigInt(v), 1 + i * 8));
  return new TransactionInstruction({ programId, keys: accounts, data });
};
const decode = d => ({
  roundStart: d.readBigInt64LE(136), leader: new PublicKey(d.subarray(152, 184)), lastWinner: new PublicKey(d.subarray(248, 280)),
  pot: d.readBigUInt64LE(184), reserve: d.readBigUInt64LE(192), rewards: d.readBigUInt64LE(200),
  fees: d.readBigUInt64LE(208), virtualSol: d.readBigUInt64LE(216), virtualTokens: d.readBigUInt64LE(224),
  realSol: d.readBigUInt64LE(232), burned: d.readBigUInt64LE(240), lastReward: d.readBigUInt64LE(280),
});
const info = await connection.getAccountInfo(vault);
const before = decode(info.data);
const clock = await connection.getBlockTime(await connection.getSlot('confirmed'));
assert.ok(BigInt(clock) >= before.roundStart + 30n, 'Current round must be expired. This script never advances time or changes state.');
assert.ok(!before.leader.equals(PublicKey.default), 'Current round must have a real qualifying winner.');
assert.ok(before.pot > 0n, 'Current round must have a nonzero reward pot.');
const winner = before.leader;
const reward = before.pot * 80n / 100n;
const leftover = before.pot - reward;
const rent = BigInt(await connection.getMinimumBalanceForRentExemption(STATE_SIZE));
const signer = keys.slice(0, 4).find(k => !k.publicKey.equals(winner));
const [poolBefore, mintBefore] = await connection.getMultipleAccountsInfo([pool, mint]);

async function simulate(label, instructions, payer, expected) {
  const { blockhash } = await connection.getLatestBlockhash();
  const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash }).add(...instructions);
  const versioned = new VersionedTransaction(transaction.compileMessage());
  versioned.sign([payer]);
  const { value } = await connection.simulateTransaction(versioned, { commitment: 'confirmed', accounts: { encoding: 'base64', addresses: [vault.toBase58(), winner.toBase58(), pool.toBase58(), mint.toBase58()] } });
  assert.equal(value.err, null, `${label}: ${JSON.stringify(value.err)}\n${value.logs?.join('\n')}`);
  const state = decode(Buffer.from(value.accounts[0].data[0], 'base64'));
  assert.equal(state.rewards, before.rewards + reward, `${label}: winner paid exactly once`);
  assert.equal(state.lastReward, reward, `${label}: reward excludes new trade fees`);
  assert.ok(state.lastWinner.equals(winner), `${label}: old winner is preserved`);
  assert.ok(state.leader.equals(expected.leader), `${label}: new round leader`);
  assert.ok(state.roundStart > before.roundStart, `${label}: round advanced`);
  assert.equal(BigInt(value.accounts[0].lamports) - rent, state.realSol + state.pot + state.reserve, `${label}: vault invariant`);
  assert.equal(BigInt(value.accounts[0].lamports), BigInt(info.lamports) + expected.vaultDelta, `${label}: exact vault debit`);
  for (const [field, value] of Object.entries(expected.state)) assert.equal(state[field], value, `${label}: ${field}`);
  const winnerBefore = await connection.getBalance(winner);
  assert.equal(BigInt(value.accounts[1].lamports) - BigInt(winnerBefore), reward, `${label}: winner lamports`);
  const poolAfter = Buffer.from(value.accounts[2].data[0], 'base64');
  const mintAfter = Buffer.from(value.accounts[3].data[0], 'base64');
  assert.equal(poolAfter.readBigUInt64LE(64) - poolBefore.data.readBigUInt64LE(64), expected.poolDelta, `${label}: pool token units`);
  assert.equal(mintAfter.readBigUInt64LE(36) - mintBefore.data.readBigUInt64LE(36), expected.supplyDelta ?? 0n, `${label}: SPL supply`);
  console.log(`PASS ${label}`);
}

const ata = getAssociatedTokenAddressSync(mint, signer.publicKey);
const createAta = createAssociatedTokenAccountIdempotentInstruction(signer.publicKey, ata, signer.publicKey, mint);
const accounts = k => [meta(k.publicKey, true, true), meta(vault, true), meta(mint), meta(pool, true), meta(getAssociatedTokenAddressSync(mint, k.publicKey), true), meta(winner, true), meta(SystemProgram.programId), meta(TOKEN_PROGRAM_ID)];
const input = 50_000_000n, buyFee = input * 30n / 10_000n, netInput = input - buyFee;
const bought = before.virtualTokens * netInput / (before.virtualSol + netInput);
await simulate('expired buy pays old winner after System and SPL CPIs', [createAta, ix(1, accounts(signer), input, 0n)], signer, {
  vaultDelta: input - reward, poolDelta: -bought, leader: signer.publicKey,
  state: { pot: buyFee, reserve: before.reserve + leftover, realSol: before.realSol + netInput, virtualSol: before.virtualSol + netInput, virtualTokens: before.virtualTokens - bought, fees: before.fees + buyFee },
});

let seller, tokenAmount;
for (const key of keys.slice(0, 4).filter(k => !k.publicKey.equals(winner))) {
  const tokenInfo = await connection.getAccountInfo(getAssociatedTokenAddressSync(mint, key.publicKey));
  const balance = tokenInfo?.data.readBigUInt64LE(64) ?? 0n;
  if (balance >= 1_000_000n) { seller = key; tokenAmount = balance / 100n || 1n; break; }
}
assert.ok(seller, 'At least one non-winner trader must own tokens for the sell regression.');
const gross = before.virtualSol * tokenAmount / (before.virtualTokens + tokenAmount);
const sellFee = gross * 30n / 10_000n, netOutput = gross - sellFee;
assert.ok(gross <= before.realSol && netOutput > 0n, 'Sell regression amount must fit backed liquidity.');
await simulate('expired sell pays seller and old winner after SPL CPI', [ix(2, accounts(seller), tokenAmount, 0n)], seller, {
  vaultDelta: -netOutput - reward, poolDelta: tokenAmount, leader: PublicKey.default,
  state: { pot: sellFee, reserve: before.reserve + leftover, realSol: before.realSol - gross, virtualSol: before.virtualSol - gross, virtualTokens: before.virtualTokens + tokenAmount, fees: before.fees + sellFee },
});

const spend = before.reserve + leftover;
assert.ok(spend > 0n, 'A positive reserve is required for the buyback regression.');
const burned = before.virtualTokens * spend / (before.virtualSol + spend);
// The buyback carries min_burned. The exact burn passes, and one base unit more is refused with SLIPPAGE before any effect.
await simulate('expired buyback burns tokens before paying old winner', [buybackInstruction({ programId, authority: buybackKey.publicKey, mint, pool, winner, amount: spend, minBurned: burned })], buybackKey, {
  vaultDelta: -reward, poolDelta: -burned, supplyDelta: -burned, leader: PublicKey.default,
  state: { pot: 0n, reserve: 0n, realSol: before.realSol + spend, virtualSol: before.virtualSol + spend, virtualTokens: before.virtualTokens - burned, fees: before.fees, burned: before.burned + burned },
});
{
  const { blockhash } = await connection.getLatestBlockhash();
  const refused = new Transaction({ feePayer: buybackKey.publicKey, recentBlockhash: blockhash }).add(buybackInstruction({ programId, authority: buybackKey.publicKey, mint, pool, winner, amount: spend, minBurned: burned + 1n }));
  refused.sign(buybackKey);
  const { value } = await connection.simulateTransaction(refused);
  assert.deepEqual(value.err?.InstructionError?.[1], { Custom: 6 }, `a burn below min_burned must fail with SLIPPAGE: ${JSON.stringify(value.err)}`);
  console.log('PASS expired buyback with min_burned one unit above the burn is refused with SLIPPAGE (6)');
}

// Simulations above must leave the live ledger unchanged.
const after = await connection.getAccountInfo(vault);
assert.deepEqual(after.data, info.data, 'The contract state changed during this read-only review; stop other writers.');
assert.equal(after.lamports, info.lamports, 'The live vault balance changed during the review.');
console.log('All three expired-round CPI paths passed exact reward and vault accounting checks; no transactions broadcast.');
