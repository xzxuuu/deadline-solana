// A repeatable check of the pre-funded initialize path on a fresh chain. It replaces the manual check.
//
// It starts its OWN validator on a scratch ledger, deploys the built program, sends lamports to the state address BEFORE
// initialize (anyone can do that), runs the lab setup, and asserts the facts that matter for a launch:
//   - the vault ends at exactly rent (the program returned the surplus, or topped up a shortfall)
//   - the vault identity holds: lamports - rent == real SOL + fee pot + buyback reserve (all zero at launch)
//   - the state is 352 bytes with magic 1BUYV002, and the buyback authority is a separate key
//   - the pool holds the whole supply of 1,000,000,000 tokens, the mint has that supply and no authority, and no wallet holds any
//   - the opening curve, the round grid, and the upgrade authority are as documented
// Then it stops the validator it started. It is destructive by design (--reset on its own ledger), so it refuses to run
// unless you say so and point it at a scratch directory:
//
//   DEADLINE_LOCAL_DIR=/path/to/scratch node scripts/fresh-chain-check.mjs --confirm-reset
//
// Flags:    --confirm-reset            required
//           --prefund-lamports <n>     lamports sent to the state address first (default 500000000; below rent tests the top-up)
//           --program-so <file>        a built program binary to deploy (default: <local dir>/program/onebuy_local.so, built if missing)
//           --no-build                 do not build the program; fail if it is missing
// Env:      DEADLINE_LOCAL_DIR (required), DEADLINE_CHECK_RPC_PORT (48899), DEADLINE_CHECK_FAUCET_PORT (48901),
//           DEADLINE_CHECK_PORT_RANGE (48910-48930). The websocket port is the RPC port plus one.
// The scratch directory must be empty, or hold the marker this script wrote earlier. It is never the default .local.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { decodeState, deriveAddresses, ataAddress, STATE_SIZE, MAGIC, ZERO_ADDRESS, TOKEN_PROGRAM_ID } from '../chain/instructions.mjs';
import { ROOT, localDirFrom } from '../chain/network.mjs';

const MARKER = '.fresh-chain-check';
const TOTAL_SUPPLY = 1_000_000_000_000_000n;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function parseArgs(argv) {
  const options = { confirmReset: false, prefundLamports: 500_000_000, programSo: null, build: true };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--confirm-reset') options.confirmReset = true;
    else if (flag === '--no-build') options.build = false;
    else if (flag === '--prefund-lamports') {
      const value = argv[++i];
      if (!/^\d+$/.test(value ?? '') || !Number.isSafeInteger(Number(value))) throw new Error('--prefund-lamports needs a whole number of lamports.');
      options.prefundLamports = Number(value);
    } else if (flag === '--program-so') {
      options.programSo = argv[++i];
      if (!options.programSo) throw new Error('--program-so needs a file path.');
    } else if (flag === '--help') { options.help = true; } else throw new Error(`Unknown flag ${flag}.`);
  }
  return options;
}

// The scratch rules. This script deletes files and resets a ledger, so it insists on a directory it can prove is scratch.
export function checkScratch(localDir, env = process.env) {
  if (!env.DEADLINE_LOCAL_DIR) throw new Error('Set DEADLINE_LOCAL_DIR to a scratch directory. This check resets a ledger and must never touch the default .local.');
  const target = path.resolve(localDir);
  const forbidden = [path.join(ROOT, '.local'), ROOT, os.homedir(), path.parse(target).root];
  if (forbidden.includes(target) || ROOT.startsWith(`${target}${path.sep}`) || path.join(ROOT, '.local').startsWith(`${target}${path.sep}`) || target.startsWith(`${path.join(ROOT, '.local')}${path.sep}`)) {
    throw new Error(`${target} is not a scratch directory. Use a directory outside the project, such as one under the system temp folder.`);
  }
  if (fs.existsSync(target)) {
    const entries = fs.readdirSync(target);
    if (entries.length > 0 && !entries.includes(MARKER)) throw new Error(`${target} is not empty and was not created by this check. Use a new, empty directory.`);
  }
  return target;
}

