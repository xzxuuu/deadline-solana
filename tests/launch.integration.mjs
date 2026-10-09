// Full launch rehearsal against its own throwaway local validator. It runs the real launch scripts end to end:
// preflight, deploy, create-market, verify-market, rehearsal trades, the operator buyback, the upgrade-authority hand-over,
// and finalize. It also checks every guard. It prints one PASS line per check and exits 1 on the first failure.
//
//   node tests/launch.integration.mjs
//
// It needs solana-test-validator, the solana CLI, and a program binary. Set LAUNCH_TEST_SO to use a built binary, or let it
// build one with cargo-build-sbf (platform tools v1.57, offline, --locked) into the scratch directory.
//
// Isolation: its own validator on RPC port 28899 (websocket 28900, faucet 28901, dynamic ports 28910-28930), a scratch
// ledger and key directory, and a scratch lab directory (DEADLINE_LOCAL_DIR) so the real .local is never read or written.
// It refuses to run if something already answers on its RPC port. It never contacts a public cluster. Override the scratch
// directory with LAUNCH_TEST_DIR and the base port with LAUNCH_TEST_RPC_PORT (the faucet is base+2, dynamic ports base+11..base+31).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Connection, Keypair, SYSVAR_CLOCK_PUBKEY, SystemProgram, Transaction } from '@solana/web3.js';
import { getAccount, getMint } from '@solana/spl-token';
import { ataAddress, buybackInstruction, burnQuote, decodeState, deriveAddresses, initializeInstruction, winnerAccountFor } from '../chain/instructions.mjs';
import { CONFIRM_PHRASE, gate, resolveNetwork } from '../scripts/launch/lib.mjs';
import { mintSetupInstructions } from '../scripts/launch/onchain.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.LAUNCH_TEST_RPC_PORT ?? 28899);
const RPC = `http://127.0.0.1:${PORT}`;
const fresh = !process.env.LAUNCH_TEST_DIR;
const SCRATCH = process.env.LAUNCH_TEST_DIR ? path.resolve(process.env.LAUNCH_TEST_DIR) : fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-launch-'));
const DIRS = { keys: path.join(SCRATCH, 'keys'), lab: path.join(SCRATCH, 'lab'), out: path.join(SCRATCH, 'out'), build: path.join(SCRATCH, 'build'), ledger: path.join(SCRATCH, 'ledger') };
const SCRIPTS = path.join(ROOT, 'scripts', 'launch');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let passed = 0;
let validator = null;

function pass(label) { passed += 1; console.log(`PASS ${label}`); }
async function check(label, fn) {
  try { await fn(); pass(label); }
  catch (error) { console.error(`FAIL ${label}`); throw error; }
}
const childEnv = extra => {
  const env = { ...process.env, DEADLINE_LOCAL_DIR: DIRS.lab, ...extra };
  for (const name of ['DEADLINE_CONFIRM_MAINNET', 'SOLANA_RPC_URL', 'PRIORITY_FEE_MICROLAMPORTS', 'COMPUTE_UNIT_LIMIT', 'LAUNCH_DEBUG']) if (extra?.[name] === undefined) delete env[name];
  return env;
};
// Runs a launch script and returns its exit status and combined output.
function cli(script, args, extraEnv) {
  const file = script.startsWith('buyback') ? path.join(ROOT, 'scripts', script) : path.join(SCRIPTS, script);
  const result = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', env: childEnv(extraEnv), timeout: 240000 });
  return { status: result.status, out: `${result.stdout}${result.stderr}`, stdout: result.stdout, stderr: result.stderr };
}
const ok = (result, text) => { assert.equal(result.status, 0, `expected exit 0, got ${result.status}:\n${result.out}`); if (text) assert.match(result.out, text); return result; };
const refused = (result, text, status = 2) => { assert.equal(result.status, status, `expected exit ${status}, got ${result.status}:\n${result.out}`); if (text) assert.match(result.out, text); return result; };

function keyFile(name) { return path.join(DIRS.keys, `${name}.json`); }
function loadKey(name) { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keyFile(name), 'utf8')))); }
function writeKey(file, keypair, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(Array.from(keypair.secretKey)), { mode });
  fs.chmodSync(file, mode);
}

async function rpcAnswers() {
  try {
    const response = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getVersion' }), signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch { return false; }
}
async function startValidator() {
  if (await rpcAnswers()) throw new Error(`Something already answers on ${RPC}. This test only uses a validator it starts itself, so it will not continue.`);
  fs.mkdirSync(SCRATCH, { recursive: true });
  const log = fs.openSync(path.join(SCRATCH, 'validator.log'), 'w');
  validator = spawn('solana-test-validator', ['--ledger', DIRS.ledger, '--reset', '--rpc-port', String(PORT), '--faucet-port', String(PORT + 2), '--bind-address', '127.0.0.1', '--dynamic-port-range', `${PORT + 11}-${PORT + 31}`, '--quiet'], { stdio: ['ignore', log, log] });
  validator.once('error', error => { console.error(`validator failed to start: ${error.message}`); });
  for (let i = 0; i < 90; i++) {
    if (validator.exitCode !== null) throw new Error(`The validator exited early. See ${path.join(SCRATCH, 'validator.log')}.`);
    if (await rpcAnswers()) return;
    await sleep(1000);
  }
  throw new Error('The validator did not become ready in 90 seconds.');
}
function stopValidator() {
  if (!validator || validator.exitCode !== null) return;
  validator.kill('SIGTERM');
  const deadline = Date.now() + 8000;
  while (validator.exitCode === null && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  if (validator.exitCode === null) validator.kill('SIGKILL');
}
process.on('exit', stopValidator);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopValidator(); process.exit(130); });

function buildBinary() {
  if (process.env.LAUNCH_TEST_SO) return path.resolve(process.env.LAUNCH_TEST_SO);
  const target = path.join(DIRS.build, 'onebuy_local.so');
  const source = path.join(ROOT, 'contracts', 'onebuy', 'src', 'lib.rs');
  if (fs.existsSync(target) && fs.statSync(target).mtimeMs > fs.statSync(source).mtimeMs) return target;
  fs.mkdirSync(DIRS.build, { recursive: true });
  const result = spawnSync('cargo-build-sbf', ['--tools-version', 'v1.57', '--manifest-path', path.join(ROOT, 'contracts', 'onebuy', 'Cargo.toml'), '--sbf-out-dir', DIRS.build, '--', '--locked'], {
    encoding: 'utf8', env: { ...process.env, CARGO_NET_OFFLINE: 'true', CARGO_TARGET_DIR: path.join(SCRATCH, 'sbf-target') }, timeout: 900000,
  });
  if (result.status !== 0) throw new Error(`cargo-build-sbf failed:\n${(result.stdout + result.stderr).slice(-2000)}`);
  return target;
}

