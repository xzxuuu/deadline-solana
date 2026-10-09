// Network configuration for every process: the adapter, the server, the keeper, and the scripts.
//
// One function (networkConfig) turns the environment into a validated configuration and refuses an unsafe or incomplete
// one. Genesis verification and the RPC retry policy live here too, so they are tested in one place with a mocked fetch.
//
// The RPC URL can hold a provider key. It is kept off the enumerable fields of the configuration, never printed, and
// scrubbed from messages. Only the redacted label (scheme and host) leaves this module.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const NETWORKS = ['localnet', 'devnet', 'mainnet-beta'];
// The wallet-standard chain identifier for each network.
export const CHAIN_IDS = Object.freeze({ localnet: 'solana:localnet', devnet: 'solana:devnet', 'mainnet-beta': 'solana:mainnet' });
export const GENESIS_HASHES = Object.freeze({
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
});
// A localnet RPC must never be one of the real clusters, so a tunnel to a real cluster cannot pass as a local validator.
const TESTNET_GENESIS = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const REAL_CLUSTERS = Object.freeze({ ...GENESIS_HASHES, testnet: TESTNET_GENESIS });
export const DEFAULT_LOCAL_RPC = 'http://127.0.0.1:18899';
const LOCAL_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];
const DEPLOYMENT_MODES = ['lab', 'public'];
// One ceiling for every tool, the same as the launch scripts. 5,000,000 micro-lamports per unit is about 0.001 SOL on a
// 200,000-unit settlement.
const MAX_PRIORITY_FEE_MICROLAMPORTS = 5_000_000;
const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;

// DEADLINE_MODE: "public" is the default and is read-only. It loads, generates, and funds no keys. "lab" runs the
// local demo with keys on this machine and must be set explicitly. Any other value is refused.
export function deploymentMode(value = process.env.DEADLINE_MODE) {
  if (value === undefined) return 'public';
  if (!DEPLOYMENT_MODES.includes(value)) throw new Error('DEADLINE_MODE must be "lab" or "public".');
  return value;
}

export const isLocalHostname = hostname => LOCAL_HOSTNAMES.includes(hostname);

// DEADLINE_LOCAL_DIR relocates the .local directory for every script, server, and test. The default is ROOT/.local.
export function localDirFrom(env = process.env) {
  const value = env.DEADLINE_LOCAL_DIR;
  if (value === undefined || value === '') return path.join(ROOT, '.local');
  return path.resolve(value);
}

// The label shows where the RPC is without any credential: the scheme and host only.
export function rpcLabelOf(url) {
  return `${url.protocol}//${url.host}/`;
}

// Removes the RPC URL and every secret part of it from text that may leave the process.
export function makeScrubber(rawUrl) {
  const secrets = new Set();
  try {
    const url = new URL(rawUrl);
    secrets.add(rawUrl);
    secrets.add(url.href);
    if (url.pathname.length > 1) secrets.add(url.pathname);
    if (url.search.length > 1) secrets.add(url.search);
    for (const segment of url.pathname.split('/')) if (segment.length >= 8) secrets.add(segment);
    for (const [, value] of url.searchParams) if (value.length >= 8) secrets.add(value);
    if (url.username.length >= 4) secrets.add(decodeURIComponent(url.username));
    if (url.password.length >= 4) secrets.add(decodeURIComponent(url.password));
  } catch { /* An unparseable URL has nothing to scrub beyond itself. */ }
  const ordered = [...secrets].filter(secret => secret.length >= 4).sort((a, b) => b.length - a.length);
  return text => {
    let result = String(text ?? '');
    for (const secret of ordered) result = result.split(secret).join('[redacted]');
    return result;
  };
}

function parseNetwork(value) {
  if (value === undefined || value === '') return 'localnet';
  if (!NETWORKS.includes(value)) throw new Error('DEADLINE_NETWORK must be localnet, devnet, or mainnet-beta.');
  return value;
}

