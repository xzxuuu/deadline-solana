import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PumpObserver, observerConfig, scanAddress, OBSERVER_IDENTITY } from '../pump/observer.mjs';
import { ObservationStore } from '../pump/store.mjs';
import { ReadOnlyRpc, MAINNET_GENESIS } from '../pump/rpc.mjs';
import { createRoundLedger, restoreRoundLedger } from '../pump/rounds.mjs';
import { PROGRAMS } from '../pump/decode.mjs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Keypair, PublicKey } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';

const MINT = 'ones1kqJL4mDsqExzaVYSgRZK1zAxNFQ8teuFkXAjW6';
const BASE = 1790936100;
const USER = 'aWbabAEcvknyty4e2b3FeWtTcGxdnn5gJ9eF3JerwZQ';
const fixture = name => JSON.parse(fs.readFileSync(new URL(`../research/original/${name}`, import.meta.url))).result;
const BUY = fixture('buy-tx.json');
const CLAIM = fixture('payout-tx.json');
function transaction(signature, { slot = 100, blockTime = BASE + 1, body = BUY, mutate = () => {} } = {}) {
  const tx = structuredClone(body);
  tx.slot = slot; tx.blockTime = blockTime; tx.transaction.signatures = [signature];
  mutate(tx);
  return tx;
}
const entry = (signature, slot = 100, blockTime = BASE + 1, overrides = {}) => ({ signature, slot, blockTime, err: null, confirmationStatus: 'finalized', ...overrides });

class MockRpc {
  constructor({ history = { curve: [], pool: [] }, transactions = [], blocks = {}, head = 200, produced = [head], handlers = {} } = {}) {
    this.history = structuredClone(history);
    this.transactions = new Map(transactions.map(tx => [tx.transaction.signatures[0], structuredClone(tx)]));
    this.blocks = new Map(Object.entries(blocks).map(([slot, block]) => [Number(slot), structuredClone(block)]));
    this.head = head; this.produced = [...produced]; this.handlers = handlers;
    this.calls = []; this.metrics = { requests: 0, retries: 0, errors: 0 }; this.label = 'https://mock.invalid/';
  }
  async verifyMainnet() { this.calls.push({ method: 'getGenesisHash', params: [] }); return MAINNET_GENESIS; }
  async call(method, params = []) {
    this.calls.push({ method, params: structuredClone(params) }); this.metrics.requests += 1;
    if (this.handlers[method]) return this.handlers[method](params, this);
    if (method === 'getSlot') return this.head;
    if (method === 'getBlocks') return [...this.produced];
    if (method === 'getBlock') return structuredClone(this.blocks.get(params[0]) ?? null);
    if (method === 'getBlockTime') return this.blocks.get(params[0])?.blockTime ?? null;
    if (method === 'getTransaction') return structuredClone(this.transactions.get(params[0]) ?? null);
    if (method === 'getSignaturesForAddress') {
      const [address, options] = params, all = this.history[address] ?? [];
      const begin = options.before ? all.findIndex(item => item.signature === options.before) + 1 : 0;
      if (options.before && begin === 0) return [];
      return structuredClone(all.slice(begin, begin + options.limit));
    }
    throw new Error(`Unexpected mock RPC method ${method}.`);
  }
}
const inspect = async () => ({
  mint: MINT, coverageAddresses: ['curve', 'pool'], pools: {}, fundingVerified: false, observationOnly: true,
  route: { kind: 'direct', shareholders: [{ address: USER, share_bps: 10000 }] },
  vaults: { amm: { amountUnits: '0' }, curve: { excessLamports: '0' } },
  accounts: { creatorWsolAta: { exists: false } },
});
// Bootstrap proves history only with a non-empty page reaching before the observation start
// minus the clock safety margin. These pre-start entries are that proof.
const PRE_START = BASE - 60;
function bootRpc(overrides = {}) {
  return new MockRpc({
    history: { curve: [entry('sig-a'), entry('sig-b'), entry('curve-boundary', 50, PRE_START)], pool: [entry('sig-b'), entry('pool-boundary', 50, PRE_START)] },
    transactions: [transaction('sig-a'), transaction('sig-b')],
    // Address history arrives A then B; canonical block order is B then A.
    blocks: { 100: { signatures: ['sig-b', 'sig-a'], blockTime: BASE + 1 }, 200: { signatures: [], blockTime: BASE + 90 } },
    ...overrides,
  });
}
function observer(t, rpc = bootRpc(), config = {}, store = new ObservationStore(':memory:')) {
  t.after(() => store.close());
  return { rpc, store, worker: new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE, ...config } }) };
}
async function blocked(t, rpc, pattern, config = {}) {
  const { worker, store } = observer(t, rpc, config);
  const before = worker.ledger.serialize();
  await assert.rejects(() => worker.poll(), pattern);
  assert.equal(worker.phase, 'coverage-blocked');
  assert.equal(worker.ledger.serialize(), before, 'A failed batch must not alter the live ledger.');
  assert.equal(worker.ledger.coverageThrough, BASE);
  assert.equal(store.checkpoint(), null, 'A failed batch must not persist any advanced fence or anchor.');
  assert.equal(worker.publish().actualPayoutCount, 0);
  return { worker, store };
}

