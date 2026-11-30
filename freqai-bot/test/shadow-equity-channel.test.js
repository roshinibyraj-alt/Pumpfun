'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Channel = require('../shadow-ladder/equity-channel');
const Engine = require('../shadow-ladder/engine');
const Runtime = require('../shadow-ladder/runtime');
const LedgerStore = require('../paper-ledger-store');
const START = 1800000000000;
const wave = Array.from({ length: 30 }, (_, i) => ({
  at: START + i * 300000, balance: 3000 + (i % 2 ? 10 : -10),
}));

function closedPositions(points) {
  return points.map((p, i) => ({
    id: `test-${i}`, side: 'UP', marketId: `market-${i}`,
    windowStart: p.at - 300000, windowEnd: p.at, closedAt: p.at,
    status: 'RESOLVED_WIN', initialShares: 50, shares: 50, remainingShares: 0,
    cost: 25, entryFees: 0, exitFees: 0, feeRate: .05, feeExponent: 1,
    proceeds: 25 + p.balance - (i ? points[i - 1].balance : 3000),
    exitProceeds: 25 + p.balance - (i ? points[i - 1].balance : 3000),
    fees: 0, realizedPnl: p.balance - (i ? points[i - 1].balance : 3000),
  }));
}

test('starts at 150; regression uses at most 30 settled results with parallel boundaries', () => {
  const state = Channel.initialize(wave, START + 30 * 300000, 3010);
  assert.equal(state.targetShares, 150);
  assert.equal(state.lastProcessedCount, 30);
  const channel = state.channel;
  assert.equal(channel.sampleCount, 30);
  assert.equal(channel.originAt, START);
  const first = Channel.boundsAt(channel, START);
  const last = Channel.boundsAt(channel, START + 29 * 300000);
  assert.ok(Math.abs((last.upper - last.lower) - (first.upper - first.lower)) < 1e-8);
  assert.equal(Channel.fitChannel([...wave, ...wave.map(p => ({ ...p, at: p.at + 30 * 300000 }))]).sampleCount, 30);
});

test('upper touch switches 150 to 50; middle holds; lower touch switches back to 150', () => {
  const points = [...wave], state = Channel.initialize(points, START, 3010);
  let at = points.at(-1).at + 300000;
  const upper = Channel.boundsAt(state.channel, at).upper;
  points.push({ at, balance: upper });
  Channel.advance(state, points);
  assert.equal(state.targetShares, 50);
  assert.equal(state.switches.at(-1).reason, 'UPPER_CHANNEL_TOUCH');
  const count = state.switches.length;
  at += 300000;
  const middle = Channel.boundsAt(state.channel, at);
  points.push({ at, balance: (middle.upper + middle.lower) / 2 });
  Channel.advance(state, points);
  assert.equal(state.targetShares, 50);
  assert.equal(state.switches.length, count);
  at += 300000;
  const lower = Channel.boundsAt(state.channel, at).lower;
  points.push({ at, balance: lower });
  Channel.advance(state, points);
  assert.equal(state.targetShares, 150);
  assert.equal(state.switches.at(-1).reason, 'LOWER_CHANNEL_TOUCH');
  Channel.advance(state, points);
  assert.equal(state.switches.length, count + 1, 'repeated polling cannot create switches');
});

test('a breakout tests the PREVIOUS channel, never a fit that includes the new outcome', () => {
  const points = [...wave], state = Channel.initialize(points, START, 3010);
  const at = points.at(-1).at + 300000, prior = Channel.boundsAt(state.channel, at);
  points.push({ at, balance: 4000 });
  Channel.advance(state, points);
  assert.equal(state.targetShares, 50);
  assert.equal(state.switches.at(-1).upper, prior.upper);
  assert.notEqual(Channel.boundsAt(state.channel, at).upper, prior.upper);
  assert.equal(state.switches.at(-1).balance, 4000);
});

test('insufficient, straight or identical-time results do not invent a channel or flip size', () => {
  for (const points of [wave.slice(0, 9),
    wave.map((p, i) => ({ ...p, balance: 3000 + i })),
    wave.map(p => ({ ...p, at: START }))]) {
    assert.equal(Channel.fitChannel(points), null);
    const state = Channel.initialize(points, START, 3000);
    Channel.advance(state, points);
    assert.equal(state.targetShares, 150);
    assert.equal(state.switches.length, 1);
  }
});

