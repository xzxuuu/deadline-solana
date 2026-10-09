// Recovers confirmed market activity from this program's own log lines.
//
// A top-level invocation of the program owns the log lines it prints while its frame is the innermost frame. Lines
// printed by any other program, including that program's own CPIs, are never read, so a "round settled" line printed
// elsewhere in the same transaction cannot create a payout.
//
// Rounds: the program keeps round_start on a 30-second grid, so an action at block time t runs in round floor(t / 30).
// A settlement pays the round that was current before it, which is the round set by the previous program action. The
// first successful program transaction is initialize, which sets that round, so a complete history gives an exact base.
// When the history is truncated, a settlement whose previous action lies outside the window has no known round.
//
// Signatures are paged with a before cursor until the history is exhausted or INDEX_MAX_SIGNATURES is reached. A reached
// limit is reported as complete: false. A confirmed transaction never changes, so parsed events are cached by signature
// and each pass fetches only the signatures it has not seen.
import { receiptBelongs } from './receipts.mjs';

// getSignaturesForAddress returns at most 1000 signatures per call on every RPC provider, so that is the page size.
export const PAGE = 1000;
const ROUND_MS = 30000;
const BASE58 = '[1-9A-HJ-NP-Za-km-z]{32,44}';
const INVOKE = new RegExp(`^Program (${BASE58}) invoke \\[\\d+\\]$`);
const FINISH = new RegExp(`^Program (${BASE58}) (?:success|failed)`);
const STEPS = [
  [/^round settled; reward (\d+); next (\d+)$/, m => ({ kind: 'settled', reward: BigInt(m[1]), next: BigInt(m[2]) })],
  [/^buy; lamports (\d+); tokens (\d+); fee (\d+)$/, m => ({ kind: 'buy', lamports: BigInt(m[1]), tokens: BigInt(m[2]), fee: BigInt(m[3]) })],
  [/^sell; tokens (\d+); lamports (\d+); fee (\d+)$/, m => ({ kind: 'sell', tokens: BigInt(m[1]), lamports: BigInt(m[2]), fee: BigInt(m[3]) })],
  [/^manual buyback; lamports (\d+); burned (\d+)$/, m => ({ kind: 'burn', lamports: BigInt(m[1]), tokens: BigInt(m[2]) })],
];
const LOG_PREFIX = 'Program log: ';

function limitFromEnv(value) {
  if (value === undefined || value === '') return 50000;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > 5000000) throw new Error('INDEX_MAX_SIGNATURES must be a whole number from 1 to 5000000.');
  return count;
}
export const INDEX_LIMIT = limitFromEnv(process.env.INDEX_MAX_SIGNATURES);
// A remote RPC rate-limits by request. These pause the index between signature pages and between transaction reads. Both
// default to 0, which is right for a local validator.
function delayFromEnv(value, name) {
  if (value === undefined || value === '') return 0;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < 0 || ms > 60000) throw new Error(`${name} must be a whole number of milliseconds from 0 to 60000.`);
  return ms;
}
export const INDEX_PAGE_DELAY_MS = delayFromEnv(process.env.INDEX_PAGE_DELAY_MS, 'INDEX_PAGE_DELAY_MS');
export const INDEX_TX_DELAY_MS = delayFromEnv(process.env.INDEX_TX_DELAY_MS, 'INDEX_TX_DELAY_MS');
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const address = key => typeof key === 'string' ? key : key.toBase58();
const roundOf = ms => Math.floor(ms / ROUND_MS);
const findLast = (list, test) => { for (let i = list.length - 1; i >= 0; i--) if (test(list[i])) return list[i]; return undefined; };

export function newLedgerCache() {
  return { entries: new Map(), order: [], trimmed: false };
}

// Splits the logs into top-level frames. Each frame keeps only the "Program log:" lines printed directly by it.
export function topLevelFrames(logs = []) {
  const frames = [];
  const stack = [];
  for (const line of logs) {
    const invoke = line.match(INVOKE);
    if (invoke) {
      stack.push(invoke[1]);
      if (stack.length === 1) frames.push({ programId: invoke[1], lines: [] });
      continue;
    }
    const finish = line.match(FINISH);
    if (finish) {
      if (stack[stack.length - 1] === finish[1]) stack.pop();
      continue;
    }
    if (stack.length === 1 && line.startsWith(LOG_PREFIX)) frames[frames.length - 1].lines.push(line.slice(LOG_PREFIX.length));
  }
  return frames;
}

function parseStep(line) {
  for (const [pattern, build] of STEPS) {
    const match = line.match(pattern);
    if (match) return [build(match)];
  }
  return [];
}

