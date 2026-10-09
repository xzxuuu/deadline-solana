// Exercise the running HTTP app. All writes go through its serialized API.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, Transaction } from '@solana/web3.js';
import { createAtaIdempotentInstruction, tradeInstruction, ataAddress, quoteRaw } from '../chain/instructions.mjs';
import { localDirFrom } from '../chain/network.mjs';
import { writeEvidence } from './evidence.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localDir = localDirFrom(process.env);
const base = process.env.APP_URL || 'http://127.0.0.1:4317';
const baseURL = new URL(base);
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(baseURL.hostname), 'Tests require a local app.');
const evidence = { passed: false, checkedAt: new Date().toISOString(), app: base, checks: [], receipts: [] };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function request(requestPath, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ hostname: baseURL.hostname, port: baseURL.port, path: requestPath, method,
      headers: { ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), ...headers } }, res => {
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

async function check(label, run) {
  const started = Date.now();
  try {
    const details = await run();
    evidence.checks.push({ label, passed: true, durationMs: Date.now() - started, ...(details || {}) });
    console.log(`PASS ${label}`);
  } catch (error) {
    evidence.checks.push({ label, passed: false, durationMs: Date.now() - started, error: error.message });
    throw error;
  }
}

async function success(requestPath, options) {
  const response = await request(requestPath, options);
  assert.equal(response.status, 200, JSON.stringify(response.result));
  return response.result;
}
const trade = input => success('/api/trade', { method: 'POST', body: input, headers: { origin: baseURL.origin } });
function publicState(state) {
  const serialized = JSON.stringify(state);
  assert.doesNotMatch(serialized, /"(?:secretKey|privateKey|secret|tx_b64)"\s*:/i);
  assert.equal(state.mode, 'lab');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(state.rpcUrl).hostname));
  assert.equal(state.wallets.length, 6);
  assert.equal(typeof state.buybackAuthority, 'string');
  assert.ok(!state.wallets.some(w => w.address === state.buybackAuthority), 'The buyback authority is never a trading wallet.');
  for (const wallet of state.wallets) {
    assert.ok(Number.isInteger(wallet.index)); assert.equal(typeof wallet.address, 'string');
    assert.ok(Number.isFinite(wallet.sol) && wallet.sol >= 0);
    assert.ok(Number.isFinite(wallet.tokens) && wallet.tokens >= 0);
  }
}

async function receipt(result, label) {
  assert.match(result.signature, /^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  const tx = await success(`/api/transaction/${result.signature}`);
  assert.equal(tx.signature, result.signature); assert.equal(tx.confirmed, true); assert.equal(tx.error, null);
  assert.ok(tx.slot > 0); assert.ok(tx.logs.some(log => log.includes(result.state.programId)));
  evidence.receipts.push({ label, signature: result.signature, wallet: result.wallet, side: result.side,
    amount: result.amount, sol: result.sol, tokens: result.tokens, fee: result.fee, qualifies: result.qualifies,
    round: result.round, confirmed: tx.confirmed, slot: tx.slot, rpcUrl: result.state.rpcUrl });
  return tx;
}

// A reserve exists only after a round with a qualifying leader settles. Lead a round, then wait for the server's keeper.
async function settledReserve(timeoutMs = 90000) {
  const first = await success('/api/state');
  if (first.reserve > 0) return first;
  await trade({ wallet: 2, side: 'buy', amount: '0.05' });
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await sleep(1000);
    const state = await success('/api/state');
    if (state.reserve > 0) return state;
  }
  throw new Error('No round with a qualifying leader settled within 90 seconds, so the buyback could not be exercised.');
}

