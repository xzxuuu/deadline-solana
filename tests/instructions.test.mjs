// Golden-byte tests for chain/instructions.mjs. The expected bytes are written out by hand from the program's layout
// (contracts/README.md), so a change to an encoder, an account order, or a flag fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey, Keypair, ComputeBudgetProgram, Transaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import {
  STATE_SIZE, MAGIC, TOKEN_PROGRAM_ID, ATA_PROGRAM_ID, BPF_LOADER_UPGRADEABLE_ID, deriveAddresses, ataAddress, createAtaIdempotentInstruction,
  initializeInstruction, tradeInstruction, settleInstruction, buybackInstruction, decodeState, quoteRaw, burnQuote, winnerAccountFor,
  setComputeUnitLimitInstruction, setComputeUnitPriceInstruction, computeBudgetInstructions, ZERO_ADDRESS,
} from '../chain/instructions.mjs';
import { stateData } from './fake-rpc.mjs';

const key = n => new PublicKey(new Uint8Array(32).fill(n));
const PROGRAM = key(7), WALLET = key(1), MINT = key(2), POOL = key(3), USER_TOKEN = key(4), WINNER = key(5), CREATOR = key(6), TREASURY = key(8), BUYBACK = key(9);
const hex = bytes => Buffer.from(bytes).toString('hex');
const accounts = ix => ix.keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]);
const SYSTEM = '11111111111111111111111111111111';
const STATE = 'CTSou6M2uYXRuWJDeNDA7rVh4cqTTmEqzYyriFZMNaHf';
const PROGRAM_DATA = '4yrM33Q1cAjX6urcAiqhHzoBmbm2HaeYLvFQiP7mGWdX';
// Worked by hand from the curve: net = 50,000,000 - 150,000 = 49,850,000; out = 1.073e15 * net / (30e9 + net).
const BUY_TOKENS = 1_780_010_549_137n;

test('constants match the program and the loaders', () => {
  assert.equal(STATE_SIZE, 352);
  assert.equal(MAGIC, '1BUYV002');
  assert.equal(TOKEN_PROGRAM_ID.toBase58(), 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  assert.equal(ATA_PROGRAM_ID.toBase58(), 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  assert.equal(BPF_LOADER_UPGRADEABLE_ID.toBase58(), 'BPFLoaderUpgradeab1e11111111111111111111111');
  assert.equal(ZERO_ADDRESS, SYSTEM);
});

test('deriveAddresses: the state PDA uses the seed onebuy-state, and ProgramData the loader', () => {
  const { state, stateBump, programData } = deriveAddresses(PROGRAM);
  assert.equal(state.toBase58(), STATE);
  assert.equal(stateBump, 254);
  assert.equal(programData.toBase58(), PROGRAM_DATA);
  const [expected, bump] = PublicKey.findProgramAddressSync([Buffer.from('onebuy-state')], PROGRAM);
  assert.ok(state.equals(expected) && stateBump === bump);
  assert.ok(programData.equals(PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], BPF_LOADER_UPGRADEABLE_ID)[0]));
  // A base58 string is accepted in place of a PublicKey.
  assert.equal(deriveAddresses(PROGRAM.toBase58()).state.toBase58(), STATE);
});

test('ataAddress matches the SPL associated token address, for wallets and for the PDA pool owner', () => {
  assert.equal(ataAddress(WALLET, MINT).toBase58(), 'CsYkfSfTUTWwnoeRkGchtai5kkYz2SC33kKJwA99wVr3');
  for (let i = 0; i < 20; i += 1) {
    const owner = Keypair.generate().publicKey, mint = Keypair.generate().publicKey;
    assert.equal(ataAddress(owner, mint).toBase58(), getAssociatedTokenAddressSync(mint, owner, true).toBase58());
  }
  const { state } = deriveAddresses(PROGRAM);
  assert.equal(ataAddress(state, MINT).toBase58(), getAssociatedTokenAddressSync(MINT, state, true).toBase58());
});

test('createAtaIdempotentInstruction: data [1], six accounts, same as the SPL builder', () => {
  const ata = ataAddress(WALLET, MINT);
  const ix = createAtaIdempotentInstruction({ payer: WALLET, ata, owner: WALLET, mint: MINT });
  assert.equal(ix.programId.toBase58(), ATA_PROGRAM_ID.toBase58());
  assert.equal(hex(ix.data), '01');
  assert.ok(ix.data instanceof Uint8Array);
  assert.deepEqual(accounts(ix), [
    [WALLET.toBase58(), true, true], [ata.toBase58(), false, true], [WALLET.toBase58(), false, false], [MINT.toBase58(), false, false],
    [SYSTEM, false, false], [TOKEN_PROGRAM_ID.toBase58(), false, false],
  ]);
  const spl = createAssociatedTokenAccountIdempotentInstruction(WALLET, ata, WALLET, MINT);
  assert.deepEqual(accounts(ix), accounts(spl));
  assert.equal(hex(ix.data), hex(spl.data));
});

