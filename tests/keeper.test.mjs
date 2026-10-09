// The settlement keeper: its loop with virtual time, and the script itself against a fake JSON-RPC node.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair, Transaction } from '@solana/web3.js';
import { runKeeper, keeperOptions, labKeyConflict } from '../scripts/keeper.mjs';
import { startMarket, spawnNode, stateData, sleep as realSleep } from './fake-rpc.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-keeper-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const OPTIONS = { once: false, pollMs: 1000, heartbeatMs: 30_000, failExitMs: 300_000, attempts: 3 };
const jsonLines = logs => logs.filter(entry => entry.line.startsWith('{')).map(entry => ({ ...JSON.parse(entry.line), elapsed: entry.at }));
const SETTLED = (round = 7) => ({ signature: `sig-${round}`, round, winner: 'W', reward: 0.0012, rolledOver: false });

// A keeper run on virtual time. `settle` is called for each attempt. The run stops when virtual time passes `until`.
async function run({ settle, options = {}, until = 1_000_000, balance = 5 * 1e9 }) {
  let clock = 1_700_000_000_000;
  const start = clock;
  const controller = new AbortController();
  const logs = [], warnings = [], sleeps = [];
  const chain = { settleExpired: async keeper => settle(keeper, clock - start), connection: { getBalance: async () => balance } };
  const keeper = Keypair.generate();
  const code = await runKeeper({
    chain, keeper, options: { ...OPTIONS, ...options }, network: 'mainnet-beta',
    log: line => logs.push({ at: clock - start, line }), warn: line => warnings.push({ at: clock - start, line }), now: () => clock,
    sleep: async ms => { sleeps.push(ms); clock += ms; if (clock - start >= until) controller.abort(); },
    signal: controller.signal,
  });
  return { code, logs, warnings, sleeps, elapsed: clock - start };
}

test('options: flags and environment are validated', () => {
  assert.deepEqual(keeperOptions({}, []), { once: false, help: false, pollMs: 1000, heartbeatMs: 30000, failExitMs: 300000, attempts: 3 });
  assert.equal(keeperOptions({}, ['--once']).once, true);
  assert.equal(keeperOptions({ KEEPER_HEARTBEAT_SECONDS: '5', KEEPER_FAIL_EXIT_SECONDS: '60', KEEPER_POLL_MS: '500', KEEPER_ATTEMPTS: '2' }, []).heartbeatMs, 5000);
  assert.throws(() => keeperOptions({}, ['--twice']), /Unknown flag/);
  for (const [name, value] of [['KEEPER_POLL_MS', '100'], ['KEEPER_HEARTBEAT_SECONDS', '0'], ['KEEPER_FAIL_EXIT_SECONDS', 'x'], ['KEEPER_ATTEMPTS', '11']]) assert.throws(() => keeperOptions({ [name]: value }, []), new RegExp(name));
});

test('a settled round is logged as one JSON line, and the loop keeps polling', async () => {
  let calls = 0;
  const result = await run({ settle: async () => (++calls <= 2 ? SETTLED(calls) : { skipped: true, round: 9, endsAt: 100_000, chainTime: 99_000 }), until: 4000 });
  const settled = jsonLines(result.logs).filter(event => event.event === 'settled');
  assert.deepEqual(settled.map(event => event.round), [1, 2]);
  assert.equal(settled[0].signature, 'sig-1');
  assert.match(result.logs.at(-1).line, /keeper stopped/);
  assert.equal(result.code, 0);
});

test('while a round is active the keeper sleeps until near its end, never past five seconds and never below the poll', async () => {
  const waits = [];
  const answers = [{ endsAt: 1_000_400, chainTime: 1_000_000 }, { endsAt: 1_100_000, chainTime: 1_000_000 }, { endsAt: 1_000_100, chainTime: 1_000_000 }];
  let i = 0;
  const result = await run({ settle: async () => ({ skipped: true, round: 1, ...answers[i++ % 3] }), until: 12_000 });
  waits.push(...result.sleeps);
  assert.deepEqual(waits.slice(0, 3), [1000, 5000, 1000]);
});