const connection = new Connection(RPC, 'confirmed');
async function airdrop(key, sol) {
  // A fresh validator refuses airdrops for a few seconds while its fee rate settles.
  for (let attempt = 1; ; attempt++) {
    try {
      const signature = await connection.requestAirdrop(key.publicKey, sol * 1e9);
      const latest = await connection.getLatestBlockhash();
      await connection.confirmTransaction({ signature, ...latest }, 'confirmed');
      return;
    } catch (error) {
      if (attempt >= 15) throw error;
      await sleep(1000);
    }
  }
}
async function clockMs() {
  const info = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, 'confirmed');
  return Number(info.data.readBigInt64LE(32)) * 1000;
}
async function readState(programId) {
  const info = await connection.getAccountInfo(deriveAddresses(programId).state, 'confirmed');
  return info && info.owner.equals(programId) ? decodeState(info.data) : null;
}
// What a dry run must not change: balances and the number of signatures that touched the accounts.
async function snapshot(keys, extra = []) {
  const out = {};
  for (const [name, key] of Object.entries(keys)) {
    out[`${name}.lamports`] = await connection.getBalance(key, 'confirmed');
    out[`${name}.signatures`] = (await connection.getSignaturesForAddress(key, { limit: 1000 })).length;
  }
  for (const key of extra) out[`exists.${key.toBase58()}`] = (await connection.getAccountInfo(key, 'confirmed')) !== null;
  return out;
}
// Rounds are 30-second windows of the validator clock. The on-chain round start only moves when something trades or settles,
// so the window is computed from the clock itself.
const WINDOW_MS = 30000;
async function untilRoundHas(ms) {
  for (let i = 0; i < 200; i++) {
    const now = await clockMs();
    const left = WINDOW_MS - (now % WINDOW_MS);
    if (left >= ms) return;
    await sleep(Math.min(1000, left + 250));
  }
  throw new Error('The validator clock did not reach a fresh round.');
}
async function untilRoundEnds() {
  const end = Math.floor(await clockMs() / WINDOW_MS) * WINDOW_MS + WINDOW_MS;
  for (let i = 0; i < 200; i++) {
    if (await clockMs() >= end + 500) return;
    await sleep(500);
  }
  throw new Error('The round did not end.');
}

// A stand-in for the Solana CLI. It writes and reads its settings file the way the real CLI does. A deploy fails after printing
// the RPC URL in two pieces and a seed phrase, as a failing CLI can. FAKE_SOLANA_REPORTS makes `config get` report another RPC.
function writeFakeSolana() {
  const fake = path.join(SCRATCH, 'fake-solana.mjs');
  const fakeLines = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    'const args = process.argv.slice(2);',
    "if (args[0] === '--version') { console.log('solana-cli fake 1.0'); process.exit(0); }",
    "const at = args.indexOf('--config');",
    'const configFile = args[at + 1];',
    'const rest = args.filter((_, i) => i !== at && i !== at + 1);',
    "const readUrl = () => JSON.parse(fs.readFileSync(configFile, 'utf8').split('\\n').find(line => line.startsWith('json_rpc_url:')).slice('json_rpc_url:'.length).trim());",
    "if (rest[0] === 'config' && rest[1] === 'set') {",
    "  fs.writeFileSync(configFile, 'json_rpc_url: ' + JSON.stringify(rest[rest.indexOf('--url') + 1]) + '\\n');",
    '  process.exit(0);',
    '}',
    "if (rest[0] === 'config' && rest[1] === 'get') {",
    "  console.log('Config File: ' + configFile + '\\nRPC URL: ' + (process.env.FAKE_SOLANA_REPORTS || readUrl()));",
    '  process.exit(0);',
    '}',
    'const url = readUrl();',
    "process.stdout.write('using ' + url + '\\n');",
    "process.stderr.write('error sending request for url (' + url.slice(0, 40));",
    "setTimeout(() => { process.stderr.write(url.slice(40) + ')\\n'); process.stderr.write('legal winner thank year wave sausage worth useful legal winner thank yellow\\n'); process.exit(1); }, 60);",
  ];
  fs.writeFileSync(fake, fakeLines.join('\n') + '\n', { mode: 0o755 });
  return fake;
}

