import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { createChain, LAB_AIRDROP_MAX_SOL } from '../chain/client.mjs';
import { deploymentMode, localDirFrom, ROOT } from '../chain/network.mjs';
import { quoteTrade, buildCandles, plainDecimal, decimalUnits } from './market.mjs';
import { indexLedger, newLedgerCache, INDEX_LIMIT } from './indexer.mjs';
import { parsedReceipt, receiptBelongs, involvesProgram } from './receipts.mjs';
import { servingConfig, hostAllowed, clientAddress, requestIsHttps, securityHeaders, CACHE_CONTROL } from './security.mjs';
import { RateLimiter, TtlCache } from './limits.mjs';
import { apiError, strictQuery, addressParam, signatureParam, marketPayload, blockhashPayload, balancePayload, tokenBalancePayload, signaturePayload, signatureTtl, healthPayload } from './chain-api.mjs';

// SECURITY: DEADLINE_MODE selects one of two builds. It is "public" when unset.
// "lab" is the local validator lab. Its POST routes are localhost-only and sign with this machine's generated
// keys (the local directory's keys folder). It must never be exposed beyond localhost, and it must be set explicitly.
// "public" is read-only. It loads no keys, exposes no POST routes, and writes no local files. It may sit behind a
// reverse proxy (HOST, DEADLINE_PUBLIC_HOSTS, DEADLINE_ALLOW_REMOTE_BIND, TRUST_PROXY: see .env.example).

const MODE = deploymentMode();
const LAB = MODE === 'lab';
const serving = servingConfig(process.env, MODE);
const { host: HOST } = serving;
const REQUESTED_PORT = serving.port;
const LOCAL = localDirFrom(process.env);
// URL authorities require IPv6 literals in brackets.
const URL_HOST = HOST.includes(':') ? `[${HOST}]` : HOST;
function integerEnv(name, fallback, min, max) {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return number;
}
// A local validator answers in milliseconds, so the lab refreshes fast. A remote RPC is rate limited, so public refreshes calmly.
const REFRESH_MS = integerEnv('STATE_REFRESH_MS', LAB ? 750 : 2000, 250, 60000);
const STALE_AFTER_MS = Math.max(15000, REFRESH_MS * 6);
const HEALTH_OVERDUE_SECONDS = integerEnv('HEALTH_OVERDUE_SECONDS', 120, 1, 86400);
const CHAIN_LIMIT_PER_MINUTE = integerEnv('CHAIN_RATE_LIMIT_PER_MINUTE', 60, 1, 100000);
const LAB_LIMIT_PER_MINUTE = integerEnv('LAB_RATE_LIMIT_PER_MINUTE', 60, 1, 100000);
const REQUEST_TTL_MS = 10 * 60 * 1000;
// The activity feed follows the chain in both modes. Each pass is skipped while the previous one is still running.
const INDEX_INTERVAL_MS = 10000;
const RECEIPT_CACHE_LIMIT = 500;
process.on('unhandledRejection', error => console.error('Unhandled rejection:', error?.message ?? error));
const chain = await createChain({ mode: MODE });
const { config } = chain;
// Anything that leaves this process passes through the scrubber, so an RPC key in an error message never reaches a client or a log.
const scrub = config.scrub;
const rentLamports = await chain.rentLamports();
let current = await chain.status();
current.fetchedAt = Date.now();
// Lab history and receipts live under the local directory. A public build neither reads nor writes them; it rebuilds history from the chain.
const historyPath = path.join(LOCAL, 'history.json');
const receiptsPath = path.join(LOCAL, 'receipts.json');

// Write a temp file, flush it, rename it over the target, then flush the directory entry.
// A crash leaves either the previous file or the complete new one.
function writeFileDurably(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
  const directory = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}
