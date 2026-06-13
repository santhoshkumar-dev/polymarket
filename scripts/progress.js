/**
 * Data-accumulation progress check. Run `npm run progress` any time during the
 * collection period to see how close the dataset is to being backtest-ready.
 */
'use strict';

const Redis = require('ioredis');
const { MongoClient } = require('mongodb');

const TRAINABLE_TARGET = 200;        // matches MIN_SAMPLES in the backtester
const TRAINABLE_PER_DAY = 250;       // rough: ~288 windows/day minus dead zones

(async () => {
  const r = new Redis('redis://127.0.0.1:6379');
  const [t, k, d] = await Promise.all([
    r.xlen('btc:trades'), r.xlen('btc:klines'), r.xlen('btc:depth'),
  ]);
  r.disconnect();

  const m = new MongoClient('mongodb://127.0.0.1:27017');
  await m.connect();
  const w = m.db('polymarket').collection('windows');
  const mk = m.db('polymarket').collection('polymarket_markets');
  const total = await w.countDocuments();
  const frozen = await w.countDocuments({ status: 'features_frozen' });
  const labeled = await w.countDocuments({ label: { $ne: null } });
  const trainable = await w.countDocuments({ trainable: true });
  const withPrice = await w.countDocuments({ yes_price_at_open: { $ne: null } });
  const resolved = await mk.countDocuments({ resolved: true });
  const first = await w.find({}).sort({ window_start_ms: 1 }).limit(1).toArray();
  await m.close();

  const since = first[0] ? new Date(first[0].window_start_ms).toISOString().slice(0, 16).replace('T', ' ') : 'n/a';
  const remaining = Math.max(0, TRAINABLE_TARGET - trainable);
  const etaDays = (remaining / TRAINABLE_PER_DAY).toFixed(1);

  console.log('==================================================');
  console.log('DATA COLLECTION PROGRESS');
  console.log('==================================================');
  console.log(`Redis (live, ~30m): trades=${t}  klines=${k}  depth=${d}`);
  console.log(`Polymarket markets resolved: ${resolved}`);
  console.log('--------------------------------------------------');
  console.log(`Windows total       : ${total}   (since ${since} UTC)`);
  console.log(`  features_frozen   : ${frozen}`);
  console.log(`  labeled           : ${labeled}`);
  console.log(`  with price-at-open: ${withPrice}`);
  console.log(`  TRAINABLE         : ${trainable} / ${TRAINABLE_TARGET} target`);
  console.log('--------------------------------------------------');
  if (trainable >= TRAINABLE_TARGET) {
    console.log('READY: enough data — run the backtester:');
    console.log('  cd phase5_backtest && ./.venv/Scripts/python backtest.py');
  } else {
    console.log(`Need ${remaining} more trainable windows (~${etaDays} days at this cadence).`);
    console.log('Keep the stack running. Check process health: npm run stack:status');
  }
  console.log('==================================================');
})().catch((e) => { console.error('progress check failed:', e.message); process.exit(1); });
