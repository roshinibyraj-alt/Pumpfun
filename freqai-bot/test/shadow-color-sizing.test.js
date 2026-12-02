'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Engine = require('../shadow-ladder/engine');
const { SHADOW_CANDLE_SOURCE: SOURCE } = require('../binance-tick-feed');

const START = 1_800_000_000_000;

function candle(color = 'GREEN', overrides = {}) {
  const open = 100;
  const close = color === 'GREEN' ? 101 : color === 'RED' ? 99 : 100;
  return {
    start: START - 300_000,
    end: START,
    open,
    high: Math.max(open, close) + 1,
    low: Math.min(open, close) - 1,
    close,
    color,
    source: SOURCE,
    complete: true,
    ...overrides,
  };
}

function market() {
  return {
    id: `btc-${START}`,
    start: START,
    end: START + 300_000,
    tokens: { UP: `up-${START}`, DOWN: `down-${START}` },
    feesEnabled: true,
    feeSchedule: { rate: .05, exponent: 1 },
  };
}

function quote(m, side, updatedAt, ask) {
  return {
    tokenId: m.tokens[side],
    marketId: m.id,
    windowStart: m.start,
    updatedAt,
    bestBid: Math.max(.001, ask - .01),
    bestAsk: ask,
    bids: [{ price: Math.max(.001, ask - .01), size: 900 }],
    asks: [{ price: ask, size: 900 }],
  };
}

function observe(engine, m, at, previousCandle, asks = { UP: .44, DOWN: .44 }) {
  const record = {
    market: m,
    marketStatus: 'OPEN',
    quotes: {
      UP: quote(m, 'UP', at, asks.UP),
      DOWN: quote(m, 'DOWN', at, asks.DOWN),
    },
  };
  engine.observe(record, 'UP', previousCandle, 'LIVE');
  engine.observe(record, 'DOWN', previousCandle, 'LIVE');
}

function applyOutcome(engine, pnl) {
  const position = {
    id: `closed-${engine.positions.length + 1}`,
    side: 'UP',
    status: 'CLOSED_TEST',
    realizedPnl: pnl,
  };
  engine.positions.push(position);
  engine.adjustSizingAfterClose(position, START + engine.positions.length);
  return position;
}

test('previous closed candle color selects the side, regardless of wick shape', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  const greenWithLargeUpperWick = candle('GREEN', { high: 110, low: 99.5 });
  observe(engine, m, now, greenWithLargeUpperWick);
  assert.equal(engine.snapshot().market.signal.candleColor, 'GREEN');
  assert.equal(engine.snapshot().market.signal.side, 'UP');
  assert.equal(engine.orders.length, 0, 'the existing fresh-book latency confirmation still applies');

  now += 500;
  observe(engine, m, now, greenWithLargeUpperWick);
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'UP');
  assert.equal(engine.positions[0].entrySignal.candleColor, 'GREEN');
  assert.equal(engine.positions[0].requestedShares, 300);
});

test('a red previous candle selects DOWN even with a large lower wick', () => {
  const previous = candle('RED', { high: 100.5, low: 90 });
  assert.equal(Engine.sideForPreviousCandle(previous, START), 'DOWN');
});

test('doji, missing, incomplete, wrong-window or wrong-source candles do not select a side', () => {
  const invalid = [
    null,
    candle('DOJI'),
    candle('GREEN', { complete: false }),
    candle('GREEN', { start: START - 600_000 }),
    candle('GREEN', { source: 'Binance BTCUSDT' }),
  ];
  for (const previous of invalid) {
    let now = START + 31_000;
    const engine = new Engine({ now: () => now });
    const m = market();
    observe(engine, m, now, previous);
    now += 500;
    observe(engine, m, now, previous);
    assert.equal(engine.positions.length, 0);
    assert.equal(engine.snapshot().market.signal.side, null);
  }
});

test('selected-side ask must stay strictly below $0.45 through the 500ms fresh-book check', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  const previous = candle('GREEN');
  observe(engine, m, now, previous, { UP: .45, DOWN: .20 });
  assert.equal(engine.positions.length, 0);
  assert.equal(engine.snapshot().market.signal.side, 'UP');
  assert.match(engine.snapshot().market.decision.reason, /not below the \$0\.45 trigger/);

  now += 500;
  observe(engine, m, now, previous, { UP: .449, DOWN: .20 });
  assert.equal(engine.positions.length, 0);
  now += 500;
  observe(engine, m, now, previous, { UP: .45, DOWN: .20 });
  assert.equal(engine.positions.length, 0, 'reaching $0.45 before confirmation cancels the trigger');
  now += 500;
  observe(engine, m, now, previous, { UP: .449, DOWN: .20 });
  assert.equal(engine.positions.length, 0);
  now += 500;
  observe(engine, m, now, previous, { UP: .449, DOWN: .20 });
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'UP');
});

