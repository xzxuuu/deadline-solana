// The HTTP app, started as a child process against a fake JSON-RPC node. These tests cover the read API for wallet-signed
// trading, strict validation, rate limits, caching, the lab-only POST routes, static routes, serving headers, the Host
// allowlist, proxy trust, health, and vault reconciliation. No validator is needed and nothing reaches a real cluster.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair, PublicKey, Transaction, SystemProgram } from '@solana/web3.js';
import { createAtaIdempotentInstruction, tradeInstruction, buybackInstruction, settleInstruction, ataAddress, deriveAddresses, STATE_SIZE, TOKEN_PROGRAM_ID } from '../chain/instructions.mjs';
import { base58Encode } from '../chain/base58.mjs';
import { GENESIS_HASHES } from '../chain/network.mjs';
import { startMarket, startApp, request, eventually, ROOT, RENT_352, stateData } from './fake-rpc.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-server-'));
const SECRET = 'SECRETPATHKEY12345';
const STATE = { realSol: 49_850_000n, pot: 150_000n, reserve: 30_000n };
let market, publicApp, proxyApp, plainApp, labApp, labLimitedApp, rpcUrl;
const published = [];
const baseEnv = (extra = {}) => ({
  DEADLINE_MODE: 'public', DEADLINE_NETWORK: 'localnet', SOLANA_RPC_URL: rpcUrl, DEADLINE_PROGRAM_ID: market.programId,
  DEADLINE_LOCAL_DIR: path.join(scratch, 'public'), STATE_REFRESH_MS: '250', RPC_MAX_RETRIES: '0', ...extra,
});
const get = (app, route, options) => request(app.base, route, options);
const json = async (app, route, options) => { const response = await get(app, route, options); published.push(response.text); return response; };

before(async () => {
  market = await startMarket({ state: STATE });
  rpcUrl = `${market.rpc.url}/${SECRET}`;
  // The lab needs the program keypair file its adapter reads.
  const labDir = path.join(scratch, 'lab');
  fs.mkdirSync(path.join(labDir, 'program'), { recursive: true });
  fs.writeFileSync(path.join(labDir, 'program', 'onebuy_local-keypair.json'), JSON.stringify([...market.keys.program.secretKey]), { mode: 0o600 });
  const settled = await Promise.allSettled([
    startApp(baseEnv()),
    startApp(baseEnv({ TRUST_PROXY: '1', DEADLINE_PUBLIC_HOSTS: 'deadline.example.com', CHAIN_RATE_LIMIT_PER_MINUTE: '4' })),
    startApp(baseEnv({ CHAIN_RATE_LIMIT_PER_MINUTE: '3' })),
    startApp(baseEnv({ DEADLINE_MODE: 'lab', DEADLINE_LOCAL_DIR: labDir, LAB_RATE_LIMIT_PER_MINUTE: '1000' })),
    startApp(baseEnv({ DEADLINE_MODE: 'lab', DEADLINE_LOCAL_DIR: labDir, LAB_RATE_LIMIT_PER_MINUTE: '5' })),
  ]);
  [publicApp, proxyApp, plainApp, labApp, labLimitedApp] = settled.map(result => result.value);
  const failed = settled.find(result => result.status === 'rejected');
  if (failed) { await closeAll(); throw failed.reason; }
});
async function closeAll() {
  await Promise.all([publicApp, proxyApp, plainApp, labApp, labLimitedApp].map(app => app?.close()));
  await market?.rpc.stop();
  fs.rmSync(scratch, { recursive: true, force: true });
}
after(closeAll);

const ADDRESS = Keypair.generate().publicKey.toBase58();
const MARKET_KEYS = ['mode', 'network', 'chain', 'programId', 'stateAddress', 'mint', 'pool', 'creator', 'treasury', 'buybackAuthority', 'decimals', 'minBuyLamports', 'feeBps', 'roundMs', 'priorityFeeMicroLamports', 'computeUnitLimit', 'chainTime', 'roundStart', 'endsAt', 'round', 'leader', 'winnerAccount', 'virtualSol', 'virtualTokens', 'realSol', 'pot', 'reserve', 'poolTokens', 'explorerBase', 'fetchedAt'];

// ---- /api/market ----

