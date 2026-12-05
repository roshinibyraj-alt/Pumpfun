'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CoinGlassFuturesFeed = require('../coinglass-futures-feed');
const FlowStrategy = require('../coinglass-flow-strategy');
const FlowBot = require('../coinglass-flow-btc-bot');
const { restoreOrResetLedger } = require('../index');

const BASE = Date.UTC(2026, 11, 5, 12, 0, 0);
const BUCKET = 5 * 60_000;

function signalBucket(start, buysUsd, sellsUsd) {
  return {
    start,
    end: start + BUCKET,
    display: { buysUsd, sellsUsd, buyCount: 2, sellCount: 2 },
    signal: { buysUsd, sellsUsd, buyCount: 1, sellCount: 1 },
    exchanges: { Binance: 2, Bybit: 2 },
  };
}

function freshFeed(buckets, now) {
  return {
    status: 'CONNECTED',
    connected: true,
    dataFresh: true,
    reason: 'Receiving CoinGlass trades.',
    receiveAgeMs: 100,
    lastEventAt: now - 100,
    buckets,
  };
}

function freshSpot(candles, now) {
  return {
    status: 'CONNECTED',
    price: 50_000,
    tickAt: now - 100,
    candles,
  };
}

test('missing CoinGlass key stays explicitly disconnected without attempting a request', async () => {
  let requests = 0;
  const feed = new CoinGlassFuturesFeed({
    apiKey: '',
    fetchImpl: async () => { requests += 1; throw new Error('unexpected request'); },
    WebSocketImpl: class {},
  });
  await feed.start();
  const state = feed.snapshot();
  assert.equal(state.status, 'MISSING_API_KEY');
  assert.equal(state.connected, false);
  assert.match(state.reason, /COINGLASS_API_KEY/);
  assert.equal(requests, 0);
});

test('supported-pair filtering excludes dated futures and CME, retaining BTC perps', () => {
  assert.equal(CoinGlassFuturesFeed.isPerpetualPair('Binance', {
    instrument_id: 'BTCUSDT', base_asset: 'BTC', funding_interval: 8,
  }), true);
  assert.equal(CoinGlassFuturesFeed.isPerpetualPair('OKX', {
    instrument_id: 'BTC-USDT-SWAP', base_asset: 'BTC',
  }), true);
  assert.equal(CoinGlassFuturesFeed.isPerpetualPair('CME', {
    instrument_id: 'BTC-USD', base_asset: 'BTC',
  }), false);
  assert.equal(CoinGlassFuturesFeed.isPerpetualPair('Binance', {
    instrument_id: 'BTCUSDT_20261225', base_asset: 'BTC', expiry_time: BASE + 1,
  }), false);
  assert.equal(CoinGlassFuturesFeed.isPerpetualPair('Binance', {
    instrument_id: 'ETHUSDT', base_asset: 'ETH', funding_interval: 8,
  }), true);
});

test('CoinGlass trades aggregate locally by UTC 5m bucket and split $50k/$500k thresholds', () => {
  let now = BASE + BUCKET + 1000;
  const feed = new CoinGlassFuturesFeed({ apiKey: 'not-a-real-key', now: () => now });
  feed.connected = true;
  feed.status = 'CONNECTED';
  const channel = 'futures_trades@Binance_BTCUSDT@50000';
  const buy = {
    exchange: 'Binance', symbol: 'BTCUSDT', time: BASE + 1000, side: 2,
    price: 50_001, volume_usd: 600_000,
  };
  const sell = {
    exchange: 'Bybit', symbol: 'BTCUSDT', time: BASE + 2000, side: 1,
    price: 49_999, volume_usd: 80_000,
  };
  assert.equal(feed.ingestTrade(channel, buy), true);
  assert.equal(feed.ingestTrade(channel, { ...buy }), false);
  assert.equal(feed.ingestTrade('futures_trades@Bybit_BTCUSDT@50000', sell), true);
  const bucket = feed.snapshot().buckets[0];
  assert.equal(bucket.start, BASE);
  assert.equal(bucket.display.buysUsd, 600_000);
  assert.equal(bucket.display.sellsUsd, 80_000);
  assert.equal(bucket.signal.buysUsd, 600_000);
  assert.equal(bucket.signal.sellsUsd, 0);
  assert.equal(feed.duplicateCount, 1);
  assert.equal(feed.snapshot().recentEvents[0].side, 'SELL');
  assert.equal(feed.snapshot().recentEvents[0].source, 'coinglass_futures_trades');
});

