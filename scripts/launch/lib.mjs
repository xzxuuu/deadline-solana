// Shared helpers for the launch tooling: argument parsing, network and mainnet gates, keypair files, output, transaction
// sending, and the Solana CLI wrapper.
//
// Rules every launch script follows:
//   1. It is a DRY RUN unless --execute is passed. A dry run may read the chain, and it never sends or writes anything
//      that matters.
//   2. Mainnet needs three things together: --network mainnet-beta, DEADLINE_CONFIRM_MAINNET set to the exact phrase below,
//      and --execute. The check runs before any file is read and before any network call.
//   3. Key material comes only from keypair files named on the command line. Files must have mode 0600 or stricter. No
//      secret key is ever printed, and no key is ever generated here (rehearsal-keys.mjs does that, on localnet only).
//   4. A key that appears in the lab directory is refused on every network, because lab keys are disposable test keys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SendTransactionError, Transaction } from '@solana/web3.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CONFIRM_ENV = 'DEADLINE_CONFIRM_MAINNET';
export const CONFIRM_PHRASE = 'I-UNDERSTAND-THIS-SPENDS-REAL-SOL';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const TOTAL_SUPPLY = 1_000_000_000_000_000n;
export const DEFAULT_SO = path.join(ROOT, 'launch-output', 'build', 'onebuy_local.so');
// Known genesis hashes. A local validator must not be one of these, so a tunnel to a public cluster cannot pass as localnet.
export const GENESIS = {
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
};
export const NETWORKS = {
  localnet: { name: 'localnet', genesis: null, defaultRpc: 'http://127.0.0.1:18899', commitment: 'confirmed', real: false },
  devnet: { name: 'devnet', genesis: GENESIS.devnet, defaultRpc: null, commitment: 'finalized', real: true },
  'mainnet-beta': { name: 'mainnet-beta', genesis: GENESIS['mainnet-beta'], defaultRpc: null, commitment: 'finalized', real: true },
};
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];
const RPC_TIMEOUT_MS = Number(process.env.RPC_TIMEOUT_MS) > 0 ? Number(process.env.RPC_TIMEOUT_MS) : 20000;

// ---------------------------------------------------------------------------------------------------------------------
// Errors, output scrubbing, and the main wrapper

// code 2 is a refusal by a guard or a usage error; code 1 is a failure or a failed check.
export class LaunchError extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}
export const refuse = message => new LaunchError(message, 2);

// RPC URLs often carry an API key in the path or query. Anything registered here is removed from printed errors.
const secrets = new Set();
export function registerSecret(text) { if (typeof text === 'string' && text.length >= 6) secrets.add(text); }
export function scrub(text) {
  let out = String(text);
  for (const secret of secrets) out = out.split(secret).join('[redacted]');
  return out;
}
// Prints scheme and host only. The path and query are the usual homes of a provider key, so they are never shown.
export function redactUrl(value) {
  try {
    const url = new URL(value);
    const hidden = (url.pathname && url.pathname !== '/') || url.search || url.username || url.password;
    return `${url.protocol}//${url.host}${hidden ? '/...' : ''}`;
  } catch { return '[invalid url]'; }
}
export async function run(main) {
  try { await main(); }
  catch (error) {
    const code = error instanceof LaunchError ? error.code : 1;
    console.error(`${code === 2 ? 'REFUSED' : 'FAILED'}: ${scrub(error?.message ?? error)}`);
    if (process.env.LAUNCH_DEBUG && error?.stack) console.error(scrub(error.stack));
    process.exitCode = code;
  }
}
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const stamp = () => new Date().toISOString();

// ---------------------------------------------------------------------------------------------------------------------
// Arguments

