'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Engine = require('../shadow-ladder/engine');

const START = 1_800_000_000_000;

function market(start = START) {
  return {
    id: `btc-${start}`,
    start,
    end: start + 300_000,
    tokens: { UP: `up-${start}`, DOWN: `down-${start}` },
    feesEnabled: true,
    feeSchedule: { rate: .05, exponent: 1 },
  };
}

function quote(m, side, updatedAt, ask) {
  const bid = Math.max(.001, ask - .01);
  return {
    tokenId: m.tokens[side],
    marketId: m.id,
    windowStart: m.start,
    updatedAt,
    bestBid: bid,
    bestAsk: ask,
    bids: [{ price: bid, size: 900 }],
    asks: [{ price: ask, size: 900 }],
  };
}

function observe(engine, m, at, side, ask) {
  engine.observe({
    market: m,
    marketStatus: 'OPEN',
    quotes: { [side]: quote(m, side, at, ask) },
  }, side);
}

function applyOutcome(engine, side, pnl) {
  const position = {
    id: `closed-${engine.positions.length + 1}`,
    side,
    status: 'CLOSED_TEST',
    realizedPnl: pnl,
  };
  engine.positions.push(position);
  engine.adjustSizingAfterCloses([position], START + engine.positions.length);
  return position;
}

test('UP and DOWN boxes enter independently in the same window without candle data', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44);
  observe(engine, m, now, 'DOWN', .43);
  assert.equal(engine.positions.length, 0, 'each box waits for its own 500ms confirmation');
  assert.equal(engine.windows[String(START)].pendingBySide.UP.side, 'UP');
  assert.equal(engine.windows[String(START)].pendingBySide.DOWN.side, 'DOWN');

  now += 500;
  observe(engine, m, now, 'UP', .44);
  observe(engine, m, now, 'DOWN', .43);
  assert.deepEqual(engine.positions.map(p => p.side).sort(), ['DOWN', 'UP']);
  assert.equal(engine.positions.find(p => p.side === 'UP').shares, 300);
  assert.equal(engine.positions.find(p => p.side === 'DOWN').shares, 300);
  assert.equal(engine.windows[String(START)].entriesBySide.UP, 1);
  assert.equal(engine.windows[String(START)].entriesBySide.DOWN, 1);
  assert.equal(engine.snapshot().market.signals.UP.side, 'UP');
  assert.equal(engine.snapshot().market.signals.DOWN.side, 'DOWN');
  assert.match(engine.snapshot().market.signals.UP.reason, /no candle or wick/i);
});

test('each side independently requires an ask strictly below $0.45 through confirmation', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .45);
  assert.equal(engine.windows[String(START)].pendingBySide.UP, null);

  now += 500;
  observe(engine, m, now, 'UP', .449);
  assert.equal(engine.positions.length, 0);
  now += 500;
  observe(engine, m, now, 'UP', .45);
  assert.equal(engine.positions.length, 0, 'reaching $0.45 cancels the pending UP trigger');

  now += 500;
  observe(engine, m, now, 'UP', .449);
  now += 500;
  observe(engine, m, now, 'UP', .449);
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'UP');
  assert.equal(engine.positions[0].triggerAsk, .449);
});

test('one box cannot re-enter its window, while the opposite box remains eligible', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44);
  now += 500;
  observe(engine, m, now, 'UP', .44);
  assert.equal(engine.positions.length, 1);

  now += 500;
  observe(engine, m, now, 'UP', .44);
  observe(engine, m, now, 'DOWN', .44);
  assert.equal(engine.positions.length, 1, 'UP remains capped at one entry');
  now += 500;
  observe(engine, m, now, 'DOWN', .44);
  assert.equal(engine.positions.length, 2);
  assert.deepEqual(engine.positions.map(p => p.side).sort(), ['DOWN', 'UP']);
});

test('loss sizing is tracked separately by side and capped at 800 shares', () => {
  const engine = new Engine();
  for (let i = 0; i < 5; i++) applyOutcome(engine, 'UP', -10);
  assert.equal(engine.sizing.UP.targetShares, 800);
  assert.equal(engine.sizing.UP.additions, 5);
  assert.equal(engine.sizing.UP.maxAdditionsReached, true);
  assert.equal(engine.sizing.DOWN.targetShares, 300);

  applyOutcome(engine, 'UP', -10);
  applyOutcome(engine, 'DOWN', -10);
  assert.equal(engine.sizing.UP.targetShares, 800);
  assert.equal(engine.sizing.DOWN.targetShares, 400);
});