test('a heartbeat line goes out every 30 seconds with the round, the settled count, and the balance', async () => {
  const result = await run({ settle: async () => ({ skipped: true, round: 4, endsAt: 1_700_000_100_000, chainTime: 1_700_000_090_000 }), until: 100_000 });
  const beats = jsonLines(result.logs).filter(event => event.event === 'heartbeat');
  assert.ok(beats.length >= 3, `heartbeats: ${beats.length}`);
  assert.ok(beats[0].elapsed >= 30_000 && beats[0].elapsed < 36_000);
  for (let n = 1; n < beats.length; n += 1) assert.ok(beats[n].elapsed - beats[n - 1].elapsed >= 30_000 - 1, 'Heartbeats are at least 30 seconds apart.');
  assert.deepEqual([beats[0].event, beats[0].network, beats[0].round, beats[0].settled, beats[0].failureStreak, beats[0].balanceSol], ['heartbeat', 'mainnet-beta', 4, 0, 0, 5]);
  assert.equal(typeof beats[0].keeper, 'string');
});

test('a low keeper balance warns at each heartbeat', async () => {
  const result = await run({ settle: async () => ({ skipped: true, round: 1, endsAt: 1_700_000_100_000, chainTime: 1_700_000_000_000 }), until: 40_000, balance: 0.005 * 1e9 });
  assert.ok(result.warnings.some(entry => /below 0\.01 SOL/.test(entry.line)));
});

test('settlement is retried with a fresh attempt inside one tick before it counts as a failure', async () => {
  let calls = 0;
  const result = await run({ settle: async () => { calls += 1; if (calls < 3) throw new Error('Blockhash not found'); return SETTLED(5); }, until: 3000 });
  assert.equal(calls >= 3, true);
  const settled = jsonLines(result.logs).filter(event => event.event === 'settled');
  assert.equal(settled[0].round, 5);
  assert.equal(result.warnings.filter(entry => /Retrying with a fresh blockhash/.test(entry.line)).length, 2);
  assert.ok(!result.warnings.some(entry => /settlement failed/.test(entry.line)), 'A tick that recovers within its attempts is not a failure.');
});

test('the keeper exits with code 2 after failing for more than five minutes, and not before', async () => {
  const seen = [];
  const result = await run({ settle: async (_, elapsed) => { seen.push(elapsed); throw new Error('RPC down'); }, until: 3_000_000 });
  assert.equal(result.code, 2);
  const last = seen.at(-1);
  assert.ok(last > 300_000, `Exited at ${last} ms of failing, after the 300000 ms limit.`);
  assert.ok(last < 300_000 + 40_000, 'It exits on the first check after the limit, within one backoff step.');
  assert.ok(result.warnings.some(entry => /FATAL.*Exiting with code 2/.test(entry.line)));
  assert.ok(seen.filter(elapsed => elapsed < 300_000).length > 5, 'It keeps trying until the limit.');
});

test('a success resets the failure clock, so scattered failures never reach the limit', async () => {
  const result = await run({
    settle: async (_, elapsed) => { if (elapsed % 400_000 < 200_000) throw new Error('flaky'); return { skipped: true, round: 1, endsAt: 1, chainTime: 0 }; },
    until: 2_000_000,
  });
  assert.equal(result.code, 0, 'Failures of 200 seconds at a time never reach 300 seconds.');
});

test('--once settles one round and exits 0, finds nothing and exits 0, or fails and exits 1', async () => {
  let calls = 0;
  const settled = await run({ settle: async () => { calls += 1; return SETTLED(2); }, options: { once: true } });
  assert.equal(settled.code, 0);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(settled.logs[0].line).event, 'settled');
  const idle = await run({ settle: async () => ({ skipped: true, round: 1, endsAt: 9, chainTime: 1 }), options: { once: true } });
  assert.equal(idle.code, 0);
  assert.equal(idle.logs.length, 0);
  let attempts = 0;
  const failed = await run({ settle: async () => { attempts += 1; throw new Error('nope'); }, options: { once: true, attempts: 2 } });
  assert.equal(failed.code, 1);
  assert.equal(attempts, 2);
});

// ---- The script, against a fake node ----

function writeKeeperKey(keypair, name = 'keeper.json') {
  const file = path.join(scratch, name);
  fs.writeFileSync(file, JSON.stringify([...keypair.secretKey]), { mode: 0o600 });
  return file;
}
const keeperEnv = (market, extra) => ({
  DEADLINE_MODE: 'public', DEADLINE_NETWORK: 'localnet', SOLANA_RPC_URL: market.rpc.url, DEADLINE_PROGRAM_ID: market.programId, DEADLINE_LOCAL_DIR: scratch,
  RPC_MAX_RETRIES: '0', KEEPER_POLL_MS: '250', ...extra,
});

