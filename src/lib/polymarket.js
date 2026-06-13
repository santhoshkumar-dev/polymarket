/**
 * Polymarket Gamma API helpers, shared by the collector (Phase 2),
 * Window Builder (Phase 3) and Label Engine (Phase 4).
 *
 * All the resolution logic validated in Phase 0 lives here so it stays in one
 * place: the 5-minute window is encoded in the event slug, and the outcome is
 * read from outcomePrices (winning side priced ~1), gated on a resolved status.
 */
'use strict';

const config = require('../config');
const { fetchJSON } = require('./http');

function jsonMaybe(v) {
  if (Array.isArray(v)) return v;
  try { return JSON.parse(v); } catch { return null; }
}

/** slug "btc-updown-5m-<unixStart>" -> { window_start_ms, window_end_ms } | null */
function parseWindowFromSlug(slug) {
  const m = String(slug || '').match(/btc-updown-5m-(\d+)/);
  if (!m) return null;
  const startSec = parseInt(m[1], 10);
  return {
    window_start_ms: startSec * 1000,
    window_end_ms: (startSec + config.resolution.WINDOW_SECONDS) * 1000,
  };
}

/**
 * Map Polymarket outcomes/prices -> { outcome: 'YES'|'NO'|null, decisive, ... }.
 * Up = YES, Down = NO. "decisive" means the winning side is priced >= 0.99.
 */
function mapOutcome(outcomes, prices) {
  const o = jsonMaybe(outcomes);
  const p = jsonMaybe(prices);
  if (!o || !p || o.length !== p.length || o.length === 0) {
    return { outcome: null, decisive: false, outcomePrices: p, winnerIndex: -1 };
  }
  const nums = p.map(Number);
  const max = Math.max(...nums);
  const idx = nums.indexOf(max);
  const w = String(o[idx]).trim().toLowerCase();
  let outcome = null;
  if (w === 'up' || w === 'yes') outcome = 'YES';
  else if (w === 'down' || w === 'no') outcome = 'NO';
  return { outcome, decisive: max >= 0.99, outcomePrices: nums, winnerIndex: idx };
}

function normalizeEvent(ev) {
  const m = ev.markets && ev.markets[0];
  if (!m) return null;
  const win = parseWindowFromSlug(ev.slug);
  if (!win) return null;
  const om = mapOutcome(m.outcomes, m.outcomePrices);
  const resolved = m.umaResolutionStatus === 'resolved' && om.decisive;
  return {
    market_id: String(m.id || ev.id),
    slug: ev.slug,
    question: m.question || ev.title || '',
    window_start_ms: win.window_start_ms,
    window_end_ms: win.window_end_ms,
    closed: !!m.closed,
    resolved,
    uma_status: m.umaResolutionStatus || null,
    outcome: resolved ? om.outcome : null,
    outcome_prices: om.outcomePrices,
  };
}

/**
 * Fetch the markets we actually care about around `now`, as two slices merged:
 *   1. recently CLOSED (endDate desc) — for resolution capture / labels
 *   2. ACTIVE + near-term upcoming (endDate >= now, asc) — for price-at-open
 *
 * Ordering by endDate desc alone returns only the furthest-future markets and
 * misses the currently-active window and recently-resolved ones, so both slices
 * are required. Deduped by market_id.
 */
async function fetchRecentMarkets({ closedLimit = 24, upcomingLimit = 12 } = {}) {
  const nowISO = new Date(Date.now()).toISOString();
  const base = `${config.gammaBase}/events?series_id=${config.polymarketSeriesId}`;
  const [closed, upcoming] = await Promise.all([
    fetchJSON(`${base}&closed=true&order=endDate&ascending=false&limit=${closedLimit}`),
    fetchJSON(`${base}&closed=false&end_date_min=${encodeURIComponent(nowISO)}` +
      `&order=endDate&ascending=true&limit=${upcomingLimit}`),
  ]);

  const byId = new Map();
  for (const ev of [...(Array.isArray(closed) ? closed : []),
                    ...(Array.isArray(upcoming) ? upcoming : [])]) {
    const n = normalizeEvent(ev);
    if (n) byId.set(n.market_id, n);
  }
  return [...byId.values()];
}

module.exports = { parseWindowFromSlug, mapOutcome, fetchRecentMarkets, jsonMaybe };
