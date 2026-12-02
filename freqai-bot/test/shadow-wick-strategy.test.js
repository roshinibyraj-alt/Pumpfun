'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Engine = require('../shadow-ladder/engine');
const { SHADOW_CANDLE_SOURCE: SOURCE } = require('../binance-tick-feed');

const START = 1_800_000_000_000;

function candle(color = 'GREEN', overrides = {}) {
  const open = color === 'RED' ? 101 : 100;
  const close = color === 'GREEN' ? 101 : color === 'RED' ? 100 : 100;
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
    ticks: 10,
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
    bids: [{ price: Math.max(.001, ask - .01), size: 500 }],
    asks: [{ price: ask, size: 500 }],
  };
}

function observe(engine, m, at, colorCandle, asks = { UP: .48, DOWN: .48 }) {
  const record = {
    market: m,
    marketStatus: 'OPEN',
    quotes: {
      UP: quote(m, 'UP', at, asks.UP),
      DOWN: quote(m, 'DOWN', at, asks.DOWN),
    },
  };
  engine.observe(record, 'UP', colorCandle, 'LIVE');
  engine.observe(record, 'DOWN', colorCandle, 'LIVE');
}

for (const [color, expectedSide] of [['GREEN', 'UP'], ['RED', 'DOWN']]) {
  test(`${color} previous Binance candle selects ${expectedSide} without a model selector`, () => {
    let now = START;
    const engine = new Engine({ now: () => now });
    const m = market();
    observe(engine, m, now, candle(color), { UP: .48, DOWN: .20 });

    const state = engine.snapshot();
    assert.equal(state.market.signal.candleColor, color);
    assert.equal(state.market.signal.side, expectedSide);
    assert.equal(engine.windows[String(START)].signal.side, expectedSide);
    assert.equal(Object.hasOwn(state.market, 'ai'), false);
    assert.equal(engine.orders.length, 0, 'trigger only creates a pending confirmation');

    now += 500;
    observe(engine, m, now, candle(color), { UP: .48, DOWN: .20 });

    assert.equal(engine.positions.length, 1);
    assert.equal(engine.positions[0].side, expectedSide);
    assert.equal(engine.positions[0].entrySignal.candleColor, color);
    assert.equal(engine.positions[0].shares, 300);
  });
}

test('selected-side ask must be at or below $0.48; the unselected cheap side cannot trigger', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, candle('GREEN'), { UP: .49, DOWN: .20 });

  assert.equal(engine.positions.length, 0);
  assert.equal(engine.snapshot().market.signal.side, 'UP');
  assert.match(engine.snapshot().market.decision.reason, /above the \$0\.48 trigger/);

  now += 500;
  observe(engine, m, now, candle('GREEN'), { UP: .48, DOWN: .20 });
  assert.equal(engine.positions.length, 0, 'the trigger starts the 500ms confirmation');
  now += 500;
  observe(engine, m, now, candle('GREEN'), { UP: .48, DOWN: .20 });
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'UP');
});

test('no opening wait or final-20-second cutoff blocks an otherwise valid signal', () => {
  let now = START + 300_000 - 10_000;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, candle('GREEN'), { UP: .48, DOWN: .60 });
  assert.equal(engine.positions.length, 0, 'still waits for the existing 500ms fresh-book confirmation');
  now += 500;
  observe(engine, m, now, candle('GREEN'), { UP: .48, DOWN: .60 });
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'UP');
});

test('doji, missing, stale, incomplete, or wrong-window Binance candles block entries', () => {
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

test('new entry strategy retains the existing trigger, size, window limit, and TP/SL', () => {
  assert.equal(Engine.STRATEGY.targetShares, 300);
  assert.equal(Engine.STRATEGY.entryTriggerPrice, .48);
  assert.equal(Engine.STRATEGY.maxEntriesPerWindow, 1);
  assert.equal(Engine.STRATEGY.entryDelaySeconds, 0);
  assert.equal(Engine.STRATEGY.entryCutoffSeconds, 0);
  assert.equal(Engine.STRATEGY.takeProfitBid, .99);
  assert.equal(Engine.STRATEGY.takeProfitPayout, 1);
  assert.equal(Engine.STRATEGY.stopLossBid, .01);
  assert.equal(Engine.STRATEGY.stopLossPayout, 0);
});
