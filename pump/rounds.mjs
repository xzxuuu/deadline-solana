/**
 * Pure shadow accounting for indexed, finalized Pump trade events.
 *
 * Coverage is a trust boundary: the indexer must prove every transaction in a
 * range was fetched and decoded before calling proveCoverage(). A finalized
 * block fence supplies the exclusive `to`; this module never adds a second or
 * assumes an empty RPC response proves an empty period. Plans describe what the
 * rules would pay. Fee accrual does not prove fees were claimed or are spendable.
 */

const SCHEMA_VERSION = 1;
const FUNDING = Object.freeze({
  verified: false,
  executionEnabled: false,
  status: 'unverified',
  reason: 'Trade fee accrual does not prove claimed or available payout funds.',
});
const clone = value => JSON.parse(JSON.stringify(value));
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const compareEvents = (a, b) => a.slot - b.slot || a.transactionIndex - b.transactionIndex || a.eventIndex - b.eventIndex || compareText(a.id, b.id);

function integer(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${label} must be a safe integer greater than or equal to ${minimum}.`);
  return value;
}
function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a nonempty string.`);
  return value;
}
function units(value, label) {
  if (typeof value === 'bigint') value = String(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error(`${label} must be a nonnegative integer lamport string.`);
  return BigInt(value).toString();
}
function settingsOf(input) {
  if (!input || typeof input !== 'object') throw new Error('Ledger settings are required.');
  const roundSeconds = integer(input.roundSeconds ?? 30, 'roundSeconds', 1);
  const startAt = integer(input.startAt, 'startAt');
  if (startAt % roundSeconds !== 0) throw new Error('startAt must be a full round boundary. Use the first fully indexed round after bootstrap.');
  const winnerBps = integer(input.winnerBps ?? 8000, 'winnerBps');
  if (winnerBps > 10_000) throw new Error('winnerBps may not exceed 10000.');
  const excluded = input.excludedWallets ?? [];
  if (!Array.isArray(excluded)) throw new Error('excludedWallets must be an array.');
  return Object.freeze({
    mint: text(input.mint, 'mint'),
    minBuyLamports: units(input.minBuyLamports ?? '50000000', 'minBuyLamports'),
    winnerBps, roundSeconds, startAt,
    excludedWallets: Object.freeze([...new Set(excluded.map(wallet => text(wallet, 'excluded wallet')))].sort(compareText)),
    qualifyingAmountBasis: text(input.qualifyingAmountBasis ?? 'provided_trade_amount', 'qualifyingAmountBasis'),
  });
}
function eventOf(input, settings) {
  if (!input || typeof input !== 'object') throw new Error('A normalized trade event is required.');
  if (input.side !== 'buy' && input.side !== 'sell') throw new Error('Only buy/sell trade events accrue creator fees. Fee claims are not trade events.');
  const mint = text(input.mint, 'event mint');
  if (mint !== settings.mint) throw new Error('Event mint does not match the ledger mint.');
  const qualifying = units(input.qualifyingBuyLamports ?? input.buyLamports, 'qualifyingBuyLamports');
  const tradeAmountLamports = units(input.tradeAmountLamports ?? input.solAmountLamports ?? input.buyLamports ?? qualifying, 'tradeAmountLamports');
  const metadata = {};
  if (input.tokenAmountUnits !== undefined && input.tokenAmountUnits !== null) {
    if (typeof input.tokenAmountUnits !== 'string') throw new Error('tokenAmountUnits must be an exact integer string.');
    metadata.tokenAmountUnits = units(input.tokenAmountUnits, 'tokenAmountUnits');
  }
  return {
    id: text(input.id, 'event id'), signature: text(input.signature, 'event signature'),
    slot: integer(input.slot, 'event slot'), transactionIndex: integer(input.transactionIndex, 'transactionIndex'),
    eventIndex: integer(input.eventIndex, 'eventIndex'), timestamp: integer(input.timestamp, 'event timestamp'),
    user: text(input.user, 'event user'), side: input.side,
    buyLamports: units(input.buyLamports ?? qualifying, 'buyLamports'),
    qualifyingBuyLamports: qualifying,
    tradeAmountLamports, ...metadata,
    creatorFeeLamports: units(input.creatorFeeLamports, 'creatorFeeLamports'),
    mint, route: text(input.route, 'event route'),
  };
}
function proofOf(input) {
  if (!input || typeof input !== 'object') throw new Error('A coverage proof is required.');
  const from = integer(input.from, 'coverage from');
  const to = integer(input.to, 'coverage to');
  if (to <= from) throw new Error('Coverage must be a nonempty [from, to) interval.');
  const list = (value, label) => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
    return value.map(item => text(item, label));
  };
  const startSlot = input.startSlot === undefined ? null : integer(input.startSlot, 'coverage startSlot');
  const endSlot = input.endSlot === undefined ? null : integer(input.endSlot, 'coverage endSlot');
  if (startSlot !== null && endSlot !== null && endSlot < startSlot) throw new Error('Coverage slot bounds are reversed.');
  return {
    from, to, finalized: input.finalized === true, complete: input.complete === true,
    startSlot, endSlot,
    missingTransactions: list(input.missingTransactions, 'missing transaction'),
    undecodableTransactions: list(input.undecodableTransactions, 'undecodable transaction'),
    proofId: input.proofId === undefined ? null : text(input.proofId, 'proofId'),
  };
}
function union(ranges) {
  const result = [];
  for (const range of [...ranges].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const previous = result.at(-1);
    if (previous && range.from <= previous.to) previous.to = Math.max(previous.to, range.to);
    else result.push({ from: range.from, to: range.to });
  }
  return result;
}
function subtract(ranges, removal) {
  return ranges.flatMap(range => {
    if (range.to <= removal.from || range.from >= removal.to) return [range];
    const parts = [];
    if (range.from < removal.from) parts.push({ ...range, to: removal.from });
    if (range.to > removal.to) parts.push({ ...range, from: removal.to });
    return parts;
  });
}

