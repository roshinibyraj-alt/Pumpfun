'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Cycle = require('../shadow-ladder/profit-cycle');
const Engine = require('../shadow-ladder/engine');
const Runtime = require('../shadow-ladder/runtime');
const Store = require('../paper-ledger-store');
const START = 1800000000000;
const READY = { status: 'READY', probabilityUp: .9, probabilityDown: .1,
  choice: { action: 'BUY', side: 'UP', probability: .9, edge: .38 } };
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
    quotes: {}, depths: {}, bidDepths: {}, entries: 1, pending: null };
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
    engine.managePosition(position, w, { status: 'MODEL_MISSING' }, now);
  };
  return { engine, m, w, position, update, setNow(at) { now = at; }, getNow: () => now };
}

test('repeats 50 → 150 at $100 below peak → 50 at prior peak plus $200', () => {
  const state = Cycle.initialize(3000, START);
  for (const [balance, target, cycle, peak, bottom] of [
    [3100, 50, 1, 3100, null], [3000.01, 50, 1, 3100, null],
    [3000, 150, 1, 3100, 3000], [2950, 150, 1, 3100, 2950],
    [3299.99, 150, 1, 3100, 2950], [3300, 50, 2, 3300, null],
    [3200, 150, 2, 3300, 3200], [3000, 150, 2, 3300, 3000],
    [3499.99, 150, 2, 3300, 3000], [3500, 50, 3, 3500, null],
  ]) {
    Cycle.advance(state, balance, START + 1);
    assert.equal(state.targetShares, target);
    assert.equal(state.cycleNumber, cycle);
    assert.equal(state.peakBalance, peak);
    assert.equal(state.bottomBalance, bottom);
    Cycle.validate(state);
  }
  assert.deepEqual(state.completedCycles.map(c => c.targetBalance), [3300, 3500]);
  assert.deepEqual(state.completedCycles.map(c => c.recoveryProfit), [350, 500]);
  assert.deepEqual(state.completedCycles.map(c => c.profitAbovePriorPeak), [200, 200]);
  assert.deepEqual(state.completedCycles.map(c => c.netPnl), [300, 200]);
});

test('new highs trail the loss trigger and recovery returns only at prior peak plus $200', () => {
  const state = Cycle.initialize(3000, START);
  Cycle.advance(state, 3400, START + 1);
  Cycle.advance(state, 3300, START + 2);
  assert.equal(state.targetShares, 150);
  Cycle.advance(state, 3250, START + 3);
  Cycle.advance(state, 3350, START + 4);
  assert.equal(state.bottomBalance, 3250, 'a partial recovery never raises the bottom');
  Cycle.advance(state, 3200, START + 5);
  Cycle.advance(state, 3399.99, START + 6);
  assert.equal(state.targetShares, 150);
  Cycle.advance(state, 3599.99, START + 7);
  assert.equal(state.targetShares, 150);
  Cycle.advance(state, 3600, START + 8);
  assert.equal(state.targetShares, 50);
  assert.equal(state.peakBalance, 3600, 'keep actual return balance as the new peak');
  assert.equal(state.completedCycles[0].recoveryProfit, 400);
  assert.equal(state.completedCycles[0].profitAbovePriorPeak, 200);
});

