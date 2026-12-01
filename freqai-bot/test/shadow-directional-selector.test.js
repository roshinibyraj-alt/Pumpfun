'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Engine = require('../shadow-ladder/engine');
const BinanceTickFeed = require('../binance-tick-feed');
const { extractFeatures, predictUp, chooseSide } = require('../directional-selector');

const model = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'models', 'directional-candidate.json'), 'utf8'));

function history(now, spot = 100100) {
  const points = [];
  for (let minute = 10; minute >= 0; minute -= 1) {
    points.push({ at: now - minute * 60000, price: 100000 + (10 - minute) * 10 });
  }
  points[points.length - 1].price = spot;
  return points;
}

function quote(side, market, now, bid = .47, ask = .48) {
  return {
    tokenId: market.tokens[side], marketId: market.id, windowStart: market.start,
    updatedAt: now, bestBid: bid, bestAsk: ask,
    bids: [{ price: bid, size: 500 }], asks: [{ price: ask, size: 500 }],
  };
}

function market(now, reference = 100000) {
  const start = now - 60000;
  return {
    id: 'btc5m-test', slug: 'btc-updown-5m-test', title: 'BTC Up or Down',
    start, end: start + 300000, tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: true, feeSchedule: { rate: .05, exponent: 1 },
    raw: { eventMetadata: reference ? { priceToBeat: reference } : {} },
  };
}

test('extracts the trained eight-feature schema and returns calibrated probability', () => {
  const now = 1800000660000, m = market(now);
  const features = extractFeatures({ now, end: m.end, beatPrice: 100000, binance: history(now), maxAgeMs: 61000 });
  assert.deepEqual(Object.keys(features), model.featureNames);
  assert.ok(features.gapBps > 0);
  const pUp = predictUp(model, features);
  assert.ok(pUp > 0 && pUp < 1);
});

test('selector waits unless fee-adjusted model edge clears three cents', () => {
  const buy = chooseSide({ probabilityUp: .8,
    asks: { UP: { bestAsk: .70, asks: [{ size: 20 }] }, DOWN: { bestAsk: .20, asks: [{ size: 20 }] } },
    feeRate: .05, feeExponent: 1, minEdge: .03 });
  assert.equal(buy.action, 'BUY');
  assert.equal(buy.side, 'UP');
  const wait = chooseSide({ probabilityUp: .8,
    asks: { UP: { bestAsk: .77, asks: [{ size: 20 }] }, DOWN: { bestAsk: .20, asks: [{ size: 20 }] } },
    feeRate: .05, feeExponent: 1, minEdge: .03 });
  assert.equal(wait.action, 'WAIT');
});

test('entry plan sweeps past the $0.48 trigger to fill the full 300 shares', () => {
  const plan = Engine.entryPlan({ asks: [
    { price: .48, size: 200 }, { price: .49, size: 100 },
  ] }, .525, 1000, { rate: .05, exponent: 1 },
  { .48: { available: 200 }, .49: { available: 100 } });
  assert.equal(plan.shares, 300);
  assert.deepEqual(plan.fills.map(fill => fill.price), [.48, .49]);
  assert.deepEqual(plan.fills.map(fill => fill.shares), [200, 100]);
  assert.ok(plan.entryPrice > .48, 'the VWAP can exceed the trigger');
  assert.ok(plan.conservativeEdge < .03, 'edge is checked at trigger, not separately on every ask level');
  assert.ok(plan.fees > 0);
  const partial = Engine.entryPlan({ asks: [
    { price: .48, size: 120 }, { price: .49, size: 100 },
  ] }, .90, 300, { rate: .05, exponent: 1 }, null);
  assert.equal(partial.shares, 220);
  assert.equal(partial.fills.length, 2);
});

test('missing reference price or stale spot history fails closed without paper orders', () => {
  let now = 1800000660000;
  const engine = new Engine({ now: () => now, model });
  const m = market(now, null), record = { market: m, marketStatus: 'OPEN', quotes: {} };
  record.quotes.UP = quote('UP', m, now);
  record.quotes.DOWN = quote('DOWN', m, now);
  const points = history(now);
  engine.observe(record, 'UP', points);
  engine.observe(record, 'DOWN', points);
  assert.equal(engine.snapshot().market.ai.status, 'WAITING_FOR_REFERENCE');
  assert.equal(engine.orders.length, 0);
  now += 5000;
  engine.observe(record, 'UP', points);
  assert.equal(engine.orders.length, 0);
});