test('/api/market returns exactly the documented fields with big numbers as decimal strings', async () => {
  const { status, result, headers } = await json(publicApp, '/api/market');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(result).sort(), [...MARKET_KEYS].sort());
  assert.equal(headers['cache-control'], 'no-store');
  assert.deepEqual([result.mode, result.network, result.chain], ['public', 'localnet', 'solana:localnet']);
  assert.equal(result.programId, market.programId);
  assert.equal(result.stateAddress, deriveAddresses(market.programId).state.toBase58());
  assert.equal(result.mint, market.keys.mint.publicKey.toBase58());
  assert.equal(result.pool, market.keys.pool.publicKey.toBase58());
  assert.equal(result.creator, market.keys.creator.publicKey.toBase58());
  assert.equal(result.buybackAuthority, market.keys.buyback.publicKey.toBase58());
  assert.deepEqual([result.decimals, result.minBuyLamports, result.feeBps, result.roundMs], [6, '50000000', 30, 30000]);
  assert.deepEqual([result.priorityFeeMicroLamports, result.computeUnitLimit], [0, 200000]);
  assert.equal(result.leader, null);
  assert.equal(result.winnerAccount, result.creator, 'With no leader, the creator account receives the old round reward.');
  for (const field of ['virtualSol', 'virtualTokens', 'realSol', 'pot', 'reserve', 'poolTokens']) assert.match(result[field], /^\d+$/, field);
  assert.deepEqual([result.virtualSol, result.virtualTokens, result.realSol, result.pot, result.reserve, result.poolTokens], ['30000000000', '1073000000000000', '49850000', '150000', '30000', '1000000000000000']);
  assert.equal(result.endsAt - result.roundStart, 30000);
  assert.equal(result.roundStart, market.roundStart * 1000);
  assert.equal(result.chainTime, (market.roundStart + 5) * 1000);
  assert.equal(result.round, market.roundStart / 30);
  assert.equal(result.explorerBase, null);
  assert.ok(Math.abs(result.fetchedAt - Date.now()) < 5000);
});

test('/api/market names the leader as the winner account once there is one', async () => {
  const leader = Keypair.generate().publicKey;
  const { stateAddress } = market;
  const before = market.rpc.accounts.get(stateAddress.toBase58());
  market.rpc.setAccount(stateAddress, { owner: market.keys.program.publicKey, lamports: before.lamports, data: stateData({ ...market.state, ...STATE, leader }) });
  try {
    const result = await eventually(async () => { const { result } = await json(publicApp, '/api/market'); return result.leader === leader.toBase58() ? result : null; });
    assert.equal(result.winnerAccount, leader.toBase58());
  } finally { market.rpc.accounts.set(stateAddress.toBase58(), before); }
  await eventually(async () => (await json(publicApp, '/api/market')).result.leader === null);
});

test('/api/state and /api/quote still answer in public mode, with no wallets and no RPC URL path', async () => {
  const state = await json(publicApp, '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.result.mode, 'public');
  assert.deepEqual(state.result.wallets, []);
  assert.equal(state.result.network, 'localnet');
  assert.equal(state.result.rpcUrl, `${new URL(market.rpc.url).origin}/`);
  assert.equal((await json(publicApp, '/api/quote?side=buy&amount=0.05&slippage=5')).status, 200);
});

// ---- /api/chain/* ----

test('/api/chain/blockhash returns a blockhash and a last valid block height', async () => {
  const { status, result } = await json(publicApp, '/api/chain/blockhash');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(result).sort(), ['blockhash', 'currentBlockHeight', 'lastValidBlockHeight']);
  assert.equal(new PublicKey(result.blockhash).toBytes().length, 32);
  assert.equal(result.lastValidBlockHeight, 1150);
  assert.equal((await get(publicApp, '/api/chain/blockhash?x=1')).status, 400);
});

test('a balance read with fresh=1 skips the two-second cache, and any other fresh value is refused', async () => {
  const address = Keypair.generate().publicKey;
  market.rpc.setAccount(address, { lamports: 1_000_000_000 });
  assert.deepEqual((await json(publicApp, `/api/chain/balance?address=${address.toBase58()}`)).result, { lamports: '1000000000' });
  market.rpc.setAccount(address, { lamports: 2_000_000_000 });
  assert.deepEqual((await json(publicApp, `/api/chain/balance?address=${address.toBase58()}`)).result, { lamports: '1000000000' }, 'the cache still answers inside its window');
  assert.deepEqual((await json(publicApp, `/api/chain/balance?address=${address.toBase58()}&fresh=1`)).result, { lamports: '2000000000' });
  assert.equal((await json(publicApp, `/api/chain/token-balance?owner=${address.toBase58()}&fresh=1`)).status, 200);
  for (const value of ['0', 'true', '']) assert.equal((await json(publicApp, `/api/chain/balance?address=${address.toBase58()}&fresh=${value}`)).status, 400, `fresh=${value}`);
  assert.equal((await json(publicApp, `/api/chain/blockhash?fresh=1`)).status, 400, 'blockhash has no fresh option');
});

test('/api/chain/balance returns lamports as a decimal string and validates the address strictly', async () => {
  const address = Keypair.generate().publicKey;
  market.rpc.setAccount(address, { lamports: 1_234_567_890 });
  const ok = await json(publicApp, `/api/chain/balance?address=${address.toBase58()}`);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.result, { lamports: '1234567890' });
  const bad = ['', 'abc', '1', 'O'.repeat(44), '0'.repeat(32), `${address.toBase58()}x`, `${address.toBase58()}%00`, 'z'.repeat(60), '%20', "'; drop table", '../etc/passwd'];
  for (const value of bad) {
    const response = await get(publicApp, `/api/chain/balance?address=${encodeURIComponent(value)}`);
    assert.equal(response.status, 400, `address=${value}`);
    assert.equal(typeof response.result.error, 'string');
    assert.ok(!response.result.error.includes(value) || value === '', 'The error never echoes the input.');
  }
  assert.equal((await get(publicApp, '/api/chain/balance')).status, 400);
  assert.equal((await get(publicApp, `/api/chain/balance?address=${address.toBase58()}&address=${ADDRESS}`)).status, 400);
  assert.equal((await get(publicApp, `/api/chain/balance?address=${address.toBase58()}&extra=1`)).status, 400);
});

