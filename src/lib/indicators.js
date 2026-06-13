/**
 * Technical indicators used by the Window Builder. All functions take plain
 * number arrays in ascending time order and return the latest value (or a
 * sparse array). Wilder smoothing is used for ATR/ADX, matching standard TA.
 *
 * These are intentionally dependency-free and operate on the ~30-40 1-minute
 * candles Redis holds. With limited history the warm-up is approximate, which
 * is fine: the same computation runs live and in backtest, so it's consistent.
 */
'use strict';

const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);

/** Exponential moving average. Returns a sparse array; values before
 * period-1 are undefined, out[period-1] seeded with the SMA. */
function emaSeries(values, period) {
  const out = [];
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let sma = 0;
  for (let i = 0; i < period; i++) sma += values[i];
  out[period - 1] = sma / period;
  for (let i = period; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

/** MACD line / signal / histogram (last values). Defaults 3/15/9. */
function macd(closes, fast = 3, slow = 15, signalPeriod = 9) {
  const ef = emaSeries(closes, fast);
  const es = emaSeries(closes, slow);
  const line = [];
  for (let i = 0; i < closes.length; i++) {
    if (ef[i] != null && es[i] != null) line.push(ef[i] - es[i]);
  }
  if (line.length === 0) return { line: null, signal: null, hist: null };
  const sigSeries = emaSeries(line, signalPeriod);
  const lastLine = line[line.length - 1];
  const lastSig = sigSeries.length ? sigSeries[sigSeries.length - 1] : null;
  return {
    line: lastLine,
    signal: lastSig,
    hist: lastSig != null ? lastLine - lastSig : null,
  };
}

function trueRanges(high, low, close) {
  const tr = [];
  for (let i = 0; i < high.length; i++) {
    if (i === 0) tr[i] = high[i] - low[i];
    else {
      tr[i] = Math.max(
        high[i] - low[i],
        Math.abs(high[i] - close[i - 1]),
        Math.abs(low[i] - close[i - 1])
      );
    }
  }
  return tr;
}

/** Wilder's smoothing. out[period-1] = SMA of first `period`, then recursive. */
function wilderSmooth(values, period) {
  const out = [];
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  out[period - 1] = sum / period;
  for (let i = period; i < values.length; i++) {
    out[i] = (out[i - 1] * (period - 1) + values[i]) / period;
  }
  return out;
}

/** Latest ATR (Wilder). */
function atr(high, low, close, period = 14) {
  const tr = trueRanges(high, low, close);
  const a = wilderSmooth(tr, period);
  return a.length ? a[a.length - 1] : null;
}

/** Latest ADX (Wilder). Needs ~2*period candles to be meaningful. */
function adx(high, low, close, period = 14) {
  const n = high.length;
  if (n < period + 1) return null;
  const plusDM = [];
  const minusDM = [];
  const tr = [];
  for (let i = 0; i < n; i++) {
    if (i === 0) { plusDM[i] = 0; minusDM[i] = 0; tr[i] = high[i] - low[i]; continue; }
    const up = high[i] - high[i - 1];
    const down = low[i - 1] - low[i];
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
    tr[i] = Math.max(
      high[i] - low[i],
      Math.abs(high[i] - close[i - 1]),
      Math.abs(low[i] - close[i - 1])
    );
  }
  const atrS = wilderSmooth(tr, period);
  const pS = wilderSmooth(plusDM, period);
  const mS = wilderSmooth(minusDM, period);
  const dx = [];
  for (let i = period - 1; i < n; i++) {
    if (atrS[i] == null || atrS[i] === 0) continue;
    const pdi = 100 * (pS[i] / atrS[i]);
    const mdi = 100 * (mS[i] / atrS[i]);
    const denom = pdi + mdi;
    dx.push(denom > 0 ? (100 * Math.abs(pdi - mdi)) / denom : 0);
  }
  if (dx.length === 0) return null;
  if (dx.length < period) return avg(dx);
  // ADX = Wilder smoothing of DX.
  let adxPrev = avg(dx.slice(0, period));
  for (let i = period; i < dx.length; i++) {
    adxPrev = (adxPrev * (period - 1) + dx[i]) / period;
  }
  return adxPrev;
}

/** Sample stdev of simple returns of a close series. */
function returnsStdev(closes) {
  if (closes.length < 2) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  const m = avg(rets);
  const v = avg(rets.map((r) => (r - m) ** 2));
  return Math.sqrt(v);
}

module.exports = { avg, emaSeries, macd, atr, adx, returnsStdev };