test('calibrated signal waits 500ms and then records the 300-share book sweep', () => {
  let now = 1800000660000;
  const engine = new Engine({ now: () => now, model });
  const m = market(now, null), reference = { start: m.start, price: 100000 };
  const record = { market: m, marketStatus: 'OPEN', quotes: {} };
  record.quotes.UP = quote('UP', m, now);
  record.quotes.DOWN = quote('DOWN', m, now);
  const points = history(now);
  engine.observe(record, 'UP', points, reference);
  engine.observe(record, 'DOWN', points, reference);
  assert.equal(engine.orders.length, 0);
  assert.equal(engine.snapshot().market.decision.action, 'BUY_PENDING');

  now += 600;
  record.quotes.UP = quote('UP', m, now);
  engine.observe(record, 'UP', points, reference);
  assert.equal(engine.orders.length, 1);
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'UP');
  assert.equal(engine.positions[0].shares, 300);
  assert.equal(engine.orders[0].requestedShares, 300);
  assert.equal(engine.orders[0].canceledShares, 0);
  assert.equal(engine.orders[0].triggerPrice, .48);
  assert.equal(engine.orders[0].limitPrice, null);
  assert.ok(engine.positions[0].fills.every(fill => fill.price <= .48));
  assert.equal(engine.positions[0].status, 'OPEN');
  assert.ok(engine.cash < 3000 && engine.cash > 2800);
  const restored = new Engine({ now: () => now, model });
  restored.restore(engine.export());
  assert.equal(restored.positions.length, 1);
  assert.equal(restored.cash, engine.cash);

  // The entry slot remains used if the position closes before the window ends.
  engine.positions[0].status = 'RESOLVED_WIN';
  now += 600;
  record.quotes.UP = quote('UP', m, now);
  engine.observe(record, 'UP', history(now), reference);
  assert.equal(engine.orders.length, 1);
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.snapshot().market.decision.action, 'WAIT');
  assert.match(engine.snapshot().market.decision.reason, /One-entry window limit reached/);
});

test('entry waits above $0.48, then sweeps successive ask levels to complete 300 shares', () => {
  let now = 1800000660000;
  const engine = new Engine({ now: () => now, model });
  engine.assess = () => ({ status: 'READY', probabilityUp: .9, probabilityDown: .1,
    choice: { action: 'BUY', side: 'UP', probability: .9, edge: .38 } });
  const m = market(now), record = { market: m, marketStatus: 'OPEN', quotes: {} };
  record.quotes.UP = quote('UP', m, now, .48, .49);
  engine.observe(record, 'UP', history(now), { start: m.start, price: 100000 });
  assert.equal(engine.orders.length, 0);
  assert.equal(engine.windows[String(m.start)].pending, null);
  assert.match(engine.snapshot().market.decision.reason, /above the \$0\.48 trigger/);

  now += 100;
  record.quotes.UP = {
    ...quote('UP', m, now, .47, .48),
    asks: [{ price: .48, size: 200 }, { price: .49, size: 100 }],
  };
  engine.observe(record, 'UP', history(now), { start: m.start, price: 100000 });
  assert.equal(engine.orders.length, 0);
  assert.equal(engine.snapshot().market.decision.action, 'BUY_PENDING');
  now += 500;
  record.quotes.UP = {
    ...quote('UP', m, now, .47, .48),
    asks: [{ price: .48, size: 200 }, { price: .49, size: 100 }],
  };
  engine.observe(record, 'UP', history(now), { start: m.start, price: 100000 });
  assert.equal(engine.orders.length, 1);
  assert.equal(engine.orders[0].requestedShares, 300);
  assert.equal(engine.orders[0].filledShares, 300);
  assert.equal(engine.orders[0].canceledShares, 0);
  assert.equal(engine.orders[0].status, 'FILLED');
  assert.deepEqual(engine.orders[0].fills.map(fill => [fill.price, fill.shares]), [[.48, 200], [.49, 100]]);
  assert.ok(engine.orders[0].averagePrice > .48);
  assert.equal(engine.orders[0].triggerPrice, .48);
  assert.equal(engine.orders[0].limitPrice, null);
  assert.deepEqual(engine.positions[0].fills.map(fill => [fill.price, fill.shares]), [[.48, 200], [.49, 100]]);
});

test('model changes cannot close a held position between its TP/SL thresholds', () => {
  let now = 1800000660000;
  const engine = new Engine({ now: () => now, model });
  const m = market(now), w = {
    id: String(m.start), marketId: m.id, slug: m.slug, title: m.title,
    start: m.start, end: m.end, tokens: m.tokens, quotes: {}, depths: {},
    bidDepths: {}, entries: 1, lastExitAt: 0, pending: null, decision: null, ai: null,
    fees: { rate: .05, exponent: 1 },
  };
  engine.windows[String(m.start)] = w;
  w.quotes.UP = quote('UP', m, now, .40, .41);
  w.bidDepths.UP = { .4: { observed: 100, available: 100 } };
  const position = {
    id: 'test-position', marketId: m.id, side: 'UP', windowStart: m.start, windowEnd: m.end,
    shares: 50, initialShares: 50, remainingShares: 50,
    cost: 25, totalCost: 25, entryFees: .625, exitFees: 0,
    proceeds: 0, exitProceeds: 0, fees: .625, sales: [], fills: [],
    feeRate: .05, feeExponent: 1, entryProbability: .7, status: 'OPEN',
    exitIntent: null, exitDepth: {}, markBid: .4, unrealizedPnl: null,
  };
  engine.positions.push(position);
  engine.cash = 3000 - 25 - .625;
  const cashBefore = engine.cash;
  engine.managePosition(position, w, { status: 'READY', probabilityUp: .7, probabilityDown: .3 }, now);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 50);

  now += 600;
  w.quotes.UP = quote('UP', m, now, .80, .81);
  engine.managePosition(position, w, { status: 'READY', probabilityUp: .6, probabilityDown: .4 }, now);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 50);
  assert.deepEqual(position.sales, []);
  assert.equal(position.exitIntent, null);
  assert.equal(engine.cash, cashBefore);
  assert.match(w.decision.reason, /TP at bid \$0.99, SL at bid \$0.01/);
});

