/**
 * Phase 4 — Label Engine
 * ----------------------
 * Turns frozen feature rows into complete training examples by attaching a
 * label once the corresponding Polymarket market resolves.
 *
 * For each resolved market with a matching finalized window:
 *   1. read the STORED open_price/close_price (never recompute — leakage guard)
 *   2. label = 1 if close_price > open_price else 0   (LABEL_SCHEMA=close_gt_open)
 *   3. dead-zone: |move| < DEAD_ZONE_THRESHOLD => not trainable (coin-flip)
 *   4. verify our label vs Polymarket's actual outcome (YES=up, NO=down)
 *   5. write label, label_applied_at, resolution_verified, trainable
 *
 * The leakage invariant features_frozen_at < label_applied_at is asserted per
 * window. Mismatches (our label != Polymarket) are logged for inspection — on
 * decisive moves these should be ~0 per the Phase 0 finding; the only expected
 * disagreements are dead-zone coin-flips.
 *
 * Usage:
 *   node labelEngine.js            # daemon, sweeps every 30s
 *   node labelEngine.js --once     # single sweep then exit (also used to backfill)
 */
'use strict';

const config = require('../config');
const { windows, polymarketMarkets, closeMongo } = require('../db/mongo');

const POLL_MS = parseInt(process.env.LABEL_POLL_MS || '30000', 10);

async function sweep() {
  const wcol = await windows();
  const mcol = await polymarketMarkets();

  // Resolved markets whose window hasn't been labeled yet.
  const resolved = await mcol.find({ resolved: true, outcome: { $in: ['YES', 'NO'] } }).toArray();

  const stats = {
    considered: resolved.length,
    labeled: 0,
    verified: 0,
    mismatches: 0,
    dead_zone: 0,
    no_window: 0,
    no_features: 0,
    already: 0,
  };
  const mismatchDetails = [];

  for (const m of resolved) {
    const w = await wcol.findOne({ window_start_ms: m.window_start_ms });
    if (!w) { stats.no_window++; continue; }
    if (w.label != null) { stats.already++; continue; }
    // Must be finalized with a stored price basis — we never recompute features.
    if (w.status !== 'features_frozen' || w.open_price == null || w.close_price == null) {
      stats.no_features++;
      continue;
    }

    const label = w.close_price > w.open_price ? 1 : 0; // close_gt_open
    const ourOutcome = label === 1 ? 'YES' : 'NO';
    const resolutionVerified = ourOutcome === m.outcome;
    const deadZone = w.dead_zone === true;
    const trainable = resolutionVerified && !deadZone;
    const now = Date.now();

    // Leakage guard: features must have frozen before we apply the label.
    if (w.features_frozen_at && now <= w.features_frozen_at) {
      console.error(`[label] LEAKAGE GUARD tripped for window ${m.window_start_ms} — skipping`);
      continue;
    }

    await wcol.updateOne(
      { window_start_ms: m.window_start_ms },
      {
        $set: {
          label,
          our_outcome: ourOutcome,
          poly_outcome: m.outcome,
          resolution_verified: resolutionVerified,
          dead_zone: deadZone,
          trainable,
          label_applied_at: now,
          status: 'labeled',
        },
      }
    );

    stats.labeled++;
    if (deadZone) stats.dead_zone++;
    if (resolutionVerified) stats.verified++;
    else {
      stats.mismatches++;
      mismatchDetails.push({
        window_start_ms: m.window_start_ms,
        question: w.question,
        open: w.open_price, close: w.close_price,
        move: w.price_move, dead_zone: deadZone,
        ours: ourOutcome, poly: m.outcome,
      });
    }
  }

  console.log(
    `[label] sweep: labeled=${stats.labeled} verified=${stats.verified} ` +
    `mismatch=${stats.mismatches} dead_zone=${stats.dead_zone} ` +
    `| skipped(already=${stats.already} no_window=${stats.no_window} no_features=${stats.no_features})`
  );
  for (const d of mismatchDetails) {
    console.warn(`[label] MISMATCH window=${new Date(d.window_start_ms).toISOString()} ` +
      `"${d.question}" ours=${d.ours} poly=${d.poly} move=${d.move?.toFixed(2)}${d.dead_zone ? ' (DEAD_ZONE)' : ' (DECISIVE — investigate!)'}`);
  }

  return stats;
}

/** Aggregate verification stats across ALL labeled windows (not just this sweep). */
async function reportOverall() {
  const wcol = await windows();
  const labeled = await wcol.countDocuments({ label: { $ne: null } });
  const verified = await wcol.countDocuments({ resolution_verified: true });
  const dead = await wcol.countDocuments({ label: { $ne: null }, dead_zone: true });
  const decisive = await wcol.countDocuments({ label: { $ne: null }, dead_zone: { $ne: true } });
  const decisiveVerified = await wcol.countDocuments({ resolution_verified: true, dead_zone: { $ne: true } });
  const trainable = await wcol.countDocuments({ trainable: true });
  console.log('----------------------------------------------------');
  console.log('LABELED DATASET (cumulative)');
  console.log(`  labeled windows      : ${labeled}`);
  console.log(`  dead-zone (excluded) : ${dead}`);
  console.log(`  decisive windows     : ${decisive}`);
  if (decisive > 0) {
    console.log(`  decisive verified    : ${decisiveVerified}/${decisive} ` +
      `(${((decisiveVerified / decisive) * 100).toFixed(1)}%)  <- live Phase 0 re-check`);
  }
  console.log(`  trainable examples   : ${trainable}`);
  console.log('----------------------------------------------------');
}

let timer = null;
let stopped = false;

function shutdown() {
  stopped = true;
  if (timer) clearTimeout(timer);
  console.log('[label] shutting down');
  closeMongo().finally(() => process.exit(0));
}

async function main() {
  const once = process.argv.includes('--once');
  if (once) {
    await sweep();
    await reportOverall();
    await closeMongo();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  console.log(`[label] engine started, sweeping every ${POLL_MS}ms`);
  const loop = async () => {
    if (stopped) return;
    try { await sweep(); } catch (e) { console.error('[label] sweep error:', e.message); }
    if (!stopped) timer = setTimeout(loop, POLL_MS);
  };
  loop();
}

main().catch((e) => { console.error('[label] fatal:', e.message); process.exit(1); });