function parseRpc(env, network, lab) {
  const value = env.SOLANA_RPC_URL === undefined ? '' : env.SOLANA_RPC_URL.trim();
  if (!value) {
    if (network !== 'localnet') throw new Error(`SOLANA_RPC_URL is required for ${network}. Set it to an https URL. There is no default.`);
    return new URL(DEFAULT_LOCAL_RPC);
  }
  let url;
  // The value is never echoed: it may contain a provider key.
  try { url = new URL(value); } catch { throw new Error('SOLANA_RPC_URL is not a valid URL.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SOLANA_RPC_URL must use http or https.');
  // Credentials in the URL would be sent on every request and could be written to logs. Use a header or a path key instead.
  if (url.username || url.password) throw new Error('SOLANA_RPC_URL must not contain a username or password. Put the key in the path or the provider header instead.');
  if (network === 'localnet') {
    if (!isLocalHostname(url.hostname)) throw new Error(`${lab ? 'Lab mode' : 'Public mode on localnet'} accepts only a localhost Solana RPC (localhost, 127.0.0.1, or [::1]).`);
  } else if (url.protocol !== 'https:') {
    throw new Error(`SOLANA_RPC_URL must be an https URL for ${network}. A plain http RPC is refused.`);
  }
  url.hash = '';
  return url;
}

function parseProgramId(env, lab) {
  if (lab) return null;
  const value = env.DEADLINE_PROGRAM_ID;
  if (!value) throw new Error('Public mode needs DEADLINE_PROGRAM_ID, the deployed program address.');
  let key;
  try { key = new PublicKey(value); } catch { throw new Error('DEADLINE_PROGRAM_ID must be a Solana address.'); }
  if (key.toBase58() !== value || key.equals(PublicKey.default)) throw new Error('DEADLINE_PROGRAM_ID must be a Solana address.');
  return key.toBase58();
}

function wholeNumber(value, name, fallback, min, max) {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(String(value).trim()) || !Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return number;
}

function parseExplorer(env, network) {
  const value = env.DEADLINE_EXPLORER_BASE;
  // The page adds ?cluster=devnet for a known explorer, so devnet links work with the same base.
  if (value === undefined || value === '') return network === 'localnet' ? null : 'https://explorer.solana.com';
  if (value === 'none') return null;
  let url;
  try { url = new URL(value); } catch { throw new Error('DEADLINE_EXPLORER_BASE must be an https URL prefix, or "none".'); }
  if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password) throw new Error('DEADLINE_EXPLORER_BASE must be an https URL prefix with no query, fragment, or credentials.');
  return url.href.replace(/\/+$/, '');
}

// Validates the environment for one mode and returns the configuration. It performs no network call.
//
//   lab     localnet only, with a localhost RPC. Lab keys are disposable and never meet a real network.
//   public  localnet needs a localhost RPC. devnet and mainnet-beta need an https SOLANA_RPC_URL (no default).
//           DEADLINE_PROGRAM_ID is required on every network.
export function networkConfig(env = process.env, { mode = deploymentMode(env.DEADLINE_MODE) } = {}) {
  if (!DEPLOYMENT_MODES.includes(mode)) throw new Error('DEADLINE_MODE must be "lab" or "public".');
  const lab = mode === 'lab';
  const network = parseNetwork(env.DEADLINE_NETWORK);
  if (lab && network !== 'localnet') throw new Error(`Lab mode runs only on localnet, not ${network}. Lab keys are disposable test keys and must never be used for a real network.`);
  const rpc = parseRpc(env, network, lab);
  const programId = parseProgramId(env, lab);
  const config = {
    mode, lab, network, chain: CHAIN_IDS[network],
    rpcLabel: rpcLabelOf(rpc), rpcIsLocal: isLocalHostname(rpc.hostname),
    expectedGenesis: GENESIS_HASHES[network] ?? null,
    programId,
    priorityFeeMicroLamports: wholeNumber(env.PRIORITY_FEE_MICROLAMPORTS, 'PRIORITY_FEE_MICROLAMPORTS', 0, 0, MAX_PRIORITY_FEE_MICROLAMPORTS),
    computeUnitLimit: wholeNumber(env.COMPUTE_UNIT_LIMIT, 'COMPUTE_UNIT_LIMIT', 200_000, 1, MAX_COMPUTE_UNIT_LIMIT),
    explorerBase: parseExplorer(env, network),
    localDir: localDirFrom(env),
    scrub: makeScrubber(rpc.href),
  };
  // The full URL may hold a key. It is not enumerable, so logging or serializing the configuration cannot leak it.
  Object.defineProperty(config, 'rpcUrl', { value: rpc.href, enumerable: false });
  return Object.freeze(config);
}

// ---- RPC fetch: timeout, and retry with backoff on 429 and 5xx for reads --------------------------------------------