test('/api/chain/token-balance reports the associated token account of the market mint', async () => {
  const owner = Keypair.generate().publicKey;
  const ata = ataAddress(owner, market.keys.mint.publicKey);
  const missing = await json(publicApp, `/api/chain/token-balance?owner=${owner.toBase58()}`);
  assert.deepEqual(missing.result, { ata: ata.toBase58(), exists: false, amount: '0' });
  const data = Buffer.alloc(165); data.writeBigUInt64LE(18_000_000_000_000_000n, 64);
  market.rpc.setAccount(ata, { owner: TOKEN_PROGRAM_ID, data, lamports: 2_039_280 });
  const held = await eventually(async () => { const r = await json(publicApp, `/api/chain/token-balance?owner=${owner.toBase58()}`); return r.result.exists ? r : null; }, { timeoutMs: 6000 });
  assert.deepEqual(held.result, { ata: ata.toBase58(), exists: true, amount: '18000000000000000' }, 'Amounts above 2^53 stay exact.');
  assert.equal((await get(publicApp, '/api/chain/token-balance?owner=nope')).status, 400);
  assert.equal((await get(publicApp, '/api/chain/token-balance')).status, 400);
  assert.equal((await get(publicApp, `/api/chain/token-balance?address=${owner.toBase58()}`)).status, 400);
});

test('/api/chain/signature maps every status and validates the signature', async () => {
  const signature = base58Encode(Uint8Array.from({ length: 64 }, (_, i) => (i * 3 + 1) % 256));
  const notFound = await json(publicApp, `/api/chain/signature?signature=${signature}`);
  assert.deepEqual(notFound.result, { signature, status: 'not_found', err: null });
  const cases = [['processed', null, 'processed'], ['confirmed', null, 'confirmed'], ['finalized', null, 'finalized'], ['confirmed', { InstructionError: [0, { Custom: 6 }] }, 'failed']];
  for (const [index, [level, err, expected]] of cases.entries()) {
    const one = base58Encode(Uint8Array.from({ length: 64 }, (_, i) => (i + 40 * (index + 1)) % 256));
    market.rpc.signatures.set(one, { slot: 5, confirmations: 1, err, confirmationStatus: level });
    const response = await json(publicApp, `/api/chain/signature?signature=${one}`);
    assert.deepEqual(response.result, { signature: one, status: expected, err }, level);
  }
  for (const value of ['', 'short', 'x'.repeat(88), ADDRESS, `${signature}1111`, '0'.repeat(88)]) assert.equal((await get(publicApp, `/api/chain/signature?signature=${value}`)).status, 400, value);
});

test('an unknown /api/chain route is a 404, and an RPC failure is a 502 with no detail', async () => {
  assert.equal((await get(publicApp, '/api/chain/nothing')).status, 404);
  const address = Keypair.generate().publicKey.toBase58();
  market.rpc.fail('getBalance');
  try {
    const response = await json(publicApp, `/api/chain/balance?address=${address}`);
    assert.equal(response.status, 502);
    assert.doesNotMatch(response.text, /unhealthy|SECRET/);
  } finally { market.rpc.heal('getBalance'); }
});

test('chain reads are cached briefly: repeated requests reach the RPC once', async () => {
  const address = Keypair.generate().publicKey.toBase58();
  const before = market.rpc.count('getBalance');
  for (let i = 0; i < 6; i += 1) assert.equal((await get(publicApp, `/api/chain/balance?address=${address}`)).status, 200);
  assert.equal(market.rpc.count('getBalance') - before, 1);
  const hashes = market.rpc.count('getLatestBlockhash');
  await Promise.all(Array.from({ length: 5 }, () => get(publicApp, '/api/chain/blockhash')));
  assert.ok(market.rpc.count('getLatestBlockhash') - hashes <= 1);
});

test('chain reads are rate limited per client, the limit counts valid requests only, and Retry-After is sent', async () => {
  const address = Keypair.generate().publicKey.toBase58();
  // Invalid requests are refused before they count.
  for (let i = 0; i < 6; i += 1) assert.equal((await get(plainApp, '/api/chain/balance?address=bad')).status, 400);
  const statuses = [];
  for (let i = 0; i < 5; i += 1) statuses.push((await get(plainApp, `/api/chain/balance?address=${address}`)).status);
  assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  const limited = await get(plainApp, `/api/chain/balance?address=${address}`);
  assert.equal(limited.status, 429);
  assert.match(limited.headers['retry-after'], /^\d+$/);
  assert.ok(Number(limited.headers['retry-after']) >= 1 && Number(limited.headers['retry-after']) <= 60);
  // Other API routes are not charged to the chain budget.
  assert.equal((await get(plainApp, '/api/market')).status, 200);
});

