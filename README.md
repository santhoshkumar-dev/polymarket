# Polymarket BTC 5m — Edge Research Platform

Research platform (not a trading bot) to test whether microstructure signals can
beat the crowd's implied probability on Polymarket "BTC Up or Down 5m" markets.
We want to know if an edge *exists* before risking a dollar.

**Stack:** Node.js for collectors + infrastructure (Phases 1–4), Python for ML +
backtesting (Phases 5–6). Redis + MongoDB run via Docker Compose.

## Locked constants (from Phase 0 — do not change without re-validating)

```
RESOLUTION_DEFINITION = kline_open_close
DEAD_ZONE_THRESHOLD   = 10.0   # abstain when |close-open| < $10
LABEL_SCHEMA          = close_gt_open
WINDOW_SECONDS        = 300
```

Polymarket resolves these markets from the **Chainlink BTC/USD data stream**, not
raw Binance. Binance spot matches it 100% on decisive moves (≥ $10); the only
mismatches are sub-$10 coin-flips, which the dead zone excludes.

## Phases

| Phase | What | Status |
|---|---|---|
| 0 | Resolution Validator | ✅ done (`phase0_resolution_validator/`) |
| 1 | **Infrastructure — Redis + MongoDB** | ✅ this directory |
| 2 | **Collectors (Binance WS ×3 + Polymarket poller)** | ✅ `src/collectors/` |
| 3 | **Window Builder (compute + freeze features)** | ✅ `src/window/` |
| 4 | **Label Engine** | ✅ `src/label/` |
| 5 | **Backtesting (Python)** | 🟡 scaffolded — needs accumulated data |
| 6 | ML Models — LR / XGBoost / LightGBM (Python) | |
| 7 | Paper Trading (60 days) | |
| 8 | Telegram Signals | |

## Phase 1 — Infrastructure

Two data stores, two MongoDB collections. Everything collapses into `windows`;
raw trades/klines/orderbook live only in Redis (~30 min) and are discarded.

```
windows             one doc per 5-min window: frozen features + label
polymarket_markets  metadata + resolution outcome per market
```

### Quick start

This machine runs **Redis (6379) and MongoDB (27017) natively**, so Docker is not
required. `.env` defaults already point at `127.0.0.1` for both.

```bash
# 1. install Node deps
npm install

# 2. copy env (defaults already match the native services)
cp .env.example .env          # PowerShell: Copy-Item .env.example .env

# 3. create collections + indexes
npm run db:init

# 4. verify everything works end-to-end
npm run healthcheck
```

`npm run healthcheck` should print `PASSED — infrastructure is ready for Phase 2`.

### Optional: run the data stores via Docker instead

If you ever need throwaway/portable stores (e.g. on another machine without
native installs), `docker-compose.yml` provides them. Don't run this alongside
the native services — the ports (6379 / 27017) will collide.

```bash
npm run infra:up      # start Redis + MongoDB containers
npm run infra:ps      # container status
npm run infra:down    # stop containers (data persists in volumes)
# docker compose down -v   # also wipe data volumes
```

## Phase 2 — Collectors

Four independent processes (separate so one crash can't kill the others), using
raw `ws` for Binance and the Gamma REST API for Polymarket. All reconnect with
backoff and shut down cleanly on SIGINT.

| Process | Source | Writes to |
|---|---|---|
| `collector_trades.js` | Binance WS `aggTrade` | Redis `btc:trades` |
| `collector_klines.js` | Binance WS `kline_1m` (closed candles only) | Redis `btc:klines` |
| `collector_orderbook.js` | Binance WS `depth20@100ms` | Redis `btc:depth` |
| `collector_polymarket.js` | Gamma REST (poll 30s) | Mongo `polymarket_markets` |

```bash
npm run collect:all       # supervisor: runs all four, restarts any that crash
# or individually:
npm run collect:trades
npm run collect:klines
npm run collect:book
npm run collect:poly
```

Each Redis stream is trimmed to a ~30-minute horizon (`xaddTrimmed`). Trades use
Binance trade-time as the stream id (so windows slice by market time); klines
use candle close-time; depth uses our `received_at`. Every event also carries a
local `received_at`.

## Phase 3 — Window Builder

Aligned to Polymarket's 5-minute windows. At each boundary T (after an 8s settle
delay): `seedOpen(T)` snapshots the just-opened window's Polymarket price, then
`finalize(T-300)` reads the Redis streams for the just-closed window, computes
features, and freezes them into the `windows` doc (`features_frozen_at` set,
`label` still null). `features_frozen_at` always precedes any label —
the anti-leakage guarantee, verified empirically.

Features per window: price basis (open/close/high/low, `price_move`,
`dead_zone`), order flow (CVD, buy/sell volume, `buy_sell_ratio`,
`tick_momentum`), momentum/trend (MACD 3/15, ATR, ADX, `returns_stdev`,
`regime` ∈ trend/range/volatile), book (`bid_imbalance`, `top5_imbalance`).
If the boundary 1m candles are missing from Redis (e.g. collector gap), klines
are backfilled from the Binance REST API (`kline_source` records which).