// The events of one successful transaction: one per top-level instruction that invokes this program and whose own frame
// was recorded for it. An instruction is paired with its frame by position, and the program id must match on both sides.
export function programEvents(tx, programId) {
  const frames = topLevelFrames(tx.meta?.logMessages ?? []);
  const events = [];
  (tx.transaction?.message?.instructions ?? []).forEach((instruction, index) => {
    if (!instruction?.programId || !Array.isArray(instruction.accounts) || address(instruction.programId) !== programId) return;
    const frame = frames[index];
    if (!frame || frame.programId !== programId) return;
    events.push({ accounts: instruction.accounts.map(address), steps: frame.lines.flatMap(parseStep) });
  });
  return events;
}

// Pages signatures newest first, 1000 at a time, pausing pageDelayMs between pages. With `until`, the listing stops at that
// signature, which the caller already holds.
async function listSignatures(connection, programId, { until, limit, pageDelayMs, sleep }) {
  const records = [];
  let before;
  for (;;) {
    const page = await connection.getSignaturesForAddress(programId, { before, until, limit: PAGE }, 'confirmed');
    records.push(...page);
    if (page.length < PAGE) return { records, exhausted: true };
    if (records.length >= limit) return { records, exhausted: false };
    before = page[page.length - 1].signature;
    if (pageDelayMs > 0) await sleep(pageDelayMs);
  }
}