test('without TRUST_PROXY, X-Forwarded-For cannot pick a rate-limit bucket', async () => {
  const address = Keypair.generate().publicKey.toBase58();
  const results = [];
  // plainApp's budget is spent, so a new forged address must still be refused.
  for (const forwarded of ['198.51.100.1', '198.51.100.2', '203.0.113.77']) results.push((await get(plainApp, `/api/chain/balance?address=${address}`, { headers: { 'x-forwarded-for': forwarded } })).status);
  assert.deepEqual(results, [429, 429, 429]);
});

test('with TRUST_PROXY=1, the right-most X-Forwarded-For entry is the client, and forging the left entries does nothing', async () => {
  const address = Keypair.generate().publicKey.toBase58();
  const route = `/api/chain/balance?address=${address}`;
  const as = (forwarded) => get(proxyApp, route, { host: 'deadline.example.com', headers: { 'x-forwarded-for': forwarded } });
  assert.deepEqual([(await as('198.51.100.1')).status, (await as('198.51.100.1')).status, (await as('198.51.100.1')).status, (await as('198.51.100.1')).status], [200, 200, 200, 200]);
  assert.equal((await as('198.51.100.1')).status, 429);
  // A client cannot rotate the left entry to escape its bucket: the proxy-added right-most entry still counts.
  assert.equal((await as('9.9.9.9, 198.51.100.1')).status, 429);
  assert.equal((await as('8.8.8.8, 198.51.100.1')).status, 429);
  // A different client behind the proxy has its own bucket.
  assert.equal((await as('198.51.100.2')).status, 200);
});

// ---- Host allowlist, HSTS, headers ----

test('the Host allowlist: a listed public name is answered, others are refused, and localhost still works', async () => {
  assert.equal((await get(proxyApp, '/api/market', { host: 'deadline.example.com' })).status, 200);
  assert.equal((await get(proxyApp, '/api/market', { host: 'Deadline.Example.com:443' })).status, 200);
  assert.equal((await get(proxyApp, '/api/market', { host: 'evil.example.com' })).status, 403);
  assert.equal((await get(proxyApp, '/api/market', { host: 'deadline.example.com.evil.com' })).status, 403);
  assert.equal((await get(proxyApp, '/api/market')).status, 200, 'The loopback Host header of the test client.');
  assert.equal((await get(publicApp, '/api/market', { host: 'deadline.example.com' })).status, 403, 'Without a listed name, a public name is refused.');
  assert.equal((await get(publicApp, '/api/health', { host: 'example.com' })).status, 403);
  assert.equal((await get(publicApp, '/', { host: 'example.com' })).status, 403);
});

test('HSTS is sent only when the request arrived over https through a trusted proxy', async () => {
  const over = await get(proxyApp, '/api/market', { host: 'deadline.example.com', headers: { 'x-forwarded-proto': 'https' } });
  assert.match(over.headers['strict-transport-security'], /max-age=31536000/);
  assert.equal((await get(proxyApp, '/api/market', { host: 'deadline.example.com', headers: { 'x-forwarded-proto': 'http' } })).headers['strict-transport-security'], undefined);
  assert.equal((await get(proxyApp, '/api/market', { host: 'deadline.example.com' })).headers['strict-transport-security'], undefined);
  // Without TRUST_PROXY the header is ignored.
  assert.equal((await get(publicApp, '/api/market', { headers: { 'x-forwarded-proto': 'https' } })).headers['strict-transport-security'], undefined);
});

test('every response carries the strict CSP, Permissions-Policy, COOP, and frame ban; the page is no-cache', async () => {
  for (const route of ['/', '/api/market', '/api/nope', '/missing.js']) {
    const { headers } = await get(publicApp, route);
    const policy = headers['content-security-policy'];
    for (const directive of ["default-src 'self'", "script-src 'self'", "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"]) assert.ok(policy.split(';').map(part => part.trim()).includes(directive), `${route}: ${directive}`);
    assert.equal(headers['x-frame-options'], 'DENY');
    assert.equal(headers['cross-origin-opener-policy'], 'same-origin');
    assert.match(headers['permissions-policy'], /camera=\(\)/);
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['referrer-policy'], 'no-referrer');
  }
  const page = await get(publicApp, '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], 'no-cache');
});

// ---- Static routes ----

test('the page library is served in both modes, cached for one day in public and revalidated in the lab', async () => {
  const web3 = fs.readFileSync(path.join(ROOT, 'node_modules/@solana/web3.js/lib/index.iife.min.js'), 'utf8');
  for (const [app, cache] of [[publicApp, 'public, max-age=86400'], [labApp, 'no-cache']]) {
    const response = await get(app, '/vendor/solana-web3.js');
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /^text\/javascript/);
    assert.equal(response.headers['cache-control'], cache);
    assert.equal(response.text.length, web3.length);
    assert.match(response.text, /solanaWeb3/);
    assert.equal((await get(app, '/vendor/charts.js')).status, 200);
  }
  const tagged = await get(publicApp, '/vendor/solana-web3.js');
  assert.match(tagged.headers.etag, /^W\//);
  assert.equal((await get(publicApp, '/vendor/solana-web3.js', { headers: { 'if-none-match': tagged.headers.etag } })).status, 304);
  assert.equal((await get(publicApp, '/vendor/other.js')).status, 404);
  assert.equal((await get(publicApp, '/vendor/../server/index.mjs')).status, 404);
});