const camel = name => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
// spec: { values: [names that take a value], flags: [names that are switches] }. Unknown options are refused, because a
// misspelled option in a launch tool must never be ignored.
export function parseArgs(argv, { values = [], flags = [] }) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) throw refuse(`Unexpected argument "${token}". Every option starts with --.`);
    const equals = token.indexOf('=');
    const name = token.slice(2, equals === -1 ? undefined : equals);
    const inline = equals === -1 ? undefined : token.slice(equals + 1);
    if (name === 'help') { out.help = true; continue; }
    const key = camel(name);
    if (Object.hasOwn(out, key)) throw refuse(`--${name} was given twice.`);
    if (flags.includes(name)) {
      if (inline !== undefined) throw refuse(`--${name} does not take a value.`);
      out[key] = true;
      continue;
    }
    if (!values.includes(name)) throw refuse(`Unknown option --${name}. Run with --help for the options.`);
    const value = inline ?? argv[++i];
    if (value === undefined || (inline === undefined && value.startsWith('--'))) throw refuse(`--${name} needs a value.`);
    out[key] = value;
  }
  return out;
}
export function integerOption(value, label, { min, max, fallback }) {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(String(value))) throw refuse(`${label} must be a whole number.`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw refuse(`${label} must be from ${min} to ${max}.`);
  return number;
}
export function parseSol(text, label, { allowZero = false } = {}) {
  const value = String(text);
  if (!/^\d+(\.\d{1,9})?$/.test(value)) throw refuse(`${label} must be a decimal number of SOL with at most 9 decimal places.`);
  const [whole, fraction = ''] = value.split('.');
  const lamports = BigInt(whole) * LAMPORTS_PER_SOL + BigInt((fraction + '000000000').slice(0, 9));
  if (lamports === 0n && !allowZero) throw refuse(`${label} must be greater than zero.`);
  if (lamports > 18_446_744_073_709_551_615n) throw refuse(`${label} is outside the valid range.`);
  return lamports;
}
function trimmed(value, decimals) {
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale, fraction = String(value % scale).padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}
export const formatSol = lamports => trimmed(BigInt(lamports), 9);
export const formatTokens = units => trimmed(BigInt(units), 6);
export function parsePublicKey(value, label) {
  let key;
  try { key = new PublicKey(String(value)); } catch { throw refuse(`${label} is not a valid Solana address.`); }
  if (key.toBase58() !== String(value)) throw refuse(`${label} is not a canonical base58 Solana address.`);
  if (key.equals(PublicKey.default)) throw refuse(`${label} cannot be the all-zero address.`);
  return key;
}
export const json = value => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item, 2);

// ---------------------------------------------------------------------------------------------------------------------
// Network and mainnet gate

