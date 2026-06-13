/**
 * Verification tool: proves seedOpen() populates yes_price_at_open in a real
 * windows doc, using the currently-active Polymarket window. Deterministic and
 * fast — no need to wait for a live boundary.
 *
 *   1. populate polymarket_markets like the poller does
 *   2. seedOpen(T) for the active window start T
 *   3. read the windows doc back and assert yes_price_at_open is set
 */
'use strict';

const config = require('../src/config');
const { fetchRecentMarkets } = require('../src/lib/polymarket');
const { polymarketMarkets, windows, closeMongo } = require('../src/db/mongo');
const { closeRedis } = require('../src/db/redis');
const { seedOpen } = require('../src/window/windowBuilder');

const WIN = config.resolution.WINDOW_SECONDS * 1000;

(async () => {
  const markets = await fetchRecentMarkets({ closedLimit: 6, upcomingLimit: 12 });
  const col = await polymarketMarkets();
  const now = Date.now();
  for (const mk of markets) {
    await col.updateOne(
      { market_id: mk.market_id },
      { $set: { ...mk, updated_at: now }, $setOnInsert: { first_seen_at: now } },
      { upsert: true }
    );
  }

  const T = Math.floor(now / WIN) * WIN; // currently-active window start
  console.log('active window start:', new Date(T).toISOString());
  const r = await seedOpen(T);
  console.log('seedOpen result:', r);

  const w = await (await windows()).findOne({ window_start_ms: T });
  console.log('window doc:', JSON.stringify({
    window_start_ms: w.window_start_ms,
    polymarket_market_id: w.polymarket_market_id,
    question: w.question,
    yes_price_at_open: w.yes_price_at_open,
    no_price_at_open: w.no_price_at_open,
    price_at_open_source: w.price_at_open_source,
    opened_at: w.opened_at ? new Date(w.opened_at).toISOString() : null,
  }, null, 2));
  console.log(w.yes_price_at_open != null
    ? 'VERIFIED: yes_price_at_open populated'
    : 'STILL NULL — investigate');

  await Promise.all([closeRedis(), closeMongo()]);
  process.exit(0);
})().catch((e) => { console.error('verify failed:', e.message); process.exit(1); });
