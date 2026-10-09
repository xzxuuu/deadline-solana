// Activity recovery against a fake RPC connection. Nothing here touches a validator or a key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Keypair, PublicKey } from '@solana/web3.js';
import { indexLedger, newLedgerCache, programEvents, topLevelFrames } from '../server/indexer.mjs';
import { receiptBelongs } from '../server/receipts.mjs';

const address = () => Keypair.generate().publicKey.toBase58();
const PROGRAM = address(), OTHER = address(), MINT = address(), STATE = address(), POOL = address();
const CREATOR = address(), TREASURY = address(), BUYBACK = address(), TOKEN = address(), SYSTEM = '11111111111111111111111111111111';
const W1 = address(), W2 = address(), W3 = address();
const WALLETS = [{ index: 0, name: 'Trader A', address: W1 }, { index: 1, name: 'Trader B', address: W2 }, { index: 2, name: 'Trader C', address: W3 }];

// One top-level frame of `programId` that prints the given lines directly.
const frame = (lines, programId = PROGRAM) => [`Program ${programId} invoke [1]`, ...lines.map(line => `Program log: ${line}`), `Program ${programId} success`];
const buyIx = user => ({ programId: PROGRAM, accounts: [user, STATE, MINT, POOL, address(), W1, SYSTEM, TOKEN] });
const sellIx = user => ({ programId: PROGRAM, accounts: [user, STATE, MINT, POOL, address(), W1, SYSTEM, TOKEN] });
const burnIx = () => ({ programId: PROGRAM, accounts: [BUYBACK, STATE, MINT, POOL, W1, TOKEN] });
const initIx = () => ({ programId: PROGRAM, accounts: [CREATOR, STATE, MINT, POOL, CREATOR, TREASURY, SYSTEM, TOKEN, address(), BUYBACK] });

// A fake chain: `txs` run oldest first. Each entry is { signature, slot, blockTime, instructions, logs, err, missing }.
function fakeChain(txs) {
  const byId = new Map(txs.map(item => [item.signature, item]));
  const newestFirst = [...txs].reverse();
  const calls = { parsed: 0 };
  const connection = {
    async getSignaturesForAddress(program, { before, until, limit = 1000 } = {}) {
      if (program.toBase58() !== PROGRAM) throw new Error('Unexpected program address');
      let list = newestFirst;
      if (before) list = list.slice(list.findIndex(record => record.signature === before) + 1);
      if (until) { const at = list.findIndex(record => record.signature === until); if (at >= 0) list = list.slice(0, at); }
      return list.slice(0, limit).map(({ signature, slot, blockTime, err }) => ({ signature, slot, blockTime, err: err ?? null }));
    },
    async getParsedTransaction(signature) {
      calls.parsed += 1;
      const item = byId.get(signature);
      if (!item || item.missing) return null;
      return { slot: item.slot, blockTime: item.blockTime, meta: { err: item.err ?? null, logMessages: item.logs }, transaction: { message: { instructions: item.instructions } } };
    },
    async getSignatureStatuses(signatures) {
      return { value: signatures.map(signature => (byId.has(signature) ? { err: null, confirmationStatus: 'finalized' } : null)) };
    },
  };
  // Like web3, the program address is a PublicKey: the fake calls toBase58 on it, so a string fails here.
  return { chain: { connection, programId: new PublicKey(PROGRAM) }, calls };
}
// The snapshot must agree with the replayed totals when the history is complete.
function snapshot(totalFeesLamports = 0n, burnedUnits = 0n, rewardsLamports = 0n) {
  return {
    programId: PROGRAM, mint: MINT, creator: CREATOR, treasury: TREASURY, wallets: WALLETS, round: 43,
    virtualSol: 30, virtualTokens: 1073000000, supply: 1000000000, realSol: 0,
    totalFees: Number(totalFeesLamports) / 1e9, burned: Number(burnedUnits) / 1e6, totalRewards: Number(rewardsLamports) / 1e9,
  };
}