// Unreadable state is moved aside under a timestamped name. It is never overwritten or silently dropped.
function loadStored(file, label, isValid) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  try {
    const value = JSON.parse(text);
    if (!isValid(value)) throw new Error('unexpected structure');
    return value;
  } catch (error) {
    const preserved = `${file}.corrupt-${new Date().toISOString()}`;
    fs.renameSync(file, preserved);
    console.error(`WARNING: ${label} could not be read (${error.message}). Moved it to ${preserved} and starting fresh. Inspect that file before deleting it.`);
    return null;
  }
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// roundBase is null until the first indexing pass has seen a program action.
const isStoredHistory = value => isObject(value) && (value.roundBase === null || Number.isInteger(value.roundBase)) && Array.isArray(value.trades) && Array.isArray(value.winners) && Array.isArray(value.buybacks);
const receipts = LAB ? (loadStored(receiptsPath, 'Receipt archive', isObject) ?? {}) : {};
async function archiveReceipt(signature) {
  if (!LAB || receipts[signature]) return;
  try {
    const tx = await chain.connection.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (tx?.meta) {
      // Each receipt records the program and mint it came from, so a later reset ledger never reuses it.
      receipts[signature] = { ...parsedReceipt(signature, tx), programId: current.programId, mint: current.mint };
      writeFileDurably(receiptsPath, JSON.stringify(receipts));
    }
  } catch (error) { console.error('Receipt archive:', scrub(error.message)); }
}
let history = { mint: current.mint, roundBase: null, trades: [], winners: [], buybacks: [] };
const stored = LAB ? loadStored(historyPath, 'Trade history', isStoredHistory) : null;
if (stored?.mint === current.mint) history = stored;
// Never throws. The in-memory history stays authoritative, and the next change retries the write.
function persist() {
  if (!LAB) return true;
  try { writeFileDurably(historyPath, JSON.stringify(history, null, 2)); return true; }
  catch (error) { console.error(`History save failed; the next change will retry: ${error.message}`); return false; }
}
persist();
const ledgerCache = newLedgerCache();
let ledger = { complete: false, consistent: null, mismatchPasses: 0, scannedSignatures: 0, limit: INDEX_LIMIT, indexedAt: null, error: null };
let demo = LAB && process.env.DEMO_AUTOPLAY === 'true';
let busy = false;
let lastError = null;
let closing = false;
let tail = Promise.resolve();
function serial(task) {
  const run = tail.then(task);
  tail = run.catch(() => {});
  return run;
}
// requestId answers a retried request without a second trade. A confirmed entry lasts 10 minutes. A pending entry (an
// unknown outcome) lasts until its signature is resolved on chain.
const requests = new Map();
function pruneRequests(now = Date.now()) {
  for (const [id, entry] of requests) if (!entry.pending && now - entry.at > REQUEST_TTL_MS) requests.delete(id);
}
function requestIdFrom(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value)) throw new Error('requestId must be 8 to 64 letters, digits, hyphens, or underscores.');
  return value;
}
function httpError(status, message, body = {}) {
  return apiError(status, message, body);
}
function recordSettlement(settlement) {
  if (!settlement || settlement.skipped || !settlement.signature || history.winners.some(w => w.round === settlement.round)) return;
  const winningBuy = [...history.trades].reverse().find(t => t.round === settlement.round && t.user === settlement.winner && t.qualifies);
  history.winners.push({ ...settlement, buySol: winningBuy?.sol ?? null, buySignature: winningBuy?.signature ?? null, name: settlement.winner ? (current.wallets.find(w => w.address === settlement.winner)?.name ?? 'Trader') : 'No qualifying buyer', status: settlement.winner ? 'paid' : 'rolled', endedAt: (settlement.round + 1) * 30000 });
  history.winners = history.winners.slice(-2000);
  persist();
}
// Recovered records join the history by signature. A record the app wrote keeps its own fields. A record whose
// follow-up read failed (stateStale) takes its market cap and round from the chain. Returns whether anything changed.
function mergeRecords(existing, recovered, cap) {
  const known = new Set(existing.map(item => item.signature));
  let changed = recovered.some(item => !known.has(item.signature));
  const bySignature = new Map(recovered.map(item => [item.signature, item]));
  for (const item of existing) {
    const found = bySignature.get(item.signature);
    if (!found) { bySignature.set(item.signature, item); continue; }
    if (item.stateStale) {
      changed = true;
      bySignature.set(item.signature, { ...found, ...item, mc: found.mc, round: found.round, stateStale: false });
    } else bySignature.set(item.signature, { ...found, ...item });
  }
  const list = [...bySignature.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-cap);
  return { list, changed };
}
let indexing = false;
let mismatchPasses = 0;
// One indexing pass. It never throws, and it never runs two at a time. A pass whose totals disagree with its snapshot is
// discarded, and the next pass reads again.
async function reindex() {
  if (indexing) return false;
  indexing = true;
  try {
    const snapshot = current;
    const recovered = await indexLedger(chain, snapshot, receipts, ledgerCache);
    // A mismatch can be a race: a trade landed between the snapshot and the listing. Two mismatched passes in a row
    // are discarded and read again. After that the mismatch is treated as permanent (for example, a buy reached only
    // through another program's CPI, which this replay does not read). The feed keeps moving with consistent false.
    mismatchPasses = recovered.consistent === false ? mismatchPasses + 1 : 0;
    const discard = recovered.consistent === false && mismatchPasses <= 2;
    ledger = { complete: recovered.complete, consistent: recovered.consistent, mismatchPasses, scannedSignatures: recovered.scanned, limit: recovered.limit, indexedAt: Date.now(), error: null };
    if (discard) return false;
    const trades = mergeRecords(history.trades, recovered.trades, 20000);
    const winners = mergeRecords(history.winners, recovered.winners, 2000);
    const buybacks = mergeRecords(history.buybacks, recovered.buybacks, 500);
    // A complete history gives the exact base. A truncated one keeps the base it already had.
    const roundBase = recovered.complete || history.roundBase === null ? recovered.roundBase : history.roundBase;
    const changed = trades.changed || winners.changed || buybacks.changed || roundBase !== history.roundBase;
    if (changed) {
      history = { ...history, roundBase, trades: trades.list, winners: winners.list, buybacks: buybacks.list };
      persist();
    }
    return changed;
  } catch (error) {
    ledger = { ...ledger, error: scrub(error.message) };
    console.error('Ledger index failed; retrying on the next pass:', scrub(error.message));
    return false;
  } finally { indexing = false; }
}
async function refresh() {
  const next = await chain.status();
  next.fetchedAt = Date.now();
  current = next;
  lastError = null;
  return current;
}
// A confirmed on-chain change is never reported as a failure because a follow-up read failed.
// A failed refresh keeps the previous snapshot, records lastError, and returns false.
async function refreshAfterChange(notes = []) {
  try { await refresh(); return true; }
  catch (error) {
    lastError = scrub(error.message);
    notes.push(`The transaction is confirmed, but the chain state could not be refreshed (${scrub(error.message)}). The previous snapshot stays in use until the next successful refresh.`);
    return false;
  }
}
function saveAfterChange(notes) {
  if (!persist()) notes.push('The transaction is confirmed, but the local history could not be saved. It will be saved with the next change.');
}
function statePayload() {
  const now = current.chainTime;
  const base = history.roundBase ?? current.round;
  const roundTrades = history.trades.filter(t => t.round === current.round);
  const paid = history.winners.filter(w => w.status === 'paid');
  const leaderTrade = [...roundTrades].reverse().find(t => t.user === current.leader?.user && t.qualifies);
  return { ...current, mode: MODE, now, fetchedAt: current.fetchedAt, roundBase: base, displayRound: current.round - base + 1, pot: current.pot * current.winnerPct / 100, grossFees: current.pot, leader: current.leader ? { ...current.leader, sol: leaderTrade?.sol ?? current.leader.sol, timestamp: leaderTrade?.timestamp ?? current.leader.timestamp } : null, demo, closing, busy, error: lastError, ledger, roundStats: { buys: roundTrades.filter(t => t.side === 'buy').length, sells: roundTrades.filter(t => t.side === 'sell').length, vol: roundTrades.reduce((s, t) => s + t.sol, 0) }, trades: history.trades.slice(-80).reverse(), winners: history.winners.slice(-100).reverse(), buybacks: history.buybacks.slice(-30).reverse(), stats: { paid: current.totalRewards, roundsPaid: paid.length, biggest: Math.max(0, ...paid.map(w => w.reward)) } };
}
function walletIndex(value) {
  if (!(typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))) throw new Error('Choose a local test wallet.');
  const wallet = Number(value);
  if (!Number.isInteger(wallet) || wallet < 0) throw new Error('Choose a local test wallet.');
  return wallet;
}
function sameRequest(a, b) {
  return a.side === b.side && a.units === b.units && a.wallet === b.wallet && a.minOut === b.minOut;
}
// A pending entry (an earlier attempt with an unknown outcome) is settled on chain before any retry can trade.
// Returns a response when the earlier attempt already landed. Returns null when a new trade may proceed.
async function resolvePending(requestId, entry) {
  const outcome = await chain.signatureOutcome(entry.signature, entry.lastValidBlockHeight);
  if (outcome === 'pending' || outcome === 'unknown') throw httpError(409, `The earlier attempt for this request id (${entry.signature}) is not confirmed or dropped yet. No new trade was sent. Try again shortly.`, { outcome: 'unknown', signature: entry.signature });
  requests.delete(requestId);
  if (outcome !== 'confirmed') return null;
  // It landed. Index the chain now so the trade appears in history, and answer without sending anything.
  await reindex();
  const trade = history.trades.find(t => t.signature === entry.signature);
  return { ...(trade ?? { signature: entry.signature }), duplicate: true, state: statePayload(), warning: 'The earlier attempt for this request id was confirmed on-chain. No new trade was sent.' };
}
async function executeTrade(input) {
  const requestId = requestIdFrom(input.requestId);
  const side = input.side;
  if (!['buy', 'sell'].includes(side)) throw new Error('Choose buy or sell.');
  const amount = plainDecimal(input.amount);
  const units = decimalUnits(amount, side === 'buy' ? 9 : 6);
  const wallet = walletIndex(input.wallet);
  // minOut is the minimum the user was shown, in the quote's units. It is validated before anything is sent.
  const minOutText = input.minOut === undefined ? null : plainDecimal(input.minOut);
  const minOutUnits = minOutText === null ? null : decimalUnits(minOutText, side === 'buy' ? 6 : 9);
  const fingerprint = { side, units: units.toString(), wallet, minOut: minOutUnits === null ? null : minOutUnits.toString() };
  pruneRequests();
  if (requestId && requests.has(requestId)) {
    const entry = requests.get(requestId);
    if (!sameRequest(entry.fingerprint, fingerprint)) throw httpError(409, 'This requestId was already used for a different trade. No trade was sent.');
    if (!entry.pending) return { ...entry.result, duplicate: true, state: statePayload() };
    const resolved = await resolvePending(requestId, entry);
    if (resolved) return resolved;
  }
  const state = await refresh();
  if (wallet >= state.wallets.length) throw new Error('Choose a local test wallet.');
  const quote = quoteTrade(state, side, amount, input.slippage ?? 1);
  const selected = state.wallets[wallet];
  if (side === 'buy' && Number(amount) + 0.003 > selected.sol) throw new Error('This wallet needs more test SOL.');
  if (side === 'sell' && Number(amount) > selected.tokens) throw new Error('This wallet does not have enough DLINE tokens.');
  // The displayed minimum is the enforced floor when the client sends one. Otherwise the server's slippage floor applies.
  const floor = minOutText ?? quote.minOut;
  busy = true;
  let result;
  try {
    result = await chain.trade({ wallet, side, amount, minOut: floor });
  } catch (error) {
    if (error.outcome === 'unknown') {
      // The transaction was broadcast but not confirmed. With a requestId, a retry checks this signature before it can trade.
      if (requestId) requests.set(requestId, { fingerprint, pending: true, signature: error.signature, lastValidBlockHeight: error.lastValidBlockHeight, at: Date.now() });
      throw httpError(409, error.message, { outcome: 'unknown', signature: error.signature });
    }
    throw error;
  } finally { busy = false; }
  // The trade is confirmed. Record it before any further RPC read, so a later failure cannot drop it.
  const record = { ...result, mc: current.mc };
  history.trades.push(record);
  history.trades = history.trades.slice(-20000);
  recordSettlement(result.settlement);
  const notes = [];
  saveAfterChange(notes);
  // A refresh that succeeds makes the market cap current. One that fails leaves the record stale; the indexer corrects it.
  if (await refreshAfterChange(notes)) { record.mc = current.mc; record.stateStale = false; }
  else if (result.stateStale) record.stateStale = true;
  record.warning = [result.warning, ...notes].filter(Boolean).join(' ') || null;
  persist();
  await archiveReceipt(result.signature);
  const response = { ...result, quote, warning: record.warning };
  if (requestId) requests.set(requestId, { fingerprint, result: response, at: Date.now() });
  return { ...response, state: statePayload() };
}
async function readJSON(req, allowed) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('Send an application/json request.');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 8192) throw new Error('Request is too large.');
  }
  const value = JSON.parse(body || '{}');
  if (!isObject(value)) throw new Error('Send a JSON object.');
  if (allowed) for (const key of Object.keys(value)) if (!allowed.includes(key)) throw httpError(400, 'Unknown field in the request body.');
  return value;
}
function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': CACHE_CONTROL.api, ...headers });
  res.end(JSON.stringify(value));
}
// Confirmed receipts never change, so a bounded cache answers repeat lookups without another RPC call.
const receiptCache = new Map();
function cacheReceipt(signature, receipt) {
  if (receiptCache.size >= RECEIPT_CACHE_LIMIT) receiptCache.delete(receiptCache.keys().next().value);
  receiptCache.set(signature, receipt);
}
// Fixed windows per client address. Transaction lookups cost one RPC call each, so they get their own limit. The chain
// read routes share one limit. Lab posts that touch the validator get a third.
const lookupLimiter = new RateLimiter({ limit: 120 });
const chainLimiter = new RateLimiter({ limit: CHAIN_LIMIT_PER_MINUTE });
// Every GET route shares a per-client budget, and every chain read shares one global budget, so a flood of clients or one
// busy client cannot exhaust the single Node process or the RPC key the health check depends on.
const apiLimiter = new RateLimiter({ limit: integerEnv('API_RATE_LIMIT_PER_MINUTE', 600, 10, 1000000) });
const rpcBudget = new RateLimiter({ limit: integerEnv('RPC_BUDGET_PER_MINUTE', 1200, 10, 10000000), maxClients: 1 });
const labPostLimiter = new RateLimiter({ limit: LAB_LIMIT_PER_MINUTE });
const chainCache = new TtlCache({ ttlMs: 2000 });
const lookupCache = new TtlCache({ ttlMs: 2000, max: 500 });
function limited(res, limiter, client, message) {
  const result = limiter.allow(client);
  if (result.allowed) return false;
  json(res, 429, { error: message }, { 'Retry-After': String(result.retryAfterSeconds) });
  return true;
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.json': 'application/json; charset=utf-8', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };
// Vendored libraries are served from node_modules. Their URLs are not versioned, so they are cached for one day, not forever.
const VENDOR = {
  'vendor/charts.js': path.join(ROOT, 'node_modules', 'lightweight-charts', 'dist', 'lightweight-charts.standalone.production.js'),
  'vendor/solana-web3.js': path.join(ROOT, 'node_modules', '@solana', 'web3.js', 'lib', 'index.iife.min.js'),
};
// Streams one file. A read error or a client abort destroys the file stream, so no descriptor outlives its response.
function serveFile(req, res, file, { vendor = false } = {}) {
  const stat = fs.statSync(file);
  const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': vendor && !LAB ? CACHE_CONTROL.vendor : CACHE_CONTROL.page };
  if (vendor) {
    headers.ETag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    if (req.headers['if-none-match'] === headers.ETag) { res.writeHead(304, headers); res.end(); return; }
  }
  const stream = fs.createReadStream(file);
  let opened = false;
  stream.once('open', () => {
    opened = true;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { stream.destroy(); res.end(); return; }
    pipeline(stream, res, error => { if (error && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('Static file:', error.message); });
  });
  stream.once('error', error => {
    console.error('Static file:', error.message);
    if (!opened && !res.headersSent) json(res, 500, { error: 'File could not be read.' });
    else res.destroy();
  });
  res.once('close', () => stream.destroy());
}
function healthResponse() {
  return healthPayload({ current, rentLamports, lastError, now: Date.now(), staleAfterMs: STALE_AFTER_MS, overdueLimitSeconds: HEALTH_OVERDUE_SECONDS, ledger });
}
// The chain read routes. Each validates its parameters strictly, shares a rate limit, and caches briefly. A route
// validates first and returns what to load, so a refused or rate-limited request never reaches the RPC.
// A page that has just confirmed its own trade asks for one balance read that skips the two-second chain cache, so the
// percentage presets use the new amount. Any other value is refused.
function freshFlag(value) {
  if (value === undefined) return false;
  if (value !== '1') throw httpError(400, 'fresh must be 1 when it is sent.');
  return true;
}
// strictQuery requires every name it is given, so the optional flag is taken out first. Unknown names still fail there.
function withoutFresh(searchParams) {
  const rest = new URLSearchParams(searchParams);
  const values = rest.getAll('fresh');
  rest.delete('fresh');
  if (values.length > 1) throw httpError(400, 'Send fresh once.');
  return { rest, fresh: freshFlag(values[0]) };
}
function chainPlan(url) {
  const name = url.pathname.slice('/api/chain/'.length);
  switch (name) {
    case 'blockhash':
      strictQuery(url.searchParams, []);
      return { key: 'blockhash', ttl: 1500, load: () => blockhashPayload(chain.connection) };
    case 'balance': {
      const { rest, fresh } = withoutFresh(url.searchParams);
      const { address } = strictQuery(rest, ['address']);
      const key = addressParam(address, 'address');
      return { key: `balance:${address}`, fresh, load: () => balancePayload(chain.connection, key) };
    }
    case 'token-balance': {
      const { rest, fresh } = withoutFresh(url.searchParams);
      const { owner } = strictQuery(rest, ['owner']);
      const key = addressParam(owner, 'owner');
      return { key: `token:${owner}`, fresh, load: () => tokenBalancePayload(chain.connection, key, current.mint) };
    }
    case 'signature': {
      const { signature } = strictQuery(url.searchParams, ['signature']);
      signatureParam(signature);
      return { key: `signature:${signature}`, ttl: signatureTtl, load: () => signaturePayload(chain.connection, signature) };
    }
    default: return null;
  }
}
async function chainRoute(url, res, client) {
  const plan = chainPlan(url);
  if (!plan) return json(res, 404, { error: 'Endpoint not found.' });
  if (limited(res, chainLimiter, client, 'Too many chain reads. Wait a minute and try again.')) return;
  if (limited(res, rpcBudget, 'global', 'The chain is busy. Wait a minute and try again.')) return;
  try { json(res, 200, plan.fresh ? await plan.load() : await chainCache.get(plan.key, plan.load, plan.ttl)); }
  catch (error) {
    console.error('Chain read failed:', scrub(error.message));
    json(res, 502, { error: 'The Solana RPC could not answer this read. Try again shortly.' });
  }
}
// ---- Lab POST routes -------------------------------------------------------------------------------------------------
function airdropAmount(value) {
  if (typeof value !== 'number' && typeof value !== 'string') throw httpError(400, 'sol must be a positive decimal number.');
  let text;
  try { text = plainDecimal(value); } catch { throw httpError(400, 'sol must be a positive decimal number such as 1.5.'); }
  if (Number(text) <= 0 || Number(text) > LAB_AIRDROP_MAX_SOL) throw httpError(400, `sol must be above 0 and at most ${LAB_AIRDROP_MAX_SOL}.`);
  return text;
}
async function labAirdrop(input) {
  if (typeof input.address !== 'string') throw httpError(400, 'address must be a Solana address in base58.');
  addressParam(input.address, 'address');
  const sol = airdropAmount(input.sol);
  return chain.airdropAddress({ address: input.address, sol });
}
// A relayed trade is recorded by the indexer, not by executeTrade, so follow it to confirmation and then archive it.
async function followRelayed(signature) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 500));
    const outcome = await chain.signatureOutcome(signature, Number.MAX_SAFE_INTEGER);
    if (outcome === 'failed') return;
    if (outcome === 'confirmed') { await archiveReceipt(signature); await reindex(); return; }
  }
}
async function labRelay(input) {
  if (typeof input.transaction !== 'string') throw httpError(400, 'transaction must be a base64 signed transaction.');
  let result;
  try { result = await chain.relay(input.transaction); }
  catch (error) {
    if (error.outcome === 'failed') throw httpError(400, error.message, { signature: error.signature, ...(error.logs ? { logs: error.logs } : {}) });
    throw httpError(400, error.message);
  }
  followRelayed(result.signature).catch(error => console.error('Relay follow-up:', scrub(error.message)));
  return result;
}