test('boot proves all addresses, fetches once per signature, applies canonical ordering and exact creator fees', async t => {
  const claim = transaction('claim', { slot: 110, body: CLAIM, blockTime: BASE + 10 });
  const failed = transaction('failed', { slot: 105, mutate: tx => { tx.meta.err = { InstructionError: [1, { Custom: 6000 }] }; } });
  const rpc = bootRpc();
  rpc.history.curve.unshift(entry('claim', 110, BASE + 10), entry('failed', 105, BASE + 1, { err: failed.meta.err }));
  rpc.transactions.set('claim', claim); rpc.transactions.set('failed', failed);
  rpc.blocks.set(110, { signatures: ['claim'], blockTime: BASE + 10 });
  rpc.blocks.set(105, { signatures: ['failed'], blockTime: BASE + 1 });
  const { worker, store } = observer(t, rpc);
  const result = await worker.poll();
  assert.equal(result.state.phase, 'watching');
  assert.equal(result.state.coverageThrough, BASE + 60, 'The finalized block fence retains the 30-second safety delay.');
  assert.equal(result.plans.length, 2);
  const paidPlan = result.plans[0];
  assert.equal(paidPlan.status, 'would_pay');
  assert.equal(paidPlan.winner, USER);
  assert.equal(paidPlan.winningEventId, 'sig-a:0');
  assert.deepEqual(paidPlan.eventIds, ['sig-b:0', 'sig-a:0']);
  assert.equal(paidPlan.roundFeeLamports, '6108576', 'Failed transactions and fee-distribution claims accrue no trade fees.');
  assert.equal(paidPlan.winnerLamports, '4886860');
  assert.equal(paidPlan.reserveLamports, '1221716');
  assert.equal(paidPlan.funding.verified, false); assert.equal(paidPlan.funding.executionEnabled, false);
  assert.equal(result.state.actualPayoutCount, 0);
  assert.equal(result.state.recentTrades[0].tradeAmountLamports, '1018095839');
  assert.equal(result.state.recentTrades[0].tokenAmountUnits, '30091329015647');
  assert.deepEqual(result.state.stats.newEvents, 2);
  assert.equal(result.state.stats.failedTransactions, 1);
  assert.equal(rpc.calls.filter(call => call.method === 'getTransaction').length, 4);
  assert.equal(store.counts().transactions, 4);
  assert.equal(store.checkpoint().anchors.curve.signature, 'claim');
  assert.equal(store.checkpoint().anchors.pool.signature, 'sig-b');
  assert.ok(rpc.calls.every(call => !['sendTransaction', 'requestAirdrop'].includes(call.method)));
});

test('SQLite restart resumes anchors without duplicate events, plans, claims or fetches', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'onebuy-observer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'checkpoint.sqlite');
  const rpc = bootRpc();
  let store = new ObservationStore(filename);
  let worker = new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE, maxPages: 5, pageSize: 2 } });
  await worker.poll();
  const original = worker.ledger.snapshot();
  store.close();
  store = new ObservationStore(filename); t.after(() => store.close());
  rpc.calls = [];
  worker = new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE } });
  assert.equal(worker.config.maxPages, 5); assert.equal(worker.config.pageSize, 2);
  const resumed = await worker.poll();
  assert.deepEqual(resumed.plans, []);
  assert.deepEqual(worker.ledger.snapshot().closedRounds, original.closedRounds);
  assert.equal(resumed.state.eventCount, 2);
  assert.equal(rpc.calls.filter(call => call.method === 'getTransaction').length, 0);
  rpc.head = 201; rpc.produced = [201]; rpc.blocks.set(201, { signatures: [], blockTime: BASE + 120 });
  const advanced = await worker.poll();
  assert.equal(advanced.plans.length, 1);
  assert.equal(advanced.plans[0].status, 'carryover');
  assert.equal(advanced.state.closedRoundCount, 3);
  assert.equal(advanced.state.recentWouldPay.length, 1);
});

