/**
 * Phase 0 — Resolution Validator
 * --------------------------------
 * Discovers which BTC price window Polymarket uses to resolve its
 * "BTC Up or Down 5m" markets, by reconstructing each market's outcome from
 * Binance spot data under 4 candidate window definitions and scoring each
 * against Polymarket's actual on-chain resolution.
 *
 * No external dependencies — uses Node 18+ global fetch and the std lib only.
 *
 * NOTE ON RESOLUTION SOURCE:
 *   Polymarket's own market description states these markets resolve from the
 *   Chainlink BTC/USD data stream (https://data.chain.link/streams/btc-usd),
 *   NOT from any spot exchange. This validator measures how faithfully Binance
 *   spot reconstructs that oracle. A high match rate means Binance is a safe
 *   proxy; a low one means we must source Chainlink directly. That is exactly
 *   the question this script exists to answer.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ----------------------------------------------------------------------------
// Config
// ----------------------------------------------------------------------------
const GAMMA = 'https://gamma-api.polymarket.com';
const BINANCE = 'https://api.binance.com';
const SERIES_ID = 10684;            // Polymarket "BTC Up or Down 5m" series
const TARGET_MARKETS = 60;          // collect at least this many valid markets
const PAGE_SIZE = 100;
const WINDOW_SECONDS = 300;         // 5 minutes
const SLEEP_MS = 100;               // Binance rate-limit courtesy delay
const RESULTS_DIR = path.join(__dirname, 'results');
const CSV_PATH = path.join(RESULTS_DIR, 'resolution_validation_results.csv');

// ----------------------------------------------------------------------------
// Small helpers
// ----------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jsonMaybe(v) {
  // Gamma returns `outcomes` / `outcomePrices` as JSON-encoded strings.
  if (Array.isArray(v)) return v;
  try { return JSON.parse(v); } catch { return null; }
}

function fmtUTC(ms) {
  // 2025-06-10 12:15:00 UTC
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '') + ' UTC';
}

async function fetchJSON(url, { retries = 3 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetch(url);
    } catch (e) {
      if (attempt === retries) throw e;
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (res.status === 429) {
      // Rate limited — back off 5s and retry per spec.
      await sleep(5000);
      continue;
    }
    if (!res.ok) {
      if (attempt === retries) throw new Error(`HTTP ${res.status} for ${url}`);
      await sleep(1000 * (attempt + 1));
      continue;
    }
    return res.json();
  }
  throw new Error(`Exhausted retries for ${url}`);
}

// ----------------------------------------------------------------------------
// Step 1 — Fetch Polymarket markets
// ----------------------------------------------------------------------------
/**
 * Each event in series 10684 carries one market. The 5-minute window is encoded
 * in the slug:  btc-updown-5m-<unixStartSeconds>  and the window is exactly
 * [start, start + 300s]. The market's own `startDate` field is the creation
 * timestamp (unreliable); `endDate` equals start+300 and is used as a sanity
 * check. Outcome is read from `outcomePrices` (the winning side has price "1").
 */