test('keeper script: settles an overdue round with ComputeBudget instructions and the leader as winner', async () => {
  const leader = Keypair.generate().publicKey;
  const market = await startMarket({ roundAgeSeconds: 40, state: { pot: 150_000n, realSol: 49_850_000n, leader } });
  try {
    // The fake cluster applies the settlement when the transaction arrives, as the program would.
    market.rpc.onSend = () => {
      market.rpc.setAccount(market.stateAddress, { owner: market.keys.program.publicKey, lamports: market.rpc.accounts.get(market.stateAddress.toBase58()).lamports, data: stateData({ ...market.state, pot: 0n, realSol: 49_850_000n, reserve: 30_000n, roundStart: market.roundStart + 30, round: market.state.round + 1, settlements: 1, lastSettledRound: market.state.round, lastWinner: leader, lastReward: 120_000n, totalRewards: 120_000n }) });
      market.rpc.clock = () => market.roundStart + 41;
    };
    const keeperKey = Keypair.generate();
    const file = writeKeeperKey(keeperKey);
    const keeper = spawnNode(['scripts/keeper.mjs', '--once'], keeperEnv(market, { KEEPER_KEYPAIR: file, PRIORITY_FEE_MICROLAMPORTS: '2500', COMPUTE_UNIT_LIMIT: '150000' }));
    assert.equal(await keeper.exit, 0, keeper.output);
    assert.equal(market.rpc.sent.length, 1);
    const transaction = Transaction.from(market.rpc.sent[0]);
    assert.equal(transaction.feePayer.toBase58(), keeperKey.publicKey.toBase58());
    assert.equal(transaction.signatures.length, 1, 'The keeper alone signs.');
    assert.deepEqual(transaction.instructions.map(ix => ix.programId.toBase58()), ['ComputeBudget111111111111111111111111111111', 'ComputeBudget111111111111111111111111111111', market.programId]);
    assert.equal(Buffer.from(transaction.instructions[0].data).toString('hex'), '02' + Buffer.from(new Uint8Array(new Uint32Array([150000]).buffer)).toString('hex'));
    assert.equal(Buffer.from(transaction.instructions[1].data).toString('hex'), '03' + Buffer.from(new Uint8Array(new BigUint64Array([2500n]).buffer)).toString('hex'));
    const settle = transaction.instructions[2];
    assert.equal(Buffer.from(settle.data).toString('hex'), '03');
    assert.deepEqual(settle.keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [[market.stateAddress.toBase58(), false, true], [leader.toBase58(), false, true]]);
    const event = JSON.parse(keeper.output.split('\n').find(line => line.startsWith('{')));
    assert.deepEqual([event.event, event.winner, event.round], ['settled', leader.toBase58(), market.state.round]);
    assert.match(keeper.output, /priority fee 2500 microlamports, compute limit 150000/);
    assert.equal(fs.existsSync(path.join(scratch, 'keys')), false, 'The keeper writes no key.');
  } finally { await market.rpc.stop(); }
});

test('keeper script: with no priority fee only the compute limit is added, and an active round sends nothing', async () => {
  const market = await startMarket({ roundAgeSeconds: 40 });
  try {
    const file = writeKeeperKey(Keypair.generate());
    market.rpc.onSend = () => { market.rpc.clock = () => market.roundStart + 41; };
    const keeper = spawnNode(['scripts/keeper.mjs', '--once'], keeperEnv(market, { KEEPER_KEYPAIR: file }));
    assert.equal(await keeper.exit, 0, keeper.output);
    const transaction = Transaction.from(market.rpc.sent[0]);
    assert.equal(transaction.instructions.length, 2);
    assert.equal(transaction.instructions[0].programId.toBase58(), 'ComputeBudget111111111111111111111111111111');
    market.rpc.sent.length = 0;
    const early = await startMarket({ roundAgeSeconds: 3 });
    try {
      const idle = spawnNode(['scripts/keeper.mjs', '--once'], keeperEnv(early, { KEEPER_KEYPAIR: file }));
      assert.equal(await idle.exit, 0, idle.output);
      assert.equal(early.rpc.sent.length, 0);
    } finally { await early.rpc.stop(); }
  } finally { await market.rpc.stop(); }
});

