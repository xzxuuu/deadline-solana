// Serving rules: bind rules, the Host allowlist, proxy trust, response headers, rate limits, and the strict base58 checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, PublicKey } from '@solana/web3.js';
import { servingConfig, hostAllowed, hostName, clientAddress, requestIsHttps, securityHeaders, CONTENT_SECURITY_POLICY } from '../server/security.mjs';
import { RateLimiter, TtlCache } from '../server/limits.mjs';
import { base58Encode, base58Decode, isAddress, isSignature } from '../chain/base58.mjs';
import { strictQuery } from '../server/chain-api.mjs';

test('HOST defaults to loopback, and a non-loopback HOST needs public mode, the remote-bind flag, and a host list', () => {
  const local = servingConfig({}, 'public');
  assert.deepEqual([local.host, local.port, local.remote, local.trustProxy], ['127.0.0.1', 4317, false, false]);
  for (const host of ['127.0.0.1', 'localhost', '::1']) assert.equal(servingConfig({ HOST: host }, 'lab').remote, false);
  // The lab never binds beyond localhost, flag or not.
  assert.throws(() => servingConfig({ HOST: '0.0.0.0', DEADLINE_ALLOW_REMOTE_BIND: '1' }, 'lab'), /binds only to localhost/);
  // A public build needs the flag.
  assert.throws(() => servingConfig({ HOST: '0.0.0.0', DEADLINE_PUBLIC_HOSTS: 'a.example.com' }, 'public'), /DEADLINE_ALLOW_REMOTE_BIND=1/);
  assert.throws(() => servingConfig({ HOST: '0.0.0.0', DEADLINE_ALLOW_REMOTE_BIND: 'true', DEADLINE_PUBLIC_HOSTS: 'a.example.com' }, 'public'), /DEADLINE_ALLOW_REMOTE_BIND=1/);
  // And the host list.
  assert.throws(() => servingConfig({ HOST: '0.0.0.0', DEADLINE_ALLOW_REMOTE_BIND: '1' }, 'public'), /DEADLINE_PUBLIC_HOSTS is required/);
  const remote = servingConfig({ HOST: '0.0.0.0', DEADLINE_ALLOW_REMOTE_BIND: '1', DEADLINE_PUBLIC_HOSTS: 'Deadline.Example.com, www.example.com:8443' }, 'public');
  assert.equal(remote.remote, true);
  assert.deepEqual([...remote.publicHosts], ['deadline.example.com', 'www.example.com:8443']);
});

test('the host list and the proxy flag belong to public mode only, and bad values are refused', () => {
  assert.throws(() => servingConfig({ DEADLINE_PUBLIC_HOSTS: 'a.example.com' }, 'lab'), /public mode only/);
  assert.throws(() => servingConfig({ TRUST_PROXY: '1' }, 'lab'), /public mode only/);
  assert.throws(() => servingConfig({ TRUST_PROXY: 'yes' }, 'public'), /TRUST_PROXY must be 0 or 1/);
  for (const bad of ['https://a.example.com', 'a.example.com/path', '*.example.com', 'a b.example.com', 'user@a.example.com', '-a.example.com']) {
    assert.throws(() => servingConfig({ DEADLINE_PUBLIC_HOSTS: bad }, 'public'), /DEADLINE_PUBLIC_HOSTS must be/, bad);
  }
  assert.throws(() => servingConfig({ PORT: '70000' }, 'public'), /PORT must be/);
  assert.equal(servingConfig({ TRUST_PROXY: '1' }, 'public').trustProxy, true);
});

test('Host allowlist: loopback names always, listed names in public mode, anything else refused', () => {
  const local = servingConfig({}, 'public');
  for (const host of ['127.0.0.1', '127.0.0.1:4317', 'localhost', 'LOCALHOST:4317', '[::1]:4317', '']) assert.equal(hostAllowed(host, local), true, host);
  for (const host of ['evil.example.com', 'evil.example.com:4317', '127.0.0.1.evil.com', 'localhost.evil.com', '10.0.0.5:4317']) assert.equal(hostAllowed(host, local), false, host);
  const remote = servingConfig({ HOST: '0.0.0.0', DEADLINE_ALLOW_REMOTE_BIND: '1', DEADLINE_PUBLIC_HOSTS: 'deadline.example.com,api.example.com:8443' }, 'public');
  assert.equal(hostAllowed('deadline.example.com', remote), true);
  assert.equal(hostAllowed('Deadline.Example.COM:443', remote), true, 'An entry without a port matches that name on any port.');
  assert.equal(hostAllowed('api.example.com:8443', remote), true);
  assert.equal(hostAllowed('api.example.com', remote), false, 'An entry with a port matches that exact Host header only.');
  assert.equal(hostAllowed('api.example.com:9000', remote), false);
  assert.equal(hostAllowed('localhost:4317', remote), true);
  assert.equal(hostAllowed('evil.example.com', remote), false);
  assert.equal(hostAllowed('deadline.example.com.evil.com', remote), false);
  assert.equal(hostAllowed('', remote), false, 'A remote bind requires a Host header.');
  assert.equal(hostAllowed(undefined, remote), false);
  // Behind a proxy on a loopback bind, the public name must still be listed.
  const proxied = servingConfig({ DEADLINE_PUBLIC_HOSTS: 'deadline.example.com', TRUST_PROXY: '1' }, 'public');
  assert.equal(hostAllowed('deadline.example.com', proxied), true);
  assert.equal(hostAllowed('other.example.com', proxied), false);
  assert.equal(hostName('[::1]:4317'), '[::1]');
  assert.equal(hostName('Example.com:80'), 'example.com');
});