test('only this program\'s own top-level frame can create a trade, payout, or buyback', () => {
  // A buy inside this program's frame counts. A settlement printed by another program does not.
  const logs = [...frame(['buy; lamports 50000000; tokens 1000; fee 150000']), `Program ${OTHER} invoke [1]`, 'Program log: round settled; reward 900000000; next 9', `Program ${OTHER} success`];
  const events = programEvents({ meta: { logMessages: logs }, transaction: { message: { instructions: [buyIx(W1), { programId: OTHER, accounts: [W2] }] } } }, PROGRAM);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].steps.map(step => step.kind), ['buy']);
  // A line printed by another program's frame, even a successful one, never becomes this program's event.
  const foreign = programEvents({ meta: { logMessages: frame(['buy; lamports 900000000; tokens 1; fee 0'], OTHER) }, transaction: { message: { instructions: [{ programId: OTHER, accounts: [W2] }] } } }, PROGRAM);
  assert.deepEqual(foreign, []);
});

test('a nested CPI cannot print a payout, and a log line cannot end a frame', () => {
  const logs = [`Program ${PROGRAM} invoke [1]`, `Program ${OTHER} invoke [2]`, 'Program log: round settled; reward 5; next 9', `Program ${OTHER} success`,
    `Program log: Program ${OTHER} success`, 'Program log: buy; lamports 50000000; tokens 1000; fee 150000', `Program ${PROGRAM} success`];
  const frames = topLevelFrames(logs);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].lines, ['Program ' + OTHER + ' success', 'buy; lamports 50000000; tokens 1000; fee 150000']);
  const events = programEvents({ meta: { logMessages: logs }, transaction: { message: { instructions: [buyIx(W1)] } } }, PROGRAM);
  assert.deepEqual(events[0].steps.map(step => step.kind), ['buy']);
});

test('a complete history gives exact rounds, a settlement pays the prior round, and the totals match the snapshot', async () => {
  const feeBuy = 150000n, feeSmall = 30000n, feeSell = 3n, burnLamports = 5000n, burnedTokens = 300n;
  const reward = (feeBuy + 0n) * 80n / 100n; // the first buy is the only fee in its round, and it is paid
  const txs = [
    { signature: 'init', slot: 1, blockTime: 1000, instructions: [initIx()], logs: frame([]) },
    { signature: 'buy-leader', slot: 2, blockTime: 1010, instructions: [buyIx(W1)], logs: frame(['buy; lamports 50000000; tokens 1000; fee 150000']) },
    { signature: 'settle-and-small', slot: 3, blockTime: 1100, instructions: [buyIx(W2)], logs: frame(['round settled; reward 120000; next 36', 'buy; lamports 10000000; tokens 500; fee 30000']) },
    { signature: 'sell', slot: 4, blockTime: 1200, instructions: [sellIx(W1)], logs: frame(['sell; tokens 1000; lamports 900; fee 3']) },
    { signature: 'failed-buy', slot: 4, blockTime: 1210, instructions: [buyIx(W3)], logs: frame(['buy; lamports 900000000; tokens 1; fee 0']), err: { InstructionError: [0, { Custom: 6 }] } },
    { signature: 'burn', slot: 5, blockTime: 1300, instructions: [burnIx()], logs: frame(['manual buyback; lamports 5000; burned 300']) },
  ];
  const { chain } = fakeChain(txs);
  const totals = snapshot(feeBuy + feeSmall + feeSell, burnedTokens, 120000n);
  const result = await indexLedger(chain, totals, {}, newLedgerCache());
  assert.equal(result.complete, true);
  assert.equal(result.consistent, true);
  assert.equal(result.roundBase, 33, 'The base is the round of the initialize transaction (1000 s / 30 s).');
  assert.deepEqual(result.trades.map(t => [t.signature, t.side, t.round]), [['buy-leader', 'buy', 33], ['settle-and-small', 'buy', 36], ['sell', 'sell', 40]]);
  assert.equal(result.trades[0].qualifies, true);
  assert.equal(result.trades[1].qualifies, false);
  // The payout pays the round that was active before the settling transaction, and the leader's qualifying buy is linked.
  assert.equal(result.winners.length, 1);
  const [winner] = result.winners;
  assert.equal(winner.signature, 'settle-and-small');
  assert.equal(winner.round, 33);
  assert.equal(winner.endedAt, 34 * 30000);
  assert.equal(winner.winner, W1);
  assert.equal(winner.status, 'paid');
  assert.equal(winner.buySignature, 'buy-leader');
  assert.equal(winner.reward, Number(reward) / 1e9);
  assert.equal(result.buybacks.length, 1);
  assert.equal(result.buybacks[0].burned, 300 / 1e6);
  assert.equal(result.buybacks[0].sol, Number(burnLamports) / 1e9);
});