let listeningPort = REQUESTED_PORT;
const server = http.createServer(async (req, res) => {
  const https = requestIsHttps(req.socket.remoteAddress, req.headers, serving);
  for (const [name, value] of Object.entries(securityHeaders({ https }))) res.setHeader(name, value);
  try {
    const url = new URL(req.url, 'http://localhost');
    if (!hostAllowed(req.headers.host, serving)) return json(res, 403, { error: LAB ? 'Localhost requests only.' : 'This host name is not allowed.' });
    const client = clientAddress(req.socket.remoteAddress, req.headers, serving);
    if (req.method === 'POST') {
      // A public build has no trade, demo, buyback, or lab routes. It refuses before reading the body and never touches a key.
      if (!LAB) return json(res, 403, { error: 'Trading and buyback are disabled in public mode.' });
      const origin = req.headers.origin;
      if (origin && ![`http://localhost:${listeningPort}`, `http://127.0.0.1:${listeningPort}`, `http://[::1]:${listeningPort}`].includes(origin)) return json(res, 403, { error: 'Request origin is not allowed.' });
      if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return json(res, 403, { error: 'Cross-site requests are not allowed.' });
      if (url.pathname === '/api/lab/airdrop' || url.pathname === '/api/lab/relay') {
        if (limited(res, labPostLimiter, client, 'Too many lab requests. Wait a minute and try again.')) return;
        const input = await readJSON(req, url.pathname === '/api/lab/airdrop' ? ['address', 'sol'] : ['transaction']);
        return json(res, 200, url.pathname === '/api/lab/airdrop' ? await labAirdrop(input) : await labRelay(input));
      }
      const input = await readJSON(req);
      if (url.pathname === '/api/trade') return json(res, 200, await serial(() => executeTrade(input)));
      if (url.pathname === '/api/demo') { demo = input.enabled === true; return json(res, 200, { enabled: demo }); }
      if (url.pathname === '/api/buyback') return json(res, 200, await serial(async () => {
        busy = true;
        try {
          // The buyback floor is the expected burn less maxSlippageBps (50 by default), so a trade that lands first cannot drain it.
          const result = await chain.buyback(input.maxSlippageBps === undefined ? {} : { maxSlippageBps: input.maxSlippageBps });
          const notes = [];
          // The buyback is confirmed. Record it before any further RPC read.
          history.buybacks.push(result);
          recordSettlement(result.settlement);
          saveAfterChange(notes);
          await refreshAfterChange(notes);
          await archiveReceipt(result.signature);
          return { ...result, warning: notes.length ? notes.join(' ') : null, state: statePayload() };
        } finally { busy = false; }
      }));
      return json(res, 404, { error: 'Endpoint not found.' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed.' });
    if (url.pathname === '/api/state') return json(res, 200, statePayload());
    if (url.pathname.startsWith('/api/') && limited(res, apiLimiter, client, 'Too many requests. Wait a minute and try again.')) return;
    if (url.pathname === '/api/market') return json(res, 200, marketPayload(current, config));
    if (url.pathname === '/api/health') {
      const health = healthResponse();
      return json(res, health.ok ? 200 : 503, health);
    }
    if (url.pathname.startsWith('/api/chain/')) return await chainRoute(url, res, client);
    if (url.pathname === '/api/observer') {
      const observationPath = path.resolve(process.env.OBSERVER_DATA_DIR || path.join(LOCAL, 'observer'), 'state.json');
      if (!fs.existsSync(observationPath)) return json(res, 200, { available: false, mode: 'pump-shadow', executionEnabled: false, message: 'Start the mainnet observation worker with npm run observe.' });
      return json(res, 200, { ...JSON.parse(fs.readFileSync(observationPath, 'utf8')), available: true });
    }
    if (url.pathname === '/api/chart') return json(res, 200, { candles: buildCandles(history.trades) });
    if (url.pathname === '/api/quote') return json(res, 200, quoteTrade(current, url.searchParams.get('side'), url.searchParams.get('amount'), url.searchParams.get('slippage') ?? 1));
    if (url.pathname.startsWith('/api/transaction/')) {
      const signature = url.pathname.slice('/api/transaction/'.length);
      signatureParam(signature);
      if (limited(res, lookupLimiter, client, 'Too many transaction lookups. Wait a minute and try again.')) return;
      if (receiptCache.has(signature)) return json(res, 200, receiptCache.get(signature));
      const tx = await lookupCache.get(signature, () => chain.connection.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }));
      // Only this program's transactions are served, so the route is not an open window onto the cluster.
      if (tx && involvesProgram(tx, current.programId)) {
        const receipt = parsedReceipt(signature, tx);
        cacheReceipt(signature, receipt);
        return json(res, 200, receipt);
      }
      if (LAB && receiptBelongs(receipts[signature], { programId: current.programId, mint: current.mint })) return json(res, 200, { ...receipts[signature], source: 'archived-rpc' });
      const record = [...history.trades, ...history.winners, ...history.buybacks].find(item => item.signature === signature);
      if (record) return json(res, 200, { signature, slot: null, blockTime: record.timestamp / 1000, confirmed: true, error: null, fee: null, source: 'archived-summary', logs: ['This transaction was confirmed before receipt archiving was enabled. The validator restored its account snapshot and no longer serves the original logs.'], balances: [], record });
      return json(res, 404, { error: 'Transaction is not available for this market.' });
    }
    if (url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Endpoint not found.' });
    // The page signs only for the program, mint, and pool this server reports on its own pins file. A market
    // response that names anything else (a cache, a proxy, a tampered reply) is refused before the wallet opens.
    if (url.pathname === '/deadline-pins.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(`window.DeadlinePins=Object.freeze(${JSON.stringify({ programId: current.programId, mint: current.mint, pool: current.pool })});`);
    }
    const relative = url.pathname === '/' ? 'index.html' : ['/observe','/observe/'].includes(url.pathname) ? 'observer/index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    // The in-page lab wallet exists in the lab only. A public build answers 404 for it, whatever sits in web/.
    // Any path that names the lab file, in any directory, case, or encoding, is hidden from a public build.
    if (!LAB && /(^|[\\/])lab-[^\\/]*$/i.test(relative.replace(/%2f/gi, '/').replace(/%5c/gi, '\\'))) return json(res, 404, { error: 'File not found.' });
    let file = path.resolve(ROOT, 'web', relative);
    const vendor = Object.hasOwn(VENDOR, relative);
    if (vendor) file = VENDOR[relative];
    else if (!file.startsWith(path.join(ROOT, 'web') + path.sep)) return json(res, 403, { error: 'Forbidden.' });
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { error: 'File not found.' });
    serveFile(req, res, file, { vendor });
  } catch (error) {
    console.error('Request failed:', scrub(error.message));
    if (!res.headersSent) json(res, error.status ?? 400, { error: scrub(error.message), ...(error.body ?? {}) });
    else res.end();
  }
});
server.headersTimeout = 15000;
server.requestTimeout = 30000;

server.listen(serving.port, HOST, () => {
  listeningPort = server.address().port;
  console.log(`DEADLINE ${LAB ? 'local lab' : 'public read-only'} on ${config.network}: http://${URL_HOST}:${listeningPort}\nSolana RPC: ${current.rpcUrl}\nProgram: ${current.programId}`);
});
// The first pass starts once the server answers. Until it finishes, the activity feed shows only what is already known.
// A failed pass is logged and retried by the interval below, so a transient RPC error never stops the server.
reindex();

let tickPending = false;
async function tick() {
  try {
    await refresh();
    // Settlement signs with a trading wallet, so only lab mode keeps the settlement tick running. Public deployments
    // run scripts/keeper.mjs, which settles with its own fee-payer key.
    if (LAB && current.chainTime >= current.endsAt) {
      closing = true;
      try {
        const settlement = await chain.settle();
        // The settlement is confirmed. Record it before any further RPC read.
        recordSettlement(settlement);
        if (settlement?.signature) await archiveReceipt(settlement.signature);
        await refreshAfterChange();
      } finally { closing = false; }
    }
  } catch (error) { lastError = scrub(error.message); }
  finally { tickPending = false; }
}
setInterval(() => {
  if (tickPending) return;
  tickPending = true;
  // The lab serializes the tick with trades. The public build only reads, so it never waits behind anything.
  if (LAB) serial(tick); else tick();
}, REFRESH_MS);
setInterval(() => { reindex(); }, INDEX_INTERVAL_MS);
let demoPending = false;
if (LAB) setInterval(() => {
  if (!demo || demoPending) return;
  demoPending = true;
  serial(async () => {
    try {
      const wallets = current.wallets.filter(w => w.index < 4 && w.sol > 1);
      if (!wallets.length) { demo = false; return; }
      const wallet = wallets[Math.floor(Math.random() * wallets.length)];
      const sell = wallet.tokens > 1000 && Math.random() < .22;
      await executeTrade({ wallet: wallet.index, side: sell ? 'sell' : 'buy', amount: sell ? (wallet.tokens * .08).toFixed(6) : ['0.01', '0.05', '0.08', '0.12', '0.2'][Math.floor(Math.random() * 5)], slippage: 5 });
    } catch (error) { console.error('Demo trade:', scrub(error.message)); }
    finally { demoPending = false; }
  });
}, 5000);
process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