// Replays the market from its program history. `state` is one chain snapshot (chain.status()). Its reserves anchor the
// opening curve, and its totals check the replay when the history is complete. Returns trades, winners, and buybacks in
// chronological order, plus `consistent`: true or false when the replay could be checked, and null when it could not.
export async function indexLedger(chain, state, receipts = {}, cache = newLedgerCache(), { limit = INDEX_LIMIT, pageDelayMs = INDEX_PAGE_DELAY_MS, txDelayMs = INDEX_TX_DELAY_MS, sleep = defaultSleep } = {}) {
  const { connection } = chain;
  const { programId, mint } = state;
  const newest = cache.order[cache.order.length - 1];
  if (newest) {
    // A cached signature that the chain no longer knows means the ledger was reset. The cache starts again.
    const { value } = await connection.getSignatureStatuses([newest], { searchTransactionHistory: true });
    if (!value?.[0]) { cache.entries.clear(); cache.order.length = 0; cache.trimmed = false; }
  }
  const incremental = cache.order.length > 0;
  // web3 takes a PublicKey here (it calls toBase58), so the chain's key object is passed, not the base58 string.
  const listing = await listSignatures(connection, chain.programId, incremental ? { until: cache.order[cache.order.length - 1], limit: Infinity, pageDelayMs, sleep } : { limit, pageDelayMs, sleep });
  // Full listings keep the newest `limit` signatures. A contiguous window is what the reserve anchor needs.
  const newestFirst = incremental ? listing.records : listing.records.slice(0, limit);
  const exhausted = listing.exhausted && (incremental || listing.records.length <= limit);
  let caughtUp = true;
  for (const record of [...newestFirst].reverse()) {
    if (cache.entries.has(record.signature)) continue;
    if (record.err) {
      cache.entries.set(record.signature, { slot: record.slot, timestamp: record.blockTime == null ? null : record.blockTime * 1000, events: [] });
      cache.order.push(record.signature);
      continue;
    }
    if (txDelayMs > 0) await sleep(txDelayMs);
    const tx = await connection.getParsedTransaction(record.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    // Not served yet. Stop here so the next pass resumes at this signature.
    if (!tx) { caughtUp = false; break; }
    const blockTime = tx.blockTime ?? record.blockTime ?? null;
    cache.entries.set(record.signature, { slot: tx.slot, timestamp: blockTime == null ? null : blockTime * 1000, events: tx.meta?.err ? [] : programEvents(tx, programId) });
    cache.order.push(record.signature);
  }
  if (cache.order.length > limit) {
    for (const signature of cache.order.splice(0, cache.order.length - limit)) cache.entries.delete(signature);
    cache.trimmed = true;
  }
  const complete = exhausted && caughtUp && !cache.trimmed;
  // Confirmed transactions that this node no longer serves come from the local receipt archive, when they belong here.
  const archived = [];
  for (const receipt of Object.values(receipts)) {
    if (!receipt?.confirmed || !receipt.logs || !receipt.instructions || cache.entries.has(receipt.signature)) continue;
    if (!receiptBelongs(receipt, { programId, mint })) continue;
    archived.push({
      signature: receipt.signature, slot: receipt.slot, timestamp: receipt.blockTime == null ? null : receipt.blockTime * 1000,
      events: programEvents({ meta: { logMessages: receipt.logs }, transaction: { message: { instructions: receipt.instructions } } }, programId),
    });
  }
  const entries = [...cache.order.map(signature => ({ signature, ...cache.entries.get(signature) })), ...archived]
    .sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));

  // Chronological operations. A settlement's round is the round of the previous program action (lastRound).
  const ops = [];
  let lastRound = null, roundBase = null;
  for (const entry of entries) {
    if (!entry.events.length || entry.timestamp == null) continue;
    if (roundBase === null) roundBase = roundOf(entry.timestamp);
    for (const event of entry.events) {
      const round = roundOf(entry.timestamp);
      const main = event.steps.find(step => step.kind !== 'settled');
      const settled = event.steps.find(step => step.kind === 'settled');
      if (settled) {
        // The winner account is fixed by the instruction: 5 for trades, 4 for buybacks, 1 for a settle instruction.
        const recipient = event.accounts[main?.kind === 'burn' ? 4 : main ? 5 : 1];
        ops.push({ kind: 'settled', signature: entry.signature, timestamp: entry.timestamp, round: lastRound, reward: settled.reward, recipient, winner: settled.reward > 0n ? recipient : null });
      }
      if (main?.kind === 'buy' || main?.kind === 'sell') {
        ops.push({ kind: 'trade', signature: entry.signature, timestamp: entry.timestamp, round, side: main.kind, user: event.accounts[0], lamports: main.lamports, tokens: main.tokens, fee: main.fee });
      }
      if (main?.kind === 'burn') ops.push({ kind: 'burn', signature: entry.signature, timestamp: entry.timestamp, lamports: main.lamports, tokens: main.tokens });
      lastRound = round;
    }
  }

  // Reverse from the snapshot to the opening curve, then apply the operations again to get each trade's market cap.
  let virtualSol = BigInt(Math.round(state.virtualSol * 1e9));
  let virtualTokens = BigInt(Math.round(state.virtualTokens * 1e6));
  let supply = BigInt(Math.round(state.supply * 1e6));
  for (const op of [...ops].reverse()) {
    if (op.kind === 'trade') {
      if (op.side === 'buy') { virtualSol -= op.lamports - op.fee; virtualTokens += op.tokens; }
      else { virtualSol += op.lamports + op.fee; virtualTokens -= op.tokens; }
    } else if (op.kind === 'burn') { virtualSol -= op.lamports; virtualTokens += op.tokens; supply += op.tokens; }
  }
  const trades = [], winners = [], buybacks = [];
  for (const op of ops) {
    if (op.kind === 'trade') {
      if (op.side === 'buy') { virtualSol += op.lamports - op.fee; virtualTokens -= op.tokens; }
      else { virtualSol -= op.lamports + op.fee; virtualTokens += op.tokens; }
      const wallet = state.wallets.find(w => w.address === op.user);
      // Same accepted rules as chain/client.mjs: the most recent qualifying buyer leads, even a sybil wallet; creator and treasury
      // are excluded by address only.
      trades.push({ signature: op.signature, tx: op.signature, side: op.side, user: op.user, address: op.user, wallet: wallet?.index, name: wallet?.name ?? 'Trader', sol: Number(op.lamports) / 1e9, tokens: Number(op.tokens) / 1e6, fee: Number(op.fee) / 1e9, qualifies: op.side === 'buy' && op.lamports >= 50000000n && op.user !== state.creator && op.user !== state.treasury, timestamp: op.timestamp, round: op.round, mc: Number(virtualSol) * Number(supply) / Number(virtualTokens) / 1e9 });
    } else if (op.kind === 'burn') {
      virtualSol += op.lamports; virtualTokens -= op.tokens; supply -= op.tokens;
      buybacks.push({ signature: op.signature, tx: op.signature, sol: Number(op.lamports) / 1e9, tokens: Number(op.tokens) / 1e6, burned: Number(op.tokens) / 1e6, timestamp: op.timestamp });
    } else {
      // The program decides payment. A zero reward means the round rolled over, even when a qualifying buy exists: the
      // leader's wallet may have been empty, so nothing was paid. The qualifying buy stays visible as context.
      const winner = op.winner;
      const buy = winner ? findLast(trades, t => t.round === op.round && t.user === winner && t.qualifies) : undefined;
      winners.push({ signature: op.signature, round: op.round, winner, address: winner, reward: Number(op.reward) / 1e9, timestamp: op.timestamp, endedAt: op.round === null ? null : (op.round + 1) * ROUND_MS, name: winner ? (state.wallets.find(w => w.address === winner)?.name ?? 'Trader') : 'No qualifying buyer', buySol: buy?.sol ?? null, buySignature: buy?.signature ?? null, status: winner ? 'paid' : 'rolled', rolledOver: !winner });
    }
  }

  // The totals since initialize must match the snapshot. A mismatch means the snapshot and the history were read at
  // different moments (a trade or settlement landed between them), so the caller keeps its current history for a pass.
  let consistent = null;
  if (!caughtUp) consistent = false;
  else if (complete) {
    let fees = 0n, burned = 0n, rewards = 0n;
    for (const op of ops) {
      if (op.kind === 'trade') fees += op.fee;
      else if (op.kind === 'burn') burned += op.tokens;
      else rewards += op.reward;
    }
    consistent = Number(fees) / 1e9 === state.totalFees && Number(burned) / 1e6 === state.burned && Number(rewards) / 1e9 === state.totalRewards;
  }
  return { mint: state.mint, roundBase: roundBase ?? state.round, complete, consistent, scanned: cache.order.length, limit, trades, winners, buybacks };
}
