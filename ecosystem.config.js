/**
 * pm2 process manifest for the full data-collection stack. Each process runs
 * independently and pm2 restarts any that crash, so the pipeline can run
 * unattended for the long stretches Phase 5+ need.
 *
 *   npm run stack:start    # start everything
 *   npm run stack:status   # see process states
 *   npm run stack:logs     # tail all logs
 *   npm run stack:stop     # stop everything
 *
 * To survive a machine reboot (Windows), additionally run pm2-startup setup —
 * see README "Running unattended".
 */
'use strict';

const base = {
  autorestart: true,
  max_memory_restart: '250M',
  time: true,          // prefix log lines with timestamps
  restart_delay: 2000,
  merge_logs: true,
};

module.exports = {
  apps: [
    { ...base, name: 'collector-trades', script: 'src/collectors/collector_trades.js',
      out_file: 'logs/trades.out.log', error_file: 'logs/trades.err.log' },
    { ...base, name: 'collector-klines', script: 'src/collectors/collector_klines.js',
      out_file: 'logs/klines.out.log', error_file: 'logs/klines.err.log' },
    { ...base, name: 'collector-orderbook', script: 'src/collectors/collector_orderbook.js',
      out_file: 'logs/orderbook.out.log', error_file: 'logs/orderbook.err.log' },
    { ...base, name: 'collector-polymarket', script: 'src/collectors/collector_polymarket.js',
      out_file: 'logs/polymarket.out.log', error_file: 'logs/polymarket.err.log' },
    { ...base, name: 'window-builder', script: 'src/window/windowBuilder.js',
      out_file: 'logs/window.out.log', error_file: 'logs/window.err.log' },
    { ...base, name: 'label-engine', script: 'src/label/labelEngine.js',
      out_file: 'logs/label.out.log', error_file: 'logs/label.err.log' },
  ],
};