test('initializeInstruction: tag 0, ten accounts in order, payer and buyback authority sign', () => {
  const ix = initializeInstruction({ programId: PROGRAM, payer: WALLET, mint: MINT, pool: POOL, creator: CREATOR, treasury: TREASURY, buybackAuthority: BUYBACK });
  assert.equal(ix.programId.toBase58(), PROGRAM.toBase58());
  assert.equal(hex(ix.data), '00');
  assert.deepEqual(accounts(ix), [
    [WALLET.toBase58(), true, true], [STATE, false, true], [MINT.toBase58(), false, false], [POOL.toBase58(), false, false],
    [CREATOR.toBase58(), false, false], [TREASURY.toBase58(), false, false], [SYSTEM, false, false], [TOKEN_PROGRAM_ID.toBase58(), false, false],
    [PROGRAM_DATA, false, false], [BUYBACK.toBase58(), true, false],
  ]);
});

const tradeAccounts = [
  [WALLET.toBase58(), true, true], [STATE, false, true], [MINT.toBase58(), false, false], [POOL.toBase58(), false, true],
  [USER_TOKEN.toBase58(), false, true], [WINNER.toBase58(), false, true], [SYSTEM, false, false], [TOKEN_PROGRAM_ID.toBase58(), false, false],
];
const trade = (side, units, minOut) => tradeInstruction({ programId: PROGRAM, wallet: WALLET, mint: MINT, pool: POOL, userToken: USER_TOKEN, winner: WINNER, side, units, minOut });

test('tradeInstruction: buy is tag 1 and sell is tag 2, each with two little-endian u64 values (17 bytes)', () => {
  const buy = trade('buy', 50_000_000n, 123_456_789n);
  assert.equal(hex(buy.data), '01' + '80f0fa0200000000' + '15cd5b0700000000');
  assert.equal(buy.data.length, 17);
  assert.deepEqual(accounts(buy), tradeAccounts);
  const sell = trade('sell', 1_000_000n, 18_446_744_073_709_551_615n);
  assert.equal(hex(sell.data), '02' + '40420f0000000000' + 'ffffffffffffffff');
  assert.deepEqual(accounts(sell), tradeAccounts);
  assert.equal(hex(trade('buy', 0n, 0n).data), '01' + '00'.repeat(16));
  assert.equal(hex(trade('buy', 0x0102030405060708n, 1n).data), '01' + '0807060504030201' + '0100000000000000');
});

test('tradeInstruction rejects a bad side and values that are not u64 bigints', () => {
  assert.throws(() => trade('swap', 1n, 0n), /buy or sell/);
  assert.throws(() => trade('buy', 1, 0n), /units must be a bigint/);
  assert.throws(() => trade('buy', 1n, '0'), /minOut must be a bigint/);
  assert.throws(() => trade('buy', -1n, 0n), /range/);
  assert.throws(() => trade('buy', 18_446_744_073_709_551_616n, 0n), /range/);
});

test('settleInstruction: tag 3, the state and the winner, both writable and unsigned', () => {
  const ix = settleInstruction({ programId: PROGRAM, winner: WINNER });
  assert.equal(hex(ix.data), '03');
  assert.deepEqual(accounts(ix), [[STATE, false, true], [WINNER.toBase58(), false, true]]);
});

