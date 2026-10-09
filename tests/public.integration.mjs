// Exercise a running public build (DEADLINE_MODE=public). Every POST must be refused before its body is read,
// the read-only views expose no wallets or keys, and no key file is served. Run it against that server only.
import assert from 'node:assert/strict';
import http from 'node:http';

const base = process.env.APP_URL || 'http://127.0.0.1:4317';
const baseURL = new URL(base);
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(baseURL.hostname), 'Tests require a local app.');
const hostname = baseURL.hostname.replace(/^\[|\]$/g, '');
const DENIED = 'Trading and buyback are disabled in public mode.';
let checks = 0;
const pass = label => { checks += 1; console.log(`PASS ${label}`); };

function request(requestPath, { method = 'GET', body, rawBody, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
    const type = rawBody !== undefined ? 'text/plain' : 'application/json';
    const req = http.request({ hostname, port: baseURL.port, path: requestPath, method,
      headers: { ...(data === undefined ? {} : { 'content-type': type, 'content-length': Buffer.byteLength(data) }), ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let result; try { result = JSON.parse(text); } catch { result = text; }
        resolve({ status: res.statusCode, headers: res.headers, result });
      });
    });
    req.setTimeout(20000, () => req.destroy(new Error('HTTP request timed out.')));
    req.on('error', reject); if (data !== undefined) req.write(data); req.end();
  });
}

const state = await request('/api/state');
assert.equal(state.status, 200, JSON.stringify(state.result));
assert.equal(state.result.mode, 'public');
assert.deepEqual(state.result.wallets, []);
assert.equal(state.result.keys, undefined);
assert.equal(typeof state.result.buybackAuthority, 'string');
assert.doesNotMatch(JSON.stringify(state.result), /"(?:secretKey|privateKey|secret|tx_b64)"\s*:/i);
pass('State is read-only: mode public, no wallets, and the on-chain buyback authority is reported');

const health = await request('/api/health');
assert.equal(health.result.mode, 'public');
assert.equal(typeof health.result.vaultReconciled, 'boolean');
assert.match(health.result.vaultSurplusLamports, /^\d+$/);
assert.ok(Number.isInteger(health.result.roundOverdueSeconds));
pass('Health reports mode public, the round overdue time, and the vault reconciliation');

const market = await request('/api/market');
assert.equal(market.status, 200, JSON.stringify(market.result));
assert.equal(market.result.mode, 'public');
assert.equal(market.result.chain, `solana:${market.result.network === 'mainnet-beta' ? 'mainnet' : market.result.network}`);
assert.match(market.result.virtualSol, /^\d+$/);
assert.equal(market.result.minBuyLamports, '50000000');
assert.doesNotMatch(JSON.stringify(market.result), /(?:secretKey|privateKey)/i);
pass('The market route answers with string amounts and the wallet chain id');

const chainRoutes = [['/api/chain/blockhash', 200], [`/api/chain/balance?address=${market.result.creator}`, 200], [`/api/chain/token-balance?owner=${market.result.creator}`, 200], ['/api/chain/signature?signature=short', 400], ['/api/chain/balance?address=nope', 400]];
for (const [route, expected] of chainRoutes) assert.equal((await request(route)).status, expected, route);
pass('The chain read routes answer and validate strictly');

const library = await request('/vendor/solana-web3.js');
assert.equal(library.status, 200);
assert.match(library.headers['content-type'], /javascript/);
assert.equal(library.headers['cache-control'], 'public, max-age=86400', 'vendored URLs are not versioned, so they cache for one day only');
assert.equal((await request('/lab-wallet.js')).status, 404);
pass('The wallet library is cached for one day, and the lab wallet script is 404');

for (const route of ['/api/trade', '/api/demo', '/api/buyback', '/api/lab/airdrop', '/api/lab/relay', '/api/unknown']) {
  const response = await request(route, { method: 'POST', body: { wallet: 0, side: 'buy', amount: '0.05', enabled: true } });
  assert.equal(response.status, 403, `${route}: ${response.status}`);
  assert.equal(response.result.error, DENIED);
}
pass('Every POST route returns 403 with the public-mode refusal');

// A malformed body with cross-site headers still gets the public refusal: the body is never read.
const malformed = await request('/api/trade', { method: 'POST', rawBody: '{not json', headers: { 'sec-fetch-site': 'cross-site', origin: 'https://example.com' } });
assert.equal(malformed.status, 403); assert.equal(malformed.result.error, DENIED);
pass('A malformed POST is refused before its body is read');

const quote = await request('/api/quote?side=buy&amount=0.05&slippage=5');
assert.equal(quote.status, 200);
pass('Read-only quotes still answer in public mode');

for (const target of ['/.local/keys/trader-a.json', '/.local/keys/buyback.json', '/chain/client.mjs', '/chain/instructions.mjs', '/server/index.mjs']) {
  const response = await request(target);
  assert.ok([403, 404].includes(response.status), `${target}: ${response.status}`);
}
pass('Key files and server source are not served');

console.log(`${checks} public-mode checks passed; every request above was read-only.`);