test('settled basis excludes open, pending, future and unknown values; it includes net fees', () => {
  const positions = closedPositions(wave);
  positions.push({ status: 'OPEN', closedAt: START, realizedPnl: -10000 },
    { status: 'PENDING_RESOLUTION', closedAt: START, realizedPnl: -10000 },
    { status: 'RESOLVED_LOSS', closedAt: START, realizedPnl: null },
    { status: 'RESOLVED_LOSS', closedAt: START + 1000000000, realizedPnl: -10000 });
  assert.deepEqual(Channel.settledPoints(positions, 3000, START + 30 * 300000), wave);
});

test('budget scales to 150 shares, but cash and the existing 5% aggregate cap still bind', () => {
  const engine = new Engine({ now: () => START });
  assert.equal(engine.snapshot().strategy.targetShares, 150);
  assert.equal(engine.snapshot().strategy.entryCapitalPercent, 6);
  assert.equal(engine.riskBudget(), 150, '6% budget remains bounded by 5% total exposure');
  const plan = Engine.entryPlan({ asks: [{ price: .5, size: 500 }] }, .9,
    engine.riskBudget(), { rate: .05, exponent: 1 }, null, engine.sizing.targetShares);
  assert.equal(plan.shares, 150);
  assert.equal(plan.cost, 75);
  assert.ok(plan.fees > 0);
  engine.positions.push({ status: 'PENDING_RESOLUTION',
    cost: 120, entryFees: 0, initialShares: 150, remainingShares: 150 });
  assert.equal(engine.riskBudget(), 30);
  engine.cash = 4;
  assert.equal(engine.riskBudget(), 4);
  engine.sizing.targetShares = 50;
  engine.positions = []; engine.cash = 3000;
  assert.equal(engine.riskBudget(), 60);
  assert.equal(engine.snapshot().strategy.entryCapitalPercent, 2);
});

test('old ledger upgrades in place at 150 without rewriting trades, cash, curve or reset marker', () => {
  const now = START + 31 * 300000;
  const prior = new Engine({ now: () => now }).export();
  prior.positions = closedPositions(wave);
  prior.cash = 3010;
  prior.historyResetRequestId = Runtime.HISTORY_RESET_REQUEST_ID;
  prior.equityCurve = [{ at: START, balance: 2990, equity: null }];
  delete prior.sizing; // Exactly the shape deployed before the sizing upgrade.
  const next = new Engine({ now: () => now });
  next.restore(prior);
  assert.equal(next.cash, prior.cash);
  assert.deepEqual(next.positions, prior.positions);
  assert.equal(next.equityCurve[0].balance, 2990);
  assert.equal(next.historyResetRequestId, prior.historyResetRequestId);
  assert.equal(next.sizing.targetShares, 150);
  assert.equal(next.sizing.lastProcessedCount, 30);
  assert.equal(next.sizing.switches.length, 1, 'no retrospective sizing decisions');
});

test('50-share mode, channel, switch markers and 150-share open positions survive restart', () => {
  const now = START + 31 * 300000;
  const engine = new Engine({ now: () => now });
  engine.positions = closedPositions(wave);
  engine.cash = 3010 - 75;
  engine.sizing = Channel.initialize(wave, now, 3010);
  engine.sizing.targetShares = 50;
  engine.positions.push({ ...closedPositions(wave)[0], id: 'active-150',
    status: 'PENDING_RESOLUTION', initialShares: 150, shares: 150, remainingShares: 150,
    cost: 75, proceeds: 0, exitProceeds: 0, realizedPnl: undefined });
  const restored = new Engine({ now: () => now });
  restored.restore(engine.export());
  assert.equal(restored.sizing.targetShares, 50);
  assert.deepEqual(restored.sizing.switches, engine.sizing.switches);
  assert.equal(restored.positions.at(-1).initialShares, 150);
  assert.equal(restored.cash, engine.cash);
});

test('corrupt sizing fails closed rather than silently returning to boosted mode', () => {
  const engine = new Engine({ now: () => START });
  const prior = engine.export();
  prior.sizing.targetShares = 500;
  assert.throws(() => new Engine({ now: () => START }).restore(prior), /Invalid equity-channel/);
});