test('buybackInstruction: tag 4 with amount and min_burned, 17 bytes, six accounts, the authority signs', () => {
  const ix = buybackInstruction({ programId: PROGRAM, authority: BUYBACK, mint: MINT, pool: POOL, winner: WINNER, amount: 5_000_000_000n, minBurned: 1n });
  assert.equal(hex(ix.data), '04' + '00f2052a01000000' + '0100000000000000');
  assert.equal(ix.data.length, 17);
  assert.deepEqual(accounts(ix), [
    [BUYBACK.toBase58(), true, false], [STATE, false, true], [MINT.toBase58(), false, true], [POOL.toBase58(), false, true],
    [WINNER.toBase58(), false, true], [TOKEN_PROGRAM_ID.toBase58(), false, false],
  ]);
  const unreachable = buybackInstruction({ programId: PROGRAM, authority: BUYBACK, mint: MINT, pool: POOL, winner: WINNER, amount: 1n, minBurned: 18_446_744_073_709_551_615n });
  assert.equal(hex(unreachable.data), '04' + '0100000000000000' + 'ffffffffffffffff');
  assert.throws(() => buybackInstruction({ programId: PROGRAM, authority: BUYBACK, mint: MINT, pool: POOL, winner: WINNER, amount: 1n }), /minBurned must be a bigint/);
  assert.throws(() => buybackInstruction({ programId: PROGRAM, authority: BUYBACK, mint: MINT, pool: POOL, winner: WINNER, amount: 1n, minBurned: 5 }), /minBurned must be a bigint/);
});

test('compute budget instructions: limit is tag 2 with a u32, price is tag 3 with a u64, and they match web3', () => {
  assert.equal(hex(setComputeUnitLimitInstruction(200_000n).data), '02400d0300');
  assert.equal(hex(setComputeUnitPriceInstruction(1000n).data), '03e803000000000000');
  for (const [limit, price] of [[200_000n, 1000n], [1_400_000n, 1n], [1n, 18_446_744_073_709_551_615n]]) {
    assert.equal(hex(setComputeUnitLimitInstruction(limit).data), hex(ComputeBudgetProgram.setComputeUnitLimit({ units: Number(limit) }).data));
    assert.equal(hex(setComputeUnitPriceInstruction(price).data), hex(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }).data));
  }
  assert.equal(computeBudgetInstructions({ unitLimit: 200_000n, microLamports: 0n }).length, 1);
  const both = computeBudgetInstructions({ unitLimit: 200_000n, microLamports: 5n });
  assert.deepEqual(both.map(ix => hex(ix.data)), ['02400d0300', '030500000000000000']);
  assert.throws(() => setComputeUnitLimitInstruction(4_294_967_296n), /range/);
});

test('instruction data is a Uint8Array and serializes the same as a Buffer would', () => {
  const ix = trade('buy', 50_000_000n, 1n);
  assert.ok(ix.data instanceof Uint8Array);
  const message = new Transaction({ feePayer: WALLET, recentBlockhash: '11111111111111111111111111111111' }).add(ix).serializeMessage();
  const viaBuffer = new Transaction({ feePayer: WALLET, recentBlockhash: '11111111111111111111111111111111' }).add({ ...ix, keys: ix.keys, programId: ix.programId, data: Buffer.from(ix.data) }).serializeMessage();
  assert.equal(hex(message), hex(viaBuffer));
});

const FIELDS = { creator: CREATOR, treasury: TREASURY, mint: MINT, pool: POOL, buybackAuthority: BUYBACK, roundStart: 1_760_000_010, round: 58_666_667, pot: 150_000n, reserve: 77n, totalRewards: 1_000n, totalFees: 2_000n, virtualSol: 30_049_850_000n, virtualTokens: 1_072_000_000_000_000n, realSol: 49_850_000n, burned: 12_345n, lastWinner: WINNER, lastReward: 120_000n, lastSettledRound: 58_666_666, settlements: 9, bump: 254, leader: WALLET };

test('decodeState reads every field at its documented offset', () => {
  const state = decodeState(stateData(FIELDS));
  assert.deepEqual(state, {
    creator: CREATOR.toBase58(), treasury: TREASURY.toBase58(), mint: MINT.toBase58(), pool: POOL.toBase58(),
    roundStart: 1_760_000_010_000, round: 58_666_667, leader: WALLET.toBase58(),
    pot: 150_000n, reserve: 77n, totalRewards: 1_000n, totalFees: 2_000n,
    virtualSol: 30_049_850_000n, virtualTokens: 1_072_000_000_000_000n, realSol: 49_850_000n, burned: 12_345n,
    lastWinner: WINNER.toBase58(), lastReward: 120_000n, lastSettledRound: 58_666_666, settlements: 9, bump: 254,
    buybackAuthority: BUYBACK.toBase58(),
  });
  assert.equal(typeof state.pot, 'bigint');
  assert.equal(typeof state.roundStart, 'number');
});

