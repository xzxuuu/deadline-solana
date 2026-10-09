import assert from 'node:assert/strict';
import test from 'node:test';
import { createRoundLedger, restoreRoundLedger } from '../pump/rounds.mjs';

const settings = { mint: 'MintDemo', minBuyLamports: '50000000', winnerBps: 8000, roundSeconds: 30, startAt: 0, excludedWallets: ['creator', 'treasury'] };
function event(id, overrides = {}) {
  return { id: String(id), signature: `signature-${id}`, slot: Number(id), transactionIndex: 0, eventIndex: 0, timestamp: 1, user: 'alice', side: 'buy', buyLamports: '50000000', creatorFeeLamports: '1', mint: 'MintDemo', route: 'pump', ...overrides };
}
const proof = (from, to, overrides = {}) => ({ from, to, finalized: true, complete: true, ...overrides });

test('minimum eligibility, exclusions, sell fees, full rollover and floor 80/20 are exact', () => {
  const ledger = createRoundLedger(settings);
  ledger.ingest([
    event(1, { buyLamports: '49999999', creatorFeeLamports: '11' }),
    event(2, { user: 'creator', creatorFeeLamports: '13' }),
    event(3, { side: 'sell', buyLamports: '0', creatorFeeLamports: '17' }),
    event(20, { timestamp: 30, user: 'bob', transactionIndex: 4, eventIndex: 1, creatorFeeLamports: '37' }),
    event(19, { timestamp: 40, user: 'alice', buyLamports: '60000000', creatorFeeLamports: '23' }),
    event(21, { timestamp: 45, buyLamports: '49999999', creatorFeeLamports: '3' }),
    event(22, { timestamp: 46, user: 'treasury', buyLamports: '100000000', creatorFeeLamports: '5' }),
    event(23, { timestamp: 47, side: 'sell', buyLamports: '0', creatorFeeLamports: '7' }),
    event(24, { timestamp: 60, user: 'carol', creatorFeeLamports: '9' }),
  ].reverse());
  ledger.proveCoverage(proof(0, 90));
  const rounds = ledger.finalize();
  assert.equal(rounds.length, 3);
  assert.deepEqual(rounds.map(r => [r.status, r.winner, r.roundFeeLamports, r.rolloverInLamports, r.rolloverOutLamports, r.winnerLamports, r.reserveLamports]), [
    ['carryover', null, '41', '0', '41', '0', '0'],
    ['would_pay', 'bob', '75', '41', '0', '92', '24'],
    ['would_pay', 'carol', '9', '0', '0', '7', '2'],
  ]);
  assert.deepEqual(rounds[1].eventIds, ['19', '20', '21', '22', '23']);
  assert.equal(rounds[1].qualifyingBuyCount, 2);
  assert.equal(rounds[1].winningEventId, '20', 'Canonical slot order determines the leader even when timestamps differ.');
  assert.deepEqual(ledger.status().totals, { accruedCreatorFeeLamports: '125', pendingFeeLamports: '0', rolloverLamports: '0', plannedWinnerLamports: '99', plannedReserveLamports: '26' });
});

test('transaction and event positions determine the winner independently of arrival order', () => {
  const ledger = createRoundLedger(settings);
  const events = [
    event(1, { slot: 10, transactionIndex: 2, eventIndex: 5, user: 'alice' }),
    event(2, { slot: 10, transactionIndex: 3, eventIndex: 0, user: 'bob' }),
    event(3, { slot: 10, transactionIndex: 3, eventIndex: 1, user: 'carol' }),
  ];
  ledger.ingest([events[2], events[0]]);
  ledger.ingest(events[1]);
  assert.equal(ledger.status().currentRound.leader, 'carol');
  ledger.proveCoverage(proof(0, 30));
  assert.equal(ledger.finalize()[0].winner, 'carol');
  const other = createRoundLedger(settings);
  other.ingest(events);
  other.proveCoverage(proof(0, 30));
  other.finalize();
  assert.equal(other.serialize(), ledger.serialize());
});

