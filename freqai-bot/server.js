'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'coinglass-flow-dashboard.html'));
const REBOUND_HTML = fs.readFileSync(path.join(__dirname, 'public', 'shadow-ladder-dashboard.html'));
function startServer(bot, port, rebound = null, exchangeFlowFeed = null) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/api/exchange-flow') {
      const state = exchangeFlowFeed?.snapshot?.() || {
        provider: 'Direct public exchange feeds',
        mode: 'LOCAL_CROSS_EXCHANGE_COMPARISON',
        paperOnly: true,
        ordersEnabled: false,
        signalInput: false,
        status: 'UNAVAILABLE',
        reason: 'Public exchange comparison feed is not initialized.',
        venues: [],
      };
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(state));
      return;
    }
    if (pathname === '/api/shadow/state') {
      res.writeHead(rebound ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(rebound ? rebound.snapshot() : { error: 'Independent shadow runtime unavailable' }));
      return;
    }
    if (pathname === '/shadow' || pathname === '/shadow/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(REBOUND_HTML);
      return;
    }
    if (pathname === '/api/healthz') {
      const state = bot.snapshot();
      const healthy = state.status !== 'blocked_or_error' && state.status !== 'ERROR';
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: healthy, mode: 'DEMO', status: state.status, now: state.now }));
      return;
    }
    if (pathname === '/api/state' || pathname === '/api/strategy/state' || pathname === '/api/ledger') {
      const body = JSON.stringify(pathname === '/api/ledger' ? bot.exportLedger() : bot.snapshot());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(INDEX_HTML);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  server.listen(port, () => {
    console.log(`[dashboard] listening on :${port}`);
  });
  return server;
}

module.exports = startServer;
