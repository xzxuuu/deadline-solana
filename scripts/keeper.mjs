// Settles expired rounds. This is the settlement path of a public deployment, where the server never signs.
//
// The keeper signs with one fee-payer key and nothing else. It never trades, never runs a buyback, and never loads a
// trading, creator, treasury, or buyback key: settlement takes no authority, and the program pays only the on-chain leader.
// In lab mode the key defaults to the local directory's keys/keeper.json, which setup creates and funds. In public mode,
// set KEEPER_KEYPAIR to the path of a funded keypair JSON file (a 64-byte secret key array) used for nothing else.
//
// Operation (run it under a supervisor such as systemd, which restarts it):
//   --once                          settle one overdue round if there is one, then exit (0 ok, 1 failed)
//   a heartbeat JSON line           every KEEPER_HEARTBEAT_SECONDS (default 30)
//   exit code 2                     after KEEPER_FAIL_EXIT_SECONDS (default 300) of failing to settle, so a supervisor
//                                   restarts it and an alert can fire
//   PRIORITY_FEE_MICROLAMPORTS and COMPUTE_UNIT_LIMIT become ComputeBudget instructions on every settlement
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { createChain } from '../chain/client.mjs';
import { deploymentMode, localDirFrom } from '../chain/network.mjs';

const LOW_BALANCE_SOL = 0.01;
const EXIT_UNHEALTHY = 2;

function integerEnv(env, name, fallback, min, max) {
  const value = env[name];
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(String(value).trim()) || !Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return number;
}
export function keeperOptions(env = process.env, argv = []) {
  const flags = new Set(argv);
  for (const flag of flags) if (!['--once', '--help'].includes(flag)) throw new Error(`Unknown flag ${flag}. Use --once or --help.`);
  return {
    once: flags.has('--once'), help: flags.has('--help'),
    pollMs: integerEnv(env, 'KEEPER_POLL_MS', 1000, 250, 60000),
    heartbeatMs: integerEnv(env, 'KEEPER_HEARTBEAT_SECONDS', 30, 1, 3600) * 1000,
    failExitMs: integerEnv(env, 'KEEPER_FAIL_EXIT_SECONDS', 300, 1, 86400) * 1000,
    attempts: integerEnv(env, 'KEEPER_ATTEMPTS', 3, 1, 10),
  };
}
function keyPath(env, mode) {
  if (env.KEEPER_KEYPAIR) return path.resolve(env.KEEPER_KEYPAIR);
  if (mode === 'lab') return path.join(localDirFrom(env), 'keys', 'keeper.json');
  throw new Error('Public mode needs KEEPER_KEYPAIR, the path to the keeper fee-payer keypair JSON.');
}
function loadKeeper(file) {
  let values;
  try { values = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`Cannot read the keeper keypair at ${file}: it is not valid JSON (the file contents are not shown).`); }
  if (!Array.isArray(values) || values.length !== 64 || values.some(value => !Number.isInteger(value) || value < 0 || value > 255)) throw new Error(`${file} is not a 64-byte keypair JSON array.`);
  return Keypair.fromSecretKey(Uint8Array.from(values));
}
// Lab keys are disposable test keys and must never meet a real network. On devnet or mainnet-beta the keeper refuses a key
// file inside the lab keys folder, and any key whose address matches a key saved there (for example a copy of one).
export function labKeyConflict({ file, address, network, localDir }) {
  if (network === 'localnet') return null;
  const real = target => { try { return fs.realpathSync(target); } catch { return path.resolve(target); } };
  const folder = real(path.join(localDir, 'keys'));
  if (real(file).startsWith(`${folder}${path.sep}`)) return `${file} is inside the lab keys folder ${folder}. Lab keys must never be used for ${network}.`;
  let names = [];
  try { names = fs.readdirSync(folder).filter(name => name.endsWith('.json')); } catch { /* No lab keys exist here. */ }
  for (const name of names) {
    try {
      if (loadKeeper(path.join(folder, name)).publicKey.toBase58() === address) return `The keeper key is the same key as the lab key ${name}. Lab keys must never be used for ${network}.`;
    } catch { /* A file that is not a keypair cannot match. */ }
  }
  return null;
}
const stamp = (at = Date.now()) => new Date(at).toISOString();
const defaultSleep = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