export class ShadowRoundLedger {
  constructor(settings, restoredState = null) {
    this.settings = settingsOf(settings);
    this._events = [];
    this._roundEvents = new Map();
    this._byId = new Map();
    this._byIdentity = new Map();
    this._byPosition = new Map();
    this._proofs = [];
    this._completeRanges = [];
    this._blockedRanges = [];
    this._closed = [];
    this._nextRoundStart = this.settings.startAt;
    this._carry = 0n;
    this._plannedWinner = 0n;
    this._plannedReserve = 0n;
    if (restoredState !== null) this._restore(restoredState);
  }

  /** Atomic batch ingestion. A changed replay or unseen closed-round event fails. */
  ingest(input) {
    const inputs = Array.isArray(input) ? input : [input];
    const staged = [];
    const byId = new Map(this._byId), byIdentity = new Map(this._byIdentity), byPosition = new Map(this._byPosition);
    let duplicates = 0, ignoredBeforeStart = 0;
    for (const raw of inputs) {
      const event = eventOf(raw, this.settings);
      const fingerprint = JSON.stringify(event);
      if (byId.has(event.id)) {
        if (byId.get(event.id) !== fingerprint) throw new Error(`Conflicting replay for event ${event.id}.`);
        duplicates += 1;
        continue;
      }
      const identity = `${event.signature}:${event.eventIndex}`;
      if (byIdentity.has(identity)) throw new Error(`Duplicate transaction event identity ${identity} with a different id.`);
      const position = `${event.slot}:${event.transactionIndex}:${event.eventIndex}`;
      if (byPosition.has(position)) throw new Error(`Ambiguous canonical event position ${position}.`);
      if (event.timestamp >= this.settings.startAt && event.timestamp < this._nextRoundStart) throw new Error(`Late event ${event.id} belongs to an immutable closed round.`);
      byId.set(event.id, fingerprint); byIdentity.set(identity, event.id); byPosition.set(position, event.id);
      staged.push(event);
      if (event.timestamp < this.settings.startAt) ignoredBeforeStart += 1;
    }
    this._byId = byId; this._byIdentity = byIdentity; this._byPosition = byPosition;
    this._events.push(...staged);
    this._events.sort(compareEvents);
    const changedRounds = new Set();
    for (const event of staged) {
      if (event.timestamp < this.settings.startAt) continue;
      const start = Math.floor(event.timestamp / this.settings.roundSeconds) * this.settings.roundSeconds;
      if (!this._roundEvents.has(start)) this._roundEvents.set(start, []);
      this._roundEvents.get(start).push(event);
      changedRounds.add(start);
    }
    for (const start of changedRounds) this._roundEvents.get(start).sort(compareEvents);
    return { accepted: staged.length - ignoredBeforeStart, ignoredBeforeStart, duplicates, coverageThrough: this.coverageThrough };
  }

