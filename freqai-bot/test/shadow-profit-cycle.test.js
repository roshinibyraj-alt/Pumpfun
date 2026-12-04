'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Engine = require('../shadow-ladder/engine');
const Runtime = require('../shadow-ladder/runtime');
const Store = require('../paper-ledger-store');
const START = 1800000000000;
function market(start = START) {
  return { id: `btc-${start}`, start, end: start + 300000,
    tokens: { UP: `up-${start}`, DOWN: `down-${start}` }, feesEnabled: true };
}
function quote(m, at, bid = .49, side = 'UP', ask = Math.min(.9999, bid + .01)) {
  return { tokenId: m.tokens[side], marketId: m.id, windowStart: m.start,
    updatedAt: at, bestBid: bid, bestAsk: ask,
    bids: [{ price: bid, size: 500 }], asks: [{ price: ask, size: 500 }] };
}
function held(side = 'UP') {
  let now = START + 60000;
  const engine = new Engine({ now: () => now });
  const m = market();
  const w = { marketId: m.id, start: m.start, end: m.end, tokens: m.tokens,
    quotes: {}, depths: {}, bidDepths: {}, entries: 1,
    entriesBySide: { UP: side === 'UP' ? 1 : 0, DOWN: side === 'DOWN' ? 1 : 0 },
    pendingBySide: { UP: null, DOWN: null }, decisions: {}, signals: {} };
  const position = { id: 'position-1', marketId: m.id, side, tokenId: m.tokens[side],
    windowStart: m.start, windowEnd: m.end, openedAt: START + 30500, entryAt: START + 30500,
    initialShares: 50, shares: 50, remainingShares: 50,
    cost: 25, totalCost: 25, entryFees: .625, exitFees: 0, fees: .625,
    feeRate: .05, feeExponent: 1, proceeds: 0, exitProceeds: 0,
    sales: [], fills: [], status: 'OPEN', exitIntent: null };
  engine.windows[String(m.start)] = w;
  engine.positions.push(position);
  engine.current = { id: m.id, windowStart: m.start, windowEnd: m.end };
  engine.cash -= 25.625;
  const update = (at, bid, changes = {}) => {
    now = at; w.quotes[side] = { ...quote(m, at, bid, side), ...changes };
    engine.managePosition(position, w, now);
  };
  return { engine, m, w, position, update, setNow(at) { now = at; }, getNow: () => now };
}

