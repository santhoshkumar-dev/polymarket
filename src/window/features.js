/**
 * Pure feature computation for a single 5-minute window. Given the raw Redis
 * data (trades, klines-with-history, depth snapshots) and the window bounds,
 * returns the feature object that gets frozen into the `windows` collection.
 *
 * Pure + side-effect-free so it can be unit-tested and reused in backtests.
 */
'use strict';

const config = require('../config');
const { macd, atr, adx, returnsStdev, avg } = require('../lib/indicators');

const num = (v) => (v == null ? null : parseFloat(v));

/**
 * @param {object} p
 * @param {Array}  p.trades   ascending trade objects {price,qty,isBuyerMaker,tradeTime}
 * @param {Array}  p.klines   ascending 1m candle objects incl. history up to window end
 * @param {Array}  p.depth    ascending depth snapshots {bid_imbalance,top5_imbalance,...}
 * @param {number} p.windowStartMs
 * @param {number} p.windowEndMs
 */
function computeFeatures({ trades, klines, depth, windowStartMs, windowEndMs }) {
  const cfg = config.windowBuilder;

  // --- Trades: CVD, buy/sell, momentum -------------------------------------
  let buyVol = 0, sellVol = 0, upticks = 0, downticks = 0, prevPrice = null;
  for (const t of trades) {
    const q = num(t.qty);
    const px = num(t.price);
    if (t.isBuyerMaker === '1') sellVol += q;   // buyer is maker => aggressive SELL
    else buyVol += q;                            // aggressive BUY
    if (prevPrice != null) {
      if (px > prevPrice) upticks++;
      else if (px < prevPrice) downticks++;
    }
    prevPrice = px;
  }
  const cvd = buyVol - sellVol;
  const totalVol = buyVol + sellVol;
  const buySellRatio = sellVol > 0 ? buyVol / sellVol : null;
  const tickMomentum = upticks - downticks;

  // --- Klines: prices in-window + indicators over history ------------------
  const inWindow = klines.filter(
    (k) => num(k.open_time) >= windowStartMs && num(k.open_time) < windowEndMs
  );
  const openCandle = klines.find((k) => num(k.open_time) === windowStartMs);
  const closeCandle = klines.find((k) => num(k.open_time) === windowEndMs - 60_000);

  const openPrice = openCandle ? num(openCandle.open) : null;
  const closePrice = closeCandle ? num(closeCandle.close) : null;
  const high = inWindow.length ? Math.max(...inWindow.map((k) => num(k.high))) : null;
  const low = inWindow.length ? Math.min(...inWindow.map((k) => num(k.low))) : null;
  const klineVolume = inWindow.reduce((s, k) => s + num(k.volume), 0);

  // Indicators use the full history (ascending) up to the window's close candle
  // only — never future candles — so there is no leakage.
  const closes = klines.map((k) => num(k.close));
  const highs = klines.map((k) => num(k.high));
  const lows = klines.map((k) => num(k.low));
  const m = macd(closes, cfg.macd.fast, cfg.macd.slow, cfg.macd.signal);
  const atrVal = atr(highs, lows, closes, cfg.atrPeriod);
  const adxVal = adx(highs, lows, closes, cfg.adxPeriod);
  const retStd = returnsStdev(closes);
  const atrPct = atrVal != null && closePrice ? (atrVal / closePrice) * 100 : null;

  // --- Regime classification ------------------------------------------------
  let regime = 'range';
  if (atrPct != null && atrPct >= cfg.regime.atrPctVolatile) regime = 'volatile';
  else if (adxVal != null && adxVal >= cfg.regime.adxTrend) regime = 'trend';

  // --- Depth: average imbalance --------------------------------------------
  const bidImb = depth.map((d) => num(d.bid_imbalance)).filter((v) => v != null);
  const top5Imb = depth.map((d) => num(d.top5_imbalance)).filter((v) => v != null);

  // --- Label basis (RESOLUTION_DEFINITION = kline_open_close) ---------------
  const priceMove = openPrice != null && closePrice != null ? closePrice - openPrice : null;
  const priceMovePct = priceMove != null && openPrice ? (priceMove / openPrice) * 100 : null;
  const deadZone = priceMove != null
    ? Math.abs(priceMove) < config.resolution.DEAD_ZONE_THRESHOLD
    : null;

  // We need both boundary candles to have a valid label basis.
  const complete = openPrice != null && closePrice != null && inWindow.length >= 1;

  return {
    complete,
    // price basis
    open_price: openPrice,
    close_price: closePrice,
    high_price: high,
    low_price: low,
    kline_volume: klineVolume,
    candles_in_window: inWindow.length,
    price_move: priceMove,
    price_move_pct: priceMovePct,
    dead_zone: deadZone,
    // order flow
    cvd,
    buy_volume: buyVol,
    sell_volume: sellVol,
    buy_sell_ratio: buySellRatio,
    tick_momentum: tickMomentum,
    trade_count: trades.length,
    total_volume: totalVol,
    // momentum / trend
    macd_3_15: m.line,
    macd_signal: m.signal,
    macd_hist: m.hist,
    atr_14: atrVal,
    atr_pct: atrPct,
    adx_14: adxVal,
    returns_stdev: retStd,
    regime,
    // book
    bid_imbalance: bidImb.length ? avg(bidImb) : null,
    top5_imbalance: top5Imb.length ? avg(top5Imb) : null,
    depth_snapshot_count: depth.length,
  };
}

module.exports = { computeFeatures };
