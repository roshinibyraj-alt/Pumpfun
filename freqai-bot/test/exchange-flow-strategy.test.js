'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const FlowStrategy = require('../exchange-flow-strategy');
const TwoBucketFlowShadow = require('../exchange-flow-two-bucket-shadow');
const FlowBot = require('../coinglass-flow-btc-bot');
const { planTakerBuy } = require('../taker-fill');
const { restoreOrResetLedger } = require('../index');

const BASE = Date.UTC(2026, 11, 5, 12, 0, 0);

function bucket(start, buysUsd, sellsUsd) {
  const totalUsd = buysUsd + sellsUsd;
  return {
    start,
    end: start + 10_000,
    complete: true,
    buysUsd,
    sellsUsd,
    buyCount: buysUsd ? 1 : 0,
    sellCount: sellsUsd ? 1 : 0,
    totalUsd,
    imbalance: totalUsd ? (buysUsd - sellsUsd) / totalUsd : null,
    venueCount: 2,
    venues: ['binance', 'bybit'],
  };
}

function feed(signalBuckets, connectedVenueCount = 2) {
  return {
    mode: 'LOCAL_CROSS_EXCHANGE_COMPARISON',
    status: connectedVenueCount === 3 ? 'CONNECTED' : 'PARTIAL',
    connectedVenueCount,
    signalBuckets,
  };
}

test('three completed buckets with same-side ≥25% buy imbalance trigger UP without spot data', () => {
  const now = BASE + 40_000;
  const result = FlowStrategy.evaluate({
    feed: feed([
      bucket(BASE, 150_000, 50_000),
      bucket(BASE + 10_000, 120_000, 40_000),
      bucket(BASE + 20_000, 100_000, 30_000),
    ]),
    now,
  });
  assert.equal(result.ready, true);
  assert.equal(result.side, 'UP');
  assert.equal(result.usedBuckets.length, 3);
  assert.match(result.reason, /BTC spot direction is not used/);
});

test('three completed buckets with same-side ≥25% sell imbalance trigger DOWN', () => {
  const now = BASE + 40_000;
  const result = FlowStrategy.evaluate({
    feed: feed([
      bucket(BASE, 50_000, 150_000),
      bucket(BASE + 10_000, 40_000, 120_000),
      bucket(BASE + 20_000, 30_000, 100_000),
    ]),
    now,
  });
  assert.equal(result.ready, true);
  assert.equal(result.side, 'DOWN');
});

test('parallel two-bucket evaluator is separate and leaves the active three-bucket rule unchanged', () => {
  const now = BASE + 30_000;
  const twoBuckets = [
    bucket(BASE, 150_000, 50_000),
    bucket(BASE + 10_000, 120_000, 40_000),
  ];
  const input = feed(twoBuckets);
  const active = FlowStrategy.evaluate({ feed: input, now });
  const comparator = FlowStrategy.evaluateTwoBucket({ feed: input, now });
  assert.equal(active.ready, false);
  assert.equal(active.requiredBuckets, 3);
  assert.equal(comparator.ready, true);
  assert.equal(comparator.side, 'UP');
  assert.equal(comparator.requiredBuckets, 2);
  assert.equal(comparator.usedBuckets.length, 2);
});

test('two-bucket evaluator requires consecutive, completed, same-direction buckets and fresh feeds', () => {
  const now = BASE + 30_000;
  const up = bucket(BASE, 150_000, 50_000);
  const down = bucket(BASE + 10_000, 50_000, 150_000);
  assert.equal(FlowStrategy.evaluateTwoBucket({ feed: feed([up, down]), now }).ready, false);
  assert.equal(FlowStrategy.evaluateTwoBucket({ feed: feed([up]), now }).ready, false);
  assert.equal(FlowStrategy.evaluateTwoBucket({
    feed: feed([up, { ...up, start: BASE + 20_000, end: BASE + 30_000 }]), now,
  }).ready, false);
  assert.equal(FlowStrategy.evaluateTwoBucket({ feed: feed([up, up], 1), now }).ready, false);
});

