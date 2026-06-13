/**
 * Central config + locked constants for the whole platform.
 * Every service imports from here so the Phase 0 invariants can never drift.
 */
'use strict';

require('dotenv').config();

// ---------------------------------------------------------------------------
// LOCKED constants from Phase 0 (resolution validator). Do not change without
// re-running the validator — every label in the dataset depends on these.
// ---------------------------------------------------------------------------
const RESOLUTION = Object.freeze({
  RESOLUTION_DEFINITION: 'kline_open_close',
  DEAD_ZONE_THRESHOLD: 10.0,   // USD; |close-open| below this = coin-flip, abstain
  LABEL_SCHEMA: 'close_gt_open', // label = 1 if close_price > open_price else 0
  WINDOW_SECONDS: 300,
});

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------
const config = Object.freeze({
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  mongoUrl: process.env.MONGO_URL || 'mongodb://127.0.0.1:27017',
  mongoDb: process.env.MONGO_DB || 'polymarket',

  binanceSymbol: process.env.BINANCE_SYMBOL || 'BTCUSDT',
  binanceWsBase: process.env.BINANCE_WS_BASE || 'wss://stream.binance.com:9443/ws',
  binanceRestBase: process.env.BINANCE_REST_BASE || 'https://api.binance.com',

  // Polymarket (Gamma API). Series 10684 = "BTC Up or Down 5m".
  gammaBase: process.env.GAMMA_BASE || 'https://gamma-api.polymarket.com',
  polymarketSeriesId: parseInt(process.env.POLYMARKET_SERIES_ID || '10684', 10),
  polymarketPollMs: parseInt(process.env.POLYMARKET_POLL_MS || '30000', 10),

  // Reconnect a WS stream if no message arrives within this window.
  wsStaleMs: parseInt(process.env.WS_STALE_MS || '30000', 10),

  // Window Builder (Phase 3). Indicator periods + regime thresholds.
  // Regime thresholds are heuristic defaults — they get tuned in backtesting.
  windowBuilder: Object.freeze({
    settleDelayMs: 8000,        // wait after a boundary so the closing candle/trades land
    klineHistoryCount: 40,      // 1m candles to pull for indicator warm-up (Redis holds ~30m)
    minHistory: 30,             // if Redis has fewer candles, backfill from REST (cold-start warmup for MACD/ADX)
    macd: Object.freeze({ fast: 3, slow: 15, signal: 9 }),
    atrPeriod: 14,
    adxPeriod: 14,
    regime: Object.freeze({
      adxTrend: 25,             // ADX >= this => trending
      atrPctVolatile: 0.12,     // 1m ATR as % of price >= this => volatile (chaotic)
    }),
  }),

  // Redis hot-storage horizon. Streams are trimmed to this age by collectors.
  redisStreamTtlMs: parseInt(process.env.REDIS_STREAM_TTL_MS || '1800000', 10),

  // Redis stream keys (Phase 2 collectors write here).
  streams: Object.freeze({
    trades: 'btc:trades',
    klines: 'btc:klines',
    depth: 'btc:depth',
  }),

  // MongoDB collections — only two, by design. Everything collapses into windows.
  collections: Object.freeze({
    windows: 'windows',
    polymarketMarkets: 'polymarket_markets',
  }),

  resolution: RESOLUTION,
});

module.exports = config;
