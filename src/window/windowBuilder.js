/**
 * Phase 3 — Window Builder
 * ------------------------
 * Aligned to Polymarket's 5-minute windows (boundaries on multiples of 300s).
 *
 * At each boundary T (after a short settle delay so the closing candle/trades
 * land in Redis):
 *   1. seedOpen(T)         — snapshot the just-OPENED window's Polymarket price
 *                            into a windows doc (yes/no price at open).
 *   2. finalize(T-300)     — compute features for the window that just CLOSED
 *                            from the Redis streams, then freeze them into that
 *                            window's doc (features_frozen_at set, label still
 *                            null — the Label Engine fills label later).
 *
 * The feature freeze (features_frozen_at) always happens at window close, before
 * any label is applied, which is the anti-leakage guarantee.
 *
 * Usage:
 *   node windowBuilder.js              # daemon, runs every 5 minutes
 *   node windowBuilder.js --once       # build the most recently closed window
 *   node windowBuilder.js --once --start <unixMs>   # build a specific window
 */
'use strict';

const config = require('../config');
const { getRedis, closeRedis } = require('../db/redis');
const { windows, polymarketMarkets, closeMongo } = require('../db/mongo');
const { parseEntries } = require('../lib/streams');
const { computeFeatures } = require('./features');
const { fetchJSON } = require('../lib/http');

const WIN_MS = config.resolution.WINDOW_SECONDS * 1000;

// --- Redis reads -----------------------------------------------------------
async function readStream(key, startMs, endMs) {
  // [startMs, endMs): partial ids => start uses seq 0, end uses max seq.
  const entries = await getRedis().xrange(key, String(startMs), String(endMs - 1));
  return parseEntries(entries);
}

async function readKlineHistory(endMs, count) {
  const entries = await getRedis().xrevrange(
    config.streams.klines, String(endMs - 1), '-', 'COUNT', count
  );
  return parseEntries(entries).reverse(); // ascending
}

// --- REST backfill (klines only; depth/trades can't be reconstructed) ------
async function backfillKlines(startMs, endMs, count) {
  const from = startMs - count * 60_000;
  const url =
    `${config.binanceRestBase}/api/v3/klines?symbol=${config.binanceSymbol}` +
    `&interval=1m&startTime=${from}&endTime=${endMs}&limit=1000`;
  const raw = await fetchJSON(url);
  return raw.map((k) => ({
    open_time: k[0], open: k[1], high: k[2], low: k[3],
    close: k[4], volume: k[5], close_time: k[6],
  }));
}

// --- Step 1: seed the opening window with Polymarket price-at-open ----------
async function seedOpen(T) {
  const market = await (await polymarketMarkets()).findOne({ window_start_ms: T });
  let yesOpen = null, noOpen = null;
  if (market && Array.isArray(market.outcome_prices) && market.outcome_prices.length >= 2) {
    yesOpen = market.outcome_prices[0];
    noOpen = market.outcome_prices[1];
  }
  const now = Date.now();
  await (await windows()).updateOne(
    { window_start_ms: T },
    {
      $set: {
        window_end_ms: T + WIN_MS,
        polymarket_market_id: market ? market.market_id : null,
        question: market ? market.question : null,
        yes_price_at_open: yesOpen,
        no_price_at_open: noOpen,
        price_at_open_source: 'open_poll',
        opened_at: now,
      },
      $setOnInsert: { created_at: now, label: null },
    },
    { upsert: true }
  );
  return { yesOpen, noOpen, hasMarket: !!market };
}