test('checkpoint decoder provenance mismatches reject construction before any RPC call', async t => {
  const { worker, rpc, store } = observer(t);
  await worker.poll();
  const checkpoint = store.checkpoint();
  assert.deepEqual(checkpoint.observerIdentity, OBSERVER_IDENTITY);
  rpc.calls = [];
  assert.doesNotThrow(() => new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE } }));
  assert.deepEqual(rpc.calls, [], 'Restoring a valid identity needs no RPC calls.');

  // Include every scalar leaf so newly pinned decoder source hashes are tested
  // alongside the revision, accounting schema, scope, IDL commit, and IDL hashes.
  const leaves = (value, prefix = []) => Object.entries(value).flatMap(([key, item]) =>
    item && typeof item === 'object' ? leaves(item, [...prefix, key]) : [[...prefix, key]]);
  const paths = leaves(OBSERVER_IDENTITY);
  assert.ok(paths.some(keys => keys.join('.') === 'idlCommit'));
  assert.ok(paths.some(keys => keys[0] === 'idlHashes'));
  assert.ok(paths.some(keys => keys[0] === 'sourceHashes'));
  assert.ok(paths.some(keys => keys.join('.') === 'scope'));
  assert.ok(paths.some(keys => keys.join('.') === 'decoderRevision'));
  for (const keys of paths) {
    const altered = structuredClone(checkpoint);
    const parent = keys.slice(0, -1).reduce((value, key) => value[key], altered.observerIdentity);
    const key = keys.at(-1);
    parent[key] = typeof parent[key] === 'number' ? parent[key] + 1 : `${parent[key]}-mismatch`;
    store.commit(altered);
    assert.throws(
      () => new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE } }),
      /checkpoint.*decoder|IDLs|observation scope|separate data directory/i,
      `A changed ${keys.join('.')} must require a separate replay.`,
    );
    assert.deepEqual(rpc.calls, [], `Rejected ${keys.join('.')} must not call RPC.`);
    assert.deepEqual(store.checkpoint(), altered, 'Rejection must not rewrite the persisted checkpoint.');
  }
  const missing = structuredClone(checkpoint);
  delete missing.observerIdentity;
  store.commit(missing);
  assert.throws(() => new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE } }), /checkpoint.*decoder|separate data directory/i);
  assert.deepEqual(rpc.calls, [], 'A missing provenance identity must also fail before RPC.');
  store.commit(checkpoint);
  const restored = new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE } });
  assert.deepEqual(restored.ledger.snapshot(), worker.ledger.snapshot(), 'Rejected variants must leave the original ledger restorable.');
});

test('a malformed cached finalized block is evicted without advancing coverage, then repaired on retry', async t => {
  const { worker, rpc, store } = observer(t);
  await worker.poll();
  const before = worker.ledger.serialize(), checkpoint = store.checkpoint();
  rpc.head = 201; rpc.produced = [201];
  rpc.blocks.set(201, { signatures: [], blockTime: BASE + 120 });
  store.saveBlock(201, { signatures: ['duplicate', 'duplicate'], blockTime: BASE + 120 });
  rpc.calls = [];
  await assert.rejects(() => worker.poll(), /finalized block 201.*invalid|unavailable/i);
  assert.equal(store.block(201), null, 'An invalid cached block must be removed so retry can fetch a repair.');
  assert.equal(worker.ledger.serialize(), before);
  assert.deepEqual(store.checkpoint(), checkpoint);
  assert.equal(worker.publish().coverageThrough, BASE + 60);
  assert.equal(rpc.calls.filter(call => call.method === 'getBlock' && call.params[0] === 201).length, 0);
  const repaired = await worker.poll();
  assert.equal(rpc.calls.filter(call => call.method === 'getBlock' && call.params[0] === 201).length, 1);
  assert.deepEqual(store.block(201), rpc.blocks.get(201));
  assert.equal(repaired.state.coverageThrough, BASE + 90);
  assert.equal(repaired.plans.length, 1);
  assert.equal(repaired.plans[0].status, 'carryover');
  assert.equal(repaired.state.eventCount, 2);
  assert.equal(repaired.state.actualPayoutCount, 0);
});

test('a short signature page is not assumed to be the end of history', async () => {
  const pages = [[entry('new', 2, 40)], [entry('old', 1, 35)], [entry('before-start', 0, 25)]];
  let calls = 0;
  const rpc = { call: async () => structuredClone(pages[calls++]) };
  const scan = await scanAddress(rpc, 'curve', { headSlot: 3, startAt: 30, pageSize: 100, maxPages: 5 });
  assert.deepEqual(scan.entries.map(item => item.signature), ['new', 'old']);
  assert.equal(calls, 3, 'A non-empty page reaching before the start is what proves exhaustion.');
});

test('an empty page cannot prove complete history at bootstrap', async () => {
  let calls = 0; const pages = [[entry('new', 2, 40)], []];
  const rpc = { call: async () => structuredClone(pages[calls++]) };
  await assert.rejects(() => scanAddress(rpc, 'curve', { headSlot: 3, startAt: 30, pageSize: 100, maxPages: 5 }),
    error => error.code === 'EMPTY_HISTORY_UNPROVEN' && /empty page cannot prove complete history/.test(error.message));
  const none = { call: async () => [] };
  await assert.rejects(() => scanAddress(none, 'curve', { headSlot: 3, startAt: 30 }), error => error.code === 'EMPTY_HISTORY_UNPROVEN');
});

test('an empty bootstrap history blocks with an explicit reason instead of closing coverage', async t => {
  // The curve history has no pre-start entry, so its empty tail cannot close coverage.
  const rpc = bootRpc({ history: { curve: [entry('sig-a'), entry('sig-b')], pool: [entry('sig-b'), entry('pool-boundary', 50, PRE_START)] } });
  const { worker } = await blocked(t, rpc, /empty page cannot prove complete history/);
  assert.equal(worker.publish().errorCode, 'EMPTY_HISTORY_UNPROVEN');
});