test('two-bucket comparator waits above the gate, follows an opposite signal, and fills only below $0.48', () => {
  const shadow = new TwoBucketFlowShadow();
  const market = {
    id: 'btc-window-compare',
    slug: 'btc-updown-5m-compare',
    title: 'BTC Up or Down',
    start: BASE,
    end: BASE + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  };
  const record = {
    market,
    marketStatus: 'OPEN',
    quotes: {
      UP: {
        tokenId: 'up-token', marketId: market.id, windowStart: BASE,
        updatedAt: BASE + 30_000, bestBid: 0.49, bestAsk: 0.48,
        asks: [{ price: 0.48, size: 100 }],
      },
      DOWN: {
        tokenId: 'down-token', marketId: market.id, windowStart: BASE,
        updatedAt: BASE + 30_000, bestBid: 0.51, bestAsk: 0.52,
        asks: [{ price: 0.52, size: 100 }],
      },
    },
  };
  const upFeed = feed([
    bucket(BASE, 150_000, 50_000),
    bucket(BASE + 10_000, 120_000, 40_000),
  ], 3);
  const waiting = shadow.process(record, upFeed, BASE + 30_000);
  assert.equal(waiting.decision.action, 'WAITING_FOR_PRICE_BELOW_GATE');
  assert.equal(waiting.decision.side, 'UP');
  assert.equal(shadow.trades.length, 0);

  const downFeed = feed([
    bucket(BASE + 20_000, 50_000, 150_000),
    bucket(BASE + 30_000, 40_000, 120_000),
  ], 3);
  record.quotes.UP = {
    ...record.quotes.UP, updatedAt: BASE + 40_000, bestBid: 0.44, bestAsk: 0.45,
    asks: [{ price: 0.45, size: 100 }],
  };
  record.quotes.DOWN = {
    ...record.quotes.DOWN, updatedAt: BASE + 40_000, bestBid: 0.53, bestAsk: 0.52,
    asks: [{ price: 0.52, size: 100 }],
  };
  const switched = shadow.process(record, downFeed, BASE + 40_000);
  assert.equal(switched.decision.action, 'WAITING_FOR_PRICE_BELOW_GATE');
  assert.equal(switched.decision.side, 'DOWN');
  assert.equal(switched.decision.bestAsk, 0.52);
  assert.equal(shadow.candidate.side, 'DOWN');
  assert.equal(shadow.candidate.sideChanges.length, 1);
  assert.equal(shadow.trades.length, 0);

  record.quotes.DOWN = {
    ...record.quotes.DOWN, updatedAt: BASE + 50_000, bestBid: 0.46, bestAsk: 0.47,
    asks: [{ price: 0.47, size: 100 }, { price: 0.48, size: 100 }],
  };
  const entered = shadow.process(record, downFeed, BASE + 50_000);
  assert.equal(entered.decision.action, 'PAPER_ENTRY_OPEN');
  assert.equal(entered.trade.side, 'DOWN');
  assert.equal(entered.trade.entryPrice, 0.47);
  assert.equal(entered.trade.filledShares, 100);
  assert.ok(entered.trade.fills.every((fill) => fill.price < 0.48));
  assert.equal(entered.trade.sideChanges.length, 1);
  assert.equal(shadow.process(record, downFeed, BASE + 55_000).decision.action, 'ENTRY_ALREADY_USED');
  assert.equal(shadow.trades.length, 1);
});

test('two-bucket paper trade is separate from the active strategy and settles independently', () => {
  const shadow = new TwoBucketFlowShadow();
  const market = {
    id: 'btc-window-separate',
    slug: 'btc-updown-5m-separate',
    title: 'BTC Up or Down',
    start: BASE,
    end: BASE + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false,
  };
  const record = {
    market,
    marketStatus: 'OPEN',
    quotes: {
      UP: {
        tokenId: 'up-token', marketId: market.id, windowStart: BASE,
        updatedAt: BASE + 30_000, bestBid: 0.46, bestAsk: 0.47,
        asks: [{ price: 0.47, size: 100 }],
      },
      DOWN: { updatedAt: BASE + 30_000, bestBid: 0.52, bestAsk: 0.53, asks: [{ price: 0.53, size: 100 }] },
    },
  };
  const result = shadow.process(record, feed([
    bucket(BASE, 150_000, 50_000),
    bucket(BASE + 10_000, 120_000, 40_000),
  ]), BASE + 30_000);
  assert.ok(result.trade);
  assert.equal(result.trade.side, 'UP');
  const state = shadow.exportState();
  const restored = new TwoBucketFlowShadow();
  restored.restore(state, BASE + 40_000);
  assert.equal(restored.trades.length, 1);
  assert.equal(restored.trades[0].status, 'OPEN');
  assert.equal(restored.settleMarket(market.id, 'UP', BASE + 305_000), 1);
  assert.equal(restored.trades[0].status, 'RESOLVED_WIN');
  assert.ok(restored.trades[0].realizedPnl > 0);
});