test('fees and payouts stay precise above Number.MAX_SAFE_INTEGER', () => {
  const ledger = createRoundLedger(settings);
  ledger.ingest(event(1, { buyLamports: '10000000000000000000', creatorFeeLamports: '9007199254740993' }));
  ledger.proveCoverage(proof(0, 30));
  const round = ledger.finalize()[0];
  assert.equal(round.winnerLamports, '7205759403792794');
  assert.equal(round.reserveLamports, '1801439850948199');
  assert.equal(BigInt(round.winnerLamports) + BigInt(round.reserveLamports), 9007199254740993n);
});

test('complete contiguous finalized coverage is required; missing and undecodable ranges block later periods', () => {
  const ledger = createRoundLedger(settings);
  ledger.ingest([event(1), event(2, { timestamp: 31 }), event(3, { timestamp: 61 })]);
  ledger.proveCoverage(proof(60, 90));
  ledger.proveCoverage(proof(0, 30));
  assert.equal(ledger.coverageThrough, 30);
  assert.equal(ledger.finalize().length, 1);
  assert.equal(ledger.proveCoverage(proof(30, 60, { missingTransactions: ['missing-signature'] })).accepted, false);
  assert.deepEqual(ledger.status().coverage.blockedRanges, [{ from: 30, to: 60 }]);
  assert.deepEqual(ledger.finalize(), []);
  assert.equal(ledger.proveCoverage(proof(30, 60, { undecodableTransactions: ['unknown-swap'] })).accepted, false);
  assert.deepEqual(ledger.finalize(), []);
  ledger.proveCoverage(proof(30, 59));
  assert.equal(ledger.coverageThrough, 59);
  assert.deepEqual(ledger.finalize(), [], '59 is an exclusive cutoff, not a proof through second 60.');
  ledger.proveCoverage(proof(59, 60));
  assert.equal(ledger.coverageThrough, 90);
  assert.equal(ledger.finalize().length, 2);
  assert.deepEqual(ledger.status().coverage.blockedRanges, []);
});

test('an unfinalized head and an incomplete bootstrap round never close a round', () => {
  const ledger = createRoundLedger(settings);
  ledger.ingest(event(1));
  ledger.proveCoverage(proof(0, 30, { finalized: false }));
  assert.equal(ledger.coverageThrough, 0);
  assert.deepEqual(ledger.finalize(), []);
  ledger.proveCoverage(proof(5, 30));
  assert.equal(ledger.coverageThrough, 0, 'The missing bootstrap prefix is never assumed empty.');
  assert.deepEqual(ledger.finalize(), []);
  assert.throws(() => createRoundLedger({ ...settings, startAt: 5 }), /full round boundary/);
  const firstFull = createRoundLedger({ ...settings, startAt: 30 });
  assert.equal(firstFull.ingest([event(1), event(2, { timestamp: 31 })]).ignoredBeforeStart, 1);
  firstFull.proveCoverage(proof(5, 60));
  const [round] = firstFull.finalize();
  assert.equal(round.startAt, 30);
  assert.deepEqual(round.eventIds, ['2']);
});

test('exact end boundaries go into the next round, and a late open-round arrival is incorporated', () => {
  const ledger = createRoundLedger(settings);
  ledger.ingest([event(3, { timestamp: 30, user: 'next' }), event(2, { timestamp: 29, user: 'last' })]);
  ledger.proveCoverage(proof(0, 29));
  assert.deepEqual(ledger.finalize(), []);
  ledger.ingest(event(1, { timestamp: 1, user: 'early', creatorFeeLamports: '5' }));
  ledger.proveCoverage(proof(29, 60));
  const rounds = ledger.finalize();
  assert.deepEqual(rounds[0].eventIds, ['1', '2']);
  assert.equal(rounds[0].winner, 'last');
  assert.deepEqual(rounds[1].eventIds, ['3']);
  assert.equal(rounds[1].winner, 'next');
});