test('a rolled-over round records no winner and no payment', async () => {
  const txs = [
    { signature: 'init', slot: 1, blockTime: 900, instructions: [initIx()], logs: frame([]) },
    { signature: 'roll', slot: 2, blockTime: 1000, instructions: [buyIx(W2)], logs: frame(['round settled; reward 0; next 33', 'buy; lamports 10000000; tokens 500; fee 30000']) },
  ];
  const { chain } = fakeChain(txs);
  const result = await indexLedger(chain, snapshot(30000n), {}, newLedgerCache());
  assert.equal(result.winners[0].status, 'rolled');
  assert.equal(result.winners[0].winner, null);
  assert.equal(result.winners[0].round, 30);
  assert.equal(result.consistent, true);
});

test('history pages past one thousand signatures, reports a reached limit, and reads only new signatures', async () => {
  const count = 2500;
  const txs = [{ signature: 'init', slot: 1, blockTime: 30000, instructions: [initIx()], logs: frame([]) }];
  for (let i = 0; i < count; i += 1) {
    txs.push({ signature: `buy-${i}`, slot: 2 + i, blockTime: 30001 + i, instructions: [buyIx(W1)], logs: frame(['buy; lamports 10000000; tokens 1; fee 30000']) });
  }
  const fees = BigInt(count) * 30000n;
  const { chain, calls } = fakeChain(txs);
  const cache = newLedgerCache();
  const full = await indexLedger(chain, snapshot(fees), {}, cache);
  assert.equal(full.complete, true);
  assert.equal(full.trades.length, count);
  assert.equal(full.consistent, true);

  // A later pass reads the snapshot's newest signatures only, and it does not refetch the history.
  txs.push({ signature: 'late-buy', slot: 99999, blockTime: 60000, instructions: [buyIx(W2)], logs: frame(['buy; lamports 10000000; tokens 1; fee 30000']) });
  const next = fakeChain(txs);
  const later = await indexLedger(next.chain, snapshot(fees + 30000n), {}, cache);
  assert.equal(next.calls.parsed, 1, 'Only the new signature is fetched.');
  assert.equal(later.trades.length, count + 1);
  assert.equal(later.consistent, true);

  // A limit below the history is reported as an incomplete window of the newest signatures.
  const limited = await indexLedger(fakeChain(txs).chain, snapshot(fees + 30000n), {}, newLedgerCache(), { limit: 1200 });
  assert.equal(limited.complete, false);
  assert.equal(limited.consistent, null);
  assert.equal(limited.trades.length, 1200);
});

test('a transaction the RPC has not served stops the pass, so the snapshot is not trusted yet', async () => {
  const txs = [
    { signature: 'init', slot: 1, blockTime: 900, instructions: [initIx()], logs: frame([]) },
    { signature: 'pending', slot: 2, blockTime: 1000, instructions: [buyIx(W2)], logs: frame(['buy; lamports 10000000; tokens 500; fee 30000']), missing: true },
  ];
  const result = await indexLedger(fakeChain(txs).chain, snapshot(0n), {}, newLedgerCache());
  assert.equal(result.consistent, false);
  assert.equal(result.trades.length, 0);
});

test('archived receipts count only for their own program and mint', async () => {
  // The node serves only the initialize transaction. A buy from this program and mint is recovered from the archive.
  const txs = [{ signature: 'init', slot: 1, blockTime: 900, instructions: [initIx()], logs: frame([]) }];
  const archived = { signature: 'archived-buy', slot: 2, blockTime: 1000, confirmed: true, programId: PROGRAM, mint: MINT, logs: frame(['buy; lamports 10000000; tokens 500; fee 30000']), instructions: [buyIx(W2)] };
  const foreign = { ...archived, signature: 'foreign-buy', programId: OTHER };
  const oldMint = { ...archived, signature: 'old-mint-buy', mint: address() };
  const result = await indexLedger(fakeChain(txs).chain, snapshot(30000n), { 'archived-buy': archived, 'foreign-buy': foreign, 'old-mint-buy': oldMint }, newLedgerCache());
  assert.deepEqual(result.trades.map(t => t.signature), ['archived-buy']);
  assert.equal(result.consistent, true);
});

