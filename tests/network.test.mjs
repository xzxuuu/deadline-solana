// The network configuration module with a mocked fetch. Nothing here opens a socket or reads a key.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Keypair } from '@solana/web3.js';
import {
  networkConfig, verifyGenesis, createRpcFetch, makeScrubber, localDirFrom, deploymentMode, CHAIN_IDS, GENESIS_HASHES, ROOT,
} from '../chain/network.mjs';
import { createChain } from '../chain/client.mjs';

const PROGRAM = Keypair.generate().publicKey.toBase58();
const SECRET = 'KEYabc123def456ghi789';
const LOCAL_GENESIS = Keypair.generate().publicKey.toBase58();
const MAINNET_RPC = `https://rpc.example.com/v2/${SECRET}`;
const mainnet = (extra = {}) => ({ DEADLINE_MODE: 'public', DEADLINE_NETWORK: 'mainnet-beta', SOLANA_RPC_URL: MAINNET_RPC, DEADLINE_PROGRAM_ID: PROGRAM, ...extra });

// A fetch that answers JSON-RPC with the handler's value, a Response, or a thrown error. It records every call.
function mockFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ url, method: body.method, body });
    const value = await handler(body, calls.length);
    if (value instanceof Response) return value;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: value }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  fn.calls = calls;
  return fn;
}
const noSleep = async () => {};

test('mode defaults to public and accepts only lab or public', () => {
  assert.equal(deploymentMode(undefined), 'public');
  assert.equal(deploymentMode('lab'), 'lab');
  for (const bad of ['', 'Public', 'mainnet', ' lab']) assert.throws(() => deploymentMode(bad), /DEADLINE_MODE must be "lab" or "public"/);
});