test('each window blocks entries until 30 seconds, then requires another 500ms and a fresh book', () => {
  let now = 1800000660000;
  const engine = new Engine({ now: () => now, model });
  engine.assess = () => ({ status: 'READY', probabilityUp: .9, probabilityDown: .1,
    choice: { action: 'BUY', side: 'UP', probability: .9, edge: .38 } });
  const firstStart = now;
  for (const start of [firstStart, firstStart + 300000]) {
    const m = { ...market(start + 60000), id: `test-${start}` };
    const record = { market: m, marketStatus: 'OPEN', quotes: {} };
    const before = engine.orders.length;
    const observe = at => {
      now = at;
      record.quotes.UP = quote('UP', m, now);
      record.quotes.DOWN = quote('DOWN', m, now);
      engine.observe(record, 'UP', history(now));
      engine.observe(record, 'DOWN', history(now));
    };
    for (const offset of [0, 1000, 29499, 29999]) {
      observe(start + offset);
      assert.equal(engine.orders.length, before);
      assert.equal(engine.windows[String(start)].pending, null);
      assert.match(engine.snapshot().market.decision.reason, /Opening wait/);
    }
    observe(start + 30000);
    assert.equal(engine.orders.length, before);
    assert.equal(engine.snapshot().market.decision.action, 'BUY_PENDING');
    observe(start + 30499);
    assert.equal(engine.orders.length, before);
    observe(start + 30500);
    assert.equal(engine.orders.length, before + 1);
    assert.ok(engine.orders.find(order => order.windowStart === start).placedAt >= start + 30500);
    assert.equal(engine.positions.find(position => position.windowStart === start).status, 'OPEN');
  }
});

test('strategy allows one entry, modeled TP/SL, and official resolution fallback', () => {
  const strategy = Engine.STRATEGY;
  assert.equal(strategy.mode, 'PAPER');
  assert.equal(strategy.maxEntriesPerWindow, 1);
  assert.equal(strategy.entryDelaySeconds, 30);
  assert.equal(strategy.cooldownSeconds, undefined);
  assert.equal(strategy.targetShares, 300);
   assert.equal(strategy.entryTriggerPrice, .48);
  assert.equal(strategy.takeProfitBid, .99);
  assert.equal(strategy.takeProfitPayout, 1);
  assert.equal(strategy.stopLossBid, .01);
  assert.equal(strategy.stopLossPayout, 0);
  assert.match(strategy.exit, /official market resolution/i);
});

test('Binance one-minute history seeds model inputs and live trades refresh the current point', async () => {
  const now = 1800000660000;
  const rows = Array.from({ length: 15 }, (_, index) => {
    const at = now - (15 - index) * 60000;
    return [at - 59999, '100000', '100100', '99900', String(100000 + index), '1', at];
  });
  const feed = new BinanceTickFeed({
    now: () => now,
    fetchImpl: async () => ({ ok: true, json: async () => rows }),
    WebSocketImpl: null,
  });
  await feed.refreshDirectionalHistory();
  assert.equal(feed.directionalHistoryStatus, 'READY');
  assert.equal(feed.directionalHistory.length, 15);
  feed.handleMessage(JSON.stringify({ p: '100250', T: now, q: '0.1', m: false }));
  assert.equal(feed.price, 100250);
  assert.equal(feed.directionalHistory.at(-1).price, 100250);
});

test('official Polymarket opening reference is fetched once per window and validated', async () => {
  const now = 1800000660000, m = market(now);
  m.raw.description = 'This market resolves on Chainlink 60-second time-weighted average (TWAP).';
  m.raw.resolutionSource = 'https://data.chain.link/streams/btc-usd-twap-60s-streams';
  const requests = [];
  const feed = new BinanceTickFeed({
    now: () => now,
    fetchImpl: async url => {
      requests.push(url);
      return { ok: true, json: async () => ({ openPrice: 100000, timestamp: now }) };
    },
    WebSocketImpl: null,
  });
  await feed.refreshDirectionalReference(m);
  await feed.refreshDirectionalReference(m);
  assert.equal(requests.length, 1);
  assert.equal(feed.directionalReference.start, m.start);
  assert.equal(feed.directionalReference.price, 100000);
  assert.equal(feed.directionalReferenceError, null);
});