async function main() {
  console.log(`launch rehearsal: scratch ${SCRATCH}, validator ${RPC}`);
  for (const name of ['solana', 'solana-test-validator']) {
    assert.equal(spawnSync(name, ['--version'], { encoding: 'utf8' }).status, 0, `${name} is not on PATH`);
  }

  // -- Binary, validator, keys
  let so;
  await check('the program binary is built or supplied', async () => {
    so = buildBinary();
    const bytes = fs.readFileSync(so);
    assert.ok(bytes.length > 1024 && bytes[0] === 0x7f);
    console.log(`     ${so} ${bytes.length} bytes sha256 ${crypto.createHash('sha256').update(bytes).digest('hex')}`);
  });
  await startValidator();
  pass('an isolated validator started on its own ports (RPC 28899, scratch ledger)');

  for (const dir of [DIRS.keys, DIRS.lab, DIRS.out]) fs.rmSync(dir, { recursive: true, force: true });
  await check('rehearsal-keys writes nine keypairs with mode 0600 and refuses devnet', async () => {
    ok(cli('rehearsal-keys.mjs', ['--network', 'localnet', '--dir', DIRS.keys]), /deployer/);
    for (const name of ['deployer', 'program', 'creator', 'treasury', 'buyback', 'keeper', 'mint', 'trader-a', 'trader-b']) assert.equal(fs.statSync(keyFile(name)).mode & 0o777, 0o600, `${name} mode`);
    refused(cli('rehearsal-keys.mjs', ['--network', 'devnet', '--dir', path.join(SCRATCH, 'devnet-keys')]), /localnet only/);
    assert.ok(!fs.existsSync(path.join(SCRATCH, 'devnet-keys')));
    refused(cli('rehearsal-keys.mjs', ['--network', 'localnet', '--dir', DIRS.keys]), /already exists/);
  });
  // A lab directory with a lab trader key and a lab program keypair, to prove they are refused.
  const labTrader = Keypair.generate(), labProgram = Keypair.generate();
  writeKey(path.join(DIRS.lab, 'keys', 'trader-a.json'), labTrader);
  writeKey(path.join(DIRS.lab, 'program', 'onebuy_local-keypair.json'), labProgram);
  const k = Object.fromEntries(['deployer', 'program', 'creator', 'treasury', 'buyback', 'keeper', 'mint', 'trader-a', 'trader-b'].map(name => [name, loadKey(name)]));
  const programId = k.program.publicKey;
  const addresses = deriveAddresses(programId);
  const multisig = Keypair.generate();
  writeKey(keyFile('multisig'), multisig);
  for (const [name, sol] of [['deployer', 100], ['buyback', 5], ['keeper', 1], ['trader-a', 5], ['trader-b', 5]]) await airdrop(k[name], sol);
  await airdrop(multisig, 5);
  pass('the throwaway keys are funded on the local validator');

  const net = ['--network', 'localnet', '--rpc', RPC];
  const preflightArgs = ['--deployer', keyFile('deployer'), '--program-keypair', keyFile('program'), '--creator', k.creator.publicKey.toBase58(), '--treasury', k.treasury.publicKey.toBase58(), '--buyback-keypair', keyFile('buyback'), '--keeper', k.keeper.publicKey.toBase58(), '--so', so];
  const deployArgs = ['--deployer', keyFile('deployer'), '--program-keypair', keyFile('program'), '--so', so];
  const marketKeyArgs = ['--program-id', programId.toBase58(), '--deployer', keyFile('deployer'), '--creator', k.creator.publicKey.toBase58(), '--treasury', k.treasury.publicKey.toBase58(), '--buyback-keypair', keyFile('buyback'), '--mint-keypair', keyFile('mint'), '--out-dir', DIRS.out];
  const watched = { deployer: k.deployer.publicKey, buyback: k.buyback.publicKey, 'trader-a': k['trader-a'].publicKey, 'trader-b': k['trader-b'].publicKey };
  const watchedAccounts = [programId, addresses.state, k.mint.publicKey, ataAddress(addresses.state, k.mint.publicKey)];

  // -- Preflight
  await check('preflight passes for five fresh distinct keys and prints a JSON report', async () => {
    const result = ok(cli('preflight.mjs', [...net, ...preflightArgs]), /PREFLIGHT PASS/);
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('\n{\n'), result.stdout.lastIndexOf('}') + 1));
    assert.equal(report.verdict, 'PASS');
    assert.equal(report.binary.sha256, crypto.createHash('sha256').update(fs.readFileSync(so)).digest('hex'));
    assert.ok(BigInt(report.estimate.lamports.requiredBalance) > 1_000_000_000n);
    assert.equal(report.addresses.programId, programId.toBase58());
    const reportFile = path.join(SCRATCH, 'preflight-report.json');
    const machine = ok(cli('preflight.mjs', [...net, ...preflightArgs, '--json', '--report', reportFile]), /PREFLIGHT PASS/);
    const full = JSON.parse(machine.stdout.slice(0, machine.stdout.lastIndexOf('}') + 1));
    assert.ok(full.checks.length >= 15 && full.checks.every(item => item.status !== 'FAIL' && item.detail));
    assert.equal(JSON.parse(fs.readFileSync(reportFile, 'utf8')).verdict, 'PASS');
  });
  await check('preflight FAILS and exits non-zero for a lab key, a loose file mode, duplicate roles, and an unfunded deployer', async () => {
    const labCopy = keyFile('lab-copy');
    writeKey(labCopy, labTrader);
    refused(cli('preflight.mjs', [...net, ...preflightArgs.map(v => v === keyFile('deployer') ? labCopy : v)]), /lab key|PREFLIGHT FAIL/, 1);
    assert.match(cli('preflight.mjs', [...net, ...preflightArgs.map(v => v === keyFile('deployer') ? labCopy : v)]).out, /is a lab key/);
    const labProgramCopy = keyFile('lab-program-copy');
    writeKey(labProgramCopy, labProgram);
    assert.match(refused(cli('preflight.mjs', [...net, ...preflightArgs.map(v => v === keyFile('program') ? labProgramCopy : v)]), /PREFLIGHT FAIL/, 1).out, /is a lab key/);
    const loose = keyFile('loose');
    writeKey(loose, k.deployer, 0o644);
    assert.match(refused(cli('preflight.mjs', [...net, ...preflightArgs.map(v => v === keyFile('deployer') ? loose : v)]), /PREFLIGHT FAIL/, 1).out, /0600 or stricter/);
    assert.match(refused(cli('preflight.mjs', [...net, ...preflightArgs.map(v => v === k.treasury.publicKey.toBase58() ? k.creator.publicKey.toBase58() : v)]), /PREFLIGHT FAIL/, 1).out, /FAIL {2}five-distinct-keys/);
    const poor = Keypair.generate();
    writeKey(keyFile('poor'), poor);
    assert.match(refused(cli('preflight.mjs', [...net, ...preflightArgs.map(v => v === keyFile('deployer') ? keyFile('poor') : v)]), /PREFLIGHT FAIL/, 1).out, /FAIL {2}deployer-balance/);
  });

  // -- Guards: mainnet needs all three together, and nothing is sent without them
  let before = await snapshot(watched, watchedAccounts);
  await check('mainnet-beta with --execute and no confirmation variable is refused by every sending script, before any network call', async () => {
    const wrong = [undefined, 'yes', CONFIRM_PHRASE.toLowerCase(), `${CONFIRM_PHRASE} `];
    for (const value of wrong) {
      const env = value === undefined ? {} : { DEADLINE_CONFIRM_MAINNET: value };
      const mainnet = ['--network', 'mainnet-beta', '--rpc', RPC, '--execute'];
      for (const [script, args] of [
        ['deploy.mjs', deployArgs],
        ['create-market.mjs', marketKeyArgs],
        ['set-upgrade-authority.mjs', ['--program-id', programId.toBase58(), '--authority-keypair', keyFile('deployer'), '--final', '--confirm-program-id', programId.toBase58()]],
        ['buyback.mjs', ['--program-id', programId.toBase58(), '--authority-keypair', keyFile('buyback'), '--amount', '0.00005']],
      ]) {
        const result = refused(cli(script, [...mainnet, ...args], env), /DEADLINE_CONFIRM_MAINNET/);
        assert.doesNotMatch(result.out, /genesis|EXECUTE \(sends/i, `${script} must refuse before connecting`);
      }
    }
  });
  await check('with the exact phrase the gate opens, but a non-https RPC is still refused; devnet needs no phrase', () => {
    gate({ network: 'mainnet-beta', execute: true }, { DEADLINE_CONFIRM_MAINNET: CONFIRM_PHRASE });
    assert.throws(() => gate({ network: 'mainnet-beta', execute: true }, {}), /DEADLINE_CONFIRM_MAINNET/);
    gate({ network: 'mainnet-beta', execute: false }, {});
    gate({ network: 'devnet', execute: true }, {});
    assert.throws(() => resolveNetwork({ network: 'mainnet-beta', rpc: 'http://127.0.0.1:1' }, {}), /https/);
    assert.throws(() => resolveNetwork({ network: 'devnet' }, {}), /--rpc/);
    assert.throws(() => resolveNetwork({ network: 'localnet', rpc: 'https://api.example.com' }, {}), /localhost/);
    assert.throws(() => gate({ execute: true }, {}), /--network is required/);
    const confirmed = cli('deploy.mjs', ['--network', 'mainnet-beta', '--rpc', RPC, '--execute', ...deployArgs], { DEADLINE_CONFIRM_MAINNET: CONFIRM_PHRASE });
    refused(confirmed, /https/);
  });
  await check('a lab key is refused by deploy, create-market, set-upgrade-authority, and buyback', async () => {
    const labCopy = keyFile('lab-copy');
    refused(cli('deploy.mjs', [...net, '--deployer', labCopy, '--program-keypair', keyFile('program'), '--so', so, '--execute']), /lab key/);
    refused(cli('create-market.mjs', [...net, ...marketKeyArgs.map(v => v === keyFile('deployer') ? labCopy : v), '--execute']), /lab key/);
    refused(cli('set-upgrade-authority.mjs', [...net, '--program-id', programId.toBase58(), '--authority-keypair', labCopy, '--final', '--confirm-program-id', programId.toBase58(), '--execute']), /lab key/);
    refused(cli('buyback.mjs', [...net, '--program-id', programId.toBase58(), '--authority-keypair', labCopy, '--amount', '0.00005', '--execute']), /lab key/);
    refused(cli('create-market.mjs', [...net, ...marketKeyArgs.map(v => v === k.creator.publicKey.toBase58() ? labTrader.publicKey.toBase58() : v), '--execute']), /lab key/);
  });
  await check('a keypair file looser than 0600 is refused', () => {
    refused(cli('deploy.mjs', [...net, '--deployer', keyFile('loose'), '--program-keypair', keyFile('program'), '--so', so, '--execute']), /0600 or stricter/);
  });
  await check('nothing was sent by any refusal above', async () => {
    assert.deepEqual(await snapshot(watched, watchedAccounts), before);
  });

  // -- Dry runs send nothing
  await check('deploy without --execute prints the command and sends nothing', async () => {
    const result = ok(cli('deploy.mjs', [...net, ...deployArgs]), /DRY RUN complete/);
    assert.match(result.out, /\$ solana --config <RPC settings file> program deploy/);
    assert.doesNotMatch(result.out, /--url/);
    assert.match(result.out, /--max-sign-attempts/);
    assert.match(result.out, /--upgrade-authority/);
    assert.deepEqual(await snapshot(watched, watchedAccounts), before);
  });
  await check('create-market without --execute (before deploy) prints the plan and sends nothing', async () => {
    const result = ok(cli('create-market.mjs', [...net, ...marketKeyArgs]), /DRY RUN complete/);
    assert.match(result.out, /No upgradeable program is deployed/);
    assert.deepEqual(await snapshot(watched, watchedAccounts), before);
    assert.ok(!fs.existsSync(path.join(DIRS.out, 'market.json')));
  });

  // -- Deploy
  await check('deploy --execute deploys, and the program is executable with the deployer as upgrade authority', async () => {
    ok(cli('deploy.mjs', [...net, ...deployArgs, '--execute']), /DEPLOY PASS/);
    const info = await connection.getAccountInfo(programId, 'confirmed');
    assert.ok(info.executable);
    const data = await connection.getAccountInfo(addresses.programData, 'confirmed');
    assert.equal(data.data[12], 1);
    assert.deepEqual([...data.data.subarray(13, 45)], [...k.deployer.publicKey.toBytes()]);
    const local = fs.readFileSync(so);
    assert.equal(crypto.createHash('sha256').update(data.data.subarray(45, 45 + local.length)).digest('hex'), crypto.createHash('sha256').update(local).digest('hex'));
  });
  await check('deploy again is idempotent: it reports the program is already deployed and sends nothing', async () => {
    const mark = await snapshot(watched, watchedAccounts);
    ok(cli('deploy.mjs', [...net, ...deployArgs, '--execute']), /Nothing to do/);
    assert.deepEqual(await snapshot(watched, watchedAccounts), mark);
  });
  await check('preflight still passes after the deploy (a resumed launch)', () => {
    ok(cli('preflight.mjs', [...net, ...preflightArgs]), /already deployed with the deployer as upgrade authority/);
  });
  await check('set-upgrade-authority --final is refused before initialize has succeeded, and the authority is unchanged', async () => {
    const result = refused(cli('set-upgrade-authority.mjs', [...net, '--program-id', programId.toBase58(), '--authority-keypair', keyFile('deployer'), '--final', '--confirm-program-id', programId.toBase58(), '--so', so, '--execute']), /initialize has not succeeded/);
    assert.doesNotMatch(result.out, /solana program set-upgrade-authority/);
    const data = await connection.getAccountInfo(addresses.programData, 'confirmed');
    assert.equal(data.data[12], 1);
  });

  // -- Create the market
  before = await snapshot(watched, watchedAccounts);
  await check('create-market without --execute (after deploy) prints the plan and sends nothing', async () => {
    const result = ok(cli('create-market.mjs', [...net, ...marketKeyArgs]), /DRY RUN complete/);
    assert.match(result.out, /One transaction signed by the deployer and the mint key/);
    assert.deepEqual(await snapshot(watched, watchedAccounts), before);
    assert.ok(!fs.existsSync(path.join(DIRS.out, 'market.json')));
  });
  let marketFile;
  await check('create-market --execute creates the mint, fills the pool, revokes the mint authority, initializes, and writes addresses only', async () => {
    ok(cli('create-market.mjs', [...net, ...marketKeyArgs, '--execute']), /CREATE MARKET PASS/);
    marketFile = path.join(DIRS.out, 'market.json');
    const text = fs.readFileSync(marketFile, 'utf8');
    const market = JSON.parse(text);
    assert.equal(market.programId, programId.toBase58());
    assert.equal(market.mint, k.mint.publicKey.toBase58());
    assert.equal(market.buybackAuthority, k.buyback.publicKey.toBase58());
    assert.doesNotMatch(text, /\[/, 'market.json must hold no arrays, so no secret key bytes');
    for (const name of Object.keys(k)) assert.ok(!text.includes(Buffer.from(k[name].secretKey).toString('base64')));
    // Independent check of the chain, using the SPL library rather than this tooling.
    const mint = await getMint(connection, k.mint.publicKey, 'confirmed');
    assert.equal(mint.decimals, 6);
    assert.equal(mint.mintAuthority, null);
    assert.equal(mint.freezeAuthority, null);
    assert.equal(mint.supply, 1_000_000_000_000_000n);
    const pool = await getAccount(connection, ataAddress(addresses.state, k.mint.publicKey), 'confirmed');
    assert.equal(pool.amount, 1_000_000_000_000_000n);
    assert.ok(pool.owner.equals(addresses.state));
    const state = await readState(programId);
    assert.equal(state.creator, k.creator.publicKey.toBase58());
    assert.equal(state.treasury, k.treasury.publicKey.toBase58());
    assert.equal(state.buybackAuthority, k.buyback.publicKey.toBase58());
    assert.equal(state.mint, k.mint.publicKey.toBase58());
  });
  await check('create-market again is idempotent (nothing sent), and a different mint is refused', async () => {
    const mark = await snapshot(watched, watchedAccounts);
    const signatures = (await connection.getSignaturesForAddress(addresses.state, { limit: 1000 })).length;
    ok(cli('create-market.mjs', [...net, ...marketKeyArgs, '--execute']), /already initialized and matches/);
    assert.deepEqual(await snapshot(watched, watchedAccounts), mark);
    assert.equal((await connection.getSignaturesForAddress(addresses.state, { limit: 1000 })).length, signatures);
    const other = Keypair.generate();
    writeKey(keyFile('other-mint'), other);
    refused(cli('create-market.mjs', [...net, ...marketKeyArgs.map(v => v === keyFile('mint') ? keyFile('other-mint') : v), '--execute']), /does not match your arguments/);
  });

  // -- Verify
  await check('verify-market prints PASS for every invariant and exits 0', () => {
    const result = ok(cli('verify-market.mjs', [...net, '--program-id', programId.toBase58(), '--so', so, '--market', marketFile, '--deployer', k.deployer.publicKey.toBase58()]), /VERIFY PASS/);
    assert.doesNotMatch(result.out, /^FAIL/m);
    for (const id of ['cluster', 'program-executable', 'program-data-account', 'upgrade-authority', 'state-layout', 'roles-distinct', 'roles-match-expected', 'mint-config', 'supply', 'pool-account', 'pool-holds-supply', 'pool-covers-curve', 'vault-solvent', 'binary-hash']) {
      assert.match(result.out, new RegExp(`^PASS {2}${id}:`, 'm'), `missing PASS line for ${id}`);
    }
  });
  await check('verify-market FAILS and exits 1 for a different binary, a wrong deployer, and --require-final while the authority is live', () => {
    const tampered = path.join(SCRATCH, 'tampered.so');
    const bytes = Buffer.from(fs.readFileSync(so));
    bytes[5000] ^= 1;
    fs.writeFileSync(tampered, bytes);
    assert.match(refused(cli('verify-market.mjs', [...net, '--program-id', programId.toBase58(), '--so', tampered]), /VERIFY FAIL/, 1).out, /FAIL {2}binary-hash/);
    assert.match(refused(cli('verify-market.mjs', [...net, '--program-id', programId.toBase58(), '--deployer', k.creator.publicKey.toBase58()]), /VERIFY FAIL/, 1).out, /FAIL {2}upgrade-authority/);
    assert.match(refused(cli('verify-market.mjs', [...net, '--program-id', programId.toBase58(), '--require-final']), /VERIFY FAIL/, 1).out, /FAIL {2}upgrade-authority/);
    assert.match(refused(cli('verify-market.mjs', [...net, '--program-id', programId.toBase58(), '--creator', k.treasury.publicKey.toBase58()]), /VERIFY FAIL/, 1).out, /FAIL {2}roles-match-expected/);
  });

  // -- Rehearsal trades, then the operator buyback
  await untilRoundHas(14000);
  const tradeArgs = who => [...net, '--program-id', programId.toBase58(), '--wallet-keypair', keyFile(who), '--side', 'buy'];
  await check('rehearsal-trade dry run sends nothing; two real buys make trader-b the leader', async () => {
    const mark = await snapshot(watched, watchedAccounts);
    ok(cli('rehearsal-trade.mjs', [...tradeArgs('trader-a'), '--amount', '0.06']), /DRY RUN complete/);
    assert.deepEqual(await snapshot(watched, watchedAccounts), mark);
    ok(cli('rehearsal-trade.mjs', [...tradeArgs('trader-a'), '--amount', '0.06', '--execute']), /buy confirmed/);
    ok(cli('rehearsal-trade.mjs', [...tradeArgs('trader-b'), '--amount', '0.07', '--execute']), /buy confirmed/);
    const state = await readState(programId);
    assert.equal(state.leader, k['trader-b'].publicKey.toBase58());
    assert.equal(state.pot, 390_000n, 'both buys must fall in one round; run the test again if a round boundary split them');
    refused(cli('rehearsal-trade.mjs', ['--network', 'mainnet-beta', '--rpc', RPC, '--program-id', programId.toBase58(), '--wallet-keypair', keyFile('trader-a'), '--side', 'buy', '--amount', '0.06']), /localnet and devnet/);
  });
  await check('verify-market still passes after trades and prints the circulating supply', () => {
    const result = ok(cli('verify-market.mjs', [...net, '--program-id', programId.toBase58(), '--so', so, '--deployer', k.deployer.publicKey.toBase58()]), /VERIFY PASS/);
    assert.match(result.out, /PASS {2}pool-holds-supply: trading has started; circulating supply/);
    assert.match(result.out, /PASS {2}pool-covers-curve: the pool holds exactly/);
  });
  await untilRoundEnds();
  const monitorArgs = ['--program-id', programId.toBase58(), '--keeper', k.keeper.publicKey.toBase58()];
  await check('monitor flags a round that nobody settled (the keeper is not running in this test)', async () => {
    await sleep(3200);
    const late = refused(cli('monitor.mjs', [...net, ...monitorArgs, '--expect-authority', k.deployer.publicKey.toBase58(), '--overdue-seconds', '2']), /MONITOR ALERT/, 1);
    assert.match(late.out, /FAIL {2}keeper-settling: the round has been expired and unsettled/);
    ok(cli('monitor.mjs', [...net, ...monitorArgs, '--expect-authority', k.deployer.publicKey.toBase58(), '--overdue-seconds', '600']), /MONITOR OK/);
  });
  const buybackArgs = ['--program-id', programId.toBase58(), '--authority-keypair', keyFile('buyback'), '--amount', '0.00005'];
  await check('buyback dry run prints the plan (amount, expected burn, min_burned floor, winner) and sends nothing', async () => {
    const mark = await snapshot(watched, watchedAccounts);
    const state = await readState(programId);
    const result = ok(cli('buyback.mjs', [...net, ...buybackArgs]), /DRY RUN complete/);
    assert.match(result.out, /expected burn/);
    assert.match(result.out, /min_burned floor/);
    assert.ok(result.out.includes(`winner account:     ${winnerAccountFor(state)}`));
    assert.match(result.out, new RegExp(`${burnQuote(state, 50_000n)}`));
    assert.deepEqual(await snapshot(watched, watchedAccounts), mark);
  });
  await check('buyback refuses a key that is not the on-chain buyback authority, and refuses too much', async () => {
    const wrongKeys = refused(cli('buyback.mjs', [...net, ...buybackArgs.map(v => v === keyFile('buyback') ? keyFile('trader-a') : v), '--execute']), /not the on-chain buyback authority/);
    assert.doesNotMatch(wrongKeys.out, /buyback confirmed/);
    refused(cli('buyback.mjs', [...net, ...buybackArgs.map(v => v === '0.00005' ? '5' : v), '--execute']), /more than the buyback reserve/);
    refused(cli('buyback.mjs', [...net, ...buybackArgs, '--max-slippage-bps', '20000']), /--max-slippage-bps/);
  });
  const traderBBefore = await connection.getBalance(k['trader-b'].publicKey, 'confirmed');
  const preBuyback = await readState(programId);
  await check('buyback --execute burns at least min_burned, settles the old round, and pays the winner 80% of the fees', async () => {
    ok(cli('buyback.mjs', [...net, ...buybackArgs, '--execute']), /BUYBACK PASS/);
    const state = await readState(programId);
    assert.equal(state.burned - preBuyback.burned, burnQuote(preBuyback, 50_000n));
    assert.equal(state.reserve, 78_000n - 50_000n);
    assert.equal(await connection.getBalance(k['trader-b'].publicKey, 'confirmed') - traderBBefore, 312_000, 'the winner receives 80% of 390000 lamports');
    const mint = await getMint(connection, k.mint.publicKey, 'confirmed');
    assert.equal(mint.supply, 1_000_000_000_000_000n - state.burned);
  });
  await check('monitor passes on a healthy market, and alarms on a wrong authority, a low balance, and a dead health URL', async () => {
    const base = [...net, ...monitorArgs];
    const good = ok(cli('monitor.mjs', [...base, '--expect-authority', k.deployer.publicKey.toBase58()]), /MONITOR OK/);
    for (const id of ['cluster', 'upgrade-authority', 'market', 'keeper-settling', 'vault-solvent', 'buyback-balance', 'keeper-balance']) assert.match(good.out, new RegExp(`^PASS {2}${id}:`, 'm'), id);
    assert.match(refused(cli('monitor.mjs', [...base, '--expect-authority', k.creator.publicKey.toBase58()]), /MONITOR ALERT/, 1).out, /FAIL {2}upgrade-authority/);
    assert.match(refused(cli('monitor.mjs', [...base, '--expect-authority', 'none']), /MONITOR ALERT/, 1).out, /FAIL {2}upgrade-authority/);
    assert.match(refused(cli('monitor.mjs', [...base, '--expect-authority', k.deployer.publicKey.toBase58(), '--min-keeper-sol', '50']), /MONITOR ALERT/, 1).out, /FAIL {2}keeper-balance/);
    assert.match(refused(cli('monitor.mjs', [...base, '--expect-authority', k.deployer.publicKey.toBase58(), '--health-url', 'http://127.0.0.1:1/api/health']), /MONITOR ALERT/, 1).out, /FAIL {2}server-health/);
  });
  await check('the program refuses a buyback whose burn is below min_burned (17-byte data, SLIPPAGE, no state change), refuses 9-byte data, and accepts exactly the quote', async () => {
    const state = await readState(programId);
    const expected = burnQuote(state, 20_000n);
    const build = (minBurned, amount = 20_000n) => buybackInstruction({ programId, authority: k.buyback.publicKey, mint: state.mint, pool: state.pool, winner: winnerAccountFor(state), amount, minBurned });
    const signed = async instruction => {
      const transaction = new Transaction({ feePayer: k.buyback.publicKey, ...(await connection.getLatestBlockhash()) }).add(instruction);
      transaction.sign(k.buyback);
      return transaction;
    };
    // 17 bytes: tag 4, amount, min_burned.
    const data = build(expected).data;
    assert.equal(data.length, 17);
    assert.equal(data[0], 4);
    assert.equal(new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1, true), 20_000n);
    assert.equal(new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(9, true), expected);
    // One base unit above the burn: the simulation says SLIPPAGE (custom error 6).
    assert.deepEqual((await connection.simulateTransaction(await signed(build(expected + 1n)))).value.err, { InstructionError: [0, { Custom: 6 }] });
    // The same transaction sent for real, with preflight skipped so it lands as a failure: SLIPPAGE, and the market state is byte for byte unchanged.
    const stateAddress = deriveAddresses(programId).state;
    const rawBefore = (await connection.getAccountInfo(stateAddress, 'confirmed')).data;
    const failing = await signed(build(expected + 1n));
    const failedSignature = await connection.sendRawTransaction(failing.serialize(), { skipPreflight: true });
    let landed = null;
    for (let i = 0; i < 60 && !landed; i++) { landed = (await connection.getSignatureStatuses([failedSignature])).value[0]; if (!landed) await sleep(500); }
    assert.deepEqual(landed.err, { InstructionError: [0, { Custom: 6 }] });
    assert.equal(Buffer.compare((await connection.getAccountInfo(stateAddress, 'confirmed')).data, rawBefore), 0, 'a refused buyback must not change the market state');
    // The old 9-byte form (tag 4 and an amount only) is rejected as invalid instruction data.
    const legacy = build(0n);
    legacy.data = legacy.data.subarray(0, 9);
    assert.deepEqual((await connection.simulateTransaction(await signed(legacy))).value.err, { InstructionError: [0, 'InvalidInstructionData'] });
    // min_burned equal to the burn succeeds, and burns exactly that much.
    const exact = await signed(build(expected));
    assert.equal((await connection.simulateTransaction(exact)).value.err, null);
    const exactSignature = await connection.sendRawTransaction(exact.serialize());
    await connection.confirmTransaction({ signature: exactSignature, ...(await connection.getLatestBlockhash()) }, 'confirmed');
    const after = await readState(programId);
    assert.equal(after.burned - state.burned, expected, 'burned exactly the quoted amount');
  });

  // -- Upgrade authority: guards, hand-over to a multisig stand-in, finalize
  const authorityArgs = who => [...net, '--program-id', programId.toBase58(), '--authority-keypair', keyFile(who), '--so', so, '--market', marketFile];
  const confirm = ['--confirm-program-id', programId.toBase58()];
  before = await snapshot({ ...watched, multisig: multisig.publicKey }, watchedAccounts);
  await check('set-upgrade-authority refuses without a typed program id, with a wrong one, and for a missing --skip flag', async () => {
    refused(cli('set-upgrade-authority.mjs', [...authorityArgs('deployer'), '--final']), /--confirm-program-id/);
    refused(cli('set-upgrade-authority.mjs', [...authorityArgs('deployer'), '--final', '--confirm-program-id', k.creator.publicKey.toBase58()]), /--confirm-program-id/);
    refused(cli('set-upgrade-authority.mjs', [...authorityArgs('deployer'), '--new-authority', multisig.publicKey.toBase58(), ...confirm]), /skip-new-authority-signer-check/);
    refused(cli('set-upgrade-authority.mjs', [...authorityArgs('deployer'), '--new-authority', k.creator.publicKey.toBase58(), '--skip-new-authority-signer-check', ...confirm, '--execute']), /must not be a game key/);
    refused(cli('set-upgrade-authority.mjs', [...authorityArgs('deployer'), '--new-authority', labTrader.publicKey.toBase58(), '--skip-new-authority-signer-check', ...confirm, '--execute']), /lab key/);
    refused(cli('set-upgrade-authority.mjs', [...authorityArgs('deployer'), '--final', '--new-authority', multisig.publicKey.toBase58(), ...confirm]), /either --final or --new-authority/);
    refused(cli('set-upgrade-authority.mjs', [...authorityArgs('trader-a'), '--final', ...confirm, '--execute']), /cannot change it/);
  });
  await check('set-upgrade-authority --final dry run verifies the market, prints the command, and changes nothing', async () => {
    const result = ok(cli('set-upgrade-authority.mjs', [...authorityArgs('deployer'), '--final', ...confirm]), /DRY RUN complete/);
    assert.match(result.out, /\$ solana --config <RPC settings file> program set-upgrade-authority .* --final/);
    assert.match(result.out, /PASS {2}binary-hash/);
    assert.deepEqual(await snapshot({ ...watched, multisig: multisig.publicKey }, watchedAccounts), before);
  });
  await check('--final is refused when verify-market fails (a different local binary), and the authority is unchanged', async () => {
    const result = refused(cli('set-upgrade-authority.mjs', [...net, '--program-id', programId.toBase58(), '--authority-keypair', keyFile('deployer'), '--so', path.join(SCRATCH, 'tampered.so'), '--market', marketFile, '--final', ...confirm, '--execute']), /verify-market did not pass/);
    assert.match(result.out, /FAIL {2}binary-hash/);
    assert.doesNotMatch(result.out, /\$ solana program set-upgrade-authority/);
    assert.equal((await connection.getAccountInfo(addresses.programData, 'confirmed')).data[12], 1);
  });
  await check('an executed hand-over or finalize without --so or --market is refused, and the authority is unchanged', async () => {
    refused(cli('set-upgrade-authority.mjs', [...net, '--program-id', programId.toBase58(), '--authority-keypair', keyFile('deployer'), '--final', ...confirm, '--execute']), /needs --so/);
    assert.equal((await connection.getAccountInfo(addresses.programData, 'confirmed')).data[12], 1);
  });
  await check('set-upgrade-authority --new-authority hands the authority to the multisig stand-in and verifies it', async () => {
    ok(cli('set-upgrade-authority.mjs', [...authorityArgs('deployer'), '--new-authority', multisig.publicKey.toBase58(), '--skip-new-authority-signer-check', ...confirm, '--execute']), /HAND OVER PASS/);
    const data = await connection.getAccountInfo(addresses.programData, 'confirmed');
    assert.deepEqual([...data.data.subarray(13, 45)], [...multisig.publicKey.toBytes()]);
    ok(cli('verify-market.mjs', [...net, '--program-id', programId.toBase58(), '--so', so, '--multisig', multisig.publicKey.toBase58()]), /the multisig address you named/);
    assert.match(refused(cli('verify-market.mjs', [...net, '--program-id', programId.toBase58(), '--deployer', k.deployer.publicKey.toBase58()]), /VERIFY FAIL/, 1).out, /NOT the deployer or multisig/);
  });
  const secondInitialize = async payerKey => {
    const state = await readState(programId);
    const transaction = new Transaction({ feePayer: payerKey.publicKey, ...(await connection.getLatestBlockhash()) }).add(
      initializeInstruction({ programId, payer: payerKey.publicKey, mint: state.mint, pool: state.pool, creator: k.creator.publicKey, treasury: k.treasury.publicKey, buybackAuthority: k.buyback.publicKey }));
    transaction.sign(payerKey, k.buyback);
    return (await connection.simulateTransaction(transaction)).value.err;
  };
  await check('after the hand-over the deployer can no longer finalize, and a second initialize by the deployer cannot succeed', async () => {
    refused(cli('set-upgrade-authority.mjs', [...authorityArgs('deployer'), '--final', ...confirm, '--execute']), /cannot change it/);
    const error = await secondInitialize(k.deployer);
    assert.deepEqual(error, { InstructionError: [0, { Custom: 7 }] }, 'UNAUTHORIZED: the deployer is no longer the upgrade authority');
  });
  await check('the new authority finalizes the program (verify passes first), and verify-market --require-final passes', async () => {
    ok(cli('set-upgrade-authority.mjs', [...authorityArgs('multisig'), '--final', ...confirm, '--execute']), /FINALIZE PASS/);
    const data = await connection.getAccountInfo(addresses.programData, 'confirmed');
    assert.equal(data.data[12], 0, 'ProgramData records no upgrade authority');
    ok(cli('verify-market.mjs', [...net, '--program-id', programId.toBase58(), '--so', so, '--require-final', '--market', marketFile]), /VERIFY PASS/);
  });
  await check('monitor expects the authority to be none after finalize', () => {
    ok(cli('monitor.mjs', [...net, ...monitorArgs, '--expect-authority', 'none', '--overdue-seconds', '3600']), /MONITOR OK/);
    refused(cli('monitor.mjs', [...net, ...monitorArgs, '--expect-authority', multisig.publicKey.toBase58(), '--overdue-seconds', '3600']), /MONITOR ALERT/, 1);
  });
  await check('after finalize no initialize can succeed (by the old deployer, the old multisig, or anyone) and create-market refuses a new mint', async () => {
    for (const payer of [k.deployer, multisig]) {
      const error = await secondInitialize(payer);
      assert.ok(error && error.InstructionError, `initialize by ${payer.publicKey.toBase58()} must fail`);
    }
    const other = Keypair.generate();
    writeKey(keyFile('other-mint-2'), other);
    refused(cli('create-market.mjs', [...net, ...marketKeyArgs.map(v => v === keyFile('mint') ? keyFile('other-mint-2') : v), '--execute']), /does not match your arguments/);
    const state = await readState(programId);
    assert.equal(state.mint, k.mint.publicKey.toBase58(), 'the market is unchanged');
  });
  await check('the finalized market still trades: a buy after finalize succeeds', async () => {
    await untilRoundHas(8000);
    ok(cli('rehearsal-trade.mjs', [...tradeArgs('trader-a'), '--amount', '0.06', '--execute']), /buy confirmed/);
    assert.equal((await readState(programId)).leader, k['trader-a'].publicKey.toBase58());
  });

  // -- A second market on the same validator: a pre-funded state address, an unusable mint address, and a resume after a partial run
  const program2 = Keypair.generate(), mint2 = Keypair.generate(), mint3 = Keypair.generate();
  for (const [name, key] of [['program2', program2], ['mint2', mint2], ['mint3', mint3]]) writeKey(keyFile(name), key);
  const addresses2 = deriveAddresses(program2.publicKey);
  const market2 = mintFile => ['--program-id', program2.publicKey.toBase58(), '--deployer', keyFile('deployer'), '--creator', k.creator.publicKey.toBase58(), '--treasury', k.treasury.publicKey.toBase58(), '--buyback-keypair', keyFile('buyback'), '--mint-keypair', keyFile(mintFile), '--out-dir', path.join(DIRS.out, 'two')];
  const transfer = async (from, to, lamports) => {
    const transaction = new Transaction({ feePayer: from.publicKey, ...(await connection.getLatestBlockhash()) }).add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports }));
    transaction.sign(from);
    const signature = await connection.sendRawTransaction(transaction.serialize());
    await connection.confirmTransaction({ signature, ...(await connection.getLatestBlockhash()) }, 'confirmed');
  };
  await check('a second program deploys, and anyone can pre-fund its state address and its mint address', async () => {
    ok(cli('deploy.mjs', [...net, '--deployer', keyFile('deployer'), '--program-keypair', keyFile('program2'), '--so', so, '--execute']), /DEPLOY PASS/);
    await transfer(k['trader-b'], addresses2.state, 500_000_000);
    await transfer(k['trader-b'], mint2.publicKey, 10_000_000);
    assert.equal(await connection.getBalance(addresses2.state, 'confirmed'), 500_000_000);
  });
  await check('create-market refuses a mint address that already holds lamports, and sends nothing', async () => {
    const mark = await snapshot(watched);
    const result = refused(cli('create-market.mjs', [...net, ...market2('mint2'), '--execute']), /unexpected state/);
    assert.match(result.out, /different --mint-keypair/);
    assert.deepEqual(await snapshot(watched), mark);
  });
  await check('create-market resumes after a partial run: the mint setup already landed, so only initialize is sent', async () => {
    // The first run "crashed" after the mint transaction. Send exactly that transaction by hand.
    const state = addresses2.state;
    const mintRent = await connection.getMinimumBalanceForRentExemption(82);
    const transaction = new Transaction({ feePayer: k.deployer.publicKey, ...(await connection.getLatestBlockhash()) }).add(...mintSetupInstructions({ deployer: k.deployer.publicKey, mint: mint3.publicKey, state, mintRent }));
    transaction.sign(k.deployer, mint3);
    const signature = await connection.sendRawTransaction(transaction.serialize());
    await connection.confirmTransaction({ signature, ...(await connection.getLatestBlockhash()) }, 'confirmed');
    assert.equal(await readState(program2.publicKey), null, 'initialize has not run yet');
    const result = ok(cli('create-market.mjs', [...net, ...market2('mint3'), '--execute']), /CREATE MARKET PASS/);
    assert.match(result.out, /\(skipped\) the mint and the pool already exist/);
    assert.doesNotMatch(result.out, /mint setup confirmed/);
    assert.match(result.out, /initialize confirmed/);
    const initialized = await readState(program2.publicKey);
    assert.equal(initialized.mint, mint3.publicKey.toBase58());
  });
  await check('the pre-funded state address was brought to exactly rent, so the vault identity holds with zero surplus', async () => {
    const rent = await connection.getMinimumBalanceForRentExemption(352);
    assert.equal(await connection.getBalance(addresses2.state, 'confirmed'), rent);
    const result = ok(cli('verify-market.mjs', [...net, '--program-id', program2.publicKey.toBase58(), '--so', so, '--market', path.join(DIRS.out, 'two', 'market.json'), '--deployer', k.deployer.publicKey.toBase58()]), /VERIFY PASS/);
    assert.match(result.out, /PASS {2}vault-solvent:.*surplus 0 /);
    const state = await readState(program2.publicKey);
    assert.equal(state.mint, mint3.publicKey.toBase58());
    assert.equal(state.buybackAuthority, k.buyback.publicKey.toBase58());
  });

  // -- The cost estimate is enough: a deployer holding exactly what the preflight asks for deploys and creates a market
  await check('a deployer funded with exactly the preflight estimate deploys and creates a market, and keeps its margin', async () => {
    const deployer2 = Keypair.generate(), program3 = Keypair.generate(), mint4 = Keypair.generate();
    for (const [name, key] of [['deployer2', deployer2], ['program3', program3], ['mint4', mint4]]) writeKey(keyFile(name), key);
    const swap = args => args.map(v => v === keyFile('deployer') ? keyFile('deployer2') : v === keyFile('program') ? keyFile('program3') : v);
    const report = JSON.parse((() => { const out = cli('preflight.mjs', [...net, ...swap(preflightArgs), '--json']).stdout; return out.slice(0, out.lastIndexOf('}') + 1); })());
    const required = BigInt(report.estimate.lamports.requiredBalance), margin = BigInt(report.estimate.lamports.margin);
    assert.equal(report.verdict, 'FAIL', 'an unfunded deployer must fail the balance check');
    // airdrop() takes whole or fractional SOL, so send the estimate in lamports through a transfer instead.
    await transfer(k['trader-a'], deployer2.publicKey, Number(required));
    assert.equal(BigInt(await connection.getBalance(deployer2.publicKey, 'confirmed')), required);
    ok(cli('preflight.mjs', [...net, ...swap(preflightArgs)]), /PREFLIGHT PASS/);
    ok(cli('deploy.mjs', [...net, '--deployer', keyFile('deployer2'), '--program-keypair', keyFile('program3'), '--so', so, '--execute']), /DEPLOY PASS/);
    ok(cli('create-market.mjs', [...net, '--program-id', program3.publicKey.toBase58(), '--deployer', keyFile('deployer2'), '--creator', k.creator.publicKey.toBase58(), '--treasury', k.treasury.publicKey.toBase58(), '--buyback-keypair', keyFile('buyback'), '--mint-keypair', keyFile('mint4'), '--out-dir', path.join(DIRS.out, 'three'), '--execute']), /CREATE MARKET PASS/);
    const left = BigInt(await connection.getBalance(deployer2.publicKey, 'confirmed'));
    assert.ok(left > margin / 2n && left < margin * 2n, `the deployer should keep about its margin, kept ${left}`);
  });

  // -- The RPC URL usually holds the provider key. It must never reach the screen, even when the Solana CLI prints it.
  await check('the Solana CLI wrapper removes the RPC key and any seed phrase from what it prints, even when split across chunks, and a failed deploy keeps its buffer keypair private', async () => {
    const program5 = Keypair.generate();
    writeKey(keyFile('program5'), program5);
    const fake = writeFakeSolana();
    const secretRpc = `${RPC}/PROVIDERKEY123456?api-key=SECRETVALUE789`;
    const result = refused(cli('deploy.mjs', ['--network', 'localnet', '--rpc', secretRpc, '--deployer', keyFile('deployer'), '--program-keypair', keyFile('program5'), '--so', so, '--solana-bin', fake, '--execute']), /Solana CLI exited with code 1/, 1);
    assert.doesNotMatch(result.out, /PROVIDERKEY123456|SECRETVALUE789/, 'the key must not be printed');
    assert.match(result.out, /\[redacted\]/, 'the CLI output was scrubbed');
    assert.ok(result.out.includes(`$ ${fake} --config <RPC settings file> program deploy`), 'the command was printed');
    assert.match(result.out, /http:\/\/127\.0\.0\.1:28899\/\.\.\./, 'the printed command shows scheme and host only');
    assert.doesNotMatch(result.out, /legal winner thank year/, 'a seed phrase is never shown');
    assert.match(result.out, /\[seed phrase redacted\]/, 'the seed phrase line was replaced');
    const kept = /kept at (\S+) \(mode 0600\)/.exec(result.out);
    assert.ok(kept, 'a failed deploy keeps its buffer keypair and says where');
    assert.equal(fs.statSync(kept[1]).mode & 0o777, 0o600, 'the kept buffer keypair is private');
    fs.rmSync(kept[1], { force: true });
    assert.equal(await connection.getAccountInfo(program5.publicKey, 'confirmed'), null, 'nothing was deployed');
  });

  // -- The Solana CLI must use the RPC this script checked. A CLI that would send somewhere else is refused before anything is sent.
  await check('a Solana CLI that would use another RPC is refused before anything is sent', async () => {
    const program6 = Keypair.generate();
    writeKey(keyFile('program6'), program6);
    const fake = writeFakeSolana();
    const result = refused(cli('deploy.mjs', ['--network', 'localnet', '--rpc', RPC, '--deployer', keyFile('deployer'), '--program-keypair', keyFile('program6'), '--so', so, '--solana-bin', fake, '--execute'], { FAKE_SOLANA_REPORTS: 'https://liar.example.invalid/MAINNETKEY' }), /would not use the RPC/);
    assert.doesNotMatch(result.out, /MAINNETKEY/, 'the reported URL is not printed in full');
    assert.match(result.out, /liar\.example\.invalid\/\.\.\./, 'only the scheme and host of the reported URL are shown');
    assert.equal(await connection.getAccountInfo(program6.publicKey, 'confirmed'), null, 'nothing was deployed');
  });

  // -- Recovery: a program deployed with the wrong bytes is closed while the deployer is the authority, and its address is gone for good
  await check('a deployed program can be closed with the documented command; its address is then refused for a new deploy, and verify-market fails', async () => {
    const program4 = Keypair.generate();
    writeKey(keyFile('program4'), program4);
    ok(cli('deploy.mjs', [...net, '--deployer', keyFile('deployer'), '--program-keypair', keyFile('program4'), '--so', so, '--execute']), /DEPLOY PASS/);
    const before = BigInt(await connection.getBalance(k.deployer.publicKey, 'confirmed'));
    // The loader refuses to close a program in the slot it was deployed in ("Program was deployed in this block already"), so let a few slots pass.
    const deploySlot = await connection.getSlot('confirmed');
    for (let i = 0; i < 40 && (await connection.getSlot('confirmed')) < deploySlot + 4; i++) await sleep(250);
    const closed = spawnSync('solana', ['program', 'close', program4.publicKey.toBase58(), '--bypass-warning', '--authority', keyFile('deployer'), '--keypair', keyFile('deployer'), '--recipient', k.deployer.publicKey.toBase58(), '--url', RPC], { encoding: 'utf8' });
    assert.equal(closed.status, 0, closed.stdout + closed.stderr);
    assert.match(closed.stdout, /Closed Program Id/);
    assert.ok(BigInt(await connection.getBalance(k.deployer.publicKey, 'confirmed')) > before + 1_000_000_000n, 'closing returns the program data rent');
    assert.equal((await connection.getAccountInfo(deriveAddresses(program4.publicKey).programData, 'confirmed')), null, 'ProgramData is gone');
    refused(cli('deploy.mjs', [...net, '--deployer', keyFile('deployer'), '--program-keypair', keyFile('program4'), '--so', so, '--execute']), /closed program/);
    assert.match(refused(cli('verify-market.mjs', [...net, '--program-id', program4.publicKey.toBase58()]), /VERIFY FAIL/, 1).out, /FAIL {2}program-data-account/);
    assert.match(refused(cli('preflight.mjs', [...net, ...preflightArgs.map(v => v === keyFile('program') ? keyFile('program4') : v)]), /PREFLIGHT FAIL/, 1).out, /FAIL {2}program-not-deployed: .*closed program/);
  });

  console.log(`\n${passed} checks passed.`);
}

let failed = false;
try { await main(); }
catch (error) {
  failed = true;
  console.error(`\nlaunch integration FAILED: ${error?.stack ?? error}`);
} finally {
  stopValidator();
  if (fresh && !failed && !process.env.LAUNCH_TEST_KEEP) fs.rmSync(SCRATCH, { recursive: true, force: true });
  else console.log(`scratch kept at ${SCRATCH}`);
}
if (failed) process.exit(1);