test('a transaction response without a message cannot close coverage', async t => {
  const rpc = bootRpc(); delete rpc.transactions.get('sig-a').transaction.message;
  await blocked(t, rpc, /no decodable message/);
});

test('a target-mint balance that moves through a program-controlled account blocks coverage', async t => {
  const venueOwner = PublicKey.findProgramAddressSync([Buffer.from('venue')], new PublicKey(PROGRAMS.pumpAmm))[0].toBase58();
  const rpc = bootRpc();
  rpc.transactions.get('sig-a').meta.postTokenBalances.push({ accountIndex: 20, mint: MINT, owner: venueOwner, programId: TOKEN_2022_PROGRAM_ID.toBase58(), uiTokenAmount: { amount: '5000000', decimals: 6 } });
  const { worker } = await blocked(t, rpc, /unrecognized venue/);
  assert.equal(worker.publish().errorCode, 'UNRECOGNIZED_TARGET_VENUE');
});

test('a wallet-to-wallet transfer of the target mint stays attributable and does not block coverage', async t => {
  const wallet = Keypair.fromSeed(crypto.createHash('sha256').update('observer-transfer-wallet').digest()).publicKey.toBase58();
  const rpc = bootRpc();
  rpc.transactions.get('sig-a').meta.postTokenBalances.push({ accountIndex: 21, mint: MINT, owner: wallet, programId: TOKEN_2022_PROGRAM_ID.toBase58(), uiTokenAmount: { amount: '5000000', decimals: 6 } });
  const { worker } = observer(t, rpc);
  const result = await worker.poll();
  assert.equal(result.state.phase, 'watching'); assert.equal(result.state.eventCount, 2);
});

test('missing token balance metadata cannot exclude target-mint movement', async t => {
  const rpc = bootRpc(); delete rpc.transactions.get('sig-a').meta.preTokenBalances;
  await blocked(t, rpc, /token balance metadata is missing/);
});

test('observer settings reject unknown keys instead of silently dropping them', () => {
  assert.throws(() => observerConfig({ mint: MINT, startAt: BASE, roundSecondz: 30 }), /Unknown observer setting roundSecondz/);
  assert.throws(() => observerConfig({ mint: MINT, startAt: BASE, winnerBps: 5000 }), /Unknown observer setting winnerBps/);
  assert.equal(observerConfig({ mint: MINT, startAt: BASE }).mint, MINT);
});

test('a persisted checkpoint rejects a different mint with an explicit reason', async t => {
  const { worker, store } = observer(t);
  await worker.poll();
  assert.throws(() => observerConfig({ mint: 'So11111111111111111111111111111111111111112', startAt: BASE }, store.checkpoint()), /Mint differs from the persisted checkpoint/);
});

test('observe script rejects a mint flag that disagrees with the config file before taking the worker lock', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onebuy-observe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ mint: MINT, startAt: '2026-10-02T10:10:00Z' }));
  // The RPC points at a closed local port, so no mainnet request can be made.
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/observe.mjs', import.meta.url)), '--config', config,
    '--mint', 'So11111111111111111111111111111111111111112', '--data-dir', path.join(dir, 'data'), '--rpc', 'http://127.0.0.1:9', '--once'],
  { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Mint mismatch/);
  assert.equal(fs.existsSync(path.join(dir, 'data', 'worker.pid')), false, 'A rejected invocation must not take the worker lock.');
});

test('null transaction responses prevent any round coverage advance', async t => {
  const rpc = bootRpc(); rpc.transactions.delete('sig-a');
  await blocked(t, rpc, /transaction sig-a is unavailable|incomplete/i);
});

test('missing transaction logs prevent any round coverage advance even with a valid self CPI', async t => {
  const rpc = bootRpc(); rpc.transactions.get('sig-a').meta.logMessages = null;
  await blocked(t, rpc, /MISSING_LOGS|incomplete|missing logs/i);
});

test('unknown Pump event logs prevent any round coverage advance', async t => {
  const rpc = bootRpc(), tx = rpc.transactions.get('sig-a');
  tx.meta.logMessages = tx.meta.logMessages.map(line => line.startsWith('Program data: ') ? `Program data: ${Buffer.alloc(32, 255).toString('base64')}` : line);
  await blocked(t, rpc, /Unknown events discriminator|UNDECODABLE_EVENT|incomplete/i);
});

test('an explicitly missing metadata error field is not silently treated as a failed transaction', async t => {
  const rpc = bootRpc(); delete rpc.transactions.get('sig-a').meta.err;
  await blocked(t, rpc, /metadata|error field|err field|failure status/i);
});

test('a different transaction body cannot be relabeled with the requested signature', async t => {
  const rpc = bootRpc(); rpc.transactions.get('sig-a').transaction.signatures = ['another-body'];
  await blocked(t, rpc, /signature|transaction body/i);
});

