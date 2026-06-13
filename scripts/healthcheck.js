/**
 * Phase 1 smoke test. Proves the infra is actually usable:
 *   1. Redis: connect, PING, append to a stream via the trim helper, read it back.
 *   2. Mongo: connect, run initDb (collections + indexes), round-trip a doc.
 *   3. Report a clear PASS/FAIL summary.
 *
 * Run via `npm run healthcheck` (requires `docker compose up -d` first).
 */
'use strict';

const config = require('../src/config');
const { getRedis, xaddTrimmed, closeRedis } = require('../src/db/redis');
const { getDb, closeMongo } = require('../src/db/mongo');
const { initDb } = require('../src/infra/initDb');

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
}

async function checkRedis() {
  console.log('\nRedis:');
  const r = getRedis();
  const pong = await r.ping();
  record('redis ping', pong === 'PONG', pong);

  // Append a probe event and read it straight back.
  const probeStream = 'btc:healthcheck';
  const ts = 1700000000000; // fixed ms (avoids Date.now in deterministic test path)
  const id = await xaddTrimmed(probeStream, { kind: 'probe', value: '42' }, ts);
  const entries = await r.xrevrange(probeStream, '+', '-', 'COUNT', 1);
  const ok = entries.length === 1 && entries[0][1].includes('probe');
  record('redis stream write+read', ok, `id=${id}`);
  await r.del(probeStream); // clean up probe
}

async function checkMongo() {
  console.log('\nMongoDB:');
  await getDb();
  record('mongo connect', true, config.mongoUrl);

  await initDb();

  const db = await getDb();
  // Verify the two collections and their unique indexes exist.
  const names = (await db.listCollections().toArray()).map((c) => c.name);
  const hasWindows = names.includes(config.collections.windows);
  const hasMarkets = names.includes(config.collections.polymarketMarkets);
  record('collections present', hasWindows && hasMarkets, names.join(', '));

  const winIdx = await db.collection(config.collections.windows).indexInformation();
  record('windows unique index', !!winIdx.uniq_window_start, Object.keys(winIdx).join(','));

  // Round-trip a throwaway doc in a temp collection (don't pollute real data).
  const probe = db.collection('_healthcheck_probe');
  await probe.deleteMany({});
  await probe.insertOne({ ok: true, ts: 1700000000000 });
  const found = await probe.findOne({ ok: true });
  record('mongo write+read', !!found && found.ok === true);
  await probe.drop().catch(() => {});
}

async function main() {
  console.log('====================================================');
  console.log('PHASE 1 — INFRASTRUCTURE HEALTHCHECK');
  console.log('====================================================');

  let fatal = null;
  try {
    await checkRedis();
  } catch (e) {
    record('redis', false, e.message);
    fatal = fatal || e;
  }
  try {
    await checkMongo();
  } catch (e) {
    record('mongo', false, e.message);
    fatal = fatal || e;
  }

  const passed = results.filter((r) => r.ok).length;
  const total = results.length;
  console.log('\n====================================================');
  console.log(`RESULT: ${passed}/${total} checks passed`);
  const allOk = passed === total && total > 0;
  console.log(allOk ? 'PASSED — infrastructure is ready for Phase 2 (collectors).'
                    : 'FAILED — see failures above. Is `docker compose up -d` running?');
  console.log('====================================================');

  await closeRedis().catch(() => {});
  await closeMongo().catch(() => {});
  process.exit(allOk ? 0 : 1);
}

main();
