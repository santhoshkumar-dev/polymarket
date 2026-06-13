/**
 * collector_orderbook.js — Binance depth20@100ms stream -> Redis btc:depth
 *
 * Partial book depth (top 20 bids/asks) every 100ms. We precompute the
 * imbalance metrics here so the Window Builder just averages them. The partial
 * depth stream has no event-time field, so received_at is the stream timestamp.
 */
'use strict';

const config = require('../config');
const { xaddTrimmed, closeRedis } = require('../db/redis');
const { createWsStream } = require('./wsClient');

const sym = config.binanceSymbol.toLowerCase();
const url = `${config.binanceWsBase}/${sym}@depth20@100ms`;
let count = 0;

function sumQty(levels, n) {
  let s = 0;
  for (let i = 0; i < Math.min(n, levels.length); i++) s += parseFloat(levels[i][1]);
  return s;
}
const imbalance = (a, b) => (a + b > 0 ? a / (a + b) : 0.5);

const stream = createWsStream({
  url,
  name: 'depth',
  onMessage: async (m) => {
    const bids = m.bids || [];
    const asks = m.asks || [];
    if (bids.length === 0 || asks.length === 0) return;

    const bidVol = sumQty(bids, 20);
    const askVol = sumQty(asks, 20);
    const b5 = sumQty(bids, 5);
    const a5 = sumQty(asks, 5);
    const received_at = Date.now();

    try {
      await xaddTrimmed(config.streams.depth, {
        bid_imbalance: imbalance(bidVol, askVol),
        top5_imbalance: imbalance(b5, a5),
        best_bid: bids[0][0],
        best_ask: asks[0][0],
        bids: JSON.stringify(bids),
        asks: JSON.stringify(asks),
        received_at,
      }, received_at);
    } catch (e) {
      console.error('[depth] xadd error:', e.message);
    }
    if (++count % 200 === 0) {
      console.log(`[depth] snapshots=${count} bid_imbalance=${imbalance(bidVol, askVol).toFixed(3)}`);
    }
  },
});

function shutdown() {
  console.log('[depth] shutting down');
  stream.stop();
  closeRedis().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`[depth] collector started -> stream "${config.streams.depth}"`);