test('canonical block membership is required for every candidate transaction', async t => {
  const rpc = bootRpc(); rpc.blocks.set(100, { signatures: ['unrelated'], blockTime: BASE + 1 });
  await blocked(t, rpc, /absent from.*canonical finalized block/i);
});

test('signature backlog cannot be interpreted as complete empty history', async t => {
  await blocked(t, bootRpc(), /backlog|coverage remains incomplete/i, { maxPages: 1, pageSize: 1 });
});

test('missing persisted anchors block a later fence and preserve the last checkpoint', async t => {
  const { worker, rpc, store } = observer(t);
  await worker.poll();
  const before = worker.ledger.serialize(), checkpoint = store.checkpoint();
  rpc.head = 201; rpc.produced = [201]; rpc.blocks.set(201, { signatures: [], blockTime: BASE + 120 });
  rpc.history.curve = [entry('new-c', 101, BASE + 40), entry('sig-b')];
  await assert.rejects(() => worker.poll(), /anchor is absent/i);
  assert.equal(worker.ledger.serialize(), before);
  assert.deepEqual(store.checkpoint(), checkpoint);
});

test('anchor slots must match the persisted signature proof', async () => {
  const rpc = { call: async () => [entry('anchor', 98, BASE)] };
  await assert.rejects(() => scanAddress(rpc, 'curve', { headSlot: 100, startAt: BASE, anchor: { signature: 'anchor', slot: 99 } }), /anchor.*slot|contradict/i);
});

test('signature pages must be descending before an anchor can terminate scanning', async () => {
  const rpc = { call: async () => [entry('anchor', 99, BASE), entry('missed-newer', 100, BASE + 1)] };
  await assert.rejects(() => scanAddress(rpc, 'curve', { headSlot: 100, startAt: BASE, anchor: { signature: 'anchor', slot: 99 } }), /order|descending|monotonic/i);
});

test('a produced fence outside the finalized head cannot close future rounds', async t => {
  const rpc = bootRpc({ produced: [201] });
  rpc.blocks.set(201, { signatures: [], blockTime: BASE + 150 });
  await blocked(t, rpc, /fence|finalized|block range|head/i);
});

test('a regressed finalized head never advances a persisted checkpoint', async t => {
  const { worker, rpc, store } = observer(t);
  await worker.poll(); const before = worker.ledger.serialize(), checkpoint = store.checkpoint();
  rpc.head = 199; rpc.produced = [199]; rpc.blocks.set(199, { signatures: [], blockTime: BASE + 150 });
  await assert.rejects(() => worker.poll(), /regressed/i);
  assert.equal(worker.ledger.serialize(), before); assert.deepEqual(store.checkpoint(), checkpoint);
});

test('a new event in an expired closed round halts instead of rewriting a historical payout plan', async t => {
  const { worker, rpc, store } = observer(t);
  await worker.poll(); const before = worker.ledger.serialize(), checkpoint = store.checkpoint();
  rpc.head = 201; rpc.produced = [201]; rpc.blocks.set(201, { signatures: [], blockTime: BASE + 120 });
  rpc.history.curve.unshift(entry('late-c', 101, BASE + 1));
  rpc.transactions.set('late-c', transaction('late-c', { slot: 101 }));
  rpc.blocks.set(101, { signatures: ['late-c'], blockTime: BASE + 1 });
  await assert.rejects(() => worker.poll(), /immutable closed round/i);
  assert.equal(worker.ledger.serialize(), before); assert.deepEqual(store.checkpoint(), checkpoint);
  assert.equal(worker.publish().recentWouldPay.length, 1);
});

test('observer rejects ledger rule changes on a restored checkpoint', async t => {
  const { worker, store } = observer(t);
  await worker.poll();
  assert.throws(() => observerConfig({ mint: MINT, startAt: BASE, minBuyLamports: '60000000' }, store.checkpoint()), /settings changed/i);
});

test('bootstrap indexes the clock safety margin so a valid first-round event is not skipped', async t => {
  const rpc = bootRpc({
    history: { curve: [entry('boundary-buy', 100, BASE - 1), entry('curve-boundary', 50, PRE_START)], pool: [entry('pool-boundary', 50, PRE_START)] },
    transactions: [transaction('boundary-buy', { blockTime: BASE - 1 })],
    blocks: { 100: { signatures: ['boundary-buy'], blockTime: BASE - 1 }, 200: { signatures: [], blockTime: BASE + 90 } },
  });
  const { worker } = observer(t, rpc);
  const result = await worker.poll();
  assert.equal(result.state.eventCount, 1, 'The event is at startAt+1 even though its block time is startAt-1.');
  assert.equal(result.plans[0].roundFeeLamports, '3054288');
  assert.equal(result.plans[0].winningEventId, 'boundary-buy:0');
});