async function fetchMarkets() {
  const markets = [];
  let offset = 0;
  let skippedUnresolved = 0;

  while (markets.length < TARGET_MARKETS) {
    const url =
      `${GAMMA}/events?series_id=${SERIES_ID}&closed=true&limit=${PAGE_SIZE}` +
      `&order=endDate&ascending=false&offset=${offset}`;
    const events = await fetchJSON(url);
    if (!Array.isArray(events) || events.length === 0) break; // no more pages

    for (const ev of events) {
      const slug = ev.slug || '';
      const m = ev.markets && ev.markets[0];
      if (!m) continue;

      // Must be a 5-minute up/down market.
      const slugMatch = slug.match(/btc-updown-5m-(\d+)/);
      if (!slugMatch) continue;

      const question = m.question || ev.title || '';
      if (!/btc|bitcoin/i.test(question)) continue;

      const startSec = parseInt(slugMatch[1], 10);
      const startMs = startSec * 1000;
      const endMs = (startSec + WINDOW_SECONDS) * 1000;

      // Sanity: endDate field should agree with slug-derived end.
      if (m.endDate) {
        const endDateMs = Date.parse(m.endDate);
        if (Math.abs(endDateMs - endMs) > 1000) continue; // not a clean 5m window
      }

      // Resolution: winning outcome is the one priced at (or nearest) 1.
      const outcomes = jsonMaybe(m.outcomes);          // ["Up","Down"]
      const prices = jsonMaybe(m.outcomePrices);       // ["1","0"]
      if (!outcomes || !prices || outcomes.length !== prices.length) continue;
      if (m.umaResolutionStatus && m.umaResolutionStatus !== 'resolved') {
        skippedUnresolved++;
        continue;
      }

      const nums = prices.map(Number);
      const winIdx = nums.indexOf(Math.max(...nums));
      const winnerRaw = String(outcomes[winIdx]).trim().toLowerCase(); // "up"/"down"

      let polyOutcome;
      if (winnerRaw === 'up' || winnerRaw === 'yes') polyOutcome = 'YES';
      else if (winnerRaw === 'down' || winnerRaw === 'no') polyOutcome = 'NO';
      else continue; // ambiguous outcome — skip

      // Require a decisive resolution (price ~1 vs ~0), skip the ambiguous.
      if (Math.max(...nums) < 0.99) continue;

      markets.push({
        market_id: m.id || ev.id,
        slug,
        question,
        start_ms: startMs,
        end_ms: endMs,
        polymarket_outcome: polyOutcome,
      });
    }

    offset += PAGE_SIZE;
    if (offset > 5000) break; // hard safety stop
  }

  if (skippedUnresolved) {
    console.log(`(skipped ${skippedUnresolved} markets that were not yet resolved)`);
  }
  return markets;
}

// ----------------------------------------------------------------------------
// Step 2 — Binance price data
// ----------------------------------------------------------------------------
async function fetchKlines(startMs, endMs) {
  const url =
    `${BINANCE}/api/v3/klines?symbol=BTCUSDT&interval=1m` +
    `&startTime=${startMs - 60_000}&endTime=${endMs + 60_000}&limit=20`;
  await sleep(SLEEP_MS);
  return fetchJSON(url);
}

/**
 * aggTrades is capped at ~1000 rows per request, so we never ask for the whole
 * 5-minute window (which can exceed that). Instead we pull two small slices:
 *   - the opening slice [start, start+2s]   -> first trade + first trade-in-second
 *   - the closing slice [end-2s, end+1.5s]  -> last trade <= end + first trade >= end
 */
async function fetchAggTrades(startMs, endMs) {
  const openUrl =
    `${BINANCE}/api/v3/aggTrades?symbol=BTCUSDT` +
    `&startTime=${startMs}&endTime=${startMs + 2000}&limit=1000`;
  await sleep(SLEEP_MS);
  const openTrades = await fetchJSON(openUrl);

  const closeUrl =
    `${BINANCE}/api/v3/aggTrades?symbol=BTCUSDT` +
    `&startTime=${endMs - 2000}&endTime=${endMs + 1500}&limit=1000`;
  await sleep(SLEEP_MS);
  const closeTrades = await fetchJSON(closeUrl);

  return { openTrades, closeTrades };
}

// ----------------------------------------------------------------------------
// Step 3 — Reconstruct outcome under 4 window definitions
// ----------------------------------------------------------------------------
const yn = (close, open) =>
  close == null || open == null ? null : close > open ? 'YES' : 'NO';