test('keeper script: exits with code 2 when it cannot settle an overdue round for the failure window', async () => {
  const market = await startMarket({ roundAgeSeconds: 90, state: { pot: 150_000n } });
  try {
    market.rpc.onSend = () => ({ error: { code: -32002, message: 'Transaction simulation failed: Blockhash not found' } });
    const file = writeKeeperKey(Keypair.generate());
    const started = Date.now();
    const keeper = spawnNode(['scripts/keeper.mjs'], keeperEnv(market, { KEEPER_KEYPAIR: file, KEEPER_FAIL_EXIT_SECONDS: '2', KEEPER_ATTEMPTS: '1' }));
    const code = await Promise.race([keeper.exit, realSleep(20_000).then(() => 'timeout')]);
    if (code === 'timeout') keeper.stop();
    assert.equal(code, 2, keeper.output);
    assert.ok(Date.now() - started >= 2000, 'It does not exit before the window.');
    assert.match(keeper.output, /FATAL.*Exiting with code 2/);
    assert.ok(market.rpc.sent.length >= 2, 'It kept trying, with a new transaction each time.');
    const hashes = new Set(market.rpc.sent.map(bytes => Buffer.from(bytes).toString('hex')));
    assert.equal(hashes.size, market.rpc.sent.length);
  } finally { await market.rpc.stop(); }
});

test('keeper script: prints a heartbeat, stops cleanly on SIGINT, and refuses an authority key', async () => {
  const market = await startMarket({ roundAgeSeconds: 3 });
  try {
    const file = writeKeeperKey(Keypair.generate());
    const keeper = spawnNode(['scripts/keeper.mjs'], keeperEnv(market, { KEEPER_KEYPAIR: file, KEEPER_HEARTBEAT_SECONDS: '1' }));
    await realSleep(3500);
    keeper.stop();
    assert.equal(await keeper.exit, 0, keeper.output);
    const beats = keeper.output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).filter(event => event.event === 'heartbeat');
    assert.ok(beats.length >= 2, keeper.output);
    assert.match(keeper.output, /keeper stopped/);
    for (const [name, key] of [['buyback.json', market.keys.buyback], ['creator.json', market.keys.creator], ['treasury.json', market.keys.treasury]]) {
      const refused = spawnNode(['scripts/keeper.mjs', '--once'], keeperEnv(market, { KEEPER_KEYPAIR: writeKeeperKey(key, name) }));
      assert.equal(await refused.exit, 1);
      assert.match(refused.output, /buyback authority, the creator, the treasury, or the upgrade authority/);
    }
    const missing = spawnNode(['scripts/keeper.mjs', '--once'], keeperEnv(market, {}));
    assert.equal(await missing.exit, 1);
    assert.match(missing.output, /KEEPER_KEYPAIR/);
    assert.equal(market.rpc.sent.length, 0);
  } finally { await market.rpc.stop(); }
});

test('lab keys never serve a real network: a key under the lab keys folder, or a copy of one, is refused off localnet', () => {
  const localDir = fs.mkdtempSync(path.join(scratch, 'lab-'));
  const labKey = Keypair.generate();
  const inside = path.join(localDir, 'keys', 'keeper.json');
  fs.mkdirSync(path.dirname(inside), { recursive: true });
  fs.writeFileSync(inside, JSON.stringify([...labKey.secretKey]), { mode: 0o600 });
  fs.writeFileSync(path.join(localDir, 'keys', 'notes.json'), '{"not":"a key"}');
  const address = labKey.publicKey.toBase58();
  // On localnet a lab key is the normal keeper key.
  assert.equal(labKeyConflict({ file: inside, address, network: 'localnet', localDir }), null);
  for (const network of ['devnet', 'mainnet-beta']) {
    assert.match(labKeyConflict({ file: inside, address, network, localDir }), /inside the lab keys folder/);
    // A copy outside the folder is caught by its address.
    const copy = writeKeeperKey(labKey, 'copied-lab-key.json');
    assert.match(labKeyConflict({ file: copy, address, network, localDir }), /same key as the lab key keeper\.json/);
    // A fresh key outside the folder is fine, and so is a local directory with no keys at all.
    const fresh = Keypair.generate();
    assert.equal(labKeyConflict({ file: writeKeeperKey(fresh, 'fresh.json'), address: fresh.publicKey.toBase58(), network, localDir }), null);
    assert.equal(labKeyConflict({ file: writeKeeperKey(fresh, 'fresh.json'), address: fresh.publicKey.toBase58(), network, localDir: path.join(scratch, 'no-such-dir') }), null);
  }
  // A symlink into the folder does not hide the key.
  const link = path.join(scratch, 'link.json');
  fs.symlinkSync(inside, link);
  assert.match(labKeyConflict({ file: link, address, network: 'mainnet-beta', localDir }), /inside the lab keys folder/);
});