test('DOWN bias needs completed falling-buy/rising-sell buckets and aligned green candles', () => {
  const starts = [BASE, BASE + BUCKET, BASE + 2 * BUCKET];
  const buckets = [
    signalBucket(starts[0], 3_000_000, 1_000_000),
    signalBucket(starts[1], 2_000_000, 2_000_000),
    signalBucket(starts[2], 1_000_000, 3_000_000),
  ];
  const now = BASE + 3 * BUCKET + 1000;
  const candles = starts.slice(1).map((start) => ({
    start, closeAt: start + BUCKET - 1, open: 50_000, close: 50_100,
  }));
  const result = FlowStrategy.evaluate({
    feed: freshFeed(buckets, now),
    spot: freshSpot(candles, now),
    now,
  });
  assert.equal(result.bias, 'DOWN');
  assert.equal(result.effectiveBias, 'DOWN');
  assert.equal(result.ready, true);
  assert.equal(result.usedBuckets.length, 3);

  const redContext = FlowStrategy.evaluate({
    feed: freshFeed(buckets, now),
    spot: freshSpot(candles.map((candle) => ({ ...candle, close: 49_900 })), now),
    now,
  });
  assert.equal(redContext.bias, null);
  assert.match(redContext.rejectedReason, /green-candle/);

  const inBand = FlowStrategy.evaluate({
    feed: freshFeed([
      signalBucket(starts[0], 1_100_000, 900_000),
      signalBucket(starts[1], 1_050_000, 950_000),
      signalBucket(starts[2], 1_020_000, 1_000_000),
    ], now),
    spot: freshSpot(candles, now),
    now,
  });
  assert.equal(inBand.bias, null);
  assert.match(inBand.reason, /neutral band/);

  const missingBucket = FlowStrategy.evaluate({
    feed: freshFeed([
      signalBucket(starts[0], 3_000_000, 1_000_000),
      signalBucket(starts[1], 2_000_000, 2_000_000),
      signalBucket(starts[2] + BUCKET, 1_000_000, 3_000_000),
    ], BASE + 4 * BUCKET + 1000),
    spot: freshSpot(candles, BASE + 4 * BUCKET + 1000),
    now: BASE + 4 * BUCKET + 1000,
  });
  assert.equal(missingBucket.bias, null);
  assert.match(missingBucket.rejectedReason, /not consecutive/);
});

test('active DOWN bias is suspended for stale data and clears only inside the rebalance band', () => {
  const now = BASE + 4 * BUCKET;
  const stale = FlowStrategy.evaluate({
    feed: { ...freshFeed([], now), dataFresh: false },
    spot: freshSpot([], now),
    now,
    previousBias: 'DOWN',
  });
  assert.equal(stale.bias, 'DOWN');
  assert.equal(stale.effectiveBias, 'NEUTRAL');

  const incomplete = FlowStrategy.evaluate({
    feed: { ...freshFeed([], now), dataFresh: false, deniedChannelCount: 1 },
    spot: freshSpot([], now),
    now,
    previousBias: 'DOWN',
  });
  assert.equal(incomplete.effectiveBias, 'NEUTRAL');
  assert.match(incomplete.reason, /coverage is incomplete/);

  const rebalanced = FlowStrategy.evaluate({
    feed: freshFeed([signalBucket(BASE + 3 * BUCKET, 1_020_000, 1_000_000)], now),
    spot: freshSpot([], now),
    now,
    previousBias: 'DOWN',
    rebalanceBand: 0.10,
  });
  assert.equal(rebalanced.bias, null);
  assert.match(rebalanced.reason, /rebalanced/);
});

test('flow strategy is paper-signal-only and a missing feed cannot invoke entry execution', () => {
  assert.equal(FlowBot.STRATEGY.mode, 'PAPER SIGNALS ONLY');
  assert.match(FlowBot.STRATEGY.execution, /No automatic or manual order submission path/);
  const bot = new FlowBot({ now: () => BASE });
  let submissions = 0;
  bot.executeEntry = () => { submissions += 1; };
  bot.processShadowEntries({ market: null }, 'DOWN');
  bot.processShadowEntries({ market: null }, 'UP');
  assert.equal(submissions, 0);
  bot.stop();
});

