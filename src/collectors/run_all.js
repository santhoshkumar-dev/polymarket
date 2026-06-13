/**
 * run_all.js — supervisor that runs all four collectors as separate child
 * processes and restarts any that crash (2s backoff). One crash never takes
 * down the others. SIGINT/SIGTERM forwards a clean shutdown to all children.
 */
'use strict';

const { fork } = require('child_process');
const path = require('path');

const COLLECTORS = [
  'collector_trades.js',
  'collector_klines.js',
  'collector_orderbook.js',
  'collector_polymarket.js',
];

const procs = new Map();
let shuttingDown = false;

function start(file) {
  const child = fork(path.join(__dirname, file), [], { stdio: 'inherit' });
  procs.set(file, child);
  child.on('exit', (code, signal) => {
    procs.delete(file);
    if (shuttingDown) return;
    console.warn(`[supervisor] ${file} exited (code=${code} signal=${signal}) — restart in 2s`);
    setTimeout(() => start(file), 2000);
  });
}

COLLECTORS.forEach(start);
console.log(`[supervisor] started ${COLLECTORS.length} collectors`);

function shutdown() {
  shuttingDown = true;
  console.log('[supervisor] shutting down all collectors');
  for (const child of procs.values()) {
    try { child.kill('SIGINT'); } catch { /* noop */ }
  }
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