test('/lab-wallet.js is 404 in public mode and served only in the lab', async () => {
  for (const app of [publicApp, proxyApp, plainApp]) {
    const response = await get(app, '/lab-wallet.js');
    assert.equal(response.status, 404);
    assert.deepEqual(Object.keys(response.result), ['error']);
  }
  assert.equal((await get(publicApp, '/lab-anything.js')).status, 404);
  assert.equal((await get(publicApp, '/lab-wallet.js', { method: 'HEAD' })).status, 404);
  const present = fs.existsSync(path.join(ROOT, 'web', 'lab-wallet.js'));
  const labResponse = await get(labApp, '/lab-wallet.js');
  assert.equal(labResponse.status, present ? 200 : 404, present ? 'The lab serves web/lab-wallet.js.' : 'Nothing to serve until web/lab-wallet.js exists.');
  if (present) assert.match(labResponse.headers['content-type'], /javascript/);
});

test('key files, server source, and traversal targets are never served', async () => {
  for (const target of ['/.local/keys/trader-a.json', '/server/index.mjs', '/chain/client.mjs', '/package.json', '/%2e%2e%2fpackage.json', '/..%2f..%2fetc%2fpasswd', '/%2e%2e/%2e%2e/etc/passwd', '/node_modules/@solana/web3.js/package.json']) {
    for (const app of [publicApp, labApp]) {
      const response = await get(app, target);
      assert.ok([403, 404].includes(response.status), `${target}: ${response.status}`);
    }
  }
});

// ---- POST routes ----

test('public mode refuses every POST with 403 before reading the body, including the lab routes', async () => {
  for (const route of ['/api/trade', '/api/demo', '/api/buyback', '/api/lab/airdrop', '/api/lab/relay', '/api/unknown']) {
    for (const app of [publicApp, proxyApp, plainApp]) {
      const response = await json(app, route, { method: 'POST', body: { address: ADDRESS, sol: 1, transaction: 'AAAA', wallet: 0, side: 'buy', amount: '0.05' } });
      assert.equal(response.status, 403, route);
      assert.equal(response.result.error, 'Trading and buyback are disabled in public mode.');
    }
  }
  const malformed = await get(publicApp, '/api/lab/relay', { method: 'POST', rawBody: '{not json', headers: { origin: 'https://example.com', 'sec-fetch-site': 'cross-site' } });
  assert.equal(malformed.status, 403);
  for (const method of ['PUT', 'DELETE', 'PATCH']) assert.equal((await get(publicApp, '/api/market', { method })).status, 405);
  assert.equal(market.rpc.count('sendTransaction'), 0);
  assert.equal(market.rpc.count('requestAirdrop'), 0);
});

const labPost = (route, body, headers = {}) => get(labApp, route, { method: 'POST', body, headers: { origin: labApp.base, ...headers } });