try {
  let initial;
  await check('State, health, quote, and chart expose a healthy local Solana market', async () => {
    initial = await success('/api/state'); publicState(initial);
    const health = await success('/api/health');
    assert.equal(health.ok, true); assert.equal(health.error, null); assert.equal(health.programId, initial.programId); assert.equal(health.mode, 'lab');
    // Reconciliation: a lab vault holds exactly its tracked balances, and the round is not overdue.
    assert.equal(health.vaultReconciled, true); assert.equal(health.vaultDeficitLamports, '0'); assert.equal(health.vaultSurplusLamports, '0');
    assert.ok(Number.isInteger(health.roundOverdueSeconds) && health.roundOverdueSeconds < 120);
    assert.ok(health.lastIndexAgeSeconds === null || health.lastIndexAgeSeconds >= 0);
    const quote = await success('/api/quote?side=buy&amount=0.05&slippage=5');
    assert.equal(quote.side, 'buy'); assert.equal(quote.amount, '0.05'); assert.equal(quote.qualifies, true);
    assert.equal(quote.fee, 0.00015); assert.ok(quote.output > 0); assert.ok(Number(quote.minOut) < quote.output);
    const chart = await success('/api/chart'); assert.ok(Array.isArray(chart.candles));
    return { programId: initial.programId, mint: initial.mint, rpcUrl: initial.rpcUrl, initialHistoryCount: initial.trades.length };
  });

  await check('Invalid amounts, wallets, sides, and slippage are rejected before signing', async () => {
    const cases = [
      { wallet: 2, side: 'buy', amount: '0' }, { wallet: 2, side: 'buy', amount: '-1' },
      { wallet: 2, side: 'buy', amount: 'NaN' }, { wallet: 2, side: 'buy', amount: '1e2' },
      { wallet: 2, side: 'buy', amount: '0.0000000001' }, { wallet: 2, side: 'buy', amount: '18446744074' },
      { wallet: -1, side: 'buy', amount: '0.01' }, { wallet: 6, side: 'buy', amount: '0.01' },
      { wallet: 1.5, side: 'buy', amount: '0.01' }, { wallet: 'invalid', side: 'buy', amount: '0.01' },
      { wallet: 2, side: 'swap', amount: '0.01' }, { wallet: 2, side: 'buy', amount: '0.01', slippage: 100 },
      { wallet: 2, side: 'sell', amount: '100000000000' },
    ];
    for (const input of cases) {
      const response = await request('/api/trade', { method: 'POST', body: input });
      assert.equal(response.status, 400, JSON.stringify({ input, response: response.result }));
      assert.equal(typeof response.result.error, 'string'); assert.equal(response.result.signature, undefined);
    }
    const quote = await request('/api/quote?side=swap&amount=1'); assert.equal(quote.status, 400);
    const tx = await request('/api/transaction/not-a-signature'); assert.equal(tx.status, 400);
    return { rejectedRequests: cases.length + 2 };
  });

  await check('Cross-origin and cross-site trade requests are rejected', async () => {
    const input = { wallet: 2, side: 'buy', amount: '0.01' };
    const origin = await request('/api/trade', { method: 'POST', body: input, headers: { origin: 'https://example.com' } });
    assert.equal(origin.status, 403); assert.match(origin.result.error, /origin/i);
    const site = await request('/api/trade', { method: 'POST', body: input, headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(site.status, 403); assert.match(site.result.error, /cross-site/i);
    const host = await request('/api/state', { headers: { host: 'example.com' } });
    assert.equal(host.status, 403); assert.match(host.result.error, /localhost/i);
  });

  await check('The market and chain read routes answer, and the lab wallet script follows the mode', async () => {
    const market = await success('/api/market');
    assert.equal(market.mode, 'lab'); assert.equal(market.network, 'localnet'); assert.equal(market.chain, 'solana:localnet');
    assert.equal(market.programId, initial.programId); assert.equal(market.mint, initial.mint); assert.equal(market.buybackAuthority, initial.buybackAuthority);
    for (const field of ['virtualSol', 'virtualTokens', 'realSol', 'pot', 'reserve', 'poolTokens']) assert.match(market[field], /^\d+$/, field);
    assert.deepEqual([market.decimals, market.minBuyLamports, market.feeBps, market.roundMs], [6, '50000000', 30, 30000]);
    const hash = await success('/api/chain/blockhash'); assert.ok(hash.blockhash && hash.lastValidBlockHeight > 0);
    const balance = await success(`/api/chain/balance?address=${initial.wallets[0].address}`); assert.match(balance.lamports, /^\d+$/);
    const tokens = await success(`/api/chain/token-balance?owner=${initial.wallets[0].address}`); assert.equal(typeof tokens.exists, 'boolean'); assert.match(tokens.amount, /^\d+$/);
    for (const bad of ['/api/chain/balance?address=nope', '/api/chain/token-balance?owner=', '/api/chain/signature?signature=short', '/api/chain/balance']) assert.equal((await request(bad)).status, 400, bad);
    const walletScript = await request('/lab-wallet.js');
    assert.equal(walletScript.status, fs.existsSync(path.join(root, 'web', 'lab-wallet.js')) ? 200 : 404);
    const library = await request('/vendor/solana-web3.js'); assert.equal(library.status, 200); assert.match(library.headers['content-type'], /javascript/);
    return { walletScript: walletScript.status };
  });

  await check('A wallet-signed buy and sell go through the read routes and the lab relay, and a stale minimum is refused', async () => {
    const wallet = Keypair.generate(), address = wallet.publicKey.toBase58();
    const post = (route, body) => request(route, { method: 'POST', body, headers: { origin: baseURL.origin } });
    const airdrop = await post('/api/lab/airdrop', { address, sol: 2 });
    assert.equal(airdrop.status, 200, JSON.stringify(airdrop.result)); assert.equal(airdrop.result.lamports, '2000000000');
    assert.equal((await post('/api/lab/airdrop', { address, sol: 11 })).status, 400);
    for (let i = 0; i < 40 && BigInt((await success(`/api/chain/balance?address=${address}`)).lamports) < 2_000_000_000n; i += 1) await sleep(500);
    const send = async (side, units, minOutFor) => {
      const market = await success('/api/market');
      const curve = { virtualSol: BigInt(market.virtualSol), virtualTokens: BigInt(market.virtualTokens) };
      const quoted = quoteRaw(curve, side, units);
      const minOut = minOutFor(side === 'buy' ? quoted.tokens : quoted.sol);
      const mint = market.mint, ata = ataAddress(wallet.publicKey, mint);
      const hash = await success('/api/chain/blockhash');
      const transaction = new Transaction({ feePayer: wallet.publicKey, blockhash: hash.blockhash, lastValidBlockHeight: hash.lastValidBlockHeight }).add(
        createAtaIdempotentInstruction({ payer: wallet.publicKey, ata, owner: wallet.publicKey, mint }),
        tradeInstruction({ programId: market.programId, wallet: wallet.publicKey, mint, pool: market.pool, userToken: ata, winner: market.winnerAccount, side, units, minOut }),
      );
      transaction.sign(wallet);
      return { relayed: await post('/api/lab/relay', { transaction: transaction.serialize().toString('base64') }), quoted, minOut };
    };
    const confirmed = async signature => {
      for (let i = 0; i < 60; i += 1) {
        const status = await success(`/api/chain/signature?signature=${signature}`);
        if (status.status === 'failed') throw new Error(`The relayed transaction failed: ${JSON.stringify(status.err)}`);
        if (status.status === 'confirmed' || status.status === 'finalized') return status;
        await sleep(400);
      }
      throw new Error('The relayed transaction did not confirm.');
    };
    // A minimum above the quote is refused by the program (SLIPPAGE) and sends nothing.
    const stale = await send('buy', 60_000_000n, out => out * 2n);
    assert.equal(stale.relayed.status, 400, JSON.stringify(stale.relayed.result)); assert.match(stale.relayed.result.error, /slippage/i);
    let buy;
    for (let attempt = 0; attempt < 3 && !buy; attempt += 1) {
      const sent = await send('buy', 60_000_000n, out => out * 99n / 100n);
      if (sent.relayed.status === 200) buy = sent; else if (!/slippage/i.test(sent.relayed.result.error ?? '')) throw new Error(JSON.stringify(sent.relayed.result));
    }
    assert.ok(buy, 'The signed buy was refused three times by a moving curve.');
    await confirmed(buy.relayed.result.signature);
    let held;
    for (let i = 0; i < 20 && !(held = await success(`/api/chain/token-balance?owner=${address}`)).exists; i += 1) await sleep(500);
    assert.equal(held.exists, true); assert.ok(BigInt(held.amount) >= buy.minOut, 'The wallet holds at least the minimum it asked for.');
    const tx = await success(`/api/transaction/${buy.relayed.result.signature}`);
    assert.equal(tx.confirmed, true); assert.equal(tx.error, null);
    // The indexer records a relayed trade, so it reaches the history within a few passes.
    let recorded = false;
    for (let i = 0; i < 40 && !recorded; i += 1) { recorded = (await success('/api/state')).trades.some(t => t.signature === buy.relayed.result.signature && t.user === address); if (!recorded) await sleep(500); }
    assert.ok(recorded, 'The relayed buy appears in the server history.');
    const sellUnits = BigInt(held.amount) / 4n;
    let sell;
    for (let attempt = 0; attempt < 3 && !sell; attempt += 1) {
      const sent = await send('sell', sellUnits, out => out * 99n / 100n);
      if (sent.relayed.status === 200) sell = sent; else if (!/slippage/i.test(sent.relayed.result.error ?? '')) throw new Error(JSON.stringify(sent.relayed.result));
    }
    assert.ok(sell, 'The signed sell was refused three times by a moving curve.');
    await confirmed(sell.relayed.result.signature);
    let after;
    for (let i = 0; i < 20 && BigInt((after = await success(`/api/chain/token-balance?owner=${address}`)).amount) > BigInt(held.amount) - sellUnits; i += 1) await sleep(500);
    assert.equal(BigInt(after.amount), BigInt(held.amount) - sellUnits);
    (evidence.relayed ??= []).push({ label: 'wallet-signed buy', signature: buy.relayed.result.signature, wallet: address, side: 'buy', via: 'lab-relay' }, { label: 'wallet-signed sell', signature: sell.relayed.result.signature, wallet: address, side: 'sell', via: 'lab-relay' });
    return { buy: buy.relayed.result.signature, sell: sell.relayed.result.signature };
  });

  await check('Static paths cannot expose local keys, server source, or traversal targets', async () => {
    const targets = ['/.local/keys/trader-a.json', '/server/index.mjs', '/chain/client.mjs', '/research/findings.json',
      '/%2e%2e%2f.local%2fkeys%2ftrader-a.json', '/%2e%2e%2fpackage.json', '/..%2f..%2fetc%2fpasswd'];
    for (const target of targets) {
      const response = await request(target);
      assert.ok([403, 404].includes(response.status), `${target}: ${response.status}`);
      assert.equal(typeof response.result.error, 'string');
    }
    return { deniedPaths: targets };
  });

  await check('The page carries the full content security policy and the anti-sniffing headers', async () => {
    const page = await request('/');
    assert.equal(page.status, 200); assert.match(page.result, /<!doctype html>/i);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    const policy = page.headers['content-security-policy'];
    assert.equal(typeof policy, 'string', 'The page must send a Content-Security-Policy header.');
    for (const directive of ["default-src 'self'", "script-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"]) {
      assert.ok(policy.split(';').map(part => part.trim()).includes(directive), `The policy must include ${directive}.`);
    }
    assert.doesNotMatch(policy, /script-src[^;]*unsafe-inline/, 'Scripts must never allow inline code.');
  });

  let qualified, small, sold;
  await check('A confirmed 0.05 SOL buy qualifies and appears in returned server history', async () => {
    qualified = await trade({ wallet: 2, side: 'buy', amount: '0.05' });
    assert.equal(qualified.wallet, 2); assert.equal(qualified.sol, 0.05); assert.equal(qualified.qualifies, true);
    assert.equal(qualified.fee, 0.00015); assert.ok(qualified.tokens > 0); publicState(qualified.state);
    assert.equal(qualified.state.leader.user, qualified.user);
    assert.ok(qualified.state.trades.some(t => t.signature === qualified.signature && t.sol === 0.05));
    await receipt(qualified, 'qualifying buy');
  });

  await check('A 0.01 SOL buy does not replace the most recent qualifying buyer', async () => {
    // The qualifying buy and the small buy must share one round. A boundary between them restarts the sequence.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const leader = await trade({ wallet: 2, side: 'buy', amount: '0.05' });
      const subthreshold = await trade({ wallet: 3, side: 'buy', amount: '0.01' });
      if (leader.round !== subthreshold.round) continue;
      assert.equal(subthreshold.sol, 0.01); assert.equal(subthreshold.qualifies, false); assert.equal(subthreshold.fee, 0.00003);
      assert.equal(subthreshold.state.leader?.user, leader.user, 'The leader must remain the most recent qualifying buyer of this round.');
      await receipt(leader, 'leader buy'); await receipt(subthreshold, 'subthreshold buy');
      qualified = leader; small = subthreshold;
      return { attempts: attempt, round: leader.round, leader: leader.user };
    }
    throw new Error('The round changed between the leader buy and the subthreshold buy on every attempt.');
  });

  await check('The acquired SPL tokens can sell for confirmed local SOL', async () => {
    const tokenUnits = BigInt(Math.floor(qualified.tokens * 1e6)) / 4n;
    const amount = `${tokenUnits / 1000000n}.${String(tokenUnits % 1000000n).padStart(6, '0')}`;
    sold = await trade({ wallet: 2, side: 'sell', amount });
    assert.equal(sold.side, 'sell'); assert.equal(sold.wallet, 2); assert.equal(sold.tokens, Number(tokenUnits) / 1e6);
    assert.ok(sold.sol > 0); assert.equal(sold.qualifies, false); await receipt(sold, 'token sale');
  });

  await check('Concurrent API trades retain their individual amounts and confirmed receipts', async () => {
    const inputs = [{ wallet: 2, side: 'buy', amount: '0.011' }, { wallet: 3, side: 'buy', amount: '0.012' }];
    const results = await Promise.all(inputs.map(trade));
    assert.notEqual(results[0].signature, results[1].signature);
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      assert.equal(result.wallet, inputs[i].wallet); assert.equal(result.sol, Number(inputs[i].amount));
      assert.equal(result.amount, Number(inputs[i].amount)); assert.ok(result.tokens > 0);
      assert.equal(result.fee, Math.round(Number(inputs[i].amount) * 0.003 * 1e9) / 1e9);
      await receipt(result, `concurrent buy ${i + 1}`);
    }
  });

  await check('A reused requestId returns the earlier receipt, and a different trade under it is refused with 409', async () => {
    const requestId = `bind-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const first = await trade({ wallet: 2, side: 'buy', amount: '0.013', requestId });
    assert.equal(first.duplicate, undefined);
    const same = await trade({ wallet: 2, side: 'buy', amount: '0.013', requestId });
    assert.equal(same.duplicate, true); assert.equal(same.signature, first.signature, 'The same request returns the same signature.');
    const conflict = await request('/api/trade', { method: 'POST', body: { wallet: 2, side: 'buy', amount: '0.014', requestId }, headers: { origin: baseURL.origin } });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.result));
    assert.equal(conflict.result.signature, undefined, 'A refused request must not return a trade.');
    const after = await success('/api/state');
    assert.equal(after.trades[0].signature, first.signature, 'The refused request must not send a trade.');
    return { requestId, signature: first.signature };
  });

  await check('A minimum received above the fresh output is refused before signing, and a malformed minimum is refused with 400', async () => {
    const quote = await success('/api/quote?side=buy&amount=0.01&slippage=1');
    const above = (quote.output * 2).toFixed(6);
    const response = await request('/api/trade', { method: 'POST', body: { wallet: 2, side: 'buy', amount: '0.01', minOut: above }, headers: { origin: baseURL.origin } });
    assert.equal(response.status, 400, JSON.stringify(response.result));
    assert.equal(response.result.signature, undefined);
    for (const minOut of ['1e3', '-1', 'abc', '0', '1.2345678']) {
      const malformed = await request('/api/trade', { method: 'POST', body: { wallet: 2, side: 'buy', amount: '0.01', minOut }, headers: { origin: baseURL.origin } });
      assert.equal(malformed.status, 400, `minOut ${minOut}: ${malformed.status}`);
      assert.equal(malformed.result.signature, undefined);
    }
    return { rejectedAbove: above };
  });

  await check('Buyback is signed by the buyback authority alone, never by a trading wallet', async () => {
    // Waits for a settled reserve. An absent reserve fails the check rather than skipping it.
    const before = await settledReserve();
    // The body names a trading wallet on purpose: the route must ignore it and sign with the buyback authority only.
    const result = await success('/api/buyback', { method: 'POST', body: { wallet: 0 }, headers: { origin: baseURL.origin } });
    assert.match(result.signature, /^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
    const tx = await success(`/api/transaction/${result.signature}`);
    assert.equal(tx.confirmed, true); assert.equal(tx.error, null);
    const traders = new Set(before.wallets.map(w => w.address));
    assert.ok(tx.balances.some(b => b.address === before.buybackAuthority && b.change < 0), 'The buyback authority pays the fee.');
    assert.ok(!tx.balances.some(b => traders.has(b.address) && b.change < 0), 'No trading wallet pays for a buyback.');
    // Buybacks are kept out of the trade receipts list, which only covers trades.
    return { buybackSignature: result.signature, burned: result.burned };
  });

  await check('Chart and history are derived from the server-recorded confirmed trades', async () => {
    const state = await success('/api/state'); const chart = await success('/api/chart');
    const stored = JSON.parse(fs.readFileSync(path.join(localDir, 'history.json'), 'utf8'));
    assert.equal(stored.mint, state.mint);
    for (const tx of evidence.receipts) {
      const record = stored.trades.find(t => t.signature === tx.signature);
      assert.ok(record, `Missing persisted receipt ${tx.signature}`);
      assert.equal(record.sol, tx.sol); assert.equal(record.tokens, tx.tokens);
      assert.ok(state.trades.some(t => t.signature === tx.signature));
    }
    assert.ok(chart.candles.length > 0);
    for (const candle of chart.candles) {
      assert.ok(candle.low <= candle.open && candle.low <= candle.close);
      assert.ok(candle.high >= candle.open && candle.high >= candle.close);
      assert.ok(Number.isFinite(candle.volume) && candle.volume > 0);
    }
    return { persistedTestTrades: evidence.receipts.length, publicHistoryCount: state.trades.length, candleCount: chart.candles.length };
  });
  evidence.passed = true;
} catch (error) {
  evidence.failure = error.stack; process.exitCode = 1; console.error(error.stack);
} finally {
  const written = writeEvidence('http-test-results.json', evidence, { artifact: true });
  console.log(`HTTP integration evidence: ${written.join(' and ')}`);
}