  /**
   * Accept complete finalized coverage, or register a blocking incomplete range.
   * A later complete proof explicitly repairs the part of a gap it covers.
   */
  proveCoverage(input) {
    const proof = proofOf(input);
    const range = { from: Math.max(proof.from, this.settings.startAt), to: proof.to };
    const complete = proof.finalized && proof.complete && !proof.missingTransactions.length && !proof.undecodableTransactions.length;
    if (!complete && range.from < this._nextRoundStart && range.to > this.settings.startAt) throw new Error('Incomplete coverage conflicts with an immutable closed round.');
    this._proofs.push(proof);
    if (range.to <= range.from) return { accepted: complete, ignoredBeforeStart: true, coverageThrough: this.coverageThrough };
    if (complete) {
      this._blockedRanges = subtract(this._blockedRanges, range);
      this._completeRanges = union([...this._completeRanges, range]);
    } else {
      this._completeRanges = subtract(this._completeRanges, range);
      this._blockedRanges = union([...this._blockedRanges, range]);
    }
    return {
      accepted: complete,
      reason: complete ? null : !proof.finalized ? 'Coverage is not finalized.' : proof.missingTransactions.length ? 'Coverage contains missing transactions.' : proof.undecodableTransactions.length ? 'Coverage contains undecodable transactions.' : 'Coverage is incomplete.',
      coverageThrough: this.coverageThrough,
    };
  }

  get coverageThrough() {
    let through = this.settings.startAt;
    for (const range of this._completeRanges) {
      if (range.from > through) break;
      if (range.to > through) through = range.to;
    }
    return through;
  }

  _round(startAt) {
    const endAt = startAt + this.settings.roundSeconds;
    const events = this._roundEvents.get(startAt) ?? [];
    const excluded = new Set(this.settings.excludedWallets);
    const qualifying = events.filter(event => event.side === 'buy' && BigInt(event.qualifyingBuyLamports) >= BigInt(this.settings.minBuyLamports) && !excluded.has(event.user));
    const winner = qualifying.at(-1) ?? null;
    return { startAt, endAt, events, qualifying, winner, fees: events.reduce((total, event) => total + BigInt(event.creatorFeeLamports), 0n) };
  }

  /** Close only full rounds with contiguous proven coverage. Returns new plans. */
  finalize({ through = this.coverageThrough } = {}) {
    integer(through, 'finalize through');
    const limit = Math.min(through, this.coverageThrough);
    const created = [];
    while (this._nextRoundStart + this.settings.roundSeconds <= limit) {
      const round = this._round(this._nextRoundStart);
      const carryIn = this._carry, pot = carryIn + round.fees;
      const reward = round.winner ? pot * BigInt(this.settings.winnerBps) / 10_000n : 0n;
      const reserve = round.winner ? pot - reward : 0n;
      this._carry = round.winner ? 0n : pot;
      const plan = {
        id: `${this.settings.mint}:${round.startAt}`,
        round: round.startAt / this.settings.roundSeconds,
        startAt: round.startAt, endAt: round.endAt,
        status: round.winner ? 'would_pay' : 'carryover',
        winner: round.winner?.user ?? null,
        winningEventId: round.winner?.id ?? null,
        qualifyingBuyCount: round.qualifying.length,
        roundFeeLamports: String(round.fees),
        accruedCreatorFeeLamports: String(round.fees),
        rolloverInLamports: String(carryIn), rolloverOutLamports: String(this._carry),
        carryInLamports: String(carryIn), carryOutLamports: String(this._carry),
        totalPotLamports: String(pot), winnerLamports: String(reward), reserveLamports: String(reserve),
        eventIds: round.events.map(event => event.id),
        funding: { ...FUNDING },
      };
      Object.freeze(plan.eventIds); Object.freeze(plan.funding); Object.freeze(plan);
      this._closed.push(plan);
      this._plannedWinner += reward; this._plannedReserve += reserve;
      this._nextRoundStart = round.endAt;
      created.push(clone(plan));
    }
    return created;
  }