// --- Step 2: finalize the closed window with frozen features ----------------
async function finalize(start) {
  const end = start + WIN_MS;

  let klines = await readKlineHistory(end, config.windowBuilder.klineHistoryCount);
  const hasOpen = klines.some((k) => +k.open_time === start);
  const hasClose = klines.some((k) => +k.open_time === end - 60_000);
  // Backfill from REST when the boundary candles are missing OR when there isn't
  // enough history to warm up the indicators (e.g. the first ~30m after a
  // restart) — otherwise MACD/ADX come back null for those early windows.
  const thinHistory = klines.length < config.windowBuilder.minHistory;
  let klineSource = 'redis';
  if (!hasOpen || !hasClose || thinHistory) {
    try {
      const bf = await backfillKlines(start, end, config.windowBuilder.klineHistoryCount);
      if (bf.length) { klines = bf; klineSource = 'rest_backfill'; }
    } catch (e) {
      console.error('[window] kline backfill failed:', e.message);
    }
  }

  const trades = await readStream(config.streams.trades, start, end);
  const depth = await readStream(config.streams.depth, start, end);
  const feats = computeFeatures({ trades, klines, depth, windowStartMs: start, windowEndMs: end });

  const wcol = await windows();
  const existing = await wcol.findOne({ window_start_ms: start });
  const market = await (await polymarketMarkets()).findOne({ window_start_ms: start });
  const now = Date.now();

  const set = {
    window_end_ms: end,
    ...feats,
    kline_source: klineSource,
    features_frozen_at: now,
    status: feats.complete ? 'features_frozen' : 'incomplete',
  };
  if (market) {
    set.polymarket_market_id = market.market_id;
    if (!existing || existing.question == null) set.question = market.question;
  }
  // If the open snapshot is missing (e.g. cold start), fall back to the latest
  // polled price — flagged so we know it's less precise than an open snapshot.
  if ((!existing || existing.yes_price_at_open == null) &&
      market && Array.isArray(market.outcome_prices) && market.outcome_prices.length >= 2) {
    set.yes_price_at_open = market.outcome_prices[0];
    set.no_price_at_open = market.outcome_prices[1];
    set.price_at_open_source = 'close_poll_fallback';
  }

  await wcol.updateOne(
    { window_start_ms: start },
    { $set: set, $setOnInsert: { created_at: now, label: null } },
    { upsert: true }
  );
  return { start, end, feats, klineSource };
}

function logResult({ start, end, feats, klineSource }) {
  const t = (ms) => new Date(ms).toISOString().slice(11, 19);
  if (!feats.complete) {
    console.warn(`[window] ${t(start)}-${t(end)} INCOMPLETE (klines=${klineSource}, ` +
      `candles=${feats.candles_in_window}, trades=${feats.trade_count}, depth=${feats.depth_snapshot_count}) — features_frozen but no price basis`);
    return;
  }
  console.log(
    `[window] ${t(start)}-${t(end)} frozen | ` +
    `move=${feats.price_move?.toFixed(2)} (${feats.price_move_pct?.toFixed(3)}%)${feats.dead_zone ? ' DEAD_ZONE' : ''} | ` +
    `regime=${feats.regime} cvd=${feats.cvd?.toFixed(3)} macd=${feats.macd_3_15?.toFixed(2)} ` +
    `adx=${feats.adx_14?.toFixed(1)} bid_imb=${feats.bid_imbalance?.toFixed(3)} | ` +
    `trades=${feats.trade_count} depth=${feats.depth_snapshot_count} klines=${klineSource}`
  );
}

// --- Daemon loop -----------------------------------------------------------
let timer = null;
let stopped = false;

const nextBoundary = (now) => Math.ceil(now / WIN_MS) * WIN_MS;

function scheduleLoop() {
  const now = Date.now();
  let nb = nextBoundary(now);
  if (nb - now < 1000) nb += WIN_MS; // don't fire on a boundary that's basically now
  const delay = nb + config.windowBuilder.settleDelayMs - Date.now();
  console.log(`[window] next build at ${new Date(nb).toISOString()} (in ${Math.round(delay / 1000)}s)`);
  timer = setTimeout(async () => {
    if (stopped) return;
    try {
      await seedOpen(nb);
      const r = await finalize(nb - WIN_MS);
      logResult(r);
    } catch (e) {
      console.error('[window] tick error:', e.message);
    }
    if (!stopped) scheduleLoop();
  }, delay);
}

function shutdown() {
  stopped = true;
  if (timer) clearTimeout(timer);
  console.log('[window] shutting down');
  Promise.all([closeRedis(), closeMongo()]).finally(() => process.exit(0));
}

async function main() {
  const args = process.argv.slice(2);
  const once = args.includes('--once');

  if (once) {
    let start;
    const si = args.indexOf('--start');
    if (si !== -1 && args[si + 1]) {
      start = parseInt(args[si + 1], 10);
    } else {
      // Most recently fully-closed window.
      const lastBoundary = Math.floor(Date.now() / WIN_MS) * WIN_MS;
      start = lastBoundary - WIN_MS;
    }
    console.log(`[window] --once building window starting ${new Date(start).toISOString()}`);
    const r = await finalize(start);
    logResult(r);
    await Promise.all([closeRedis(), closeMongo()]);
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  console.log('[window] builder started (aligned to Polymarket 5m windows)');
  scheduleLoop();
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[window] fatal:', e.message);
    process.exit(1);
  });
}

module.exports = { seedOpen, finalize };
