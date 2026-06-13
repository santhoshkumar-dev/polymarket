/**
 * Minimal fetch-with-retry helper. Handles 429 (back off 5s) and transient
 * network/5xx errors with linear backoff. Used by the Polymarket poller and
 * later phases.
 */
'use strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

module.exports = { fetchJSON, sleep };