test('mixed, weak, empty, missing, or future buckets do not trigger', () => {
  const now = BASE + 40_000;
  const strongUp = bucket(BASE, 150_000, 50_000);
  const weak = bucket(BASE + 10_000, 110_000, 90_000);
  const strongDown = bucket(BASE + 20_000, 50_000, 150_000);
  assert.equal(FlowStrategy.evaluate({ feed: feed([strongUp, weak, strongUp]), now }).ready, false);
  assert.equal(FlowStrategy.evaluate({ feed: feed([strongUp, strongDown, strongDown]), now }).ready, false);
  assert.equal(FlowStrategy.evaluate({
    feed: feed([strongUp, bucket(BASE + 10_000, 0, 0), strongUp]), now,
  }).ready, false);
  assert.equal(FlowStrategy.evaluate({ feed: feed([strongUp, strongUp]), now }).ready, false);
  assert.equal(FlowStrategy.evaluate({
    feed: feed([strongUp, bucket(BASE + 10_000, 150_000, 50_000), bucket(BASE + 30_000, 150_000, 50_000)]),
    now,
  }).ready, false);
  assert.equal(FlowStrategy.evaluate({
    feed: feed([strongUp, strongUp, { ...strongUp, start: now, end: now + 10_000 }]),
    now,
  }).ready, false);
});

test('fewer than two fresh venues pauses signal generation', () => {
  const result = FlowStrategy.evaluate({
    feed: feed([
      bucket(BASE, 150_000, 50_000),
      bucket(BASE + 10_000, 150_000, 50_000),
      bucket(BASE + 20_000, 150_000, 50_000),
    ], 1),
    now: BASE + 40_000,
  });
  assert.equal(result.ready, false);
  assert.match(result.reason, /paused/);
});

test('flow paper entry opens promptly without BTC spot confirmation and only once per window', () => {
  const now = BASE + 30_000;
  const flowFeed = {
    snapshot: () => feed([
      bucket(BASE, 150_000, 50_000),
      bucket(BASE + 10_000, 150_000, 50_000),
      bucket(BASE + 20_000, 150_000, 50_000),
    ]),
  };
  const bot = new FlowBot({ now: () => now });
  bot.setMarketDataHelpers({ exchangeFlowFeed: flowFeed });
  const record = {
    market: {
      id: 'btc-window-1',
      slug: 'btc-updown-5m-1',
      title: 'BTC Up or Down',
      start: BASE,
      end: BASE + 5 * 60_000,
      tokens: { UP: 'up-token', DOWN: 'down-token' },
      feesEnabled: true,
      feeSchedule: { rate: 0.05, exponent: 1 },
    },
    marketStatus: 'OPEN',
    quotes: {
      UP: {
        tokenId: 'up-token', marketId: 'btc-window-1', windowStart: BASE,
        updatedAt: now, bestBid: 0.29, bestAsk: 0.30,
        asks: [{ price: 0.30, size: 100 }],
      },
      DOWN: {
        tokenId: 'down-token', marketId: 'btc-window-1', windowStart: BASE,
        updatedAt: now, bestBid: 0.69, bestAsk: 0.70,
        asks: [{ price: 0.70, size: 100 }],
      },
    },
    sideStates: { UP: {}, DOWN: {} },
  };
  bot.processShadowEntries(record, 'UP');
  assert.equal(bot.shadowEntries.length, 1);
  assert.equal(bot.shadowEntries[0].side, 'UP');
  assert.equal(bot.shadowEntries[0].entryAt, now);
  assert.equal(bot.shadowEntries[0].shares, 100);
  assert.equal(bot.shadowEntries[0].signalSource, 'PUBLIC_AGGREGATED_TRADE_FLOW');
  assert.ok(bot.shadowEntries[0].fees > 0);
  assert.equal(record.flowDecision.action, 'PAPER_ENTRY_OPEN');

  bot.processShadowEntries(record, 'UP');
  assert.equal(bot.shadowEntries.length, 1);
  assert.equal(record.flowDecision.action, 'ONE_ENTRY_ALREADY_USED');
  assert.equal(FlowBot.STRATEGY.spotConfirmation, false);
  assert.equal(FlowBot.STRATEGY.ordersEnabled, undefined);
  bot.stop();
});

