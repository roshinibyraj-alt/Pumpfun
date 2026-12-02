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
  assert.equal(engine.positions.find(p => p.side === 'DOWN').shares, 600);
  assert.equal(engine.positions.find(p => p.side === 'DOWN').sizingMultiplierAtEntry, 2);
  assert.equal(engine.betCycle.nextMultiplier, 1);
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
  assert.equal(engine.positions.find(p => p.side === 'DOWN').shares, 600);
});

test('successful entries alternate 300/600 shares across sides regardless of win or loss', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const enter = (side, start) => {
    const m = market(start);
    now = start;
    observe(engine, m, now, side, .44);
    now += 500;
    observe(engine, m, now, side, .44);
    return engine.positions[0];
  };

  const first = enter('UP', START);
  assert.equal(first.shares, 300);
  first.exitProceeds = 0;
  engine.close(first, 'CLOSED_TEST_LOSS', 'test loss', now);
  assert.ok(first.realizedPnl < 0);

  const second = enter('DOWN', START + 300000);
  assert.equal(second.shares, 600);
  second.exitProceeds = 600;
  second.proceeds = 600;
  engine.cash += 600;
  engine.close(second, 'CLOSED_TEST_WIN', 'test win', now);
  assert.ok(second.realizedPnl > 0);

  const third = enter('UP', START + 600000);
  assert.equal(third.shares, 300);
  assert.equal(third.betSequence, 3);
  assert.equal(engine.betCycle.nextMultiplier, 2);
});

test('the shared cycle advances only after a confirmed entry', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44);
  assert.equal(engine.betCycle.nextMultiplier, 1);
  now += 500;
  observe(engine, m, now, 'UP', .44);
  assert.equal(engine.betCycle.tradeSequence, 1);
  assert.equal(engine.betCycle.lastShares, 300);
  assert.equal(engine.betCycle.nextMultiplier, 2);
});

test('the independent strategy retains the $0.45 gate, base/double cycle, and TP/SL payouts', () => {
  const engine = new Engine();
  const strategy = Engine.STRATEGY;
  assert.equal(strategy.targetShares, 300);
  assert.equal(strategy.doubleMultiplier, 2);
  assert.equal(strategy.entryTriggerPrice, .45);
  assert.equal(strategy.maxEntriesPerSidePerWindow, 1);
  assert.equal(strategy.takeProfitBid, .99);
  assert.equal(strategy.takeProfitPayout, 1);
  assert.equal(strategy.stopLossBid, .01);
  assert.equal(strategy.stopLossPayout, 0);
  assert.match(strategy.description, /300 shares, then 600 shares, then 300/i);
  assert.match(strategy.description, /regardless of wins or losses/i);
  assert.match(strategy.description, /no candle or wick signal/i);
  assert.equal(engine.snapshot().strategy.nextBetShares, 300);
  assert.equal(engine.snapshot().betCycle.nextMultiplier, 1);
});

test('the next doubled bet survives a paper-ledger restart', () => {
  const engine = new Engine();
  engine.betCycle = { tradeSequence: 5, nextMultiplier: 2,
    lastMultiplier: 1, lastShares: 300, lastSide: 'UP', lastAt: START };
  const saved = engine.export();
  assert.equal(saved.version, 8);

  const restored = new Engine();
  restored.restore(saved);
  assert.equal(restored.betCycle.tradeSequence, 5);
  assert.equal(restored.betCycle.nextMultiplier, 2);
  assert.equal(restored.snapshot().strategy.nextBetShares, 600);
});