test('the wallet chain ids and genesis hashes are fixed', () => {
  assert.deepEqual(CHAIN_IDS, { localnet: 'solana:localnet', devnet: 'solana:devnet', 'mainnet-beta': 'solana:mainnet' });
  assert.equal(GENESIS_HASHES['mainnet-beta'], '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
  assert.equal(GENESIS_HASHES.devnet, 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
});

test('mainnet-beta needs an https RPC, a program id, and reports the wallet chain id', () => {
  const config = networkConfig(mainnet());
  assert.equal(config.network, 'mainnet-beta');
  assert.equal(config.chain, 'solana:mainnet');
  assert.equal(config.expectedGenesis, '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
  assert.equal(config.programId, PROGRAM);
  assert.equal(config.priorityFeeMicroLamports, 0);
  assert.equal(config.computeUnitLimit, 200000);
  assert.equal(config.explorerBase, 'https://explorer.solana.com');
  assert.equal(config.rpcLabel, 'https://rpc.example.com/');
});

test('http RPC is refused for mainnet-beta and devnet, even on localhost', () => {
  for (const network of ['mainnet-beta', 'devnet']) {
    assert.throws(() => networkConfig(mainnet({ DEADLINE_NETWORK: network, SOLANA_RPC_URL: 'http://rpc.example.com/key' })), /must be an https URL/);
    assert.throws(() => networkConfig(mainnet({ DEADLINE_NETWORK: network, SOLANA_RPC_URL: 'http://127.0.0.1:8899' })), /must be an https URL/);
  }
  assert.doesNotThrow(() => networkConfig(mainnet({ DEADLINE_NETWORK: 'devnet', SOLANA_RPC_URL: 'https://devnet.example.com/' })));
});

test('devnet and mainnet-beta have no default RPC', () => {
  for (const network of ['mainnet-beta', 'devnet']) {
    const env = mainnet({ DEADLINE_NETWORK: network }); delete env.SOLANA_RPC_URL;
    assert.throws(() => networkConfig(env), /SOLANA_RPC_URL is required/);
    assert.throws(() => networkConfig({ ...env, SOLANA_RPC_URL: '   ' }), /SOLANA_RPC_URL is required/);
  }
});

test('public mode refuses a missing, malformed, or default program id on every network', () => {
  for (const network of ['localnet', 'devnet', 'mainnet-beta']) {
    const base = mainnet({ DEADLINE_NETWORK: network, ...(network === 'localnet' ? { SOLANA_RPC_URL: 'http://127.0.0.1:8899' } : {}) });
    const missing = { ...base }; delete missing.DEADLINE_PROGRAM_ID;
    assert.throws(() => networkConfig(missing), /DEADLINE_PROGRAM_ID/, network);
    assert.throws(() => networkConfig({ ...base, DEADLINE_PROGRAM_ID: 'not-an-address' }), /DEADLINE_PROGRAM_ID must be a Solana address/);
    assert.throws(() => networkConfig({ ...base, DEADLINE_PROGRAM_ID: '11111111111111111111111111111111' }), /DEADLINE_PROGRAM_ID must be a Solana address/);
  }
});

test('localnet accepts only a localhost RPC, in both modes, and defaults to the local validator', () => {
  const publicLocal = { DEADLINE_MODE: 'public', DEADLINE_PROGRAM_ID: PROGRAM };
  assert.equal(networkConfig(publicLocal).network, 'localnet');
  assert.equal(networkConfig(publicLocal).chain, 'solana:localnet');
  assert.equal(networkConfig(publicLocal).rpcLabel, 'http://127.0.0.1:18899/');
  assert.equal(networkConfig(publicLocal).explorerBase, null);
  for (const url of ['http://localhost:8899', 'http://127.0.0.1:38899', 'http://[::1]:8899']) assert.doesNotThrow(() => networkConfig({ ...publicLocal, SOLANA_RPC_URL: url }), url);
  for (const url of ['https://api.mainnet-beta.solana.com', 'http://192.168.1.5:8899', 'http://localhost.evil.com:8899']) {
    assert.throws(() => networkConfig({ ...publicLocal, SOLANA_RPC_URL: url }), /localhost Solana RPC/, url);
    assert.throws(() => networkConfig({ DEADLINE_MODE: 'lab', SOLANA_RPC_URL: url }), /localhost Solana RPC/, url);
  }
});

test('lab mode runs only on localnet, and needs no program id', () => {
  assert.equal(networkConfig({ DEADLINE_MODE: 'lab' }).lab, true);
  for (const network of ['devnet', 'mainnet-beta']) assert.throws(() => networkConfig({ DEADLINE_MODE: 'lab', DEADLINE_NETWORK: network, SOLANA_RPC_URL: 'https://rpc.example.com/' }), /Lab mode runs only on localnet/);
  assert.throws(() => networkConfig({ DEADLINE_MODE: 'lab', DEADLINE_NETWORK: 'testnet' }), /DEADLINE_NETWORK must be/);
});

test('priority fee, compute limit, and explorer base are validated', () => {
  const config = networkConfig(mainnet({ PRIORITY_FEE_MICROLAMPORTS: '2500', COMPUTE_UNIT_LIMIT: '150000', DEADLINE_EXPLORER_BASE: 'https://solscan.io/' }));
  assert.equal(config.priorityFeeMicroLamports, 2500);
  assert.equal(config.computeUnitLimit, 150000);
  assert.equal(config.explorerBase, 'https://solscan.io');
  assert.equal(networkConfig(mainnet({ DEADLINE_EXPLORER_BASE: 'none' })).explorerBase, null);
  assert.equal(networkConfig(mainnet({ DEADLINE_NETWORK: 'devnet' })).explorerBase, 'https://explorer.solana.com');
  for (const [name, value] of [['PRIORITY_FEE_MICROLAMPORTS', '-1'], ['PRIORITY_FEE_MICROLAMPORTS', '1.5'], ['PRIORITY_FEE_MICROLAMPORTS', '1e3'], ['PRIORITY_FEE_MICROLAMPORTS', '999999999999'], ['COMPUTE_UNIT_LIMIT', '0'], ['COMPUTE_UNIT_LIMIT', '1400001'], ['COMPUTE_UNIT_LIMIT', 'abc']]) {
    assert.throws(() => networkConfig(mainnet({ [name]: value })), new RegExp(name), `${name}=${value}`);
  }
  for (const value of ['http://explorer.example.com', 'https://explorer.example.com/?x=1', 'nonsense']) assert.throws(() => networkConfig(mainnet({ DEADLINE_EXPLORER_BASE: value })), /DEADLINE_EXPLORER_BASE/);
});

test('DEADLINE_LOCAL_DIR relocates the local directory, and the default is ROOT/.local', () => {
  assert.equal(localDirFrom({}), path.join(ROOT, '.local'));
  assert.equal(localDirFrom({ DEADLINE_LOCAL_DIR: '' }), path.join(ROOT, '.local'));
  assert.equal(localDirFrom({ DEADLINE_LOCAL_DIR: '/private/tmp/scratch/local' }), '/private/tmp/scratch/local');
  assert.equal(networkConfig({ DEADLINE_MODE: 'lab', DEADLINE_LOCAL_DIR: '/private/tmp/x' }).localDir, '/private/tmp/x');
});

test('the RPC URL never appears in the configuration, its label, or a JSON dump', () => {
  const config = networkConfig(mainnet());
  assert.equal(config.rpcUrl, MAINNET_RPC, 'The full URL is still available to the adapter.');
  assert.ok(!Object.keys(config).includes('rpcUrl'));
  assert.ok(!JSON.stringify(config).includes(SECRET));
  assert.ok(!config.rpcLabel.includes(SECRET));
  assert.throws(() => networkConfig(mainnet({ SOLANA_RPC_URL: `not a url ${SECRET}` })), error => error.message === 'SOLANA_RPC_URL is not a valid URL.');
});

test('the scrubber removes the URL, its path, query values, and credentials from text', () => {
  const scrub = makeScrubber('https://user:pass1234@rpc.example.com/v2/KEYabc123def456ghi789?api-key=QUERYSECRET99');
  const text = scrub('failed: https://user:pass1234@rpc.example.com/v2/KEYabc123def456ghi789?api-key=QUERYSECRET99 and /v2/KEYabc123def456ghi789 and QUERYSECRET99 and pass1234');
  for (const secret of ['KEYabc123def456ghi789', 'QUERYSECRET99', 'pass1234']) assert.ok(!text.includes(secret), `${secret} leaked: ${text}`);
  assert.equal(makeScrubber('http://127.0.0.1:8899')('plain text'), 'plain text');
});

test('genesis verification passes the right hash for mainnet-beta and devnet', async () => {
  for (const network of ['mainnet-beta', 'devnet']) {
    const config = networkConfig(mainnet({ DEADLINE_NETWORK: network }));
    const fetchImpl = mockFetch(() => GENESIS_HASHES[network]);
    assert.equal(await verifyGenesis(config, { fetchImpl }), GENESIS_HASHES[network]);
    assert.equal(fetchImpl.calls[0].url, MAINNET_RPC);
    assert.equal(fetchImpl.calls[0].method, 'getGenesisHash');
  }
});

test('a genesis mismatch is refused, and the message holds no key', async () => {
  const config = networkConfig(mainnet());
  const devnetHash = GENESIS_HASHES.devnet;
  await assert.rejects(() => verifyGenesis(config, { fetchImpl: mockFetch(() => devnetHash) }), error => {
    assert.match(error.message, /reports genesis hash EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG \(devnet\), which is not mainnet-beta/);
    assert.match(error.message, /expected 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d/);
    assert.match(error.message, /Refusing to start/);
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
  await assert.rejects(() => verifyGenesis(networkConfig(mainnet({ DEADLINE_NETWORK: 'devnet' })), { fetchImpl: mockFetch(() => GENESIS_HASHES['mainnet-beta']) }), /\(mainnet-beta\), which is not devnet/);
  await assert.rejects(() => verifyGenesis(config, { fetchImpl: mockFetch(() => LOCAL_GENESIS) }), /not mainnet-beta/);
});

test('a localnet RPC that is a real cluster is refused', async () => {
  const config = networkConfig({ DEADLINE_MODE: 'lab' });
  await assert.rejects(() => verifyGenesis(config, { fetchImpl: mockFetch(() => GENESIS_HASHES['mainnet-beta']) }), /is the mainnet-beta cluster, but DEADLINE_NETWORK is localnet/);
  await assert.rejects(() => verifyGenesis(config, { fetchImpl: mockFetch(() => '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY') }), /is the testnet cluster/);
  assert.equal(await verifyGenesis(config, { fetchImpl: mockFetch(() => LOCAL_GENESIS) }), LOCAL_GENESIS);
});

test('genesis verification fails clearly on a timeout, an RPC error, an HTTP error, and a bad value', async () => {
  const config = networkConfig(mainnet());
  const hang = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  await assert.rejects(() => verifyGenesis(config, { fetchImpl: hang, timeoutMs: 30, maxRetries: 0 }), /Could not read the genesis hash from the Solana RPC at https:\/\/rpc\.example\.com\/: The Solana RPC did not respond within 30 ms\. Refusing to start/);
  await assert.rejects(() => verifyGenesis(config, { fetchImpl: mockFetch(() => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'Node is unhealthy' } }), { status: 200 })), maxRetries: 0 }), /Node is unhealthy/);
  const server500 = mockFetch(() => new Response('upstream error', { status: 503 }));
  await assert.rejects(() => verifyGenesis(config, { fetchImpl: server500, maxRetries: 2, sleep: noSleep }), /HTTP 503/);
  assert.equal(server500.calls.length, 3, 'A 5xx is retried twice before it is refused.');
  await assert.rejects(() => verifyGenesis(config, { fetchImpl: mockFetch(() => 12345) }), /invalid genesis hash/);
  await assert.rejects(() => verifyGenesis(config, { fetchImpl: () => Promise.reject(new Error(`connect failed to ${MAINNET_RPC}`)), maxRetries: 0 }), error => !error.message.includes(SECRET) && /Refusing to start/.test(error.message));
});

test('createChain refuses an unsafe configuration before any request or key access', async () => {
  const never = mockFetch(() => { throw new Error('No request is allowed here.'); });
  await assert.rejects(() => createChain({ mode: 'public', env: mainnet({ SOLANA_RPC_URL: 'http://rpc.example.com/' }), fetchImpl: never }), /must be an https URL for mainnet-beta/);
  const noProgram = mainnet(); delete noProgram.DEADLINE_PROGRAM_ID;
  await assert.rejects(() => createChain({ mode: 'public', env: noProgram, fetchImpl: never }), /DEADLINE_PROGRAM_ID/);
  await assert.rejects(() => createChain({ mode: 'lab', env: mainnet({ DEADLINE_MODE: 'lab' }), fetchImpl: never }), /Lab mode runs only on localnet/);
  await assert.rejects(() => createChain({ mode: 'public', env: { SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com', DEADLINE_PROGRAM_ID: PROGRAM }, fetchImpl: never }), /localhost Solana RPC/);
  await assert.rejects(() => createChain({ mode: 'mainnet', env: {}, fetchImpl: never }), /DEADLINE_MODE must be/);
  assert.equal(never.calls.length, 0);
});

test('createChain refuses to start on a genesis mismatch, before it reads the program or any account', async () => {
  const fetchImpl = mockFetch(method => {
    if (method.method === 'getVersion') return { 'solana-core': '2.0.0' };
    if (method.method === 'getGenesisHash') return GENESIS_HASHES.devnet;
    throw new Error(`Unexpected ${method.method}`);
  });
  await assert.rejects(() => createChain({ mode: 'public', env: mainnet(), fetchImpl }), error => /not mainnet-beta/.test(error.message) && !error.message.includes(SECRET));
  assert.deepEqual(fetchImpl.calls.map(call => call.method), ['getVersion', 'getGenesisHash']);
});

test('an unreachable remote RPC is reported with the label, never the key', async () => {
  const fetchImpl = () => Promise.reject(new TypeError(`fetch failed for ${MAINNET_RPC}`));
  await assert.rejects(() => createChain({ mode: 'public', env: mainnet({ RPC_MAX_RETRIES: '0' }), fetchImpl }), error => /The Solana RPC at https:\/\/rpc\.example\.com\/ is unavailable/.test(error.message) && !error.message.includes(SECRET));
});

// ---- Retry policy ----

test('reads are retried on 429 with Retry-After, and on 5xx with exponential backoff', async () => {
  const delays = [];
  let attempt = 0;
  const fetchImpl = mockFetch(() => {
    attempt += 1;
    if (attempt === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '2' } });
    if (attempt === 2) return new Response('bad gateway', { status: 502 });
    if (attempt === 3) return new Response('unavailable', { status: 503 });
    return 'ok';
  });
  const rpc = createRpcFetch({ fetchImpl, maxRetries: 3, baseDelayMs: 100, random: () => 1, sleep: async ms => { delays.push(ms); } });
  const response = await rpc('https://rpc.example.com/', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [] }) });
  assert.equal(response.status, 200);
  assert.equal(fetchImpl.calls.length, 4);
  assert.deepEqual(delays, [2000, 200, 400], 'Retry-After wins over the first backoff; then 100 x 2 and 100 x 4.');
});