test('requested root reset archives the old 52-trade ledger and starts at $1,000', async () => {
  let archived = null;
  let saved = null;
  const store = {
    archive: async (ledger) => { archived = structuredClone(ledger); return '/data/archive/old.json'; },
    save: async (ledger) => { saved = structuredClone(ledger); },
  };
  const prior = {
    strategyId: 'pumpfun-btc5m-wick-reclaim-loose-v1',
    snapshot: {
      strategy: { id: 'pumpfun-btc5m-wick-reclaim-loose-v1' },
      account: { initialCapital: 1000, cash: 994.57 },
      shadowEntries: Array.from({ length: 52 }, (_, index) => ({
        id: `old-${index}`, status: 'RESOLVED_LOSS',
      })),
      positions: [],
    },
  };
  const bot = new FlowBot({ ledgerStore: store, now: () => BASE });
  const result = await restoreOrResetLedger(bot, prior, FlowBot.STRATEGY.id);
  assert.equal(result, 'reset');
  assert.equal(archived.snapshot.shadowEntries.length, 52);
  assert.equal(bot.initialCapital, 1000);
  assert.deepEqual(bot.shadowEntries, []);
  assert.equal(bot.fractalHistoryReset.previousClosed, 52);
  assert.equal(bot.fractalHistoryReset.previousOpen, 0);
  assert.equal(bot.fractalHistoryReset.requestId, FlowBot.RESET_REQUEST_ID);
  assert.equal(saved.snapshot.account.initialCapital, 1000);
  assert.equal(saved.snapshot.shadowEntries.length, 0);
  assert.equal(saved.snapshot.ledgerReset.previousClosed, 52);
  assert.equal(saved.strategyId, FlowBot.STRATEGY.id);

  const restarted = new FlowBot({ now: () => BASE });
  restarted.restoreLedger(saved);
  assert.equal(restarted.initialCapital, 1000);
  assert.equal(restarted.shadowEntries.length, 0);
  assert.equal(restarted.fractalHistoryReset.previousClosed, 52);
  restarted.stop();
  bot.stop();
});

test('root route serves the flow dashboard while the independent /shadow route remains', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const dashboard = fs.readFileSync(path.join(__dirname, '..', 'public', 'coinglass-flow-dashboard.html'), 'utf8');
  assert.match(server, /coinglass-flow-dashboard\.html/);
  assert.match(server, /\/shadow/);
  assert.match(server, /\/api\/shadow\/state/);
  assert.match(dashboard, /NO ORDER SUBMISSION/);
  assert.match(dashboard, /CoinGlass signal source unavailable/);
  assert.doesNotMatch(dashboard, /Add COINGLASS_API_KEY/);
  assert.match(dashboard, /Free exchange flow comparison/);
  assert.match(dashboard, /NOT A SIGNAL INPUT/);
  assert.match(dashboard, /Paper signal response/);
  assert.match(dashboard, /Root paper history reset/);
  assert.match(dashboard, /resetMarker/);
});

test('HTTP smoke test exposes health, flow state, and unchanged shadow routes', async () => {
  const startServer = require('../server');
  const bot = new FlowBot({ now: () => BASE });
  const rebound = { snapshot: () => ({ strategy: 'independent-shadow', history: 'preserved' }) };
  const exchangeFlowFeed = {
    snapshot: () => ({
      status: 'PARTIAL',
      mode: 'LOCAL_CROSS_EXCHANGE_COMPARISON',
      signalInput: false,
      ordersEnabled: false,
      connectedVenueCount: 2,
      selectedVenueCount: 3,
    }),
  };
  const server = startServer(bot, 0, rebound, exchangeFlowFeed);
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const health = await fetch(`${base}/api/healthz`).then((response) => response.json());
    const state = await fetch(`${base}/api/state`).then((response) => response.json());
    const dashboard = await fetch(`${base}/`).then((response) => response.text());
    const exchange = await fetch(`${base}/api/exchange-flow`).then((response) => response.json());
    const shadow = await fetch(`${base}/api/shadow/state`).then((response) => response.json());
    const shadowPage = await fetch(`${base}/shadow`).then((response) => response.text());
    assert.equal(health.ok, true);
    assert.equal(state.strategy.id, FlowBot.STRATEGY.id);
    assert.equal(state.flow.mode, 'PAPER_SIGNAL_ONLY');
    assert.equal(state.flow.ordersEnabled, false);
    assert.equal(exchange.mode, 'LOCAL_CROSS_EXCHANGE_COMPARISON');
    assert.equal(exchange.signalInput, false);
    assert.equal(exchange.ordersEnabled, false);
    assert.equal(exchange.connectedVenueCount, 2);
    assert.match(dashboard, /BTC Flow Impact/);
    assert.equal(shadow.strategy, 'independent-shadow');
    assert.match(shadowPage, /shadow/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    bot.stop();
  }
});