test('checkpoint commit failure preserves counters and success time; retry cannot duplicate event totals', async t => {
  const { worker, rpc, store } = observer(t);
  const commit = store.commit.bind(store);
  let rejectCommit = true;
  store.commit = checkpoint => {
    if (rejectCommit) throw new Error('Injected durable checkpoint failure.');
    return commit(checkpoint);
  };
  const before = worker.ledger.serialize();
  await assert.rejects(() => worker.poll(), /checkpoint failure/i);
  assert.equal(worker.ledger.serialize(), before);
  assert.equal(store.checkpoint(), null);
  assert.equal(worker.lastSuccessAt, null);
  assert.equal(worker.stats.polls, 0); assert.equal(worker.stats.newEvents, 0);
  assert.equal(store.counts().transactions, 2, 'Validated raw transactions may remain cached for retry.');
  rejectCommit = false; rpc.calls = [];
  const retry = await worker.poll();
  assert.equal(retry.state.eventCount, 2);
  assert.equal(retry.state.stats.newEvents, 2);
  assert.equal(retry.state.stats.polls, 1);
  assert.equal(retry.plans.length, 2);
  assert.equal(rpc.calls.filter(call => call.method === 'getTransaction').length, 0);
});

test('public RPC request entry points reject write methods before fetch', async () => {
  let calls = 0;
  const rpc = new ReadOnlyRpc('https://mock.invalid/', { minIntervalMs: 0, fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ result: 'would-have-written' }) }; } });
  await assert.rejects(() => rpc.call('sendTransaction', ['fake-unsigned-data']), /disabled/i);
  if (typeof rpc.request === 'function') await assert.rejects(() => rpc.request('sendTransaction', ['fake-unsigned-data']), /disabled/i);
  assert.equal(calls, 0);
});

test('trade display metadata preserves sell SOL and token precision without changing money accounting', () => {
  const config = { mint: MINT, startAt: BASE, roundSeconds: 30, minBuyLamports: '50000000', winnerBps: 8000 };
  const ledger = createRoundLedger(config);
  const sell = { id: 'sell:0', signature: 'sell', slot: 1, transactionIndex: 0, eventIndex: 0, timestamp: BASE + 1,
    user: USER, side: 'sell', buyLamports: '0', creatorFeeLamports: '11', solAmountLamports: '123456789', tokenAmountUnits: '9007199254740993', mint: MINT, route: 'curve' };
  ledger.ingest(sell);
  assert.equal(ledger.status().recentTrades[0].tradeAmountLamports, '123456789');
  assert.equal(ledger.status().recentTrades[0].tokenAmountUnits, '9007199254740993');
  ledger.proveCoverage({ from: BASE, to: BASE + 30, finalized: true, complete: true });
  const [plan] = ledger.finalize();
  assert.equal(plan.roundFeeLamports, '11'); assert.equal(plan.rolloverOutLamports, '11'); assert.equal(plan.winner, null);
  const restored = restoreRoundLedger(ledger.serialize());
  assert.equal(restored.ingest(sell).duplicates, 1);
  assert.equal(restored.status().recentTrades[0].tradeAmountLamports, '123456789');
  const legacy = ledger.snapshot();
  delete legacy.events[0].tradeAmountLamports; delete legacy.events[0].tokenAmountUnits;
  assert.deepEqual(restoreRoundLedger(legacy).snapshot().closedRounds, legacy.closedRounds, 'Old checkpoints restore with identical closed accounting.');
  assert.throws(() => createRoundLedger(config).ingest({ ...sell, tokenAmountUnits: 123 }), /exact integer string/);
});

// A program-derived token account that is not a wallet and not an observed venue account.
const VENUE_OWNER = PublicKey.findProgramAddressSync([Buffer.from('venue')], new PublicKey(PROGRAMS.pumpAmm))[0].toBase58();
function addVenueMovement(tx) {
  tx.meta.postTokenBalances.push({ accountIndex: 20, mint: MINT, owner: VENUE_OWNER, programId: TOKEN_2022_PROGRAM_ID.toBase58(), uiTokenAmount: { amount: '5000000', decimals: 6 } });
}
const ackConfig = { mint: MINT, startAt: BASE };