test('flow entry can occur before the legacy 45-second delay while old taker callers retain it', () => {
  const now = BASE + 20_000;
  const record = {
    market: { start: BASE, end: BASE + 300_000, tokens: { UP: 'u' }, feesEnabled: false },
    marketStatus: 'OPEN',
    quotes: {
      UP: { updatedAt: now, tokenId: 'u', asks: [{ price: 0.3, size: 100 }], bestBid: 0.29 },
    },
  };
  assert.equal(planTakerBuy(record, 'UP', now, 1000, 100), null);
  assert.ok(planTakerBuy(record, 'UP', now, 1000, 100, 0));
});

test('bot runs the two-bucket price-gated comparator beside the unchanged three-bucket entry', () => {
  const now = BASE + 30_000;
  const flowFeed = {
    snapshot: () => feed([
      bucket(BASE, 150_000, 50_000),
      bucket(BASE + 10_000, 120_000, 40_000),
    ], 3),
  };
  const bot = new FlowBot({ now: () => now });
  bot.setMarketDataHelpers({ exchangeFlowFeed: flowFeed });
  const record = {
    market: {
      id: 'btc-window-parallel',
      slug: 'btc-updown-5m-parallel',
      title: 'BTC Up or Down',
      start: BASE,
      end: BASE + 5 * 60_000,
      tokens: { UP: 'up-token', DOWN: 'down-token' },
      feesEnabled: false,
    },
    marketStatus: 'OPEN',
    quotes: {
      UP: {
        tokenId: 'up-token', marketId: 'btc-window-parallel', windowStart: BASE,
        updatedAt: now, bestBid: 0.45, bestAsk: 0.47, asks: [{ price: 0.47, size: 100 }],
      },
      DOWN: {
        tokenId: 'down-token', marketId: 'btc-window-parallel', windowStart: BASE,
        updatedAt: now, bestBid: 0.52, bestAsk: 0.53, asks: [{ price: 0.53, size: 100 }],
      },
    },
    sideStates: { UP: {}, DOWN: {} },
  };
  const cashBefore = bot.cash;
  bot.processShadowEntries(record, 'UP');
  const state = bot.snapshot();
  assert.equal(bot.shadowEntries.length, 0);
  assert.equal(bot.cash, cashBefore);
  assert.equal(record.flowDecision.action, 'WAIT');
  assert.equal(record.twoBucketComparisonDecision.action, 'PAPER_ENTRY_OPEN');
  assert.equal(state.flow.twoBucketComparator.ordersEnabled, false);
  assert.equal(state.flow.twoBucketComparator.metrics.entries, 1);
  assert.equal(state.flow.twoBucketComparator.trades[0].side, 'UP');
  const ledger = bot.exportLedger();
  assert.equal(ledger.snapshot.flowTwoBucketComparator.trades.length, 1);
  bot.stop();
});

