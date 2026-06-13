/**
 * collector_polymarket.js — poll Gamma API every 30s -> Mongo polymarket_markets
 *
 * Upserts metadata for active and recently-closed BTC Up/Down 5m markets, and
 * captures the resolution outcome (YES/NO) the moment a market resolves.
 * resolved_at is stamped once, on the first cycle a market is seen resolved.
 *
 * NOTE: implied probabilities (yes_price_at_open) are NOT captured here — the
 * Window Builder snapshots those at window open. This poller only owns
 * metadata + final resolution.
 */
'use strict';

const config = require('../config');
const { polymarketMarkets, closeMongo } = require('../db/mongo');
const { fetchRecentMarkets } = require('../lib/polymarket');

let timer = null;
let stopped = false;
let cycles = 0;

async function poll() {
  if (stopped) return;
  try {
    const markets = await fetchRecentMarkets({ closedLimit: 24, upcomingLimit: 12 });
    const col = await polymarketMarkets();
    const now = Date.now();
    let resolvedCount = 0;
    let newlyResolved = 0;

    for (const mk of markets) {
      await col.updateOne(
        { market_id: mk.market_id },
        { $set: { ...mk, updated_at: now }, $setOnInsert: { first_seen_at: now } },
        { upsert: true }
      );
      if (mk.resolved) {
        resolvedCount++;
        // Stamp resolved_at exactly once (only when the field is still absent).
        const r = await col.updateOne(
          { market_id: mk.market_id, resolved_at: { $exists: false } },
          { $set: { resolved_at: now } }
        );
        if (r.modifiedCount > 0) newlyResolved++;
      }
    }

    cycles++;
    console.log(
      `[polymarket] cycle ${cycles}: upserted ${markets.length} markets ` +
      `(${resolvedCount} resolved, ${newlyResolved} newly resolved this cycle)`
    );
  } catch (e) {
    console.error('[polymarket] poll error:', e.message);
  } finally {
    if (!stopped) timer = setTimeout(poll, config.polymarketPollMs);
  }
}

function shutdown() {
  stopped = true;
  if (timer) clearTimeout(timer);
  console.log('[polymarket] shutting down');
  closeMongo().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`[polymarket] collector started, polling every ${config.polymarketPollMs}ms`);
poll();