test('a venue halt is acknowledged only by its exact signature and reason, recorded durably, and coverage continues', async t => {
  const rpc = bootRpc(); addVenueMovement(rpc.transactions.get('sig-a'));
  const store = new ObservationStore(':memory:'); t.after(() => store.close());
  await assert.rejects(() => new PumpObserver({ rpc, store, inspect, config: ackConfig }).poll(), /unrecognized venue/);
  const halt = store.halt();
  assert.equal(halt.signature, 'sig-a'); assert.equal(halt.code, 'UNRECOGNIZED_TARGET_VENUE'); assert.equal(halt.acknowledgeable, true);
  assert.match(halt.message, /Coverage is blocked\.$/);
  assert.equal(store.checkpoint(), null, 'A halt persists no checkpoint.');
  assert.throws(() => new PumpObserver({ rpc, store, inspect, config: ackConfig, acknowledge: 'sig-b' }), /sig-b is not the transaction that blocks coverage.*sig-a/);
  rpc.calls = [];
  const reviewed = new PumpObserver({ rpc, store, inspect, config: ackConfig, acknowledge: 'sig-a' });
  assert.deepEqual(rpc.calls, [], 'Validating an acknowledgement makes no RPC call.');
  const result = await reviewed.poll();
  assert.equal(result.state.phase, 'watching');
  assert.equal(result.state.eventCount, 2, 'The acknowledged transaction still contributes its decoded trades.');
  assert.equal(result.state.actualPayoutCount, 0);
  assert.equal(result.state.acknowledgements.length, 1);
  const [record] = result.state.acknowledgements;
  assert.equal(record.signature, 'sig-a'); assert.equal(record.code, 'UNRECOGNIZED_TARGET_VENUE'); assert.equal(record.reason, halt.message);
  assert.deepEqual(store.checkpoint().acknowledgements, [record], 'The checkpoint carries the same review.');
  assert.equal(result.state.halt, null); assert.equal(store.halt(), null, 'A cleared halt is not left behind.');
  // A restart needs no flag: the recorded review is durable.
  const restarted = new PumpObserver({ rpc, store, inspect, config: ackConfig });
  assert.equal(restarted.acknowledgements.length, 1);
  assert.equal((await restarted.poll()).state.phase, 'watching');
});

test('only the venue halt can be acknowledged; decode, metadata, and storage halts cannot', async t => {
  const rpc = bootRpc(); delete rpc.transactions.get('sig-a').transaction.message;
  const store = new ObservationStore(':memory:'); t.after(() => store.close());
  await assert.rejects(() => new PumpObserver({ rpc, store, inspect, config: ackConfig }).poll(), /no decodable message/);
  assert.equal(store.halt().signature, 'sig-a'); assert.equal(store.halt().acknowledgeable, false);
  assert.throws(() => new PumpObserver({ rpc, store, inspect, config: ackConfig, acknowledge: 'sig-a' }), /UNDECODABLE_TRANSACTION halts cannot be acknowledged/);
  // A venue-style halt that was never raised by the fee guard is not acknowledgeable either.
  store.saveHalt({ signature: 'sig-c', code: 'UNRECOGNIZED_TARGET_VENUE', message: 'pool outside the canonical venue', acknowledgeable: false, recordedAt: new Date().toISOString() });
  assert.throws(() => new PumpObserver({ rpc, store, inspect, config: ackConfig, acknowledge: 'sig-c' }), /UNRECOGNIZED_TARGET_VENUE halts cannot be acknowledged/);
  store.clearHalt();
  assert.throws(() => new PumpObserver({ rpc, store, inspect, config: ackConfig, acknowledge: 'sig-a' }), /No transaction halt is recorded/);
});

test('an acknowledgement is refused when the halt reason has changed since it was reviewed', async t => {
  const rpc = bootRpc(); addVenueMovement(rpc.transactions.get('sig-a'));
  const store = new ObservationStore(':memory:'); t.after(() => store.close());
  await assert.rejects(() => new PumpObserver({ rpc, store, inspect, config: ackConfig }).poll(), /unrecognized venue/);
  store.saveHalt({ ...store.halt(), message: 'a reason that was never shown for this transaction' });
  const reviewed = new PumpObserver({ rpc, store, inspect, config: ackConfig, acknowledge: 'sig-a' });
  await assert.rejects(() => reviewed.poll(), /unrecognized venue/);
  assert.equal(reviewed.acknowledgements.length, 0); assert.equal(store.acknowledgements().length, 0);
  assert.equal(store.checkpoint(), null, 'A refused acknowledgement advances nothing.');
});

test('a venue halt that names a different signature cannot be cleared by acknowledging the wrong transaction', async t => {
  const rpc = bootRpc(); addVenueMovement(rpc.transactions.get('sig-a'));
  const store = new ObservationStore(':memory:'); t.after(() => store.close());
  await assert.rejects(() => new PumpObserver({ rpc, store, inspect, config: ackConfig }).poll(), /unrecognized venue/);
  assert.throws(() => new PumpObserver({ rpc, store, inspect, config: ackConfig, acknowledge: 'sig-b' }), /is not the transaction that blocks coverage/);
  assert.equal(store.halt().signature, 'sig-a', 'The recorded halt is unchanged by a refused acknowledgement.');
});