export function networkName(args) {
  const name = args.network;
  if (!name) throw refuse('--network is required: localnet, devnet, or mainnet-beta. There is no default.');
  if (!Object.hasOwn(NETWORKS, name)) throw refuse(`--network must be localnet, devnet, or mainnet-beta. Got "${name}".`);
  return name;
}
// Mainnet needs --network mainnet-beta, the confirmation phrase in the environment, and --execute together. This runs
// before any file is read or any network call, and it refuses (it does not fall back to a dry run) when --execute is
// given without the phrase.
export function gate(args, env = process.env) {
  const name = networkName(args);
  if (args.execute === true && name === 'mainnet-beta' && env[CONFIRM_ENV] !== CONFIRM_PHRASE) {
    throw refuse(`Mainnet execution needs all three together: --network mainnet-beta, ${CONFIRM_ENV}=${CONFIRM_PHRASE} in the environment, and --execute. The environment variable is missing or wrong. Nothing was sent.`);
  }
  return name;
}
// Validates --rpc without touching the network. Localnet must be a localhost URL. Any other network needs https and has no default.
export function resolveNetwork(args, env = process.env) {
  const name = networkName(args);
  const net = NETWORKS[name];
  const rpc = args.rpc ?? env.SOLANA_RPC_URL ?? net.defaultRpc;
  if (!rpc) throw refuse(`--rpc (or SOLANA_RPC_URL) is required on ${name}. There is no default RPC.`);
  let url;
  try { url = new URL(rpc); } catch { throw refuse('--rpc is not a valid URL.'); }
  for (const part of [rpc, url.pathname, url.search, url.username, url.password]) registerSecret(part);
  if (name === 'localnet') {
    if (!LOCAL_HOSTS.includes(url.hostname) && !LOCAL_HOSTS.includes(url.host.split(':')[0])) throw refuse('localnet needs a localhost RPC URL.');
    if (!['http:', 'https:'].includes(url.protocol)) throw refuse('--rpc must be an http or https URL.');
  } else if (url.protocol !== 'https:') throw refuse(`${name} needs an https RPC URL.`);
  return { ...net, rpc, rpcLabel: redactUrl(rpc) };
}
export function commitmentFor(args, net) {
  const commitment = args.commitment ?? net.commitment;
  if (!['confirmed', 'finalized'].includes(commitment)) throw refuse('--commitment must be confirmed or finalized.');
  return commitment;
}
function timeoutFetch(input, init = {}) {
  const timeout = AbortSignal.timeout(RPC_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return globalThis.fetch(input, { ...init, signal });
}
export function connect(net, commitment = 'confirmed') {
  return new Connection(net.rpc, { commitment, fetch: timeoutFetch, disableRetryOnRateLimit: true });
}
// Confirms the RPC serves the cluster the operator named. A mismatch is a refusal: it is the guard against sending a
// "devnet" command to a mainnet RPC. A localnet RPC must not be any public cluster (for example a tunnel).
export async function checkCluster(connection, net) {
  let genesis;
  try { genesis = await connection.getGenesisHash(); }
  catch (error) { throw new LaunchError(`The RPC at ${net.rpcLabel} did not answer: ${scrub(error?.message ?? error)}`); }
  if (net.genesis && genesis !== net.genesis) throw refuse(`The RPC at ${net.rpcLabel} reports genesis hash ${genesis}, but ${net.name} is ${net.genesis}. Refusing to continue.`);
  if (!net.genesis && Object.values(GENESIS).includes(genesis)) throw refuse(`The RPC at ${net.rpcLabel} serves a public cluster (genesis ${genesis}), not a local validator. localnet must be a local validator.`);
  return genesis;
}
export function settings(args, env = process.env) {
  const priorityFee = integerOption(args.priorityFeeMicroLamports ?? env.PRIORITY_FEE_MICROLAMPORTS, 'priority fee (micro-lamports per compute unit)', { min: 0, max: 5_000_000, fallback: 0 });
  const explicitLimit = args.computeUnitLimit !== undefined || env.COMPUTE_UNIT_LIMIT !== undefined;
  const computeUnitLimit = integerOption(args.computeUnitLimit ?? env.COMPUTE_UNIT_LIMIT, 'compute unit limit', { min: 1000, max: 1_400_000, fallback: 200_000 });
  return { priorityFee, computeUnitLimit, explicitLimit };
}
export function banner(title, net, execute) {
  console.log(`== ${title} ==`);
  const mode = execute === 'readonly' ? 'READ-ONLY (sends nothing)' : execute ? 'EXECUTE (sends transactions)' : 'DRY RUN (sends nothing)';
  console.log(`network: ${net.name}   rpc: ${net.rpcLabel}   mode: ${mode}`);
  if (net.name === 'mainnet-beta') console.log('MAINNET: with --execute this spends real SOL and cannot be undone.');
}
export function dryRunFooter(execute) {
  if (!execute) console.log('\nDRY RUN complete. Nothing was sent and nothing was changed. Add --execute to run it for real.');
}

// ---------------------------------------------------------------------------------------------------------------------
// Keypair files

export function localDir(env = process.env) { return path.resolve(env.DEADLINE_LOCAL_DIR || path.join(ROOT, '.local')); }
function readKeyBytes(file) {
  try {
    const values = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(values) || values.length !== 64 || values.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return null;
    return Uint8Array.from(values);
  } catch { return null; }
}
// Public keys of every key in the lab directory: .local/keys/*.json and the lab program keypair. Unreadable files are skipped.
export function labKeySet(env = process.env) {
  const dir = localDir(env);
  const keys = new Map();
  const scan = (folder, filter) => {
    let names = [];
    try { names = fs.readdirSync(folder); } catch { return; }
    for (const name of names) {
      if (!filter(name)) continue;
      const bytes = readKeyBytes(path.join(folder, name));
      if (!bytes) continue;
      try { keys.set(Keypair.fromSecretKey(bytes).publicKey.toBase58(), path.join(folder, name)); } catch { /* not a keypair */ }
    }
  };
  scan(path.join(dir, 'keys'), name => name.endsWith('.json'));
  scan(path.join(dir, 'program'), name => name.endsWith('-keypair.json'));
  return { dir, keys };
}
export function refuseLabKey(publicKey, label, lab) {
  const where = lab.keys.get(publicKey);
  if (where) throw refuse(`${label} (${publicKey}) is a lab key found in ${lab.dir}. Lab keys are disposable test keys and are never used by the launch tooling.`);
}
const expandHome = file => file.startsWith('~/') ? path.join(process.env.HOME ?? '', file.slice(2)) : file;
// Loads a keypair file. Refuses a file that is not a regular file, is looser than 0600, is not a 64-byte keypair array, or
// is a lab key. The error never contains the file content.
export function loadKeypair(file, label, lab) {
  if (!file) throw refuse(`${label} is required: the path to a keypair JSON file.`);
  if (/^(usb|ASK|-)/.test(file)) throw refuse(`${label}: only keypair files are supported here. For a hardware wallet, run the printed Solana CLI command yourself.`);
  const resolved = path.resolve(expandHome(file));
  let stat;
  try { stat = fs.statSync(resolved); } catch { throw refuse(`${label}: cannot read the keypair file ${resolved}.`); }
  if (!stat.isFile()) throw refuse(`${label}: ${resolved} is not a regular file.`);
  if ((stat.mode & 0o077) !== 0) throw refuse(`${label}: ${resolved} has mode ${(stat.mode & 0o777).toString(8).padStart(3, '0')}. A keypair file must be 0600 or stricter. Run: chmod 600 ${resolved}`);
  const bytes = readKeyBytes(resolved);
  if (!bytes) throw refuse(`${label}: ${resolved} is not a keypair JSON file (an array of 64 byte values).`);
  let keypair;
  try { keypair = Keypair.fromSecretKey(bytes); } catch { throw refuse(`${label}: ${resolved} holds an inconsistent keypair.`); }
  refuseLabKey(keypair.publicKey.toBase58(), label, lab);
  return { keypair, file: resolved };
}
export function writeKeypairFile(file, keypair) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, JSON.stringify(Array.from(keypair.secretKey))); }
  finally { fs.closeSync(fd); }
}
// All the given keys must differ. Returns the first duplicate pair, or null.
export function firstDuplicate(entries) {
  const seen = new Map();
  for (const [label, key] of entries) {
    const text = key.toBase58();
    if (seen.has(text)) return [seen.get(text), label];
    seen.set(text, label);
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Files and hashes

export const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
export function readBinary(file) {
  const resolved = path.resolve(file);
  let bytes;
  try { bytes = fs.readFileSync(resolved); } catch { throw refuse(`Cannot read the program binary ${resolved}. Build it first (docs/LAUNCH.md, "Build and reproduce the binary") or pass --so.`); }
  if (bytes.length < 1024 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) throw refuse(`${resolved} is not an SBF program binary (no ELF header).`);
  return { file: resolved, bytes, length: bytes.length, sha256: sha256(bytes) };
}
export function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${json(value)}\n`, { mode: 0o644 });
  fs.renameSync(temp, file);
}

// ---------------------------------------------------------------------------------------------------------------------
// Check lines

export class Checks {
  constructor(echo = true) { this.list = []; this.echo = echo; }
  add(status, name, detail = '') {
    this.list.push({ status, name, detail });
    if (this.echo) console.log(`${status.padEnd(4)}  ${name}${detail ? `: ${detail}` : ''}`);
  }
  pass(name, detail) { this.add('PASS', name, detail); }
  fail(name, detail) { this.add('FAIL', name, detail); }
  skip(name, detail) { this.add('SKIP', name, detail); }
  warn(name, detail) { this.add('WARN', name, detail); }
  get failures() { return this.list.filter(check => check.status === 'FAIL'); }
  get ok() { return this.failures.length === 0; }
}

// ---------------------------------------------------------------------------------------------------------------------
// Transactions

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes) {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let text = '';
  while (value > 0n) { text = BASE58_ALPHABET[Number(value % 58n)] + text; value /= 58n; }
  for (const byte of bytes) { if (byte !== 0) break; text = `1${text}`; }
  return text;
}
const PROGRAM_ERRORS = {
  1: 'An instruction account does not match the configured market (BAD_ACCOUNT).',
  2: 'The market state is missing or invalid (BAD_STATE).',
  3: 'The round is still active (ROUND_ACTIVE).',
  4: 'The amount is zero, invalid, or exceeds the available reserve (BAD_AMOUNT).',
  5: 'Insufficient curve liquidity (LOW_LIQUIDITY).',
  6: 'The result is below the minimum you set, or the trade is too small (SLIPPAGE).',
  7: 'This signer is not authorized for that operation (UNAUTHORIZED).',
  8: 'Arithmetic overflow (OVERFLOW).',
};
export function describeFailure(error) {
  const logs = Array.isArray(error?.logs) ? error.logs : Array.isArray(error?.transactionLogs) ? error.transactionLogs : [];
  const text = [String(error?.message ?? error), ...logs].join('\n');
  const hex = text.match(/custom program error: 0x([0-9a-f]+)/i);
  const decimal = text.match(/"Custom":\s*(\d+)/);
  const code = hex ? parseInt(hex[1], 16) : decimal ? Number(decimal[1]) : null;
  const tail = logs.slice(-4).join(' | ');
  return `${code !== null && PROGRAM_ERRORS[code] ? PROGRAM_ERRORS[code] : String(error?.message ?? error)}${tail ? ` Logs: ${tail}` : ''}`;
}
export function budgetInstructions({ priorityFee, computeUnitLimit, explicitLimit }) {
  const out = [];
  if (priorityFee > 0 || explicitLimit) out.push(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }));
  if (priorityFee > 0) out.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFee }));
  return out;
}
const rank = { processed: 0, confirmed: 1, finalized: 2 };
// Sends one transaction and waits for it. It re-signs with a fresh blockhash only after the old one has expired and the
// old signature is confirmed absent, so a retry can never double-spend a step. Returns the signature.
export async function sendAndConfirm(connection, instructions, signers, { commitment = 'confirmed', budget = {}, maxAttempts = 3, label = 'transaction', sendConnection = connection } = {}) {
  const extra = budgetInstructions({ priorityFee: budget.priorityFee ?? 0, computeUnitLimit: budget.computeUnitLimit ?? 200_000, explicitLimit: budget.explicitLimit ?? false });
  let lastSignature = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const latest = await connection.getLatestBlockhash('confirmed');
    const transaction = new Transaction({ feePayer: signers[0].publicKey, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight });
    transaction.add(...extra, ...instructions);
    transaction.sign(...signers);
    const signature = base58(transaction.signature);
    lastSignature = signature;
    const raw = transaction.serialize();
    try {
      await sendConnection.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0 });
    } catch (error) {
      // A preflight rejection is an RPC error response, so the transaction was never broadcast.
      if (error instanceof SendTransactionError || /simulation failed|Transaction simulation/i.test(String(error?.message))) {
        throw new LaunchError(`${label} was rejected before it was sent: ${scrub(describeFailure(error))}`);
      }
      // A transport failure may follow a broadcast. The signature status below decides.
    }
    let landed = false, lastResend = Date.now();
    const landDeadline = Date.now() + 90_000;
    while (Date.now() < landDeadline) {
      const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
      const status = value[0];
      if (status?.err) throw new LaunchError(`${label} failed on chain (${signature}): ${scrub(describeFailure(JSON.stringify(status.err)))}`);
      if (status) { landed = true; if (rank[status.confirmationStatus] >= rank[commitment]) return signature; break; }
      if (await connection.getBlockHeight('confirmed') > latest.lastValidBlockHeight) break;
      if (Date.now() - lastResend > 2000) { lastResend = Date.now(); try { await sendConnection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }); } catch { /* retried on the next pass */ } }
      await sleep(500);
    }
    if (landed) {
      // It landed at a lower commitment than asked for. Wait for the asked-for level.
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
        const status = value[0];
        if (status?.err) throw new LaunchError(`${label} failed on chain (${signature}): ${scrub(describeFailure(JSON.stringify(status.err)))}`);
        if (status && rank[status.confirmationStatus] >= rank[commitment]) return signature;
        await sleep(1000);
      }
      throw new LaunchError(`${label} was seen on chain as ${signature} but did not reach ${commitment}. Check this signature before retrying.`);
    }
    // Not landed and the blockhash window is over (or the wait timed out). Make sure, then try again with a new blockhash.
    const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
    if (value[0] && !value[0].err) return signature;
    if (attempt < maxAttempts) console.log(`  ${label}: attempt ${attempt} expired without landing; retrying with a fresh blockhash.`);
  }
  throw new LaunchError(`${label} did not land after ${maxAttempts} attempts (last signature ${lastSignature}). Check that signature on an explorer before running the step again.`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Solana CLI

export function solanaVersion(bin = 'solana') {
  const result = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim();
}
// The Solana CLI gets its RPC URL from a private settings file, not from the command line. A URL on the command line
// (which can carry a provider key) is visible to every user on the machine through the process list. The file is created
// with mode 0600 in a private temporary directory and removed when this process exits.
export function rpcConfigFile(net, bin = 'solana') {
  if (net.rpcConfigFile) return net.rpcConfigFile;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-solana-'));
  const file = path.join(dir, 'cli.yml');
  // The CLI writes the file itself, so its format is always the one it reads.
  const written = spawnSync(bin, ['config', 'set', '--url', net.rpc, '--config', file], { encoding: 'utf8' });
  if (written.status !== 0 || !fs.existsSync(file)) throw new LaunchError(`Could not write the Solana CLI settings file (${scrub(written.stderr ?? '').trim().slice(0, 200)}).`);
  fs.chmodSync(file, 0o600);
  net.rpcConfigFile = file;
  process.once('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
  // Refuse unless the CLI would really use the network this script checked. A mismatch here is how a deploy meant for a
  // test cluster reaches mainnet, so the comparison is exact (ignoring a trailing slash) and the URL is never printed.
  const effective = spawnSync(bin, ['--config', file, 'config', 'get'], { encoding: 'utf8' });
  const shown = /RPC URL:\s*(\S+)/.exec(effective.stdout ?? '')?.[1] ?? '';
  const norm = value => value.replace(/\/+$/, '');
  if (effective.status !== 0 || !shown || norm(shown) !== norm(net.rpc)) {
    throw refuse(`The Solana CLI would not use the RPC for ${net.rpcLabel} (it would use ${shown ? redactUrl(shown) : 'nothing it can read'}). Refusing to run, so nothing is sent.`);
  }
  return file;
}
// Prints a command with the RPC URL replaced by its redacted label, so a provider key is never echoed.
export function printCommand(bin, args, net) {
  const shown = args.map(part => part === net.rpc ? net.rpcLabel : net.rpcConfigFile && part === net.rpcConfigFile ? '<RPC settings file>' : /\s/.test(part) ? JSON.stringify(part) : part);
  console.log(`  $ ${bin} ${shown.join(' ')}`);
}
// Runs the Solana CLI and shows its output with every registered secret (the RPC URL parts) removed. The CLI can print the full
// RPC URL in an error, and that URL usually holds the provider key. Output is cut into lines before it is scrubbed, so a secret
// split across two chunks is still caught. A prompt without a newline is shown after a short pause.
// A line of 12 to 24 lowercase words is a seed phrase. The Solana CLI prints one when a deploy fails, and that phrase
// controls the buffer account, so it is never shown.
export function redactOutput(text) {
  return scrub(text).replace(/^([ \t]*)([a-z]+(?: [a-z]+){11,23})[ \t]*$/gm, '$1[seed phrase redacted]');
}
export function runCli(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['inherit', 'pipe', 'pipe'], env: process.env });
    let lastOutput = Date.now();
    const forward = (stream, out) => {
      let pending = '', timer = null;
      const flush = () => { if (pending) { out.write(redactOutput(pending)); pending = ''; } };
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        lastOutput = Date.now();
        pending += chunk;
        const cut = Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('\r'));
        if (cut !== -1) { out.write(redactOutput(pending.slice(0, cut + 1))); pending = pending.slice(cut + 1); }
        clearTimeout(timer);
        if (pending) timer = setTimeout(flush, 400);
      });
      stream.on('end', () => { clearTimeout(timer); flush(); });
    };
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);
    // The CLI draws no progress bar when its output is not a terminal, so say that it is still working.
    const ticker = setInterval(() => { if (Date.now() - lastOutput > 20000) { console.log(`  ... the Solana CLI is still running (${Math.round((Date.now() - lastOutput) / 1000)} s since its last output)`); lastOutput = Date.now(); } }, 5000);
    child.once('error', error => { clearInterval(ticker); reject(error); });
    child.once('close', code => { clearInterval(ticker); resolve(code ?? 1); });
  });
}