test('a read gives up after maxRetries and returns the last response', async () => {
  const fetchImpl = mockFetch(() => new Response('down', { status: 500 }));
  const rpc = createRpcFetch({ fetchImpl, maxRetries: 2, sleep: noSleep });
  const response = await rpc('https://rpc.example.com/', { method: 'POST', body: JSON.stringify({ id: 1, method: 'getBalance' }) });
  assert.equal(response.status, 500);
  assert.equal(fetchImpl.calls.length, 3);
});

test('a dropped connection is retried for reads', async () => {
  let attempt = 0;
  const fetchImpl = async (url, init) => {
    attempt += 1;
    if (attempt < 3) throw new TypeError('fetch failed');
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 7 }), { status: 200 });
  };
  const rpc = createRpcFetch({ fetchImpl, maxRetries: 3, sleep: noSleep });
  const response = await rpc('https://rpc.example.com/', { method: 'POST', body: JSON.stringify({ id: 1, method: 'getSlot' }) });
  assert.equal((await response.json()).result, 7);
  assert.equal(attempt, 3);
});

test('sendTransaction is never retried on a 5xx or a dropped connection, but a 429 is retried', async () => {
  const send = JSON.stringify({ id: 1, method: 'sendTransaction', params: ['AAAA'] });
  const fiveHundred = mockFetch(() => new Response('boom', { status: 500 }));
  const response = await createRpcFetch({ fetchImpl: fiveHundred, maxRetries: 3, sleep: noSleep })('https://rpc.example.com/', { method: 'POST', body: send });
  assert.equal(response.status, 500);
  assert.equal(fiveHundred.calls.length, 1, 'A 5xx may follow execution, so a write is sent once.');
  let drops = 0;
  const dropped = async () => { drops += 1; throw new TypeError('fetch failed'); };
  await assert.rejects(() => createRpcFetch({ fetchImpl: dropped, maxRetries: 3, sleep: noSleep })('https://rpc.example.com/', { method: 'POST', body: send }), /fetch failed/);
  assert.equal(drops, 1);
  let limited = 0;
  const throttled = mockFetch(() => (++limited < 3 ? new Response('slow down', { status: 429 }) : 'sig'));
  assert.equal((await createRpcFetch({ fetchImpl: throttled, maxRetries: 3, sleep: noSleep })('https://rpc.example.com/', { method: 'POST', body: send })).status, 200);
  assert.equal(limited, 3, 'A 429 refused the request before it ran, so it is retried.');
  const unparseable = mockFetch(() => new Response('boom', { status: 500 }));
  unparseable.calls.length = 0;
  const odd = async () => { unparseable.calls.push(1); return new Response('boom', { status: 500 }); };
  await createRpcFetch({ fetchImpl: odd, maxRetries: 3, sleep: noSleep })('https://rpc.example.com/', { method: 'POST', body: 'not json' });
  assert.equal(unparseable.calls.length, 1, 'A body that cannot be classified is treated as a write.');
});

test('a request that exceeds the timeout fails with a clear message, and reads are retried first', async () => {
  let attempts = 0;
  const hang = (url, init) => { attempts += 1; return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))); };
  const rpc = createRpcFetch({ fetchImpl: hang, timeoutMs: 20, maxRetries: 1, sleep: noSleep });
  await assert.rejects(() => rpc('https://rpc.example.com/', { method: 'POST', body: JSON.stringify({ id: 1, method: 'getSlot' }) }), /did not respond within 20 ms/);
  assert.equal(attempts, 2);
});