test('legacy CoinGlass ledger migrates without archiving or resetting account history', async () => {
  let archived = 0;
  let saved = null;
  const store = {
    archive: async () => { archived += 1; return '/data/archive/should-not-exist.json'; },
    save: async (ledger) => { saved = structuredClone(ledger); },
  };
  const resetMarker = {
    requestId: 'pumpfun-btc5m-coinglass-flow-paper-reset-v1',
    archived: true,
    initialCapital: 1000,
    previousClosed: 4,
    previousOpen: 0,
  };
  const prior = {
    schemaVersion: 1,
    strategyId: 'pumpfun-btc5m-coinglass-flow-paper-v1',
    snapshot: {
      strategy: { id: 'pumpfun-btc5m-coinglass-flow-paper-v1' },
      account: { initialCapital: 1000, cash: 972.25, peakEquity: 1000, maxDrawdown: 0 },
      positions: [],
      orders: [],
      events: [],
      shadowEntries: [{
        id: 'old-resolved-1', thresholdPct: 58, status: 'RESOLVED_LOSS',
        marketId: 'old-market', windowStart: BASE, windowEnd: BASE + 300_000,
        side: 'DOWN', shares: 10, totalCost: 5, fees: 0.2, realizedPnl: -5.2,
      }],
      shadowTotals: {
        58: { entries: 1, resolved: 1, wins: 0, losses: 1, fees: 0.2, realizedPnl: -5.2 },
      },
      shadowSizing: { version: 2, currentShares: 100, startedAt: BASE, lastOutcome: 'LOSS' },
      shadowEquityCurve: [],
      fractalHistoryReset: resetMarker,
      historyResetRequestId: resetMarker.requestId,
      flowSamples: [{ id: 'legacy-flow-sample', outcome: 'WIN' }],
    },
  };
  const bot = new FlowBot({ ledgerStore: store, now: () => BASE + 60_000 });
  const result = await restoreOrResetLedger(bot, prior, FlowBot.STRATEGY.id);
  assert.equal(result, 'migrated');
  assert.equal(archived, 0);
  assert.equal(bot.initialCapital, 1000);
  assert.equal(bot.cash, 972.25);
  assert.equal(bot.shadowEntries.length, 1);
  assert.equal(bot.shadowEntries[0].id, 'old-resolved-1');
  assert.deepEqual(bot.fractalHistoryReset, resetMarker);
  assert.equal(bot.flowSamples[0].id, 'legacy-flow-sample');
  assert.equal(saved.strategyId, FlowBot.STRATEGY.id);
  assert.equal(saved.snapshot.account.cash, 972.25);
  assert.equal(saved.snapshot.fractalHistoryReset.requestId, resetMarker.requestId);
  bot.stop();
});