function reconstruct(market, klines, openTrades, closeTrades) {
  const { start_ms, end_ms } = market;
  const out = {};

  // --- Definition A: kline_open_close ---------------------------------------
  // open  = open of the candle that OPENS at start_time
  // close = close of the candle that CLOSES at end_time (opens at end-60s)
  const openCandle = klines.find((k) => k[0] === start_ms);
  const closeCandle = klines.find((k) => k[0] === end_ms - 60_000);
  const aOpen = openCandle ? Number(openCandle[1]) : null;
  const aClose = closeCandle ? Number(closeCandle[4]) : null;
  out.kline_open_close = { open: aOpen, close: aClose, outcome: yn(aClose, aOpen) };

  // --- Definition B: kline_close_to_close -----------------------------------
  // open  = close of the candle ENDING at start_time (opens at start-60s)
  // close = close of the candle ENDING at end_time   (opens at end-60s)
  const preStartCandle = klines.find((k) => k[0] === start_ms - 60_000);
  const bOpen = preStartCandle ? Number(preStartCandle[4]) : null;
  const bClose = closeCandle ? Number(closeCandle[4]) : null;
  out.kline_close_to_close = { open: bOpen, close: bClose, outcome: yn(bClose, bOpen) };

  // --- Definition C: first_trade_last_trade ---------------------------------
  // open  = price of first aggTrade at or after start_time
  // close = price of last aggTrade at or before end_time
  const firstAtOrAfterStart = openTrades.find((t) => t.T >= start_ms);
  let lastAtOrBeforeEnd = null;
  for (const t of closeTrades) {
    if (t.T <= end_ms) lastAtOrBeforeEnd = t;
  }
  const cOpen = firstAtOrAfterStart ? Number(firstAtOrAfterStart.p) : null;
  const cClose = lastAtOrBeforeEnd ? Number(lastAtOrBeforeEnd.p) : null;
  out.first_trade_last_trade = { open: cOpen, close: cClose, outcome: yn(cClose, cOpen) };

  // --- Definition D: start_second_00 vs end_second_00 -----------------------
  // open  = first trade in the second [start, start+1s)
  // close = first trade in the second [end,   end+1s)
  const firstInStartSec = openTrades.find((t) => t.T >= start_ms && t.T < start_ms + 1000);
  const firstInEndSec = closeTrades.find((t) => t.T >= end_ms && t.T < end_ms + 1000);
  const dOpen = firstInStartSec ? Number(firstInStartSec.p) : null;
  const dClose = firstInEndSec ? Number(firstInEndSec.p) : null;
  out.start_sec_00_vs_00 = { open: dOpen, close: dClose, outcome: yn(dClose, dOpen) };

  return out;
}

// ----------------------------------------------------------------------------
// Main
// ----------------------------------------------------------------------------
const DEFS = [
  'kline_open_close',
  'kline_close_to_close',
  'first_trade_last_trade',
  'start_sec_00_vs_00',
];
const DEF_LABEL = {
  kline_open_close: 'kline_open_close',
  kline_close_to_close: 'kline_close_to_close',
  first_trade_last_trade: 'first_trade_last_trade',
  start_sec_00_vs_00: 'start_sec_00_vs_00',
};

