/**
 * Idempotent MongoDB initialization: creates the two collections and their
 * indexes. Safe to run repeatedly. Run via `npm run db:init`.
 *
 * Collections (only two, by design):
 *   windows            — one doc per 5-minute window: frozen features + label
 *   polymarket_markets — metadata + resolution outcome per Polymarket market
 */
'use strict';

const { getDb, closeMongo } = require('../db/mongo');
const config = require('../config');

async function ensureCollection(db, name) {
  const existing = await db.listCollections({ name }).toArray();
  if (existing.length === 0) {
    await db.createCollection(name);
    console.log(`  created collection: ${name}`);
  } else {
    console.log(`  collection exists:  ${name}`);
  }
  return db.collection(name);
}

async function initDb() {
  const db = await getDb();
  console.log(`Initializing MongoDB database "${config.mongoDb}"...`);

  // --- windows ---------------------------------------------------------------
  const windows = await ensureCollection(db, config.collections.windows);
  await windows.createIndexes([
    // One window per 5-minute slot. window_start_ms = unix ms of window start.
    { key: { window_start_ms: 1 }, name: 'uniq_window_start', unique: true },
    { key: { polymarket_market_id: 1 }, name: 'by_market' },
    { key: { regime: 1 }, name: 'by_regime' },
    { key: { label: 1 }, name: 'by_label' },
    { key: { resolution_verified: 1 }, name: 'by_resolution_verified' },
    { key: { dead_zone: 1 }, name: 'by_dead_zone' },
    // Anti-leakage audit: features must freeze before the label is applied.
    { key: { features_frozen_at: 1 }, name: 'by_frozen_at' },
    { key: { label_applied_at: 1 }, name: 'by_label_applied_at' },
  ]);
  console.log(`  indexes ready on ${config.collections.windows}`);

  // --- polymarket_markets ----------------------------------------------------
  const markets = await ensureCollection(db, config.collections.polymarketMarkets);
  await markets.createIndexes([
    { key: { market_id: 1 }, name: 'uniq_market_id', unique: true },
    { key: { slug: 1 }, name: 'by_slug' },
    // window_start_ms links a market to its window doc.
    { key: { window_start_ms: 1 }, name: 'by_window_start' },
    { key: { resolved: 1 }, name: 'by_resolved' },
    { key: { end_ms: 1 }, name: 'by_end_ms' },
  ]);
  console.log(`  indexes ready on ${config.collections.polymarketMarkets}`);

  console.log('MongoDB initialization complete.');
}

// Run directly.
if (require.main === module) {
  initDb()
    .then(closeMongo)
    .then(() => process.exit(0))
    .catch((e) => {
      console.error('initDb failed:', e.message);
      process.exit(1);
    });
}

module.exports = { initDb };