test('a combined realized-P&L high resets both box ladders to the 300-share floor', () => {
  const engine = new Engine();
  applyOutcome(engine, 'UP', -10);
  applyOutcome(engine, 'DOWN', -20);
  assert.equal(engine.sizing.UP.targetShares, 400);
  assert.equal(engine.sizing.DOWN.targetShares, 400);
  assert.equal(engine.combinedRealizedCapitalPeak, 3000);

  const recovered = applyOutcome(engine, 'UP', 50);
  assert.equal(recovered.sizingOutcome.newPeak, true);
  assert.equal(recovered.sizingOutcome.resetToFloor, true);
  assert.equal(recovered.sizingOutcome.realizedCapital, 3020);
  assert.equal(engine.combinedRealizedCapitalPeak, 3020);
  assert.equal(engine.sizing.UP.targetShares, 300);
  assert.equal(engine.sizing.DOWN.targetShares, 300);
  assert.equal(engine.sizing.UP.additions, 0);
  assert.equal(engine.sizing.DOWN.additions, 0);
});

test('combined peak uses both outcomes together when both positions resolve', () => {
  const engine = new Engine();
  engine.sizing.UP.targetShares = 400;
  engine.sizing.UP.additions = 1;
  engine.sizing.DOWN.targetShares = 500;
  engine.sizing.DOWN.additions = 2;
  engine.cash = 2760;
  engine.positions = [
    { id: 'up', marketId: 'btc', side: 'UP', status: 'OPEN',
      initialShares: 300, remainingShares: 300, cost: 120, entryFees: 0,
      proceeds: 0, exitProceeds: 0, exitFees: 0, sales: [], feeRate: .05, feeExponent: 1 },
    { id: 'down', marketId: 'btc', side: 'DOWN', status: 'OPEN',
      initialShares: 300, remainingShares: 300, cost: 120, entryFees: 0,
      proceeds: 0, exitProceeds: 0, exitFees: 0, sales: [], feeRate: .05, feeExponent: 1 },
  ];

  engine.settle('btc', 'UP');
  assert.equal(engine.positions[0].status, 'RESOLVED_WIN');
  assert.equal(engine.positions[1].status, 'RESOLVED_LOSS');
  assert.equal(engine.adjustedRealizedCapital(), 3060);
  assert.equal(engine.combinedRealizedCapitalPeak, 3060);
  assert.equal(engine.sizing.UP.targetShares, 300);
  assert.equal(engine.sizing.DOWN.targetShares, 300);
});

test('the independent strategy retains the $0.45 gate, sizing ladder, and TP/SL payouts', () => {
  const engine = new Engine();
  const strategy = Engine.STRATEGY;
  assert.equal(strategy.targetShares, 300);
  assert.equal(strategy.shareStep, 100);
  assert.equal(strategy.maxLossAdditions, 5);
  assert.equal(strategy.maxTargetShares, 800);
  assert.equal(strategy.entryTriggerPrice, .45);
  assert.equal(strategy.maxEntriesPerSidePerWindow, 1);
  assert.equal(strategy.takeProfitBid, .99);
  assert.equal(strategy.takeProfitPayout, 1);
  assert.equal(strategy.stopLossBid, .01);
  assert.equal(strategy.stopLossPayout, 0);
  assert.match(strategy.description, /combined realized UP\+DOWN capital sets a new high/i);
  assert.match(strategy.description, /no candle or wick signal/i);
  assert.equal(engine.snapshot().sizing.UP.targetShares, 300);
  assert.equal(engine.snapshot().sizing.DOWN.targetShares, 300);
});

test('both sizing ladders and the combined peak survive a paper-ledger restart', () => {
  const engine = new Engine();
  engine.sizing.UP.targetShares = 700;
  engine.sizing.UP.additions = 4;
  engine.sizing.DOWN.targetShares = 500;
  engine.sizing.DOWN.additions = 2;
  engine.combinedRealizedCapitalPeak = 3200;
  const saved = engine.export();
  assert.equal(saved.version, 7);

  const restored = new Engine({ now: () => START + 1 });
  restored.restore(saved);
  assert.equal(restored.sizing.UP.targetShares, 700);
  assert.equal(restored.sizing.DOWN.targetShares, 500);
  assert.equal(restored.combinedRealizedCapitalPeak, 3200);
});