test('lab airdrop: funds an address up to 10 SOL and refuses everything else', async () => {
  const address = Keypair.generate().publicKey.toBase58();
  const before = market.rpc.count('requestAirdrop');
  const ok = await labPost('/api/lab/airdrop', { address, sol: 2.5 });
  assert.equal(ok.status, 200, JSON.stringify(ok.result));
  assert.deepEqual(Object.keys(ok.result).sort(), ['address', 'lamports', 'signature']);
  assert.equal(ok.result.address, address);
  assert.equal(ok.result.lamports, '2500000000');
  assert.equal((await labPost('/api/lab/airdrop', { address, sol: '10' })).status, 200);
  assert.equal(market.rpc.count('requestAirdrop') - before, 2);
  const refusals = [
    [{ address, sol: 10.000000001 }, 'above 10'], [{ address, sol: 11 }, 'above 10'], [{ address, sol: 0 }, 'zero'], [{ address, sol: -1 }, 'negative'], [{ address, sol: '1e1' }, 'exponent'],
    [{ address, sol: 'NaN' }, 'NaN'], [{ address, sol: null }, 'null'], [{ address }, 'no sol'], [{ sol: 1 }, 'no address'], [{ address: 'bad', sol: 1 }, 'bad address'],
    [{ address: 5, sol: 1 }, 'numeric address'], [{ address, sol: 1, extra: true }, 'extra field'], [{ address, sol: [1] }, 'array sol'],
  ];
  for (const [body, label] of refusals) assert.equal((await labPost('/api/lab/airdrop', body)).status, 400, label);
  assert.equal(market.rpc.count('requestAirdrop') - before, 2, 'No refused request reaches the validator.');
  assert.equal((await labPost('/api/lab/airdrop', { address, sol: 1 }, { origin: 'https://example.com' })).status, 403);
  assert.equal((await labPost('/api/lab/airdrop', { address, sol: 1 }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const notJson = await get(labApp, '/api/lab/airdrop', { method: 'POST', rawBody: 'sol=1', headers: { origin: labApp.base } });
  assert.equal(notJson.status, 400);
});

function signedTrade({ instructions, signer = Keypair.generate() }) {
  const transaction = new Transaction({ feePayer: signer.publicKey, recentBlockhash: base58Encode(new Uint8Array(32).fill(9)) }).add(...instructions);
  transaction.sign(signer);
  return { transaction, base64: transaction.serialize().toString('base64'), signer };
}
function buyInstructions(signer, { winner } = {}) {
  const mint = market.keys.mint.publicKey, pool = market.keys.pool.publicKey;
  const ata = ataAddress(signer.publicKey, mint);
  return [
    createAtaIdempotentInstruction({ payer: signer.publicKey, ata, owner: signer.publicKey, mint }),
    tradeInstruction({ programId: market.keys.program.publicKey, wallet: signer.publicKey, mint, pool, userToken: ata, winner: winner ?? market.keys.creator.publicKey, side: 'buy', units: 50_000_000n, minOut: 1n }),
  ];
}

test('lab relay: forwards a fully signed buy to the validator and returns its signature', async () => {
  const signer = Keypair.generate();
  const { base64, transaction } = signedTrade({ signer, instructions: buyInstructions(signer) });
  const before = market.rpc.sent.length;
  const response = await labPost('/api/lab/relay', { transaction: base64 });
  assert.equal(response.status, 200, JSON.stringify(response.result));
  assert.deepEqual(Object.keys(response.result), ['signature']);
  assert.equal(response.result.signature, base58Encode(transaction.signatures[0].signature));
  assert.equal(market.rpc.sent.length - before, 1);
  assert.equal(Buffer.from(market.rpc.sent.at(-1)).toString('base64'), base64, 'The bytes reach the validator unchanged.');
  const status = await get(labApp, `/api/chain/signature?signature=${response.result.signature}`);
  assert.equal(status.result.status, 'confirmed');
});

test('lab relay accepts this program\'s sell and settle, and refuses buyback, other programs, and malformed input', async () => {
  const signer = Keypair.generate();
  const mint = market.keys.mint.publicKey, pool = market.keys.pool.publicKey, program = market.keys.program.publicKey;
  const ata = ataAddress(signer.publicKey, mint);
  const sell = tradeInstruction({ programId: program, wallet: signer.publicKey, mint, pool, userToken: ata, winner: market.keys.creator.publicKey, side: 'sell', units: 1000n, minOut: 0n });
  const settle = settleInstruction({ programId: program, winner: market.keys.creator.publicKey });
  assert.equal((await labPost('/api/lab/relay', { transaction: signedTrade({ signer, instructions: [sell] }).base64 })).status, 200);
  assert.equal((await labPost('/api/lab/relay', { transaction: signedTrade({ signer, instructions: [settle] }).base64 })).status, 200);

  const before = market.rpc.sent.length;
  const buyback = buybackInstruction({ programId: program, authority: signer.publicKey, mint, pool, winner: market.keys.creator.publicKey, amount: 1n, minBurned: 0n });
  const transfer = SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 });
  const unsigned = new Transaction({ feePayer: signer.publicKey, recentBlockhash: base58Encode(new Uint8Array(32).fill(9)) }).add(settle);
  const refusals = [
    [signedTrade({ signer, instructions: [buyback] }).base64, /only buy, sell, and settle/],
    [signedTrade({ signer, instructions: [transfer] }).base64, /does not accept the program/],
    [signedTrade({ signer, instructions: [...buyInstructions(signer), transfer] }).base64, /does not accept the program/],
    [unsigned.serialize({ requireAllSignatures: false }).toString('base64'), /fully signed/],
    [Buffer.alloc(40, 7).toString('base64'), /valid serialized/],
    ['not base64!!', /base64/], ['', /base64/], ['AAA', /base64/], ['A'.repeat(1800), /base64/], [Buffer.alloc(1300, 1).toString('base64'), /1232 bytes|base64/],
  ];
  for (const [transaction, pattern] of refusals) {
    const response = await labPost('/api/lab/relay', { transaction });
    assert.equal(response.status, 400, transaction.slice(0, 30));
    assert.match(response.result.error, pattern);
  }
  assert.equal((await labPost('/api/lab/relay', { transaction: 5 })).status, 400);
  assert.equal((await labPost('/api/lab/relay', {})).status, 400);
  assert.equal((await labPost('/api/lab/relay', { transaction: 'AAAA', extra: 1 })).status, 400);
  assert.equal(market.rpc.sent.length, before, 'A refused transaction never reaches the validator.');
});

test('lab relay reports a validator rejection with the program error and its logs', async () => {
  const signer = Keypair.generate();
  market.rpc.onSend = () => ({ error: { code: -32002, message: 'Transaction simulation failed: Error processing Instruction 1: custom program error: 0x6', data: { err: { InstructionError: [1, { Custom: 6 }] }, logs: ['Program log: slippage'] } } });
  try {
    const response = await labPost('/api/lab/relay', { transaction: signedTrade({ signer, instructions: buyInstructions(signer) }).base64 });
    assert.equal(response.status, 400);
    assert.equal(response.result.error, 'Trade exceeds the requested slippage or is too small.');
    assert.equal(typeof response.result.signature, 'string');
  } finally { market.rpc.onSend = null; }
});

test('lab POST routes are rate limited per client', async () => {
  const statuses = [];
  for (let i = 0; i < 8; i += 1) statuses.push((await get(labLimitedApp, '/api/lab/airdrop', { method: 'POST', body: { address: 'bad', sol: 1 }, headers: { origin: labLimitedApp.base } })).status);
  assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429, 429, 429]);
  const limited = await get(labLimitedApp, '/api/lab/relay', { method: 'POST', body: { transaction: 'AAAA' }, headers: { origin: labLimitedApp.base } });
  assert.equal(limited.status, 429);
  assert.match(limited.headers['retry-after'], /^\d+$/);
});