// The settlement loop. `chain` is a keeper-only adapter (settleExpired, connection), `keeper` the fee-payer keypair.
// Returns the process exit code. It never throws.
export async function runKeeper({ chain, keeper, options, network = 'localnet', log = console.log, warn = console.error, now = Date.now, sleep = defaultSleep, signal }) {
  let failureSince = null, failures = 0, settledCount = 0, lastSettled = null, lastView = null;
  let nextHeartbeat = now() + options.heartbeatMs;
  const stopped = () => signal?.aborted === true;
  // Each attempt rebuilds the transaction, so it carries a fresh blockhash. Settlement is idempotent: when another keeper or
  // trade already settled the round, the next read finds the round active and the attempt reports it skipped.
  async function settleOnce() {
    let failure;
    for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
      try { return await chain.settleExpired(keeper); }
      catch (error) {
        failure = error;
        if (attempt < options.attempts && !stopped()) { warn(`${stamp(now())} settlement attempt ${attempt} of ${options.attempts} failed: ${error.message}. Retrying with a fresh blockhash.`); await sleep(Math.min(2000, 300 * attempt), signal); }
      }
    }
    throw failure;
  }
  async function heartbeat() {
    let balanceSol = null;
    try { balanceSol = (await chain.connection.getBalance(keeper.publicKey)) / LAMPORTS_PER_SOL; } catch { /* The balance is informational. */ }
    log(JSON.stringify({ event: 'heartbeat', at: stamp(now()), network, keeper: keeper.publicKey.toBase58(), round: lastView?.round ?? null, roundEndsAt: lastView?.endsAt ?? null, lastSettledRound: lastSettled?.round ?? null, settled: settledCount, failureStreak: failures, failingForSeconds: failureSince === null ? 0 : Math.round((now() - failureSince) / 1000), balanceSol }));
    if (balanceSol !== null && balanceSol < LOW_BALANCE_SOL) warn(`${stamp(now())} keeper balance is ${balanceSol} SOL, below ${LOW_BALANCE_SOL} SOL. Fund it before the next round ends.`);
  }
  while (!stopped()) {
    let wait = options.pollMs, ok = false;
    try {
      const result = await settleOnce();
      ok = true; failures = 0; failureSince = null;
      if (result.skipped) {
        lastView = { round: result.round, endsAt: result.endsAt };
        // The round is active. Sleep until near its end instead of polling every second, and never past a few seconds.
        wait = Math.max(options.pollMs, Math.min(5000, result.endsAt - result.chainTime + 400));
      } else {
        settledCount += 1; lastSettled = result;
        log(JSON.stringify({ event: 'settled', at: stamp(now()), round: result.round, winner: result.winner, reward: result.reward, rolledOver: result.rolledOver, unverified: result.unverified === true, signature: result.signature }));
      }
    } catch (error) {
      failures += 1;
      failureSince ??= now();
      warn(`${stamp(now())} settlement failed (${failures} in a row, for ${Math.round((now() - failureSince) / 1000)} s): ${error.message}`);
      if (now() - failureSince > options.failExitMs) {
        warn(`${stamp(now())} FATAL: no successful settlement check for more than ${Math.round(options.failExitMs / 1000)} seconds. Exiting with code ${EXIT_UNHEALTHY} so the supervisor restarts the keeper.`);
        return EXIT_UNHEALTHY;
      }
      wait = Math.min(30000, options.pollMs * 2 ** Math.min(failures, 5));
    }
    if (options.once) return ok ? 0 : 1;
    if (now() >= nextHeartbeat) { await heartbeat(); nextHeartbeat = now() + options.heartbeatMs; }
    await sleep(Math.min(wait, Math.max(250, nextHeartbeat - now())), signal);
  }
  log(`${stamp(now())} keeper stopped`);
  return 0;
}

async function main() {
  const options = keeperOptions(process.env, process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node scripts/keeper.mjs [--once]\nSettles expired rounds with a dedicated fee-payer key. See the header of this file and .env.example.');
    return 0;
  }
  const mode = deploymentMode();
  // The key is named before the chain connects, so a missing setting fails at once.
  const keeperFile = keyPath(process.env, mode);
  const chain = await createChain({ mode, keeperOnly: true });
  if ((fs.statSync(keeperFile).mode & 0o077) !== 0) throw new Error(`${keeperFile} is readable by other users. Run chmod 600 on it. The keeper refuses to start with a readable key.`);
  const keeper = loadKeeper(keeperFile);
  const address = keeper.publicKey.toBase58();
  const conflict = labKeyConflict({ file: keeperFile, address, network: chain.config.network, localDir: chain.config.localDir });
  if (conflict) throw new Error(conflict);
  const state = await chain.readRawState();
  // The keeper must never be an authority. Refuse any key that the program names.
  // The ProgramData account holds the upgrade authority: an Option<Pubkey> at byte 12, and the key at bytes 13..45.
  const [programData] = PublicKey.findProgramAddressSync([chain.programId.toBuffer()], new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'));
  const programDataInfo = await chain.connection.getAccountInfo(programData);
  const upgradeAuthority = programDataInfo && programDataInfo.data[12] === 1 ? new PublicKey(programDataInfo.data.subarray(13, 45)).toBase58() : null;
  if ([state.buybackAuthority, state.creator, state.treasury, upgradeAuthority].includes(address)) throw new Error('The keeper key is the buyback authority, the creator, the treasury, or the upgrade authority. Use a separate fee-payer key.');
  const balance = await chain.connection.getBalance(keeper.publicKey);
  console.log(`${stamp()} keeper ${address} on program ${chain.programId.toBase58()} (${mode} mode, ${chain.config.network}, RPC ${chain.config.rpcLabel}), balance ${balance / LAMPORTS_PER_SOL} SOL, poll ${options.pollMs} ms, priority fee ${chain.config.priorityFeeMicroLamports} microlamports, compute limit ${chain.config.computeUnitLimit}`);
  if (balance / LAMPORTS_PER_SOL < LOW_BALANCE_SOL) console.warn(`${stamp()} keeper balance is below ${LOW_BALANCE_SOL} SOL; fund it before the next round ends.`);
  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());
  return runKeeper({ chain, keeper, options, network: chain.config.network, signal: controller.signal });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code; }, error => { console.error(`${stamp()} keeper failed to start: ${error.message}`); process.exitCode = 1; });
}
