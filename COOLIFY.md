# Deploying with Coolify

Coolify builds and runs the whole stack from this git repo via Docker Compose —
no manual pm2/Docker steps. The app container runs all 6 processes (4 collectors
+ window builder + label engine) under `pm2-runtime`; Redis and MongoDB run as
sibling services on Coolify's internal network.

Files: [`docker-compose.coolify.yml`](docker-compose.coolify.yml) +
[`Dockerfile`](Dockerfile).

## 0. Pre-flight — Binance must be reachable from the Coolify host

Binance returns **HTTP 451** from restricted regions (notably US datacenters).
SSH into the Coolify server and check:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://api.binance.com/api/v3/ping   # want 200
```

If `451`: host Coolify in a permitted region (EU/Asia), or override the endpoints
in the Coolify env vars (`BINANCE_WS_BASE`, `BINANCE_REST_BASE`) to
`wss://stream.binance.us:9443/ws` / `https://api.binance.us` (US) or
`https://data-api.binance.vision`.

## 1. Push the repo

Push to GitHub/GitLab (private is fine — connect it in Coolify under Sources).

## 2. Create the resource in Coolify

1. **+ New** → **Resource** → **Docker Compose** (Public or Private repo).
2. Select this repository / branch `main`.
3. Set **Docker Compose Location** to `docker-compose.coolify.yml`.
4. Deploy.

Coolify builds the `app` image from the Dockerfile, pulls Redis + Mongo, wires
them on one network, and starts everything. The `app` waits for Redis/Mongo to
be healthy, runs `db:init` (indexes), then launches the stack.

## 3. Environment variables (optional)

The compose already sets sane defaults (`REDIS_URL=redis://redis:6379`,
`MONGO_URL=mongodb://mongo:27017`, `MONGO_DB=polymarket`, `BINANCE_SYMBOL=BTCUSDT`).
Override any in the Coolify **Environment Variables** tab — e.g. the `BINANCE_*`
endpoints above if region-blocked.

## 4. Verify it's collecting

In the Coolify **Logs** for the `app` service you should see:

```
[trades]  connected: wss://stream.binance.com:9443/ws/btcusdt@aggTrade
[klines]  connected: ...
[depth]   connected: ...
[polymarket] cycle 1: upserted N markets ...
[window]  builder started ...
[label]   engine started ...
```

No public ports are exposed (this is a background worker, not a web app), so
there's no domain/health-URL to set — Coolify treats the running containers as
healthy.

## 5. Data persists across redeploys

`redis_data` and `mongo_data` are named volumes; Coolify keeps them on redeploy.
Mongo holds the only durable data (`windows` + `polymarket_markets`).

## 6. Running the Phase 5 backtest (on demand)

The always-on app image is Node-only. When enough data has accumulated (~1–3
days), run the Python backtester as a one-off container on the same network.
Find the Coolify network and Mongo container name with `docker network ls` /
`docker ps`, then:

```bash
docker run --rm \
  --network <coolify-project-network> \
  -v "$PWD/phase5_backtest:/bt" \
  -e MONGO_URL=mongodb://mongo:27017 \
  python:3.12-slim \
  sh -c "pip install -q -r /bt/requirements.txt && python /bt/backtest.py"
```

(Or add it later as a Coolify **Scheduled Task** that runs daily and posts the
report — easy to wire once there's data worth reading.)

## Notes

- **Updating**: push to `main`; Coolify can auto-deploy on push (enable in the
  resource settings) or redeploy manually.
- **Clock**: ensure the host has NTP on — window alignment depends on it.
- **One container, many processes**: pm2-runtime restarts any crashed collector
  and streams all logs to stdout (captured by Coolify). For larger scale you
  could split each collector into its own Coolify service later.