test('base-only gains only raise the peak; repeated updates cannot trigger duplicate switches', () => {
  const state = Cycle.initialize(3000, START);
  Cycle.advance(state, 4000, START + 1);
  assert.equal(state.targetShares, 50);
  assert.equal(state.cycleNumber, 1);
  assert.equal(state.peakBalance, 4000);
  for (let i = 0; i < 10; i++) Cycle.advance(state, 3900, START + 2 + i);
  assert.equal(state.switches.length, 2);
  Cycle.advance(state, 4200, START + 20);
  assert.equal(state.cycleNumber, 2);
  for (let i = 0; i < 10; i++) Cycle.advance(state, 4200, START + 21 + i);
  assert.equal(state.completedCycles.length, 1);
  assert.equal(state.switches.length, 3);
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
  h.engine.managePosition(h.position, h.w, { status: 'MODEL_MISSING' }, t + 600);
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

test('only one entry per window, including after TP, after SL, and across restart', () => {
  for (const trigger of [.99, .01]) {
    const h = held(), t = h.getNow();
    h.update(t, trigger); h.update(t + 500, trigger);
    h.w.entries = 1;
    const restored = new Engine({ now: () => t + 1000 });
    restored.restore(h.engine.export());
    restored.assess = () => READY;
    for (const side of ['UP', 'DOWN']) {
      const record = { market: h.m, marketStatus: 'OPEN',
        quotes: { [side]: quote(h.m, t + 1000, .49, side) } };
      restored.observe(record, side);
    }
    assert.equal(restored.positions.length, 1);
    assert.equal(restored.orders.filter(o => o.type === 'TAKER_ENTRY').length, 0);
    assert.match(restored.windows[String(START)].decision.reason, /One-entry window limit/);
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

test('sizing counts realized net results only, not open marks, and survives recovery-mode restart', () => {
  const h = held();
  h.position.unrealizedPnl = -500;
  h.engine.tick();
  assert.equal(h.engine.sizing.targetShares, 50);
  // Four actual SL outcomes, including entry fees, produce -$102.50.
  const p = h.position;
  h.engine.positions = Array.from({ length: 4 }, (_, i) => ({
    ...structuredClone(p), id: `loss-${i}`, marketId: `loss-market-${i}`,
    status: 'CLOSED_SL', remainingShares: 0, realizedPnl: -25.625,
    exitPrice: 0, closedAt: h.getNow(), exitAt: h.getNow(),
  }));
  h.engine.cash = 3000 - 4 * 25.625;
  h.engine.updateSizing();
  assert.equal(h.engine.sizing.targetShares, 150);
  assert.equal(h.engine.sizing.anchorBalance, 3000);
  const restored = new Engine({ now: h.getNow });
  restored.restore(h.engine.export());
  assert.equal(restored.sizing.targetShares, 150);
  assert.equal(restored.sizing.anchorBalance, 3000);
  assert.equal(restored.cash, 2897.5);
  assert.equal(restored.snapshot().sizing.cyclePnl, -102.5);
  assert.equal(restored.snapshot().strategy.entryCapitalPercent, 6);
  assert.ok(restored.riskBudget() <= restored.cash * .05 + 1e-8);
});

test('prior peak plus $200 target uses realized net balance after fees', () => {
  const engine = new Engine({ now: () => START });
  engine.positions = [{ status: 'CLOSED_SL', realizedPnl: -100, fees: 2 }];
  engine.updateSizing();
  assert.equal(engine.sizing.targetShares, 150);
  assert.equal(engine.sizing.bottomBalance, 2900);
  engine.positions.push({ status: 'CLOSED_TP', realizedPnl: 199, fees: 2 });
  engine.updateSizing();
  assert.equal(engine.sizing.cycleNumber, 1);
  assert.equal(engine.sizing.targetShares, 150);
  assert.equal(engine.snapshot().sizing.profitTargetBalance, 3200);
  engine.positions.push({ status: 'RESOLVED_WIN', realizedPnl: 101, fees: 0 });
  engine.updateSizing();
  assert.equal(engine.sizing.cycleNumber, 2);
  assert.equal(engine.sizing.anchorBalance, 3200);
});

test('execution targets 50 or 150 and obeys the 500ms entry delay, fees, depth and exposure caps', () => {
  for (const target of [50, 150]) {
    let now = START + 30000;
    const engine = new Engine({ now: () => now });
    engine.assess = () => READY; engine.sizing.targetShares = target;
    const m = market(), record = { market: m, marketStatus: 'OPEN', quotes: {} };
    const observe = at => { now = at; record.quotes.UP = quote(m, at); engine.observe(record, 'UP'); };
    observe(START + 30000); observe(START + 30499);
    assert.equal(engine.orders.length, 0);
    observe(START + 30500);
    assert.equal(engine.orders[0].requestedShares, target);
    assert.equal(engine.orders[0].filledShares, target);
    assert.ok(engine.positions[0].entryFees > 0);
    observe(START + 31000);
    assert.equal(engine.orders.length, 1);
  }
  const engine = new Engine();
  engine.sizing.targetShares = 150;
  assert.equal(engine.riskBudget(), 150);
  engine.cash = 4;
  assert.equal(engine.riskBudget(), 4);
  assert.equal(Engine.entryPlan({ asks: [{ price: .5, size: 4 }] }, .9, 150,
    { rate: .05, exponent: 1 }, null, 150), null);
});

test('a pending TP survives restart, still needs confirmation, and closes only once', () => {
  const h = held(), t = h.getNow();
  h.update(t, .99);
  let now = t + 499;
  const restored = new Engine({ now: () => now });
  restored.restore(h.engine.export());
  const p = restored.positions[0], w = restored.windows[String(START)];
  w.quotes.UP = quote(h.m, now, .99);
  restored.managePosition(p, w, { status: 'MODEL_MISSING' }, now);
  assert.equal(p.status, 'OPEN');
  now = t + 500; w.quotes.UP = quote(h.m, now, .99);
  restored.managePosition(p, w, { status: 'MODEL_MISSING' }, now);
  assert.equal(p.status, 'CLOSED_TP');
  const next = new Engine({ now: () => now });
  next.restore(restored.export());
  assert.equal(next.cash, 3024.375);
  assert.equal(next.orders.length, 1);
});

test('corrupt or missing cycle state fails closed rather than silently restarting at 50', () => {
  for (const change of [s => { delete s.sizing; }, s => { s.sizing.targetShares = 500; },
    s => { s.sizing.anchorBalance = NaN; }, s => { s.sizing.peakBalance = NaN; },
    s => { s.sizing.targetShares = 150; }]) {
    const saved = new Engine().export(); change(saved);
    assert.throws(() => new Engine().restore(saved), /Invalid profit-cycle/);
  }
});

function legacySizing(now = START) {
  return { version: 1, targetShares: 50, cycleNumber: 1, anchorBalance: 3000,
    cycleStartedAt: now, initializedAt: now, lastReason: 'START_BASE_50',
    completedCycles: [], switches: [{ at: now, balance: 3000,
      fromShares: null, toShares: 50, reason: 'START_BASE_50' }] };
}

test('migration replays full closed results in settlement order, ignoring open P&L and sampled chart highs', () => {
  const closed = [
    { status: 'CLOSED_SL', realizedPnl: -150, closedAt: START + 3, settlementSequence: 3 },
    { status: 'RESOLVED_WIN', realizedPnl: 100, closedAt: START + 1, settlementSequence: 1 },
    { status: 'CLOSED_SL', realizedPnl: -100, closedAt: START + 2, settlementSequence: 2 },
    { status: 'OPEN', unrealizedPnl: 10000 },
  ];
  const migrated = Cycle.restore(legacySizing(), closed, 3000, START + 4);
  assert.equal(migrated.targetShares, 150);
  assert.equal(migrated.peakBalance, 3100);
  assert.equal(migrated.bottomBalance, 2850);
  assert.equal(migrated.lastBalance, 2850);
  assert.equal(migrated.migration.closedTradesReplayed, 3);
  assert.equal(migrated.migration.previousSizing.version, 1);
  Cycle.advance(migrated, 3300, START + 5);
  assert.equal(migrated.targetShares, 50);
  assert.equal(migrated.peakBalance, 3300);
  assert.equal(migrated.completedCycles[0].recoveryProfit, 450);
  assert.equal(migrated.completedCycles[0].profitAbovePriorPeak, 200);
  assert.throws(() => Cycle.restore(legacySizing(), [{ status: 'CLOSED_TP' }], 3000, START), /incomplete/);
});

test('runtime upgrades v1 sizing in place without a reset, preserving cash, open positions, orders and entry lock', async () => {
  const h = held(), directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-peak-migrate-'));
  const priorWin = { ...structuredClone(h.position), id: 'prior-win', status: 'CLOSED_TP',
    remainingShares: 0, proceeds: 50, exitProceeds: 50, realizedPnl: 24.375,
    closedAt: START + 50000, exitAt: START + 50000, settlementSequence: 1 };
  h.engine.positions.unshift(priorWin); h.engine.cash += 24.375;
  h.update(h.getNow(), .99);
  h.engine.historyResetRequestId = 'preserve-this-reset';
  h.engine.historyReset = { requestId: 'preserve-this-reset', at: START - 1, archived: true };
  h.engine.orders.push({ id: 'preserve-entry-order', type: 'TAKER_ENTRY', windowStart: START });
  const saved = h.engine.export(); saved.sizing = legacySizing();
  await new Store(path.join(directory, 'ledger.json')).save(saved);
  const main = { untouched: { cash: 1000 }, applyBook() {} };
  try {
    for (let i = 0; i < 2; i++) {
      const runtime = new Runtime(main, { directory, now: h.getNow, historyResetRequestId: 'preserve-this-reset' });
      runtime.store.archive = async () => { throw Error('Unexpected history reset'); };
      await runtime.start();
      assert.equal(runtime.failedStartup, undefined);
      assert.equal(runtime.engine.cash, saved.cash);
      assert.deepEqual(runtime.engine.positions.map(p => [p.id, p.status, p.remainingShares]),
        saved.positions.map(p => [p.id, p.status, p.remainingShares]));
      assert.deepEqual(runtime.engine.orders, saved.orders);
      assert.deepEqual(runtime.engine.historyReset, saved.historyReset);
      assert.equal(runtime.engine.windows[String(START)].entries, 1);
      assert.equal(runtime.engine.positions[1].exitIntent.kind, 'TP');
      assert.equal(runtime.engine.sizing.peakBalance, 3024.375);
      assert.equal(runtime.engine.sizing.bottomBalance, null);
      assert.equal(runtime.engine.sizing.migration.closedTradesReplayed, 1);
      assert.equal(runtime.engine.events.filter(e => e.type === 'SIZING_MIGRATION').length, 1);
      await runtime.stop();
    }
    assert.deepEqual(main.untouched, { cash: 1000 });
    assert.equal(fs.readdirSync(directory).filter(n => n.includes('.archive-')).length, 0);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('requested reset archives the complete prior ledger once; its reset metadata survives restart', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-cycle-reset-'));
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
      assert.equal(runtime.engine.sizing.targetShares, 50);
      assert.equal(runtime.engine.historyReset.archived, true);
      assert.equal(runtime.engine.historyReset.previousPositions, 1);
      assert.ok(runtime.engine.historyReset.archiveBytes > 0);
      assert.equal(runtime.engine.entryBlockedThroughWindowStart, START);
      // Reset must not create a second entry in the same window.
      runtime.engine.assess = () => READY;
      const m = market(), record = { market: m, marketStatus: 'OPEN',
        quotes: { UP: quote(m, now) } };
      runtime.engine.observe(record, 'UP');
      assert.equal(runtime.engine.orders.length, 0);
      assert.match(runtime.engine.windows[String(START)].decision.reason, /archived by the requested reset/);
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