test('decodeState: byte offsets, written by hand', () => {
  const bytes = new Uint8Array(STATE_SIZE);
  bytes.set(new TextEncoder().encode('1BUYV002'), 0);
  bytes.set(new Uint8Array(32).fill(0x11), 8);       // creator
  bytes.set([0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01], 144); // round_id
  bytes.set([0x2a], 304);                              // bump
  bytes.set(new Uint8Array(32).fill(0x22), 320);      // buyback authority
  const state = decodeState(bytes);
  assert.equal(state.creator, new PublicKey(new Uint8Array(32).fill(0x11)).toBase58());
  assert.equal(state.round, Number(0x0102030405060708n));
  assert.equal(state.bump, 0x2a);
  assert.equal(state.buybackAuthority, new PublicKey(new Uint8Array(32).fill(0x22)).toBase58());
  // A Buffer view with an offset into a larger pool decodes the same.
  const pool = Buffer.alloc(STATE_SIZE + 17); Buffer.from(bytes).copy(pool, 17);
  assert.deepEqual(decodeState(pool.subarray(17)), state);
});

test('decodeState refuses the old layout, a wrong magic, and a wrong size', () => {
  const old = new Uint8Array(320); old.set(new TextEncoder().encode('1BUYV001'), 0);
  assert.throws(() => decodeState(old), /Unexpected local contract state/);
  const wrong = new Uint8Array(STATE_SIZE); wrong.set(new TextEncoder().encode('1BUYV001'), 0);
  assert.throws(() => decodeState(wrong), /Unexpected local contract state/);
  assert.throws(() => decodeState(new Uint8Array(STATE_SIZE)), /Unexpected local contract state/);
});

test('quoteRaw follows the program arithmetic for buys and sells, with 30 basis point fees', () => {
  const s = { virtualSol: 30_000_000_000n, virtualTokens: 1_073_000_000_000_000n };
  const buy = quoteRaw(s, 'buy', 50_000_000n);
  assert.equal(buy.fee, 150_000n);
  assert.equal(buy.sol, 50_000_000n);
  assert.equal(buy.tokens, 1_073_000_000_000_000n * 49_850_000n / 30_049_850_000n);
  assert.equal(buy.tokens, BUY_TOKENS);
  const sell = quoteRaw(s, 'sell', 1_000_000_000n);
  const gross = 30_000_000_000n * 1_000_000_000n / (1_073_000_000_000_000n + 1_000_000_000n);
  assert.equal(sell.fee, gross * 30n / 10_000n);
  assert.equal(sell.sol, gross - sell.fee);
  assert.deepEqual(sell, { sol: 27_875n, tokens: 1_000_000_000n, fee: 83n });
  assert.throws(() => quoteRaw(s, 'hold', 1n), /buy or sell/);
  // Integer division rounds down: a one-lamport buy has no fee.
  assert.equal(quoteRaw(s, 'buy', 1n).fee, 0n);
});

test('burnQuote is the curve output for the reserve spent, rounded down', () => {
  const s = { virtualSol: 30_000_000_000n, virtualTokens: 1_073_000_000_000_000n };
  assert.equal(burnQuote(s, 1_000_000_000n), 1_073_000_000_000_000n * 1_000_000_000n / 31_000_000_000n);
  assert.equal(burnQuote(s, 0n), 0n);
  assert.equal(burnQuote({ virtualSol: 1n, virtualTokens: 10n }, 1n), 5n);
});

test('burnQuote matches the program vectors pinned in contracts/README.md', () => {
  // With the starting reserves, 1 SOL of reserve burns 34,612,903,225,806 base units and 1 lamport burns 35,766.
  const s = { virtualSol: 30_000_000_000n, virtualTokens: 1_073_000_000_000_000n };
  assert.equal(burnQuote(s, 1_000_000_000n), 34_612_903_225_806n);
  assert.equal(burnQuote(s, 1n), 35_766n);
  // The floor the adapter sends is the quote less maxSlippageBps: 50 bps by default.
  const quote = burnQuote(s, 1_000_000_000n);
  assert.equal(quote * (10_000n - 50n) / 10_000n, 34_439_838_709_676n);
  assert.equal(quote * (10_000n - 0n) / 10_000n, quote);
});

test('winnerAccountFor is the leader, or the creator when there is none', () => {
  assert.equal(winnerAccountFor({ leader: WALLET.toBase58(), creator: CREATOR.toBase58() }), WALLET.toBase58());
  assert.equal(winnerAccountFor({ leader: ZERO_ADDRESS, creator: CREATOR.toBase58() }), CREATOR.toBase58());
  assert.equal(winnerAccountFor({ leader: null, creator: CREATOR.toBase58() }), CREATOR.toBase58());
});