test('strategy starts at 300 base shares and exposes the next alternating bet', () => {
  const engine = new Engine({ now: () => START });
  assert.equal(Engine.STRATEGY.targetShares, 300);
  assert.equal(Engine.STRATEGY.doubleMultiplier, 2);
  assert.equal(Engine.STRATEGY.entryTriggerPrice, .45);
  assert.equal('profitCycle' in Engine.STRATEGY, false);
  assert.equal(engine.snapshot().strategy.baseShares, 300);
  assert.equal(engine.snapshot().strategy.nextBetShares, 300);
  assert.equal(engine.export().betCycle.nextMultiplier, 1);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side} TP at .99 credits $1 per share after 500ms; entry fees remain deducted`, () => {
    const h = held(side), t = h.getNow();
    h.update(t, .989); assert.equal(h.position.exitIntent, null);
    h.update(t + 1, .99); assert.equal(h.position.exitIntent.kind, 'TP');
    h.update(t + 500, .99); assert.equal(h.position.status, 'OPEN');
    h.update(t + 501, .99);
    assert.equal(h.position.status, 'CLOSED_TP');
    assert.equal(h.position.exitPrice, 1);
    assert.equal(h.position.exitProceeds, 50);
    assert.equal(h.position.realizedPnl, 24.375);
    assert.equal(h.engine.cash, 3024.375);
    assert.equal(h.position.exitFees, 0);
    assert.equal(h.position.fees, .625);
    assert.equal(h.position.remainingShares, 0);
    assert.equal(h.engine.orders[0].modeled, true);
    assert.equal(h.engine.orders[0].status, 'MODELED_CLOSE');
    assert.equal(h.position.exitAccounting, 'MODELED_BINARY_THRESHOLD_PAYOUT');
    h.engine.settle(h.m.id, side === 'UP' ? 'DOWN' : 'UP');
    assert.equal(h.engine.cash, 3024.375, 'official resolution cannot pay the same position again');
  });
  test(`${side} SL at .01 counts as $0, not one cent; no extra exit fee`, () => {
    const h = held(side), t = h.getNow();
    h.update(t, .0101); assert.equal(h.position.exitIntent, null);
    h.update(t + 1, .01);
    h.update(t + 501, .01);
    assert.equal(h.position.status, 'CLOSED_SL');
    assert.equal(h.position.exitPrice, 0);
    assert.equal(h.position.exitProceeds, 0);
    assert.equal(h.position.realizedPnl, -25.625);
    assert.equal(h.engine.cash, 2974.375);
    assert.equal(h.position.exitFees, 0);
  });
}

test('TP/SL execution needs a held-side book timestamp after the full latency interval', () => {
  const h = held(), t = h.getNow();
  h.update(t, .99);
  h.update(t + 100, .99);
  h.setNow(t + 600);
  h.engine.managePosition(h.position, h.w, t + 600);
  assert.equal(h.position.status, 'OPEN', 'an opposite-side tick cannot execute a 100ms-old confirmation');
  h.update(t + 600, .99);
  assert.equal(h.position.status, 'CLOSED_TP');
});

test('a threshold that disappears during latency is canceled, not paid at an imaginary price', () => {
  const h = held(), t = h.getNow();
  h.update(t, .99); h.update(t + 500, .98);
  assert.equal(h.position.status, 'OPEN');
  assert.equal(h.position.exitIntent, null);
  h.update(t + 600, .01); h.update(t + 1100, .02);
  assert.equal(h.position.status, 'OPEN');
  assert.equal(h.position.exitIntent, null);
  assert.equal(h.engine.orders.length, 0);
});

test('stale, future, crossed, wrong-token and wrong-window books never trigger TP/SL', () => {
  for (const changes of [
    { updatedAt: START }, { updatedAt: START + 90000 },
    { bestAsk: .98 }, { tokenId: 'wrong' }, { windowStart: START - 300000 },
    { marketId: 'other' }, { bestBid: null }, { bestBid: -1 }, { bestBid: NaN },
  ]) {
    const h = held();
    h.update(h.getNow(), .99, changes);
    assert.equal(h.position.exitIntent, null);
    assert.equal(h.position.status, 'OPEN');
    assert.equal(h.engine.orders.length, 0);
  }
});

test('a valid .99 bid can trigger TP even if the winning side has no asks or a $1 ask', () => {
  for (const bestAsk of [null, undefined, 1]) {
    const h = held(), t = h.getNow();
    for (const at of [t, t + 500]) {
      h.setNow(at);
      const record = { market: h.m, marketStatus: 'OPEN',
        quotes: { UP: { ...quote(h.m, at, .99), bestAsk, asks: [] } } };
      h.engine.observe(record, 'UP');
    }
    assert.equal(h.position.status, 'CLOSED_TP');
    assert.equal(h.engine.cash, 3024.375);
  }
});

test('one chart-selected entry per window; unselected side cannot enter independently', () => {
  for (const trigger of [.99, .01]) {
    const h = held(), t = h.getNow();
    h.update(t, trigger); h.update(t + 500, trigger);
    let now = t + 1000;
    const restored = new Engine({ now: () => now });
    restored.restore(h.engine.export());
    const readySignal = { status: 'READY', side: 'UP', asOf: now,
      setup: 'SELL_OFF_EXHAUSTION', reason: 'UP chart exhaustion setup confirmed.' };
    restored.observe({ market: h.m, marketStatus: 'OPEN',
      quotes: { UP: quote(h.m, now, .43, 'UP', .44) } }, 'UP', readySignal);
    restored.observe({ market: h.m, marketStatus: 'OPEN',
      quotes: { DOWN: quote(h.m, now, .43, 'DOWN', .44) } }, 'DOWN', readySignal);
    now += 500;
    const laterSignal = { ...readySignal, asOf: now };
    restored.observe({ market: h.m, marketStatus: 'OPEN',
      quotes: { DOWN: quote(h.m, now, .43, 'DOWN', .44) } }, 'DOWN', laterSignal);
    assert.equal(restored.positions.length, 1, 'the closed UP position remains; no second side can enter this window');
    assert.equal(restored.orders.filter(o => o.type === 'TAKER_ENTRY').length, 0);
    assert.match(restored.windows[String(START)].decisions.DOWN.reason, /UP chart exhaustion setup confirmed/i);
    assert.equal(restored.windows[String(START)].entriesBySide.DOWN, 0);
  }
});

test('window expiry cancels an unconfirmed TP and sends only the remaining position to official resolution', () => {
  const h = held();
  h.update(h.m.end - 200, .99);
  h.setNow(h.m.end); h.engine.expire();
  assert.equal(h.position.status, 'PENDING_RESOLUTION');
  assert.equal(h.position.exitIntent, null);
  h.update(h.m.end + 500, .99);
  assert.equal(h.position.status, 'PENDING_RESOLUTION');
  h.engine.settle(h.m.id, 'UP');
  assert.equal(h.position.status, 'RESOLVED_WIN');
  assert.equal(h.position.exitProceeds, 50);
  h.engine.settle(h.m.id, 'UP');
  assert.equal(h.engine.cash, 3024.375);
});

test('no TP/SL hit falls back to an official loss, without inventing an early close', () => {
  const h = held();
  h.update(h.getNow(), .5);
  h.setNow(h.m.end); h.engine.expire(); h.engine.settle(h.m.id, 'DOWN');
  assert.equal(h.position.status, 'RESOLVED_LOSS');
  assert.equal(h.position.realizedPnl, -25.625);
  assert.equal(h.engine.orders.length, 0);
});

test('book sweep never takes an ask above the $0.45 maximum and can partially fill', () => {
  const plan = Engine.entryPlan({ asks: [
    { price: .44, size: 100 }, { price: .45, size: 100 }, { price: .46, size: 500 },
  ] }, 3000, { rate: 0, exponent: 1 }, null, Engine.STRATEGY.targetShares);
  assert.equal(Engine.STRATEGY.maxEntryPrice, .45);
  assert.equal(plan.shares, 200);
  assert.equal(plan.targetShares, 300);
  assert.equal(plan.entryPrice, .445);
  assert.ok(plan.fills.every(fill => fill.price <= .45));
  assert.equal(Engine.entryPlan({ asks: [{ price: .46, size: 500 }] },
    3000, { rate: 0, exponent: 1 }, null, 300), null);
});

test('a pending TP survives restart, still needs confirmation, and closes only once', () => {
  const h = held(), t = h.getNow();
  h.update(t, .99);
  let now = t + 499;
  const restored = new Engine({ now: () => now });
  restored.restore(h.engine.export());
  const p = restored.positions[0], w = restored.windows[String(START)];
  w.quotes.UP = quote(h.m, now, .99);
  restored.managePosition(p, w, now);
  assert.equal(p.status, 'OPEN');
  now = t + 500; w.quotes.UP = quote(h.m, now, .99);
  restored.managePosition(p, w, now);
  assert.equal(p.status, 'CLOSED_TP');
  const next = new Engine({ now: () => now });
  next.restore(restored.export());
  assert.equal(next.cash, 3024.375);
  assert.equal(next.orders.length, 1);
});

test('the global base/double position cycle survives a ledger restart', () => {
  const engine = new Engine({ now: () => START });
  engine.betCycle = { tradeSequence: 4, nextMultiplier: 2,
    lastMultiplier: 1, lastShares: 300, lastSide: 'UP', lastAt: START };
  const saved = engine.export();
  assert.equal(saved.version, 9);
  assert.equal(saved.strategyId, Engine.STRATEGY.id);
  assert.equal(saved.betCycle.tradeSequence, 4);
  assert.equal(saved.betCycle.nextMultiplier, 2);
  const restored = new Engine({ now: () => START + 1 });
  restored.restore(saved);
  assert.equal(restored.snapshot().strategy.nextBetShares, 600);
  assert.equal(restored.snapshot().strategy.entryTriggerPrice, .45);
  assert.equal(restored.snapshot().betCycle.tradeSequence, 4);
  assert.equal(restored.snapshot().betCycle.nextMultiplier, 2);
});

test('requested reset archives the complete prior ledger once; its reset metadata survives restart', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-fixed-reset-'));
  const store = new Store(path.join(directory, 'ledger.json'));
  const prior = { version: 3, strategyId: 'prior-channel-strategy', cash: 2800,
    positions: [{ id: 'old-active', status: 'OPEN', windowStart: START }], orders: [] };
  await store.save(prior);
  let now = START + 60000;
  const main = { untouched: { cash: 1000 }, applyBook() {},
    marketData: { getMarket: async () => null, resolvedWinner: () => null } };
  try {
    for (let i = 0; i < 2; i++) {
      const runtime = new Runtime(main, { directory, now: () => now });
      await runtime.start();
      assert.equal(runtime.failedStartup, undefined);
      assert.equal(runtime.engine.cash, 3000);
      assert.equal(runtime.engine.positions.length, 0);
      assert.equal(runtime.engine.snapshot().strategy.targetShares, 300);
      assert.equal(runtime.engine.snapshot().strategy.entryTriggerPrice, .45);
      assert.equal(runtime.engine.snapshot().strategy.nextBetShares, 300);
      assert.equal(runtime.engine.snapshot().betCycle.nextMultiplier, 1);
      assert.equal(runtime.engine.historyReset.archived, true);
      assert.equal(runtime.engine.historyReset.previousPositions, 1);
      assert.ok(runtime.engine.historyReset.archiveBytes > 0);
      assert.equal(runtime.engine.entryBlockedThroughWindowStart, START);
      // Reset must not create a second entry in the same window.
      const m = market(), record = { market: m, marketStatus: 'OPEN',
        quotes: { UP: quote(m, now) } };
      runtime.engine.observe(record, 'UP');
      assert.equal(runtime.engine.orders.length, 0);
      assert.match(runtime.engine.windows[String(START)].decisions.UP.reason, /archived by the requested reset/);
      await runtime.stop();
    }
    const archives = fs.readdirSync(directory).filter(n => n.includes('.archive-'));
    assert.equal(archives.length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, archives[0]), 'utf8')), prior);
    assert.deepEqual(main.untouched, { cash: 1000 });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('failed archive blocks reset and never overwrites the prior ledger', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-archive-fail-'));
  const store = new Store(path.join(directory, 'ledger.json'));
  const prior = { strategyId: 'prior', positions: [{ id: 'do-not-lose' }], cash: 2900 };
  await store.save(prior);
  const main = { applyBook() {} };
  const runtime = new Runtime(main, { directory });
  runtime.store.archive = async () => { throw new Error('simulated archive failure'); };
  try {
    await runtime.start();
    assert.equal(runtime.failedStartup, true);
    assert.equal(runtime.stopped, true);
    assert.match(runtime.persistence.lastError, /archive failure/);
    await runtime.stop();
    assert.deepEqual(store.load(), prior);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
