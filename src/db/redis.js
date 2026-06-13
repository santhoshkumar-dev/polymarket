/**
 * Redis connection helper. Singleton ioredis client shared across the process.
 * Also exposes a small helper to append to a stream and trim it to the
 * configured hot-storage horizon (~30 min), so no service has to re-implement
 * the TTL/trim logic.
 */
'use strict';

const Redis = require('ioredis');
const config = require('../config');

let client = null;

function getRedis() {
  if (client) return client;
  client = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 3,
    lazyConnect: false,
  });
  client.on('error', (err) => {
    // Surface but don't crash the process on transient errors.
    console.error('[redis] error:', err.message);
  });
  return client;
}

/**
 * Append an event to a Redis stream and trim entries older than the hot-storage
 * horizon. We use an explicit timestamp-based id (<ms>-*) so trimming by MINID
 * removes anything older than now - TTL — a true time window, not a fixed count.
 *
 * @param {string} streamKey  e.g. config.streams.trades
 * @param {object} fields     flat key/value map (values stringified)
 * @param {number} eventMs    event time in unix ms (defaults to now)
 */
async function xaddTrimmed(streamKey, fields, eventMs = Date.now()) {
  const r = getRedis();
  const flat = [];
  for (const [k, v] of Object.entries(fields)) {
    flat.push(k, typeof v === 'string' ? v : String(v));
  }
  const minId = `${eventMs - config.redisStreamTtlMs}-0`;
  // XADD key MINID ~ <minId> <ms>-* field value ...
  return r.xadd(streamKey, 'MINID', '~', minId, `${eventMs}-*`, ...flat);
}

async function closeRedis() {
  if (client) {
    await client.quit();
    client = null;
  }
}

module.exports = { getRedis, xaddTrimmed, closeRedis };