test('proxy trust: X-Forwarded-For and X-Forwarded-Proto count only with TRUST_PROXY=1 and a loopback TCP peer', () => {
  const trusting = servingConfig({ TRUST_PROXY: '1' }, 'public');
  const plain = servingConfig({}, 'public');
  const headers = { 'x-forwarded-for': '198.51.100.7, 203.0.113.9', 'x-forwarded-proto': 'https' };
  // The right-most entry is the one the trusted proxy added. Entries to its left can be forged by the client.
  assert.equal(clientAddress('127.0.0.1', headers, trusting), '203.0.113.9');
  assert.equal(clientAddress('::1', headers, trusting), '203.0.113.9');
  assert.equal(clientAddress('::ffff:127.0.0.1', headers, trusting), '203.0.113.9');
  assert.equal(clientAddress('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }, trusting), '203.0.113.9');
  // A peer that is not loopback is never trusted, so it cannot choose its own rate-limit bucket.
  assert.equal(clientAddress('203.0.113.50', headers, trusting), '203.0.113.50');
  assert.equal(clientAddress('::ffff:203.0.113.50', headers, trusting), '203.0.113.50');
  // Without the flag the header is ignored even from loopback.
  assert.equal(clientAddress('127.0.0.1', headers, plain), '127.0.0.1');
  // A garbage header falls back to the peer.
  assert.equal(clientAddress('127.0.0.1', { 'x-forwarded-for': 'not-an-ip' }, trusting), '127.0.0.1');
  assert.equal(clientAddress('127.0.0.1', { 'x-forwarded-for': '' }, trusting), '127.0.0.1');
  assert.equal(clientAddress('127.0.0.1', {}, trusting), '127.0.0.1');
  // IPv6 clients are counted by /64.
  assert.equal(clientAddress('127.0.0.1', { 'x-forwarded-for': '2001:db8:1:2:aaaa:bbbb:cccc:dddd' }, trusting), '2001:db8:1:2::/64');
  assert.equal(clientAddress('127.0.0.1', { 'x-forwarded-for': '2001:db8:1:2:1111:2222:3333:4444' }, trusting), '2001:db8:1:2::/64');
  assert.equal(clientAddress('2001:db8::5', {}, plain), '2001:db8:0:0::/64');

  assert.equal(requestIsHttps('127.0.0.1', headers, trusting), true);
  assert.equal(requestIsHttps('127.0.0.1', { 'x-forwarded-proto': 'HTTPS' }, trusting), true);
  assert.equal(requestIsHttps('127.0.0.1', { 'x-forwarded-proto': 'http' }, trusting), false);
  assert.equal(requestIsHttps('127.0.0.1', {}, trusting), false);
  assert.equal(requestIsHttps('203.0.113.50', headers, trusting), false, 'A non-loopback peer cannot claim https.');
  assert.equal(requestIsHttps('127.0.0.1', headers, plain), false);
});

test('security headers: strict CSP, Permissions-Policy, COOP, frame ban, and HSTS only over https', () => {
  const http = securityHeaders({ https: false });
  assert.equal(http['Strict-Transport-Security'], undefined);
  const https = securityHeaders({ https: true });
  assert.match(https['Strict-Transport-Security'], /^max-age=31536000/);
  assert.equal(https['Content-Security-Policy'], CONTENT_SECURITY_POLICY);
  const directives = CONTENT_SECURITY_POLICY.split(';').map(part => part.trim());
  for (const directive of ["default-src 'self'", "script-src 'self'", "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"]) assert.ok(directives.includes(directive), directive);
  assert.doesNotMatch(CONTENT_SECURITY_POLICY, /script-src[^;]*(unsafe-inline|unsafe-eval|https?:)/);
  assert.doesNotMatch(CONTENT_SECURITY_POLICY, /connect-src[^;]*(https?:|\*)/);
  assert.equal(http['X-Frame-Options'], 'DENY');
  assert.equal(http['Cross-Origin-Opener-Policy'], 'same-origin');
  assert.equal(http['X-Content-Type-Options'], 'nosniff');
  assert.equal(http['Referrer-Policy'], 'no-referrer');
  for (const feature of ['camera=()', 'microphone=()', 'geolocation=()', 'payment=()']) assert.ok(http['Permissions-Policy'].includes(feature), feature);
});

test('the rate limiter counts per client in a fixed window and reports Retry-After', () => {
  let now = 1_000_000;
  const limiter = new RateLimiter({ limit: 3, windowMs: 60_000, now: () => now });
  assert.deepEqual([1, 2, 3].map(() => limiter.allow('a').allowed), [true, true, true]);
  const refused = limiter.allow('a');
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfterSeconds, 60);
  assert.equal(limiter.allow('b').allowed, true, 'Another client has its own window.');
  now += 59_000;
  assert.equal(limiter.allow('a').allowed, false);
  assert.equal(limiter.allow('a').retryAfterSeconds, 1);
  now += 1_000;
  assert.equal(limiter.allow('a').allowed, true, 'The window resets after a minute.');
});

test('the rate limiter is bounded: a flood of addresses cannot grow it', () => {
  const limiter = new RateLimiter({ limit: 1, maxClients: 50 });
  for (let i = 0; i < 500; i += 1) limiter.allow(`10.0.${Math.floor(i / 250)}.${i % 250}`);
  assert.ok(limiter.windows.size <= 50);
});

test('the cache shares one in-flight call, expires, and does not cache a failure', async () => {
  let now = 0, calls = 0;
  const cache = new TtlCache({ ttlMs: 1000, now: () => now });
  const load = async () => { calls += 1; await new Promise(resolve => setTimeout(resolve, 10)); return { n: calls }; };
  const [a, b] = await Promise.all([cache.get('k', load), cache.get('k', load)]);
  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.equal((await cache.get('k', load)).n, 1);
  now += 1001;
  assert.equal((await cache.get('k', load)).n, 2);
  await assert.rejects(() => cache.get('bad', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await cache.get('bad', async () => 'fine'), 'fine', 'A failed load is not cached.');
  assert.equal(await cache.get('fn', async () => 'x', value => (value === 'x' ? 5000 : 1)), 'x');
  now += 4000;
  assert.equal(await cache.get('fn', async () => 'y', () => 1), 'x', 'The ttl can depend on the value.');
  const small = new TtlCache({ ttlMs: 1000, max: 3, now: () => now });
  for (let i = 0; i < 10; i += 1) await small.get(`k${i}`, async () => i);
  assert.ok(small.entries.size <= 3);
});

test('base58: canonical round trips, and strict address and signature checks', () => {
  for (let i = 0; i < 50; i += 1) {
    const bytes = Keypair.generate().publicKey.toBytes();
    assert.equal(base58Encode(bytes), new PublicKey(bytes).toBase58());
    assert.deepEqual([...base58Decode(base58Encode(bytes))], [...bytes]);
  }
  assert.equal(isAddress(Keypair.generate().publicKey.toBase58()), true);
  assert.equal(isAddress('11111111111111111111111111111111'), true);
  for (const bad of ['', '1', 'short', `${'1'.repeat(31)}`, '0'.repeat(32), 'O'.repeat(40), 'I'.repeat(40), 'l'.repeat(40), ' '.repeat(40), `${Keypair.generate().publicKey.toBase58()}0`, 'z'.repeat(45), 'z'.repeat(32), null, undefined, 5, {}, [], 'a'.repeat(200)]) {
    assert.equal(isAddress(bad), false, JSON.stringify(bad));
  }
  const signature = base58Encode(new Uint8Array(64).fill(7));
  assert.equal(isSignature(signature), true);
  assert.equal(isSignature(Keypair.generate().publicKey.toBase58()), false, 'A 32-byte value is not a signature.');
  assert.equal(isSignature(`${signature}1`), false);
  assert.equal(isSignature('x'.repeat(88)), false, 'Right length, wrong byte count.');
});

test('strict queries accept each named parameter once and nothing else', () => {
  const parse = (query, names) => strictQuery(new URLSearchParams(query), names);
  assert.deepEqual(parse('address=abc', ['address']), { address: 'abc' });
  assert.deepEqual(parse('', []), {});
  assert.throws(() => parse('', ['address']), error => error.status === 400 && /address is required/.test(error.message));
  assert.throws(() => parse('address=', ['address']), /required/);
  assert.throws(() => parse('address=a&address=b', ['address']), error => error.status === 400 && /once/.test(error.message));
  assert.throws(() => parse('address=a&extra=1', ['address']), /Unknown query parameter/);
  assert.throws(() => parse('x=1', []), /Unknown query parameter/);
});