test('runtime restores the existing reset id without archiving or resetting either ledger', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-channel-'));
  const now = START + 31 * 300000;
  const store = new LedgerStore(path.join(directory, 'ledger.json'));
  const prior = new Engine({ now: () => now }).export();
  prior.positions = closedPositions(wave); prior.cash = 3010;
  prior.historyResetRequestId = Runtime.HISTORY_RESET_REQUEST_ID;
  delete prior.sizing;
  await store.save(prior);
  const main = { applyBook() {}, sentinel: { untouched: true },
    marketData: { getMarket: async () => null, resolvedWinner: () => null } };
  try {
    for (let i = 0; i < 2; i++) {
      const runtime = new Runtime(main, { directory, now: () => now });
      await runtime.start();
      assert.equal(runtime.failedStartup, undefined);
      assert.equal(runtime.engine.cash, 3010);
      assert.equal(runtime.engine.positions.length, 30);
      assert.equal(runtime.engine.sizing.targetShares, 150);
      assert.equal(runtime.engine.sizing.switches.length, 1);
      await runtime.stop();
    }
    assert.deepEqual(main.sentinel, { untouched: true });
    assert.equal(fs.readdirSync(directory).filter(n => n.includes('.archive-')).length, 0);
    assert.equal(store.load().positions.length, 30);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('real settlement changes sizing; live equity samples and ticking never change the mode', () => {
  let now = START + 31 * 300000;
  const engine = new Engine({ now: () => now });
  engine.positions = closedPositions(wave);
  engine.cash = 3010;
  engine.sizing = Channel.initialize(wave, now, 3010);
  engine.equityCurve = [{ at: now, equity: 10000, balance: 3010 }];
  engine.tick();
  assert.equal(engine.sizing.targetShares, 150);
  engine.positions.push({
    ...closedPositions(wave)[0], id: 'awaiting', marketId: 'awaiting',
    status: 'PENDING_RESOLUTION', initialShares: 150, shares: 150, remainingShares: 150,
    cost: 50, entryFees: 1, fees: 1, proceeds: 0, exitProceeds: 0, sales: [],
  });
  engine.cash -= 51;
  now += 300000;
  engine.settle('awaiting', 'UP');
  assert.equal(engine.sizing.targetShares, 50);
  assert.equal(engine.positions.at(-1).realizedPnl, 99);
  assert.equal(engine.sizing.switches.at(-1).reason, 'UPPER_CHANNEL_TOUCH');
  assert.equal(engine.sizing.switches.at(-1).balance, 3109);
  const count = engine.sizing.switches.length;
  engine.settle('awaiting', 'UP');
  engine.tick();
  assert.equal(engine.sizing.switches.length, count);
});

test('entry execution fills 150 then 50 at the selected target only after fresh-book latency', () => {
  let now = START + 30000;
  const engine = new Engine({ now: () => now });
  engine.assess = () => ({ status: 'READY', probabilityUp: .9, probabilityDown: .1,
    choice: { action: 'BUY', side: 'UP', probability: .9, edge: .38 } });
  for (const [index, target] of [150, 50].entries()) {
    const start = START + index * 300000;
    now = start + 30000;
    engine.sizing.targetShares = target;
    const market = { id: `fill-${index}`, start, end: start + 300000,
      tokens: { UP: `up-${index}`, DOWN: `down-${index}` }, feesEnabled: true };
    const record = { market, marketStatus: 'OPEN', quotes: {} };
    const observe = at => {
      now = at;
      record.quotes.UP = { marketId: market.id, tokenId: market.tokens.UP, windowStart: start,
        updatedAt: now, bestBid: .49, bestAsk: .5,
        asks: [{ price: .5, size: 500 }], bids: [{ price: .49, size: 500 }] };
      engine.observe(record, 'UP');
    };
    const before = engine.orders.length;
    observe(start + 30000);
    observe(start + 30499);
    assert.equal(engine.orders.length, before);
    observe(start + 30500);
    assert.equal(engine.orders.length, before + 1);
    assert.equal(engine.orders[0].requestedShares, target);
    assert.equal(engine.orders[0].filledShares, target);
    assert.equal(engine.positions[0].initialShares, target);
    assert.equal(engine.positions[0].sizingTargetShares, target);
    observe(start + 32000);
    assert.equal(engine.orders.length, before + 1);
  }
});