test('receipt scope: a receipt names its program and mint, and a legacy receipt must name the mint in one of its instructions', () => {
  const scope = { programId: PROGRAM, mint: MINT };
  assert.equal(receiptBelongs({ signature: 's', programId: PROGRAM, mint: MINT }, scope), true);
  assert.equal(receiptBelongs({ signature: 's', programId: OTHER, mint: MINT }, scope), false);
  assert.equal(receiptBelongs({ signature: 's', programId: PROGRAM, mint: address() }, scope), false);
  const legacyTrade = { signature: 's', instructions: [{ programId: PROGRAM, accounts: [W1, STATE, MINT, POOL] }] };
  assert.equal(receiptBelongs(legacyTrade, scope), true);
  assert.equal(receiptBelongs({ signature: 's', instructions: [{ programId: PROGRAM, accounts: [W1, STATE, address()] }] }, scope), false);
  assert.equal(receiptBelongs(undefined, scope), false);
});

test('signatures are read 1000 per page, and INDEX_PAGE_DELAY_MS pauses between pages only', async () => {
  const count = 2300;
  const txs = [{ signature: 'init', slot: 1, blockTime: 30000, instructions: [initIx()], logs: frame([]) }];
  for (let i = 0; i < count; i += 1) txs.push({ signature: `buy-${i}`, slot: 2 + i, blockTime: 30001 + i, instructions: [buyIx(W1)], logs: frame(['buy; lamports 10000000; tokens 1; fee 30000']) });
  const { chain } = fakeChain(txs);
  const limits = [];
  const original = chain.connection.getSignaturesForAddress.bind(chain.connection);
  chain.connection.getSignaturesForAddress = async (program, options, commitment) => { limits.push(options.limit); return original(program, options, commitment); };
  const sleeps = [];
  const result = await indexLedger(chain, snapshot(BigInt(count) * 30000n), {}, newLedgerCache(), { pageDelayMs: 750, sleep: async ms => { sleeps.push(ms); } });
  assert.equal(result.complete, true);
  assert.equal(result.trades.length, count);
  assert.deepEqual(limits, [1000, 1000, 1000], 'Every request asks for the provider maximum of 1000.');
  assert.deepEqual(sleeps, [750, 750], 'A pause follows each full page, and none follows the last one.');
});

test('no delay is used by default, and INDEX_TX_DELAY_MS paces transaction reads', async () => {
  const txs = [
    { signature: 'init', slot: 1, blockTime: 900, instructions: [initIx()], logs: frame([]) },
    { signature: 'a', slot: 2, blockTime: 1000, instructions: [buyIx(W2)], logs: frame(['buy; lamports 10000000; tokens 500; fee 30000']) },
    { signature: 'b', slot: 3, blockTime: 1001, instructions: [buyIx(W2)], logs: frame(['buy; lamports 10000000; tokens 500; fee 30000']) },
  ];
  const quiet = [];
  await indexLedger(fakeChain(txs).chain, snapshot(60000n), {}, newLedgerCache(), { sleep: async ms => { quiet.push(ms); } });
  assert.deepEqual(quiet, []);
  const paced = [];
  await indexLedger(fakeChain(txs).chain, snapshot(60000n), {}, newLedgerCache(), { txDelayMs: 40, sleep: async ms => { paced.push(ms); } });
  assert.deepEqual(paced, [40, 40, 40]);
});

test('the index delay settings are validated when the module loads', () => {
  for (const [name, value] of [['INDEX_PAGE_DELAY_MS', '-1'], ['INDEX_PAGE_DELAY_MS', 'abc'], ['INDEX_TX_DELAY_MS', '60001'], ['INDEX_MAX_SIGNATURES', '0']]) {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server/indexer.mjs')"], { env: { ...process.env, [name]: value }, encoding: 'utf8', cwd: new URL('..', import.meta.url) });
    assert.notEqual(run.status, 0, `${name}=${value}`);
    assert.match(run.stderr, new RegExp(name));
  }
  const fine = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server/indexer.mjs')"], { env: { ...process.env, INDEX_PAGE_DELAY_MS: '250' }, encoding: 'utf8', cwd: new URL('..', import.meta.url) });
  assert.equal(fine.status, 0, fine.stderr);
});