test('replay is idempotent, conflicting identities fail, and closed-round batches are atomic', () => {
  const ledger = createRoundLedger(settings);
  const original = event(1);
  assert.deepEqual(ledger.ingest([original, original]), { accepted: 1, ignoredBeforeStart: 0, duplicates: 1, coverageThrough: 0 });
  assert.equal(ledger.ingest(original).duplicates, 1);
  assert.throws(() => ledger.ingest({ ...original, creatorFeeLamports: '2' }), /Conflicting replay/);
  assert.throws(() => ledger.ingest({ ...original, id: 'different' }), /Duplicate transaction event identity/);
  assert.throws(() => ledger.ingest(event(2, { slot: 1 })), /Ambiguous canonical event position/);
  ledger.proveCoverage(proof(0, 30));
  const [plan] = ledger.finalize();
  plan.winnerLamports = '999999';
  plan.funding.executionEnabled = true;
  assert.equal(ledger.status().recentRounds[0].winnerLamports, '0');
  assert.equal(ledger.status().recentRounds[0].funding.executionEnabled, false);
  assert.equal(ledger.ingest(original).duplicates, 1, 'A closed-round exact replay remains safe.');
  assert.throws(() => ledger.ingest([event(3, { timestamp: 31 }), event(2, { timestamp: 10 })]), /immutable closed round/);
  assert.equal(ledger.status().eventCount, 1, 'The future event from a rejected batch is not partially committed.');
  assert.throws(() => ledger.proveCoverage(proof(0, 30, { complete: false })), /immutable closed round/);
  assert.deepEqual(ledger.finalize(), []);
});

test('restart preserves a carryover, gaps, immutable plans, dedup identities and future finalization', () => {
  const ledger = createRoundLedger(settings);
  const low = event(1, { buyLamports: '1', creatorFeeLamports: '101' });
  const next = event(2, { timestamp: 31, user: 'bob', creatorFeeLamports: '2' });
  ledger.ingest([next, low]);
  ledger.proveCoverage(proof(0, 30, { startSlot: 1, endSlot: 5, proofId: 'finalized-page-1' }));
  ledger.finalize();
  ledger.proveCoverage(proof(60, 90));
  ledger.proveCoverage(proof(30, 60, { missingTransactions: ['retry-me'] }));
  const serialized = ledger.serialize();
  const restored = restoreRoundLedger(serialized);
  assert.equal(restored.serialize(), serialized);
  assert.equal(restored.ingest(low).duplicates, 1);
  assert.equal(restored.status().totals.rolloverLamports, '101');
  assert.deepEqual(restored.finalize(), []);
  restored.proveCoverage(proof(30, 60));
  const [round, empty] = restored.finalize();
  assert.equal(round.totalPotLamports, '103');
  assert.equal(round.winnerLamports, '82');
  assert.equal(round.reserveLamports, '21');
  assert.equal(empty.status, 'carryover');
  assert.throws(() => restoreRoundLedger(serialized, { ...settings, winnerBps: 7000 }), /settings do not match/);
  const corrupt = JSON.parse(serialized);
  corrupt.closedRounds[0].rolloverOutLamports = '102';
  assert.throws(() => restoreRoundLedger(corrupt), /inconsistent/);
});

test('coverage may be persisted before finalization without closing extra rounds during restore', () => {
  const ledger = createRoundLedger(settings);
  ledger.ingest(event(1));
  ledger.proveCoverage(proof(0, 90));
  ledger.finalize({ through: 30 });
  const restored = restoreRoundLedger(ledger.serialize());
  assert.equal(restored.status().closedRoundCount, 1);
  assert.equal(restored.finalize().length, 2);
});

test('qualifying amount selection is explicit; later fee claims never fund or double-accrue plans', () => {
  const ledger = createRoundLedger({ ...settings, qualifyingAmountBasis: 'event_trade_quote' });
  ledger.ingest(event(1, { buyLamports: '50150000', qualifyingBuyLamports: '49999999', creatorFeeLamports: '150000' }));
  assert.equal(ledger.status().currentRound.leader, null);
  assert.throws(() => ledger.ingest(event(2, { side: 'claim_creator_fees', creatorFeeLamports: '150000' })), /Fee claims are not trade events/);
  ledger.proveCoverage(proof(0, 30));
  const [round] = ledger.finalize();
  assert.equal(round.roundFeeLamports, '150000');
  assert.equal(round.rolloverOutLamports, '150000');
  assert.equal(round.funding.verified, false);
  assert.equal(round.funding.executionEnabled, false);
  assert.equal(round.funding.status, 'unverified');
  assert.equal('paid' in round, false);
  assert.equal('actualPaid' in round, false);
  assert.throws(() => { ledger.settings.winnerBps = 10000; }, TypeError);
});