test('root page uses public flow as signal input; independent shadow routes remain', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const dashboard = fs.readFileSync(path.join(__dirname, '..', 'public', 'coinglass-flow-dashboard.html'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.match(server, /\/shadow/);
  assert.match(server, /\/api\/shadow\/state/);
  assert.match(dashboard, /SIGNAL INPUT/);
  assert.match(dashboard, /no BTC spot confirmation/i);
  assert.match(dashboard, /Paper trades/);
  assert.match(dashboard, /Starting demo capital/);
  assert.match(dashboard, /Paper equity curve/);
  assert.match(dashboard, /Floating positions/);
  assert.match(dashboard, /shadowEquityCurve/);
  assert.match(dashboard, /shadowSettledCurve/);
  assert.match(dashboard, /unrealizedPnl/);
  assert.match(dashboard, /name="viewport"/);
  assert.doesNotMatch(dashboard, /CoinGlass|COINGLASS|NOT A SIGNAL INPUT/);
  assert.doesNotMatch(index, /CoinGlassFuturesFeed|coinGlassFeed|coinglass-feed/i);
});

test('market context, confirming buckets, and paper trades appear above analytics panels', () => {
  const dashboard = fs.readFileSync(path.join(__dirname, '..', 'public', 'coinglass-flow-dashboard.html'), 'utf8');
  const market = dashboard.indexOf('>Market context</h2>');
  const buckets = dashboard.indexOf('>Three confirming 10-second buckets</h2>');
  const trades = dashboard.indexOf('>Paper trades</h2>');
  const parallel = dashboard.indexOf('>Parallel test · 2 buckets + ask below $0.48</h2>');
  const analytics = dashboard.indexOf('>Paper equity curve</h2>');
  assert.ok(market >= 0 && buckets >= 0 && trades >= 0 && parallel >= 0 && analytics >= 0);
  assert.ok(market < buckets && buckets < trades && trades < parallel && parallel < analytics);
});

test('dashboard shows floating P&L but never substitutes settled balance for unknown marked equity', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'coinglass-flow-dashboard.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
    .replace(/\s*refresh\(\);setInterval\(refresh,1500\);\s*$/, '');
  assert.ok(script);
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { textContent: '', className: '', innerHTML: '' });
      return elements.get(id);
    },
  };
  const render = new Function('document', 'fetch', 'setInterval', `${script}\nreturn render;`)(
    document,
    async () => { throw new Error('unexpected fetch during render test'); },
    () => {},
  );
  const feedSnapshot = { status: 'CONNECTED', connectedVenueCount: 3, selectedVenueCount: 3, venues: [] };
  const state = {
    now: BASE + 20_000,
    updatedAt: BASE + 20_000,
    shadowAccount: {
      initialCapital: 1000, cash: 1106.60, equity: null, settledBalance: 1208.50,
      realizedPnl: 208.50, unrealizedPnl: null, openPositions: 1,
    },
    shadowEquityCurve: [{ at: BASE, equity: 1000 }, { at: BASE + 10_000, equity: 1254.85 }],
    shadowSettledCurve: [{ at: BASE + 10_000, equity: 1208.50 }],
    flow: {
      feed: feedSnapshot,
      signal: { ready: false, reason: 'Waiting for flow.', freshVenueCount: 3 },
      metrics: { paperEntries: 10, openPositions: 1, resolvedTrades: 8, fees: 9 },
      completedBuckets: [],
      signalBuckets: [],
      paperTrades: [
        { id: 'open-live', status: 'OPEN', side: 'DOWN', filledShares: 100, entryPrice: 0.48, fees: 1.25, markBid: 0.12, markStatus: 'LIVE', unrealizedPnl: -37.25, marketTitle: 'Live DOWN market' },
        { id: 'pending', status: 'PENDING_RESOLUTION', side: 'DOWN', filledShares: 100, entryPrice: 0.51, fees: 1.25, markBid: 0.99, markStatus: 'LAST_MARK_PENDING_RESOLUTION', unrealizedPnl: null, marketTitle: 'Pending DOWN market' },
      ],
      currentMarket: null,
      spot: { candles: [] },
    },
  };
  render(state, feedSnapshot);
  assert.equal(document.getElementById('initialCapital').textContent, '$1,000.00');
  assert.equal(document.getElementById('accountEquity').textContent, '—');
  assert.equal(document.getElementById('realizedPnl').textContent, '+$208.50');
  assert.equal(document.getElementById('unrealizedPnl').textContent, '—');
  assert.match(document.getElementById('equityMeta').textContent, /awaiting official resolution; total equity unknown/);
  assert.match(document.getElementById('openPositions').innerHTML, /AWAITING RESOLUTION/);
  assert.match(document.getElementById('openPositions').innerHTML, /−\$37\.25/);
});

test('HTTP smoke test exposes health, new strategy, and unchanged shadow routes', async () => {
  const startServer = require('../server');
  const bot = new FlowBot({ now: () => BASE });
  const rebound = { snapshot: () => ({ strategy: 'independent-shadow', history: 'preserved' }) };
  const exchangeFlowFeed = {
    snapshot: () => ({
      status: 'PARTIAL',
      mode: 'LOCAL_CROSS_EXCHANGE_COMPARISON',
      signalInput: true,
      ordersEnabled: false,
      connectedVenueCount: 2,
      selectedVenueCount: 3,
      venues: [],
      signalBuckets: [],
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
    assert.equal(state.flow.mode, 'PAPER_TRADING');
    assert.equal(state.flow.ordersEnabled, false);
    assert.equal(exchange.mode, 'LOCAL_CROSS_EXCHANGE_COMPARISON');
    assert.equal(exchange.signalInput, true);
    assert.equal(exchange.ordersEnabled, false);
    assert.equal(exchange.connectedVenueCount, 2);
    assert.equal(state.flow.twoBucketComparator.id, TwoBucketFlowShadow.STRATEGY.id);
    assert.equal(state.flow.twoBucketComparator.ordersEnabled, false);
    assert.match(dashboard, /BTC Flow Impact/);
    assert.equal(shadow.strategy, 'independent-shadow');
    assert.match(shadowPage, /shadow/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    bot.stop();
  }
});