  status({ recentLimit = 100 } = {}) {
    integer(recentLimit, 'recentLimit');
    const eligibleEvents = this._events.filter(event => event.timestamp >= this.settings.startAt);
    const open = this._round(this._nextRoundStart);
    const accrued = eligibleEvents.reduce((total, event) => total + BigInt(event.creatorFeeLamports), 0n);
    const pending = eligibleEvents.filter(event => event.timestamp >= this._nextRoundStart).reduce((total, event) => total + BigInt(event.creatorFeeLamports), 0n);
    const gaps = [];
    let cursor = this.settings.startAt;
    for (const range of this._completeRanges) {
      if (range.from > cursor) gaps.push({ from: cursor, to: range.from });
      cursor = Math.max(cursor, range.to);
    }
    return clone({
      mode: 'pump-shadow', mint: this.settings.mint, settings: this.settings,
      funding: FUNDING, coverageThrough: this.coverageThrough, nextRoundStart: this._nextRoundStart,
      coverage: { completeRanges: this._completeRanges, blockedRanges: this._blockedRanges, gaps },
      totals: {
        accruedCreatorFeeLamports: String(accrued), pendingFeeLamports: String(pending),
        rolloverLamports: String(this._carry), plannedWinnerLamports: String(this._plannedWinner), plannedReserveLamports: String(this._plannedReserve),
      },
      currentRound: {
        round: open.startAt / this.settings.roundSeconds, startAt: open.startAt, endAt: open.endAt,
        roundFeeLamports: String(open.fees), rolloverInLamports: String(this._carry), totalPotLamports: String(open.fees + this._carry),
        leader: open.winner?.user ?? null, winningEventId: open.winner?.id ?? null, qualifyingBuyCount: open.qualifying.length,
        fullyCovered: open.endAt <= this.coverageThrough,
      },
      eventCount: eligibleEvents.length, closedRoundCount: this._closed.length,
      recentTrades: recentLimit ? eligibleEvents.slice(-recentLimit) : [],
      recentRounds: recentLimit ? this._closed.slice(-recentLimit) : [],
    });
  }

  snapshot() {
    return clone({
      schemaVersion: SCHEMA_VERSION, settings: this.settings,
      events: this._events, proofs: this._proofs, closedRounds: this._closed,
      nextRoundStart: this._nextRoundStart, rolloverLamports: String(this._carry),
      plannedWinnerLamports: String(this._plannedWinner), plannedReserveLamports: String(this._plannedReserve),
    });
  }
  serialize() { return JSON.stringify(this.snapshot()); }

  _restore(serialized) {
    const saved = typeof serialized === 'string' ? JSON.parse(serialized) : clone(serialized);
    if (saved.schemaVersion !== SCHEMA_VERSION) throw new Error('Unsupported shadow ledger state version.');
    if (JSON.stringify(settingsOf(saved.settings)) !== JSON.stringify(this.settings)) throw new Error('Restored ledger settings do not match.');
    if (!Array.isArray(saved.events) || !Array.isArray(saved.proofs) || !Array.isArray(saved.closedRounds)) throw new Error('Serialized shadow ledger is incomplete.');
    const next = integer(saved.nextRoundStart, 'restored nextRoundStart');
    if (next < this.settings.startAt || (next - this.settings.startAt) % this.settings.roundSeconds !== 0) throw new Error('Restored round cursor is invalid.');
    this.ingest(saved.events);
    for (const proof of saved.proofs) this.proveCoverage({ ...proof, startSlot: proof.startSlot ?? undefined, endSlot: proof.endSlot ?? undefined, proofId: proof.proofId ?? undefined });
    this.finalize({ through: next });
    if (this._nextRoundStart !== next || JSON.stringify(this._closed) !== JSON.stringify(saved.closedRounds)
      || String(this._carry) !== saved.rolloverLamports || String(this._plannedWinner) !== saved.plannedWinnerLamports || String(this._plannedReserve) !== saved.plannedReserveLamports) {
      throw new Error('Serialized shadow ledger accounting or closed plans are inconsistent.');
    }
  }
}

export function createRoundLedger(settings, restoredState = null) {
  return new ShadowRoundLedger(settings, restoredState);
}
export function restoreRoundLedger(serialized, expectedSettings = null) {
  const saved = typeof serialized === 'string' ? JSON.parse(serialized) : serialized;
  return new ShadowRoundLedger(expectedSettings ?? saved.settings, saved);
}