function portInUse(port) {
  return new Promise(resolve => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.setTimeout(1000, () => { socket.destroy(); resolve(false); });
  });
}
function run(command, args, { env = process.env, cwd = ROOT, label = command } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', error => reject(new Error(`${label} could not start: ${error.message}`)));
    child.once('exit', code => (code === 0 ? resolve(output) : reject(new Error(`${label} failed with exit code ${code}:\n${output.trim()}`))));
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter(line => line.startsWith('//')).map(line => line.slice(3)).join('\n'));
    return 0;
  }
  if (!options.confirmReset) throw new Error('Refusing to run without --confirm-reset. This check starts a validator with --reset on its own scratch ledger.');
  const localDir = checkScratch(localDirFrom(process.env));
  const rpcPort = Number(process.env.DEADLINE_CHECK_RPC_PORT || 48899);
  const faucetPort = Number(process.env.DEADLINE_CHECK_FAUCET_PORT || 48901);
  const portRange = process.env.DEADLINE_CHECK_PORT_RANGE || '48910-48930';
  if (![rpcPort, faucetPort].every(port => Number.isInteger(port) && port > 1024 && port < 65535)) throw new Error('DEADLINE_CHECK_RPC_PORT and DEADLINE_CHECK_FAUCET_PORT must be ports above 1024.');
  if (!/^\d+-\d+$/.test(portRange)) throw new Error('DEADLINE_CHECK_PORT_RANGE must look like 48910-48930.');
  for (const port of [rpcPort, rpcPort + 1, faucetPort]) if (await portInUse(port)) throw new Error(`Port ${port} is already in use. This check starts its own validator and will not reuse or stop another one.`);
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;

  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(path.join(localDir, MARKER), `${new Date().toISOString()}\n`);
  // A fresh chain starts with fresh state: the previous run's market, history, receipts, and keys go.
  for (const name of ['market.json', 'history.json', 'receipts.json', 'fresh-chain-check.json']) fs.rmSync(path.join(localDir, name), { force: true });
  fs.rmSync(path.join(localDir, 'keys'), { recursive: true, force: true });
  const programDir = path.join(localDir, 'program');
  fs.mkdirSync(programDir, { recursive: true });
  const soPath = path.join(programDir, 'onebuy_local.so');
  const keypairPath = path.join(programDir, 'onebuy_local-keypair.json');
  if (options.programSo) fs.copyFileSync(path.resolve(options.programSo), soPath);
  if (!fs.existsSync(soPath)) {
    if (!options.build) throw new Error(`No program binary at ${soPath}. Build it, pass --program-so, or drop --no-build.`);
    console.log('Building the program (this takes a while the first time)…');
    await run('cargo-build-sbf', ['--tools-version', 'v1.57', '--manifest-path', 'contracts/onebuy/Cargo.toml', '--sbf-out-dir', programDir, '--', '--locked'], { label: 'cargo-build-sbf' });
  }
  if (!fs.existsSync(keypairPath)) fs.writeFileSync(keypairPath, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  const programKeypair = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, 'utf8'))));
  const programId = programKeypair.publicKey;
  const creator = Keypair.generate();
  fs.mkdirSync(path.join(localDir, 'keys'), { recursive: true });
  fs.writeFileSync(path.join(localDir, 'keys', 'creator.json'), JSON.stringify([...creator.secretKey]), { mode: 0o600 });

  const ledger = path.join(localDir, 'ledger');
  const logFd = fs.openSync(path.join(localDir, 'validator.log'), 'w');
  const validator = spawn('solana-test-validator', ['--ledger', ledger, '--reset', '--rpc-port', String(rpcPort), '--faucet-port', String(faucetPort), '--bind-address', '127.0.0.1', '--dynamic-port-range', portRange, '--quiet'], { stdio: ['ignore', logFd, logFd] });
  fs.writeFileSync(path.join(localDir, 'validator.pid'), String(validator.pid));
  let validatorExited = false;
  const validatorExit = new Promise(resolve => validator.once('exit', code => { validatorExited = true; resolve(code); }));
  const stopValidator = async () => {
    if (validatorExited) return;
    validator.kill('SIGINT');
    const result = await Promise.race([validatorExit, sleep(15000).then(() => 'timeout')]);
    if (result === 'timeout') { validator.kill('SIGKILL'); await validatorExit; }
  };
  process.once('exit', () => { if (!validatorExited) validator.kill('SIGKILL'); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopValidator().finally(() => process.exit(130)); });

  const checks = [];
  const check = (name, ok, detail) => { checks.push({ name, ok: Boolean(ok), detail: detail ?? null }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` (${typeof detail === 'object' ? JSON.stringify(detail) : detail})`}`); };
  let evidence = null;
  try {
    const connection = new Connection(rpcUrl, 'confirmed');
    let ready = false;
    for (let attempt = 0; attempt < 120 && !ready; attempt += 1) {
      if (validatorExited) throw new Error(`The validator exited early. See ${path.join(localDir, 'validator.log')}.`);
      try { await connection.getVersion(); ready = (await connection.getSlot()) >= 1; } catch { /* Still starting. */ }
      if (!ready) await sleep(750);
    }
    if (!ready) throw new Error('The validator did not become ready.');
    console.log(`Fresh validator ready at ${rpcUrl}.`);

    const confirm = async signature => {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const { value } = await connection.getSignatureStatuses([signature]);
        if (value[0]?.err) throw new Error(`Transaction ${signature} failed: ${JSON.stringify(value[0].err)}`);
        if (value[0]?.confirmationStatus === 'confirmed' || value[0]?.confirmationStatus === 'finalized') return;
        await sleep(300);
      }
      throw new Error(`Transaction ${signature} did not confirm.`);
    };
    await confirm(await connection.requestAirdrop(creator.publicKey, 100_000_000_000));

    // The creator is the deployer, so it is the upgrade authority that initialize requires as its payer.
    await run('solana', ['program', 'deploy', soPath, '--program-id', keypairPath, '--url', rpcUrl, '--keypair', path.join(localDir, 'keys', 'creator.json')], { label: 'solana program deploy' });
    const programInfo = await connection.getAccountInfo(programId);
    check('The program is deployed and executable', programInfo?.executable === true, programId.toBase58());

    // Anyone can send lamports to the state address before initialize. The program must still produce an exact-rent vault.
    const { state: stateAddress, programData } = deriveAddresses(programId);
    const rent = BigInt(await connection.getMinimumBalanceForRentExemption(STATE_SIZE));
    const prefund = BigInt(options.prefundLamports);
    if (prefund > 0n) {
      const transfer = new Transaction().add(SystemProgram.transfer({ fromPubkey: creator.publicKey, toPubkey: stateAddress, lamports: Number(prefund) }));
      transfer.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
      transfer.feePayer = creator.publicKey;
      transfer.sign(creator);
      await confirm(await connection.sendRawTransaction(transfer.serialize()));
    }
    const prefunded = await connection.getAccountInfo(stateAddress);
    check('The state address was pre-funded as a plain system account', BigInt(prefunded?.lamports ?? 0) === prefund && (prefund === 0n || (prefunded.owner.equals(SystemProgram.programId) && prefunded.data.length === 0)), { prefundLamports: String(prefund), rentLamports: String(rent), path: prefund > rent ? 'surplus refunded to the payer' : prefund < rent ? 'shortfall topped up by the payer' : 'exact' });
    const creatorBefore = BigInt(await connection.getBalance(creator.publicKey));

    // The lab setup creates the mint and pool, mints the whole supply into the pool, drops the mint authority, and runs initialize.
    const setupEnv = { ...process.env, DEADLINE_MODE: 'lab', DEADLINE_NETWORK: 'localnet', DEADLINE_LOCAL_DIR: localDir, SOLANA_RPC_URL: rpcUrl };
    const setupOutput = await run(process.execPath, ['chain/setup.mjs'], { env: setupEnv, label: 'chain/setup.mjs' });
    const setup = JSON.parse(setupOutput.slice(setupOutput.indexOf('{')));
    const market = JSON.parse(fs.readFileSync(path.join(localDir, 'market.json'), 'utf8'));
    const keyOf = name => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(localDir, 'keys', `${name}.json`), 'utf8'))));
    const buyback = keyOf('buyback'), treasury = keyOf('treasury');

    const vault = await connection.getAccountInfo(stateAddress);
    check('The state account is owned by the program, 352 bytes, magic 1BUYV002', vault?.owner.equals(programId) && vault.data.length === STATE_SIZE && Buffer.from(vault.data.subarray(0, 8)).toString() === MAGIC, { owner: vault?.owner.toBase58(), size: vault?.data.length });
    const state = decodeState(vault.data);
    const lamports = BigInt(vault.lamports);
    check('The vault ends with lamports equal to rent, so the pre-funded surplus is not in it', lamports === rent, { lamports: String(lamports), rent: String(rent) });
    check('The vault identity holds: lamports - rent == real SOL + fee pot + buyback reserve', lamports - rent === state.realSol + state.pot + state.reserve, { realSol: String(state.realSol), pot: String(state.pot), reserve: String(state.reserve) });

    const mintInfo = await connection.getAccountInfo(new PublicKey(state.mint));
    const poolInfo = await connection.getAccountInfo(new PublicKey(state.pool));
    const supply = mintInfo.data.readBigUInt64LE(36);
    const mintAuthorityNone = mintInfo.data.readUInt32LE(0) === 0, freezeAuthorityNone = mintInfo.data.readUInt32LE(46) === 0;
    check('The mint supply is exactly 1,000,000,000 tokens (six decimals), with no mint or freeze authority', supply === TOTAL_SUPPLY && mintInfo.data[44] === 6 && mintAuthorityNone && freezeAuthorityNone, { supply: String(supply), decimals: mintInfo.data[44] });
    const poolOwner = new PublicKey(poolInfo.data.subarray(32, 64));
    check('The pool token account holds the entire supply and is owned by the state address', poolInfo.data.readBigUInt64LE(64) === TOTAL_SUPPLY && poolOwner.equals(stateAddress) && poolInfo.owner.equals(TOKEN_PROGRAM_ID), { amount: String(poolInfo.data.readBigUInt64LE(64)) });
    check('The state names the saved mint and pool', state.mint === market.mint && state.pool === market.pool);

    let held = 0n;
    for (const wallet of setup.wallets) {
      const info = await connection.getAccountInfo(ataAddress(new PublicKey(wallet.address), new PublicKey(state.mint)));
      if (info) held += info.data.readBigUInt64LE(64);
    }
    check('No wallet holds tokens: the creator has no allocation', held === 0n, { held: String(held) });

    check('The buyback authority is the buyback key, and differs from the creator, the treasury, and the payer', state.buybackAuthority === buyback.publicKey.toBase58() && new Set([state.buybackAuthority, state.creator, state.treasury]).size === 3 && state.buybackAuthority !== creator.publicKey.toBase58() && state.creator === creator.publicKey.toBase58() && state.treasury === treasury.publicKey.toBase58(), { buybackAuthority: state.buybackAuthority });
    check('The opening curve is 30 SOL against 1,073,000,000 tokens with nothing yet paid in', state.virtualSol === 30_000_000_000n && state.virtualTokens === 1_073_000_000_000_000n && state.realSol === 0n && state.totalFees === 0n && state.totalRewards === 0n && state.burned === 0n && state.leader === ZERO_ADDRESS && state.settlements === 0);
    check('The round starts on the 30-second grid', state.roundStart % 30_000 === 0 && state.round === state.roundStart / 30_000, { roundStart: state.roundStart, round: state.round });

    const dataAccount = await connection.getAccountInfo(programData);
    check('The upgrade authority is still the creator (an operator step moves or finalizes it after initialize)', dataAccount?.data[12] === 1 && new PublicKey(dataAccount.data.subarray(13, 45)).equals(creator.publicKey));

    const creatorAfter = BigInt(await connection.getBalance(creator.publicKey));
    const mintRent = BigInt(await connection.getMinimumBalanceForRentExemption(82)), tokenRent = BigInt(await connection.getMinimumBalanceForRentExemption(165));
    const expected = prefund - rent - mintRent - tokenRent;
    const delta = creatorAfter - creatorBefore;
    check('The payer received the surplus (or paid the shortfall), net of the mint, pool, and fee costs', delta <= expected && delta >= expected - 200_000n, { delta: String(delta), expected: String(expected) });

    evidence = { programId: programId.toBase58(), stateAddress: stateAddress.toBase58(), mint: state.mint, pool: state.pool, buybackAuthority: state.buybackAuthority, prefundLamports: String(prefund), rentLamports: String(rent), vaultLamports: String(lamports) };
  } catch (error) {
    check(`The check ran to completion (${error.message.split('\n')[0]})`, false);
    console.error(error.message);
  } finally {
    await stopValidator();
    console.log(`Stopped the validator this check started (pid ${validator.pid}).`);
  }
  const passed = checks.length > 0 && checks.every(item => item.ok);
  fs.writeFileSync(path.join(localDir, 'fresh-chain-check.json'), `${JSON.stringify({ passed, checkedAt: new Date().toISOString(), rpcUrl, ...evidence, checks }, null, 2)}\n`);
  console.log(passed ? `Fresh-chain check passed: ${checks.length} facts verified.` : 'Fresh-chain check FAILED.');
  return passed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