test('a backlog halt clears in place when the page cap is raised, without a new data directory', async t => {
  const store = new ObservationStore(':memory:'); t.after(() => store.close());
  const rpc = bootRpc();
  await new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE } }).poll();
  // One new failed transaction arrives. A one-entry page cannot reach the stored anchor.
  const newFailed = { InstructionError: [1, { Custom: 6000 }] };
  rpc.head = 201; rpc.produced = [201]; rpc.blocks.set(201, { signatures: [], blockTime: BASE + 120 });
  rpc.blocks.set(150, { signatures: ['new-failed'], blockTime: BASE + 40 });
  rpc.transactions.set('new-failed', transaction('new-failed', { slot: 150, blockTime: BASE + 40, mutate: tx => { tx.meta.err = newFailed; } }));
  rpc.history.curve.unshift(entry('new-failed', 150, BASE + 40, { err: newFailed }));
  const small = new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE, maxPages: 1, pageSize: 1 } });
  await assert.rejects(() => small.poll(), /backlog exceeds 1 entries/);
  assert.equal(store.halt().code, 'COVERAGE_BLOCKED');
  const raised = new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE, maxPages: 100, pageSize: 100 } });
  const result = await raised.poll();
  assert.equal(result.state.phase, 'watching'); assert.equal(raised.config.maxPages, 100);
  assert.equal(result.state.stats.failedTransactions, 1, 'The newly reachable transaction is recorded, not skipped.');
  assert.equal(store.halt(), null);
  assert.throws(() => new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE, minBuyLamports: '60000000' } }), /settings changed/i,
    'Accounting changes still require a separate data directory.');
});

test('stored transactions are capped per data directory, fail clearly at the cap, and resume in place when it is raised', async t => {
  const rpc = bootRpc();
  const store = new ObservationStore(':memory:'); t.after(() => store.close());
  const capped = new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE, maxStoredTransactions: 1 } });
  await assert.rejects(() => capped.poll(), error => error.code === 'STORAGE_LIMIT_REACHED' && /limit of 1 is reached with 1 transactions cached/.test(error.message));
  assert.equal(store.counts().transactions, 1, 'Nothing beyond the cap is stored, and nothing stored is dropped.');
  assert.equal(store.checkpoint(), null);
  assert.equal(capped.publish().errorCode, 'STORAGE_LIMIT_REACHED');
  rpc.calls = [];
  const raised = new PumpObserver({ rpc, store, inspect, config: { mint: MINT, startAt: BASE, maxStoredTransactions: 10 } });
  const result = await raised.poll();
  assert.equal(result.state.phase, 'watching'); assert.equal(result.state.eventCount, 2);
  assert.equal(rpc.calls.filter(call => call.method === 'getTransaction').length, 1, 'The cached transaction is reused and only the missing one is fetched.');
  assert.equal(store.counts().transactions, 2);
});

test('operational limits are validated, resume in place, and the default basis is the advertised gross rule', () => {
  assert.throws(() => observerConfig({ mint: MINT, startAt: BASE, maxStoredTransactions: 0 }), /Invalid maxStoredTransactions/);
  assert.equal(observerConfig({ mint: MINT, startAt: BASE }).maxStoredTransactions, 100000);
  assert.equal(observerConfig({ mint: MINT, startAt: BASE }).qualificationBasis, 'gross', 'The default is the fee-inclusive 0.05 SOL rule.');
  assert.equal(observerConfig({ mint: MINT, startAt: BASE, qualificationBasis: 'event' }).qualificationBasis, 'event', 'An explicit event basis is kept.');
});

test('a persisted checkpoint whose settings no longer match their fingerprint is rejected', async t => {
  const { worker, store } = observer(t);
  await worker.poll();
  const checkpoint = store.checkpoint();
  assert.doesNotThrow(() => observerConfig({ mint: MINT, startAt: BASE, maxPages: 7 }, checkpoint), 'A raised page cap is an operational change.');
  const tampered = structuredClone(checkpoint); tampered.config.minBuyLamports = '60000000';
  assert.throws(() => observerConfig({ mint: MINT, startAt: BASE }, tampered), /do not match their fingerprint/);
});

test('bootstrap also requires pre-start history for the canonical pool, which a coin without a pool does not have', async t => {
  const rpc = bootRpc({ history: { curve: [entry('sig-a'), entry('sig-b'), entry('curve-boundary', 50, PRE_START)], pool: [] } });
  const { worker } = await blocked(t, rpc, /empty page cannot prove complete history/);
  assert.equal(worker.publish().errorCode, 'EMPTY_HISTORY_UNPROVEN');
});

test('observe script refuses an acknowledgement with no recorded halt or a malformed signature before any RPC call', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onebuy-observe-ack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ mint: MINT, startAt: '2026-10-02T10:10:00Z' }));
  const script = fileURLToPath(new URL('../scripts/observe.mjs', import.meta.url));
  // The RPC points at a closed local port, so no mainnet request can be made.
  const base = [script, '--config', config, '--data-dir', path.join(dir, 'data'), '--rpc', 'http://127.0.0.1:9', '--once'];
  const malformed = spawnSync(process.execPath, [...base, '--acknowledge', 'not-a-signature'], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(malformed.status, 0); assert.match(malformed.stderr, /base58 transaction signature/);
  const unrecorded = spawnSync(process.execPath, [...base, '--acknowledge', '5'.repeat(88)], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(unrecorded.status, 0); assert.match(unrecorded.stderr, /is not the transaction that blocks coverage/);
  assert.equal(fs.existsSync(path.join(dir, 'data', 'worker.pid')), false, 'A refused acknowledgement must not keep the worker lock.');
});