// Methods that change the chain. A network error or a 5xx may follow execution, so these are never retried on those. A
// 429 means the request was refused before it ran, so it is safe to retry for every method.
const WRITE_METHODS = new Set(['sendTransaction', 'requestAirdrop']);
function methodsOf(body) {
  if (typeof body !== 'string') return null;
  try {
    const parsed = JSON.parse(body);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.map(item => item?.method);
  } catch { return null; }
}
function retryAfterMs(response) {
  const header = response.headers?.get?.('retry-after');
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, 10_000) : 0;
}
export const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Wraps fetch with a deadline and the retry policy. Reads are retried up to maxRetries times after a 429, a 5xx, a
// timeout, or a dropped connection, with exponential backoff and jitter. The delay honors Retry-After (capped at 10 s).
export function createRpcFetch({ fetchImpl = globalThis.fetch, timeoutMs = 15_000, maxRetries = 3, baseDelayMs = 250, maxDelayMs = 8_000, sleep = defaultSleep, random = Math.random, onRetry } = {}) {
  const delayFor = (attempt, response) => {
    const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    return Math.max(Math.round(backoff * (0.5 + random() * 0.5)), response ? retryAfterMs(response) : 0);
  };
  return async function rpcFetch(input, init = {}) {
    const methods = methodsOf(init.body);
    const isWrite = methods === null || methods.some(method => WRITE_METHODS.has(method));
    for (let attempt = 0; ; attempt += 1) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      let response;
      try {
        // Redirects are refused: a redirect could move the request, and any key in it, to another host.
        response = await fetchImpl(input, { ...init, signal, redirect: 'error' });
      } catch (error) {
        if (init.signal?.aborted) throw error;
        const message = timeout.aborted ? `The Solana RPC did not respond within ${timeoutMs} ms.` : null;
        if (isWrite || attempt >= maxRetries) throw message ? new Error(message, { cause: error }) : error;
        onRetry?.({ attempt, reason: message ?? error?.message });
        await sleep(delayFor(attempt));
        continue;
      }
      const retryable = response.status === 429 || (response.status >= 500 && !isWrite);
      if (!retryable || attempt >= maxRetries) return response;
      // Release the connection before the next attempt.
      try { await response.arrayBuffer(); } catch { /* The body is not needed. */ }
      onRetry?.({ attempt, reason: `HTTP ${response.status}` });
      await sleep(delayFor(attempt, response));
    }
  };
}

// ---- Genesis verification --------------------------------------------------------------------------------------------

function realClusterOf(hash) {
  return Object.entries(REAL_CLUSTERS).find(([, known]) => known === hash)?.[0] ?? null;
}

// Reads the RPC genesis hash and compares it with the network. devnet and mainnet-beta must match exactly. localnet must
// not be any real cluster. A timeout, an RPC error, or a mismatch throws a clear error and the caller must not start.
export async function verifyGenesis(config, { fetchImpl = globalThis.fetch, timeoutMs = 10_000, maxRetries = 2, sleep, url } = {}) {
  const rpcFetch = createRpcFetch({ fetchImpl, timeoutMs, maxRetries, ...(sleep ? { sleep } : {}) });
  let hash;
  try {
    const response = await rpcFetch(url ?? config.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash', params: [] }) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    if (body?.error) throw new Error(body.error.message || 'the RPC returned an error');
    hash = body?.result;
  } catch (error) {
    throw new Error(`Could not read the genesis hash from the Solana RPC at ${config.rpcLabel}: ${config.scrub(error?.message ?? error).replace(/[.\s]+$/, '')}. Refusing to start.`, { cause: error });
  }
  if (typeof hash !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(hash)) throw new Error(`The Solana RPC at ${config.rpcLabel} returned an invalid genesis hash. Refusing to start.`);
  if (config.expectedGenesis) {
    if (hash !== config.expectedGenesis) {
      const actual = realClusterOf(hash);
      throw new Error(`The Solana RPC at ${config.rpcLabel} reports genesis hash ${hash}${actual ? ` (${actual})` : ''}, which is not ${config.network} (expected ${config.expectedGenesis}). Refusing to start.`);
    }
  } else {
    const real = realClusterOf(hash);
    if (real) throw new Error(`The Solana RPC at ${config.rpcLabel} is the ${real} cluster, but DEADLINE_NETWORK is localnet. Refusing to start.`);
  }
  return hash;
}
