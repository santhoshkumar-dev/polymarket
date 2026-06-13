/**
 * collector_klines.js — Binance kline_1m stream -> Redis btc:klines
 *
 * The kline stream pushes updates continuously; we only persist a candle once
 * it CLOSES (k.x === true), which is the final OHLCV for that minute. The
 * candle close_time is used as the stream entry timestamp.
 */
'use strict';

const config = require('../config');
const { xaddTrimmed, closeRedis } = require('../db/redis');
const { createWsStream } = require('./wsClient');

const sym = config.binanceSymbol.toLowerCase();
const url = `${config.binanceWsBase}/${sym}@kline_1m`;
let count = 0;

const stream = createWsStream({
  url,
  name: 'klines',
  onMessage: async (m) => {
    if (m.e !== 'kline' || !m.k || m.k.x !== true) return; // only closed candles
    const k = m.k;
    const received_at = Date.now();
    try {
      await xaddTrimmed(config.streams.klines, {
        open: k.o,
        high: k.h,
        low: k.l,
        close: k.c,
        volume: k.v,
        open_time: k.t,
        close_time: k.T,
        num_trades: k.n,
        received_at,
      }, k.T);
    } catch (e) {
      console.error('[klines] xadd error:', e.message);
    }
    count++;
    console.log(`[klines] candle #${count} close=${k.c} (o=${k.o} h=${k.h} l=${k.l} v=${k.v})`);
  },
});

function shutdown() {
  console.log('[klines] shutting down');
  stream.stop();
  closeRedis().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`[klines] collector started -> stream "${config.streams.klines}"`);
