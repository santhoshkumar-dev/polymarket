/**
 * collector_trades.js — Binance aggTrade stream -> Redis btc:trades
 *
 * Each event tells us who was aggressive (isBuyerMaker). We stamp our own
 * received_at and use Binance's trade time T as the stream entry timestamp so
 * the Window Builder can slice trades by market time.
 */
'use strict';

const config = require('../config');
const { xaddTrimmed, closeRedis } = require('../db/redis');
const { createWsStream } = require('./wsClient');

const sym = config.binanceSymbol.toLowerCase();
const url = `${config.binanceWsBase}/${sym}@aggTrade`;
let count = 0;

const stream = createWsStream({
  url,
  name: 'trades',
  onMessage: async (m) => {
    if (m.e !== 'aggTrade') return;
    const received_at = Date.now();
    try {
      await xaddTrimmed(config.streams.trades, {
        price: m.p,
        qty: m.q,
        isBuyerMaker: m.m ? '1' : '0',
        tradeTime: m.T,
        received_at,
      }, m.T);
    } catch (e) {
      console.error('[trades] xadd error:', e.message);
    }
    if (++count % 500 === 0) {
      console.log(`[trades] stored=${count} last_price=${m.p}`);
    }
  },
});

function shutdown() {
  console.log('[trades] shutting down');
  stream.stop();
  closeRedis().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`[trades] collector started -> stream "${config.streams.trades}"`);