test('the lab reports its mode on the market route', async () => {
  const { result } = await get(labApp, '/api/market');
  assert.equal(result.mode, 'lab');
  assert.equal(result.network, 'localnet');
});

// ---- Transaction receipts ----

function parsedTransaction(programId, signature) {
  const payer = Keypair.generate().publicKey;
  return {
    slot: 120, blockTime: 1_760_000_000, version: 'legacy',
    meta: { err: null, fee: 5000, preBalances: [10, 10], postBalances: [5, 15], innerInstructions: [], logMessages: [`Program ${programId} invoke [1]`, `Program ${programId} success`], preTokenBalances: [], postTokenBalances: [] },
    transaction: { signatures: [signature], message: { accountKeys: [{ pubkey: payer.toBase58(), signer: true, writable: true }, { pubkey: programId, signer: false, writable: false }], recentBlockhash: base58Encode(new Uint8Array(32).fill(3)), instructions: [{ programId, accounts: [payer.toBase58()], data: '1' }] } },
  };
}

test('/api/transaction serves only this program\'s transactions, and never leaks a foreign one', async () => {
  const mine = base58Encode(Uint8Array.from({ length: 64 }, (_, i) => (i * 5 + 2) % 256));
  const foreign = base58Encode(Uint8Array.from({ length: 64 }, (_, i) => (i * 5 + 3) % 256));
  const unknown = base58Encode(Uint8Array.from({ length: 64 }, (_, i) => (i * 5 + 4) % 256));
  market.rpc.transactions.set(mine, parsedTransaction(market.programId, mine));
  market.rpc.transactions.set(foreign, parsedTransaction(Keypair.generate().publicKey.toBase58(), foreign));
  const ok = await json(publicApp, `/api/transaction/${mine}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.result.signature, mine);
  assert.equal(ok.result.confirmed, true);
  assert.equal(ok.result.source, 'rpc');
  assert.equal((await json(publicApp, `/api/transaction/${foreign}`)).status, 404);
  assert.equal((await json(publicApp, `/api/transaction/${unknown}`)).status, 404);
  for (const bad of ['not-a-signature', 'x'.repeat(88), ADDRESS, '']) assert.equal((await get(publicApp, `/api/transaction/${bad}`)).status, 400, bad);
});

// ---- Health and reconciliation ----

const setVault = ({ vaultLamports, state = {} }) => market.rpc.setAccount(market.stateAddress, { owner: market.keys.program.publicKey, lamports: vaultLamports, data: stateData({ ...market.state, ...STATE, ...state }) });
const tracked = STATE.realSol + STATE.pot + STATE.reserve;
const health = async (app = publicApp) => (await json(app, '/api/health'));
const restoreVault = () => { setVault({ vaultLamports: Number(BigInt(RENT_352) + tracked) }); market.rpc.clock = () => market.roundStart + 5; };

test('health is green on a reconciled vault and reports every field', async () => {
  restoreVault();
  const response = await eventually(async () => { const r = await health(); return r.status === 200 ? r : null; });
  const body = response.result;
  assert.equal(body.ok, true);
  assert.equal(body.mode, 'public');
  assert.equal(body.network, 'localnet');
  assert.equal(body.programId, market.programId);
  assert.equal(body.error, null);
  assert.deepEqual(body.problems, []);
  assert.equal(body.roundOverdueSeconds, 0);
  assert.equal(body.vaultSurplusLamports, '0');
  assert.equal(body.vaultDeficitLamports, '0');
  assert.equal(body.vaultReconciled, true);
  assert.equal(body.vaultRentLamports, String(RENT_352));
  assert.equal(body.vaultTrackedLamports, String(tracked));
  assert.equal(body.vaultLamports, String(BigInt(RENT_352) + tracked));
  assert.equal(body.overdueLimitSeconds, 120);
  assert.ok(body.lastIndexAgeSeconds === null || body.lastIndexAgeSeconds >= 0);
  assert.equal(body.rpcUrl, `${new URL(market.rpc.url).origin}/`);
  await eventually(async () => (await health()).result.lastIndexAgeSeconds !== null);
});

test('health reports a surplus without failing, and never moves it', async () => {
  const sent = market.rpc.count('sendTransaction');
  setVault({ vaultLamports: Number(BigInt(RENT_352) + tracked + 777n) });
  const response = await eventually(async () => { const r = await health(); return r.result.vaultSurplusLamports === '777' ? r : null; });
  assert.equal(response.status, 200);
  assert.equal(response.result.ok, true);
  assert.equal(response.result.vaultReconciled, true);
  assert.equal(response.result.vaultDeficitLamports, '0');
  assert.equal(market.rpc.count('sendTransaction'), sent, 'A surplus is reported and never moved.');
});

test('health returns 503 when the vault holds less than its tracked balances', async () => {
  setVault({ vaultLamports: Number(BigInt(RENT_352) + tracked - 1n) });
  const response = await eventually(async () => { const r = await health(); return r.result.vaultDeficitLamports === '1' ? r : null; });
  assert.equal(response.status, 503);
  assert.equal(response.result.ok, false);
  assert.equal(response.result.vaultReconciled, false);
  assert.match(response.result.error, /vault is short by 1 lamports/);
});

test('health returns 503 when the round has been expired and unsettled for longer than the limit', async () => {
  restoreVault();
  await eventually(async () => (await health()).status === 200);
  // 100 seconds past the end of the round: overdue, but inside the 120 second limit.
  market.rpc.clock = () => market.roundStart + 30 + 100;
  const inside = await eventually(async () => { const r = await health(); return r.result.roundOverdueSeconds >= 100 ? r : null; });
  assert.equal(inside.status, 200);
  assert.ok(inside.result.roundOverdueSeconds < 120);
  market.rpc.clock = () => market.roundStart + 30 + 125;
  const over = await eventually(async () => { const r = await health(); return r.status === 503 ? r : null; });
  assert.ok(over.result.roundOverdueSeconds > 120);
  assert.match(over.result.error, /expired and unsettled/);
  assert.equal(over.result.ok, false);
  restoreVault();
  await eventually(async () => (await health()).status === 200);
});

test('health returns 503 when the chain cannot be read, and recovers when it can', async () => {
  market.rpc.fail('getMultipleAccounts');
  try {
    const down = await eventually(async () => { const r = await health(); return r.status === 503 ? r : null; });
    assert.equal(down.result.ok, false);
    assert.ok(down.result.error);
  } finally { market.rpc.heal('getMultipleAccounts'); }
  await eventually(async () => (await health()).status === 200);
});

test('the RPC URL path never reaches a response or a log', async () => {
  for (const route of ['/api/state', '/api/market', '/api/health']) published.push((await get(publicApp, route)).text);
  market.rpc.fail('getMultipleAccounts', { code: -32005, message: `upstream said no for ${rpcUrl}` });
  try { await eventually(async () => (await health()).status === 503); published.push((await health()).text); }
  finally { market.rpc.heal('getMultipleAccounts'); }
  for (const text of published) assert.ok(!text.includes(SECRET), 'A response carried the RPC URL path.');
  for (const app of [publicApp, proxyApp, plainApp, labApp, labLimitedApp]) assert.ok(!app.output.includes(SECRET), `The log carried the RPC URL path:\n${app.output}`);
});

test('a public server refuses to start on a bad serving configuration, with a clear message', async () => {
  for (const [env, pattern] of [
    [{ HOST: '0.0.0.0' }, /DEADLINE_ALLOW_REMOTE_BIND=1/],
    [{ HOST: '0.0.0.0', DEADLINE_ALLOW_REMOTE_BIND: '1' }, /DEADLINE_PUBLIC_HOSTS is required/],
    [{ DEADLINE_PUBLIC_HOSTS: 'https://nope.example.com' }, /DEADLINE_PUBLIC_HOSTS must be/],
    [{ DEADLINE_NETWORK: 'mainnet-beta' }, /must be an https URL for mainnet-beta/],
    [{ DEADLINE_PROGRAM_ID: '' }, /DEADLINE_PROGRAM_ID/],
  ]) {
    await assert.rejects(() => startApp(baseEnv(env), { waitMs: 8000 }), pattern);
  }
});

test('a server whose RPC reports a real cluster refuses to start on localnet, and says so', async () => {
  const saved = market.rpc.genesisHash;
  try {
    for (const [cluster, hash] of [['mainnet-beta', GENESIS_HASHES['mainnet-beta']], ['devnet', GENESIS_HASHES.devnet]]) {
      market.rpc.genesisHash = hash;
      await assert.rejects(() => startApp(baseEnv(), { waitMs: 8000 }), new RegExp(`is the ${cluster} cluster, but DEADLINE_NETWORK is localnet`));
    }
  } finally { market.rpc.genesisHash = saved; }
});

void STATE_SIZE;
