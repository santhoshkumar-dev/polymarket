/**
 * Reconnecting WebSocket wrapper used by all three Binance collectors.
 *
 *  - exponential backoff on disconnect (1s -> 30s cap)
 *  - staleness watchdog: if no message arrives within wsStaleMs, the socket is
 *    terminated and reconnected (catches half-open connections)
 *  - the `ws` library auto-responds to server ping frames with pongs
 *  - stop() for graceful shutdown
 */
'use strict';

const WebSocket = require('ws');
const config = require('../config');

function createWsStream({ url, name, onMessage, staleMs = config.wsStaleMs }) {
  let ws = null;
  let stopped = false;
  let backoff = 1000;
  let staleTimer = null;

  function clearStale() {
    if (staleTimer) { clearTimeout(staleTimer); staleTimer = null; }
  }

  function resetStale() {
    clearStale();
    staleTimer = setTimeout(() => {
      console.warn(`[${name}] no messages in ${staleMs}ms — terminating to reconnect`);
      try { ws.terminate(); } catch { /* noop */ }
    }, staleMs);
  }

  function scheduleReconnect() {
    if (stopped) return;
    const delay = backoff;
    backoff = Math.min(backoff * 2, 30000);
    console.warn(`[${name}] reconnecting in ${delay}ms`);
    setTimeout(connect, delay);
  }

  function connect() {
    if (stopped) return;
    ws = new WebSocket(url);

    ws.on('open', () => {
      backoff = 1000;
      console.log(`[${name}] connected: ${url}`);
      resetStale();
    });

    ws.on('message', (data) => {
      resetStale();
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch (e) {
        console.error(`[${name}] bad JSON:`, e.message);
        return;
      }
      // onMessage may be async; let it run, surface rejections.
      Promise.resolve(onMessage(parsed)).catch((e) =>
        console.error(`[${name}] handler error:`, e.message)
      );
    });

    ws.on('close', () => {
      clearStale();
      if (!stopped) {
        console.warn(`[${name}] socket closed`);
        scheduleReconnect();
      }
    });

    ws.on('error', (e) => {
      console.error(`[${name}] socket error:`, e.message);
      // 'close' will follow and trigger reconnect.
    });
  }

  connect();

  return {
    stop() {
      stopped = true;
      clearStale();
      if (ws) { try { ws.close(); } catch { /* noop */ } }
    },
  };
}

module.exports = { createWsStream };
