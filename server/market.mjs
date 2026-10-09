// Amounts arrive from JSON or query text. Accept a finite number or a plain decimal string only:
// no arrays, objects, NaN, Infinity, signs, or exponent notation.
export function plainDecimal(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Enter a finite decimal amount.');
    value = String(value);
  }
  if (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value)) throw new Error('Enter a positive decimal amount such as 0.05, without an exponent, NaN, or Infinity.');
  return value;
}

const SLIPPAGE_PERCENTS = [1, 5, 10];
function slippagePercent(value) {
  const percent = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof percent !== 'number' || !SLIPPAGE_PERCENTS.includes(percent)) throw new Error('Choose a supported slippage tolerance.');
  return percent;
}

export function decimalUnits(value, decimals) {
  const string = plainDecimal(value);
  const [whole, fraction = ''] = string.split('.');
  if (fraction.length > decimals) throw new Error(`Use at most ${decimals} decimal places.`);
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0'));
  if (units <= 0n || units > 18_446_744_073_709_551_615n) throw new Error('Amount is outside the supported range.');
  return units;
}

export function quoteTrade(state, side, amount, slippage = 1) {
  if (!['buy', 'sell'].includes(side)) throw new Error('Choose buy or sell.');
  const percent = slippagePercent(slippage);
  const units = decimalUnits(amount, side === 'buy' ? 9 : 6);
  const virtualSol = BigInt(Math.round(state.virtualSol * 1e9));
  const virtualTokens = BigInt(Math.round(state.virtualTokens * 1e6));
  const bps = BigInt(Math.round(state.feePct * 100));
  let fee, output;
  if (side === 'buy') {
    fee = units * bps / 10000n;
    const net = units - fee;
    output = virtualTokens * net / (virtualSol + net);
  } else {
    const gross = virtualSol * units / (virtualTokens + units);
    fee = gross * bps / 10000n;
    output = gross - fee;
    if (gross > BigInt(Math.round(state.realSol * 1e9))) throw new Error('Not enough SOL in the curve for this sale.');
  }
  if (output === 0n) throw new Error('Amount is too small to trade.');
  const decimals = side === 'buy' ? 6 : 9;
  const minimum = output * BigInt(100 - percent) / 100n;
  const format = value => `${value / (10n ** BigInt(decimals))}.${String(value % (10n ** BigInt(decimals))).padStart(decimals, '0')}`;
  return { side, amount: String(amount), output: Number(output) / 10 ** decimals, unit: side === 'buy' ? 'DLINE' : 'SOL', fee: Number(fee) / 1e9, feePct: state.feePct, slippage: percent, minOut: format(minimum), qualifies: side === 'buy' && units >= 50000000n };
}

export function buildCandles(trades, interval = 10) {
  const buckets = new Map();
  for (const trade of [...trades].sort((a, b) => a.timestamp - b.timestamp)) {
    const time = Math.floor(trade.timestamp / (interval * 1000)) * interval;
    const current = buckets.get(time);
    if (current) {
      current.high = Math.max(current.high, trade.mc);
      current.low = Math.min(current.low, trade.mc);
      current.close = trade.mc;
      current.volume = Math.round((current.volume + trade.sol) * 1e9) / 1e9;
    } else buckets.set(time, { time, open: trade.mc, high: trade.mc, low: trade.mc, close: trade.mc, volume: trade.sol });
  }
  return [...buckets.values()].slice(-1500);
}