test('the immediate rule has no opening wait or late-window cutoff', () => {
  let now = START + 300_000 - 10_000;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, candle('RED'), { UP: .60, DOWN: .44 });
  assert.equal(engine.positions.length, 0);
  now += 500;
  observe(engine, m, now, candle('RED'), { UP: .60, DOWN: .44 });
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'DOWN');
});

test('losses add 100 shares up to five additions, capped at 800', () => {
  const engine = new Engine();
  assert.equal(engine.sizing.targetShares, 300);
  for (let i = 0; i < 5; i++) {
    applyOutcome(engine, -10);
    assert.equal(engine.sizing.targetShares, 300 + (i + 1) * 100);
  }
  applyOutcome(engine, -10);
  assert.equal(engine.sizing.targetShares, 800);
  assert.equal(engine.sizing.additions, 5);
  assert.equal(engine.sizing.maxAdditionsReached, true);
});

test('wins subtract 100 shares but never go below the 300-share floor', () => {
  const engine = new Engine();
  applyOutcome(engine, 10);
  assert.equal(engine.sizing.targetShares, 300);
  applyOutcome(engine, -10);
  assert.equal(engine.sizing.targetShares, 400);
  applyOutcome(engine, 10);
  assert.equal(engine.sizing.targetShares, 300);
});

test('after reaching five additions, a new realized-capital peak resets the next target to 300', () => {
  const engine = new Engine();
  for (let i = 0; i < 5; i++) applyOutcome(engine, -10);
  assert.equal(engine.sizing.targetShares, 800);
  assert.equal(engine.sizing.realizedCapitalPeak, 3000);

  const winningPosition = applyOutcome(engine, 75);
  assert.equal(winningPosition.sizingOutcome.newPeak, true);
  assert.equal(winningPosition.sizingOutcome.resetToFloor, true);
  assert.equal(engine.sizing.targetShares, 300);
  assert.equal(engine.sizing.additions, 0);
  assert.equal(engine.sizing.maxAdditionsReached, false);
  assert.equal(engine.sizing.realizedCapitalPeak, 3025);
});

test('size changes use net realized P&L after fees and settle/resolution outcomes', () => {
  const engine = new Engine();
  const position = {
    id: 'net-loss-after-fees',
    side: 'UP',
    status: 'OPEN',
    initialShares: 300,
    remainingShares: 0,
    cost: 300,
    entryFees: 10,
    exitProceeds: 305,
    exitFees: 0,
  };
  engine.positions.push(position);
  engine.close(position, 'RESOLVED_WIN', 'OFFICIAL_RESOLUTION', START + 1);
  assert.equal(position.realizedPnl, -5);
  assert.equal(engine.sizing.targetShares, 400);
  assert.equal(position.sizingOutcome.outcome, 'LOSS');
});

test('sizing ladder survives paper-ledger restart', () => {
  const engine = new Engine();
  engine.sizing.targetShares = 700;
  engine.sizing.additions = 4;
  engine.sizing.maxAdditionsReached = true;
  engine.sizing.realizedCapitalPeak = 3250;
  const saved = engine.export();
  const restored = new Engine();
  restored.restore(saved);
  assert.equal(restored.sizing.targetShares, 700);
  assert.equal(restored.sizing.additions, 4);
  assert.equal(restored.sizing.maxAdditionsReached, true);
  assert.equal(restored.sizing.realizedCapitalPeak, 3250);
});

test('strategy retains one-entry trigger, base/floor, max size, no timing gates and TP/SL', () => {
  const strategy = Engine.STRATEGY;
  assert.equal(strategy.targetShares, 300);
  assert.equal(strategy.shareStep, 100);
  assert.equal(strategy.maxLossAdditions, 5);
  assert.equal(strategy.maxTargetShares, 800);
  assert.equal(strategy.entryTriggerPrice, .45);
  assert.equal(strategy.maxEntriesPerWindow, 1);
  assert.equal(strategy.entryDelaySeconds, 0);
  assert.equal(strategy.entryCutoffSeconds, 0);
  assert.equal(strategy.takeProfitBid, .99);
  assert.equal(strategy.takeProfitPayout, 1);
  assert.equal(strategy.stopLossBid, .01);
  assert.equal(strategy.stopLossPayout, 0);
});
