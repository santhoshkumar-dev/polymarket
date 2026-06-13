# Deploying to a Linux server (Ubuntu/Debian)

Runs the collection stack 24/7 on a server: Redis + MongoDB in Docker, the Node
processes under pm2 (with reboot persistence), Python venv for backtesting.

## 0. Pre-flight — check Binance is reachable from the server

Binance returns **HTTP 451** from restricted regions (notably US datacenters).
If this isn't `200`, the collectors will get no data — host the server in a
permitted region (EU/Asia) or switch to a `binance.us` / `data-api.binance.vision`
endpoint via the `BINANCE_*` env vars.

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://api.binance.com/api/v3/ping   # want: 200
```

## 1. Install prerequisites

```bash
# Node 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# Docker + Compose plugin
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER      # log out/in so docker works without sudo

# Python 3 + venv (for Phase 5 backtesting)
sudo apt-get install -y python3 python3-venv python3-pip git

node -v && docker --version && docker compose version && python3 --version
```

## 2. Get the code

```bash
git clone <your-repo-url> polymarket
cd polymarket
npm ci                    # reproducible install from package-lock.json
cp .env.example .env      # defaults already point at 127.0.0.1 (the Docker stores)
```

## 3. Start the data stores (Docker)

```bash
docker compose up -d      # Redis + MongoDB, bound to 127.0.0.1 only
npm run db:init           # create collections + indexes
npm run healthcheck       # expect: PASSED — 6/6 checks
```

## 4. Python venv for backtesting

Note the Linux path is `.venv/bin/` (not `.venv/Scripts/` like Windows):

```bash
python3 -m venv phase5_backtest/.venv
phase5_backtest/.venv/bin/pip install -r phase5_backtest/requirements.txt
```

## 5. Start the collection stack under pm2

```bash
npm run stack:start       # 4 collectors + window builder + label engine
npm run stack:status      # all 6 should be "online"
```

### Make it survive reboots (the main reason to use a server)

```bash
npx pm2 startup           # prints a `sudo env ... pm2 startup systemd ...` command
                          # copy-paste and run that exact command
npx pm2 save              # snapshot the current process list to restore on boot
```

After this, a reboot (or overnight kernel update) brings the whole stack back
automatically. Confirm later with `npx pm2 resurrect` / `npm run stack:status`.

## 6. Monitor while it collects

```bash
npm run progress          # trainable-window count vs the 200 target
npm run stack:status      # process health / restart counts
npm run stack:logs        # tail all logs (also in ./logs/*.log)
```

When `npm run progress` reports the dataset is ready (~1–3 days):

```bash
phase5_backtest/.venv/bin/python phase5_backtest/backtest.py
```

## Operational notes

- **Security**: Redis/Mongo are bound to `127.0.0.1` by Docker — keep them that
  way. Don't open 6379/27017 in the server firewall. The Node processes connect
  over loopback. Set a firewall (e.g. `ufw allow OpenSSH` then `ufw enable`).
- **Clock**: ensure NTP is on (`timedatectl` → "System clock synchronized: yes")
  — window alignment and `received_at` depend on an accurate clock.
- **Disk**: Mongo data lives in the `mongo_data` Docker volume; windows are tiny.
  Redis is trimmed to ~30 min, so it stays small.
- **Updating code**: `git pull && npm ci && npm run stack:stop && npm run stack:start`.
- **Backup**: the only durable data is Mongo. `docker exec pm_mongo mongodump`
  (or dump the `polymarket` DB) periodically once real data accumulates.
```