async function main() {
  console.log('====================================================');
  console.log('PHASE 0 — RESOLUTION VALIDATOR');
  console.log('====================================================');

  console.log('Fetching Polymarket BTC Up/Down 5m markets...');
  const markets = await fetchMarkets();
  console.log(`Found ${markets.length} valid resolved BTC 5m markets.\n`);

  if (markets.length === 0) {
    console.log('No markets found — aborting.');
    return;
  }

  const rows = [];     // per-market full record
  let processed = 0;
  let skippedNoData = 0;

  for (const market of markets) {
    processed++;
    process.stdout.write(`Processing market ${processed}/${markets.length}...\r`);

    let klines, openTrades, closeTrades;
    try {
      klines = await fetchKlines(market.start_ms, market.end_ms);
      const agg = await fetchAggTrades(market.start_ms, market.end_ms);
      openTrades = agg.openTrades;
      closeTrades = agg.closeTrades;
    } catch (e) {
      skippedNoData++;
      rows.push({ market, recon: null, note: 'no_binance_data' });
      continue;
    }

    if (!Array.isArray(klines) || klines.length === 0 ||
        (openTrades.length === 0 && closeTrades.length === 0)) {
      skippedNoData++;
      rows.push({ market, recon: null, note: 'no_binance_data' });
      continue;
    }

    const recon = reconstruct(market, klines, openTrades, closeTrades);
    rows.push({ market, recon, note: '' });
  }
  process.stdout.write('\n');
  if (skippedNoData) console.log(`(skipped ${skippedNoData} markets with no Binance data)\n`);

  // --- Step 4: score each definition ----------------------------------------
  const tested = rows.filter((r) => r.recon);
  const scores = {};
  for (const def of DEFS) {
    let match = 0, total = 0;
    for (const r of tested) {
      const o = r.recon[def].outcome;
      if (o == null) continue; // missing data for this definition
      total++;
      if (o === r.market.polymarket_outcome) match++;
    }
    scores[def] = {
      match, total,
      rate: total ? (match / total) * 100 : 0,
      mismatch: total - match,
    };
  }

  // Winner = highest match rate.
  let winner = DEFS[0];
  for (const def of DEFS) if (scores[def].rate > scores[winner].rate) winner = def;

  // --- Step 5: print results table ------------------------------------------
  console.log('====================================================');
  console.log('RESOLUTION VALIDATOR RESULTS');
  console.log('====================================================');
  console.log(`Markets tested: ${tested.length}\n`);
  console.log(
    'Definition'.padEnd(26) +
    'Match Rate'.padEnd(14) +
    'Matches'.padEnd(11) +
    'Mismatches'
  );
  for (const def of DEFS) {
    const s = scores[def];
    const flag = def === winner ? '   <- WINNER' : '';
    console.log(
      DEF_LABEL[def].padEnd(26) +
      `${s.rate.toFixed(1)}%`.padEnd(14) +
      `${s.match}/${s.total}`.padEnd(11) +
      `${s.mismatch}${flag}`
    );
  }
  console.log('====================================================');
  console.log(`BEST DEFINITION: ${winner} (${scores[winner].rate.toFixed(1)}%)`);
  console.log('====================================================\n');

  // --- Decisiveness analysis: are mismatches just near-ties? ----------------
  // The resolution oracle (Chainlink BTC/USD) and Binance spot carry a small
  // basis. That basis only flips the Up/Down outcome when the TRUE 5m move is
  // essentially zero. This block measures whether the misses are concentrated
  // in near-zero moves (a data-source basis issue) vs spread across real moves
  // (a wrong-window issue).
  const NEARZERO_USD = 10; // |move| below this is effectively a coin-flip tie
  let decMatch = 0, decTotal = 0, missNearZero = 0, missDecisive = 0;
  for (const r of tested) {
    const d = r.recon[winner];
    if (d.outcome == null || d.open == null || d.close == null) continue;
    const absMove = Math.abs(d.close - d.open);
    const isMiss = d.outcome !== r.market.polymarket_outcome;
    if (absMove >= NEARZERO_USD) {
      decTotal++;
      if (!isMiss) decMatch++; else missDecisive++;
    } else if (isMiss) {
      missNearZero++;
    }
  }
  const decRate = decTotal ? (decMatch / decTotal) * 100 : 0;
  console.log('----------------------------------------------------');
  console.log(`DECISIVENESS ANALYSIS (winner: ${winner})`);
  console.log('----------------------------------------------------');
  console.log(`Match rate on DECISIVE moves (|move| >= $${NEARZERO_USD}): ` +
    `${decRate.toFixed(1)}% (${decMatch}/${decTotal})`);
  console.log(`Mismatches that were near-ties (|move| < $${NEARZERO_USD}) : ${missNearZero}`);
  console.log(`Mismatches on decisive moves                            : ${missDecisive}`);
  console.log('----------------------------------------------------\n');

  const bestRate = scores[winner].rate;
  if (bestRate >= 95) {
    console.log('PASSED — Safe to proceed to Phase 1');
    console.log(`Resolution definition to use: ${winner}`);
  } else {
    console.log('FAILED — Do NOT proceed to Phase 1');
    console.log(`Best match rate was only ${bestRate.toFixed(1)}%`);
    if (bestRate >= 90) {
      console.log('(90-94% band: investigate mismatches manually before proceeding.)');
    } else {
      console.log('(<90%: Polymarket likely uses an external oracle — Chainlink BTC/USD');
      console.log(' data stream per the market description. A different data source is needed.)');
    }
    console.log('Manual inspection required.');
  }

  // --- Step 6: mismatch detail for winning definition -----------------------
  console.log('\n----------------------------------------------------');
  console.log(`MISMATCH DETAIL — ${winner}`);
  console.log('----------------------------------------------------');
  let mNum = 0;
  for (const r of tested) {
    const d = r.recon[winner];
    if (d.outcome == null) continue;
    if (d.outcome === r.market.polymarket_outcome) continue;
    mNum++;
    const diff = (d.close != null && d.open != null) ? d.close - d.open : null;
    const diffPct = (diff != null && d.open) ? (diff / d.open) * 100 : null;
    console.log(`MISMATCH #${mNum}`);
    console.log(`  Market ID    : ${r.market.market_id}`);
    console.log(`  Question     : ${r.market.question}`);
    console.log(`  Start time   : ${fmtUTC(r.market.start_ms)}`);
    console.log(`  End time     : ${fmtUTC(r.market.end_ms)}`);
    console.log(`  Our open     : ${d.open}`);
    console.log(`  Our close    : ${d.close}`);
    console.log(`  Our outcome  : ${d.outcome}`);
    console.log(`  Poly outcome : ${r.market.polymarket_outcome}`);
    if (diff != null) {
      console.log(`  Difference   : ${diff.toFixed(2)} (${diffPct.toFixed(3)}%)`);
    } else {
      console.log(`  Difference   : n/a`);
    }
    console.log('');
  }
  if (mNum === 0) console.log('(no mismatches for the winning definition)\n');

  // --- Step 7: save CSV -----------------------------------------------------
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const header = [
    'market_id', 'question', 'start_time', 'end_time', 'polymarket_outcome',
    'kline_open_close', 'kline_close_to_close', 'first_trade_last_trade', 'start_sec_00_vs_00',
    'open_price_used', 'close_price_used', 'price_diff', 'price_diff_pct',
  ];
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [header.join(',')];
  for (const r of rows) {
    const m = r.market;
    if (!r.recon) {
      lines.push([
        m.market_id, esc(m.question), fmtUTC(m.start_ms), fmtUTC(m.end_ms), m.polymarket_outcome,
        r.note, r.note, r.note, r.note, '', '', '', '',
      ].join(','));
      continue;
    }
    const w = r.recon[winner];
    const diff = (w.close != null && w.open != null) ? w.close - w.open : null;
    const diffPct = (diff != null && w.open) ? (diff / w.open) * 100 : null;
    lines.push([
      m.market_id,
      esc(m.question),
      fmtUTC(m.start_ms),
      fmtUTC(m.end_ms),
      m.polymarket_outcome,
      r.recon.kline_open_close.outcome ?? '',
      r.recon.kline_close_to_close.outcome ?? '',
      r.recon.first_trade_last_trade.outcome ?? '',
      r.recon.start_sec_00_vs_00.outcome ?? '',
      w.open ?? '',
      w.close ?? '',
      diff != null ? diff.toFixed(2) : '',
      diffPct != null ? diffPct.toFixed(4) : '',
    ].join(','));
  }
  fs.writeFileSync(CSV_PATH, lines.join('\n') + '\n');
  console.log(`Results written to: ${CSV_PATH}`);
  console.log(`(open_price_used / close_price_used / price_diff columns reflect the winning definition: ${winner})`);
}

main().catch((e) => {
  console.error('\nFATAL:', e.message);
  process.exit(1);
});
