import test from 'node:test';
import assert from 'node:assert/strict';
import { decimalUnits, quoteTrade, buildCandles } from '../server/market.mjs';
const state = { virtualSol: 30, virtualTokens: 1073000000, feePct: .3, realSol: 10 };
test('decimal parsing preserves lamports and rejects ambiguity', () => {
  assert.equal(decimalUnits('0.000000001', 9), 1n);
  assert.equal(decimalUnits('0.050000000', 9), 50000000n);
  for (const invalid of ['NaN', '-1', '1e6', '0', '0.0000000001']) assert.throws(() => decimalUnits(invalid, 9));
});
test('quote uses creator fees and exact integer rounding; minimum is applied', () => {
  const quote = quoteTrade(state, 'buy', '0.05', 5);
  assert.equal(quote.fee, .00015);
  assert.equal(quote.qualifies, true);
  assert.equal(quote.output, Number(1073000000000000n * 49850000n / 30049850000n) / 1e6);
  assert.equal(decimalUnits(quote.minOut, 6), BigInt(Math.round(quote.output * 1e6)) * 95n / 100n);
  assert.equal(quoteTrade(state, 'buy', '0.049999999').qualifies, false);
});
test('sales cannot quote unavailable principal as liquidity', () => {
  assert.throws(() => quoteTrade({ ...state, realSol: 0 }, 'sell', '1000'), /Not enough SOL/);
  const quote = quoteTrade(state, 'sell', '1000');
  assert.ok(quote.output > 0 && quote.fee > 0);
});
test('candles sort trades and retain OHLC without invented points', () => {
  const candles = buildCandles([{timestamp:12000,mc:31,sol:1},{timestamp:1000,mc:30,sol:.1},{timestamp:6000,mc:29,sol:.2},{timestamp:8000,mc:32,sol:.3}]);
  assert.deepEqual(candles, [{time:0,open:30,high:32,low:29,close:32,volume:.6},{time:10,open:31,high:31,low:31,close:31,volume:1}]);
});