```bash
npm run build:windows         # daemon, fires every 5 minutes
npm run build:windows:once    # build the most recently closed window
node src/window/windowBuilder.js --once --start <unixMs>   # a specific window
```

## Phase 4 — Label Engine

Sweeps `polymarket_markets` for resolved markets and labels the matching
finalized window. It reads the **stored** `open_price`/`close_price` (never
recomputes — leakage guard) and applies `LABEL_SCHEMA = close_gt_open`
(`label = 1 if close_price > open_price else 0`). It then:

- flags `dead_zone` windows (`|move| < $10`) as **not trainable** (coin-flips)
- verifies our label against Polymarket's actual outcome (`resolution_verified`)
- logs any decisive mismatch for investigation
- asserts `features_frozen_at < label_applied_at` per window

The cumulative report prints the **decisive verification rate** — a live
re-check of the Phase 0 finding (Binance vs Chainlink should be ~100% on
decisive moves; only dead-zone coin-flips disagree).

```bash
npm run label:run      # daemon, sweeps every 30s
npm run label:once     # single sweep + cumulative report (also backfills)
```

A window's lifecycle: `seeded` → `features_frozen` (Phase 3) → `labeled` (Phase 4).
`trainable: true` marks the decisive, verified examples for Phases 5–6.

## Running unattended (data accumulation)

> **Deploying?** [COOLIFY.md](COOLIFY.md) for Coolify (Docker Compose from git),
> or [DEPLOY.md](DEPLOY.md) for a manual Ubuntu/Debian server (Docker + pm2).
> Both include the mandatory Binance region check.

Backtesting/ML need weeks of windows, so the stack runs continuously under
[pm2](https://pm2.keymetrics.io/) (installed as a devDependency).

```bash
npm run stack:start    # start all 6 processes (4 collectors + builder + labeler)
npm run stack:status   # process states / restart counts
npm run stack:logs     # tail logs (also in ./logs/*.log)
npm run stack:stop     # stop + remove from pm2
```

Note: on Windows, pm2's CPU/mem columns can read 0 (cosmetic) — confirm health
via restart counts and by checking Redis stream lengths / Mongo counts grow.
To survive a reboot, run pm2's Windows startup setup (`npx pm2 save` plus a
startup helper like `pm2-windows-startup`); not configured by default since it
needs admin.

## Phase 5 — Backtesting (Python)

Read-only, rule-based test of whether signals predicted outcomes and beat the
market's implied probability. Reads `windows` where `trainable: true`. Prints
coverage / accuracy / mean-edge / ROI-net per signal, a per-regime breakdown,
and a market baseline (Brier + follow-market accuracy). It refuses to declare an
edge below `MIN_SAMPLES` (200) and prints N everywhere — small samples are noise.

Signals included: `cvd_sign`, `macd_sign`, `book_imbalance`, and
`combo_confluence` (CVD + MACD + book agree).

```bash
cd phase5_backtest
python -m venv .venv
# Windows: .venv\Scripts\python   |   Linux/macOS: .venv/bin/python
.venv/Scripts/python -m pip install -r requirements.txt    # Linux: .venv/bin/python
.venv/Scripts/python backtest.py                           # Linux: .venv/bin/python
```

This is the moment of truth for the hypothesis — but only once enough trainable
windows exist. Phase 6 (ML) replaces these hand rules with trained models on the
same data.

### Layout

```
docker-compose.yml         optional Redis + MongoDB services (not the active runtime)
.env.example               connection settings
src/
  config.js                env + LOCKED Phase 0 constants (single source of truth)
  db/
    mongo.js               Mongo singleton + collection accessors
    redis.js               Redis singleton + xaddTrimmed() (30-min stream trim)
  lib/
    http.js                fetch-with-retry (429 + backoff)
    polymarket.js          Gamma helpers: slug->window, outcome mapping, fetchRecentMarkets
    indicators.js          EMA / MACD / ATR / ADX / returns stdev (dependency-free)
    streams.js             parse ioredis XRANGE results into objects
  collectors/
    wsClient.js            reconnecting WS wrapper (backoff + staleness watchdog)
    collector_trades.js    aggTrade   -> btc:trades
    collector_klines.js    kline_1m   -> btc:klines
    collector_orderbook.js depth20    -> btc:depth
    collector_polymarket.js poller    -> polymarket_markets
    run_all.js             supervisor (fork + restart-on-crash)
  window/
    features.js            pure feature computation for one window
    windowBuilder.js       boundary-aligned daemon: seedOpen + finalize
  label/
    labelEngine.js         apply label on resolution + verify vs Polymarket
  infra/
    initDb.js              create collections + indexes (idempotent)
scripts/
  healthcheck.js           Phase 1 smoke test
  verify_price_at_open.js  proves seedOpen populates yes_price_at_open
ecosystem.config.js        pm2 manifest for the unattended stack
phase5_backtest/
  backtest.py              rule-based backtest over trainable windows
  requirements.txt         pymongo + pandas + numpy
```
