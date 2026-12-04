'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregateCandles, calculateChartSignal } = require('../shadow-ladder/chart-signal');

const MINUTE = 60_000;
const FIFTEEN = 15 * MINUTE;
const ANCHOR = 1_800_000_000_000;

function chartInput(side = 'UP', overrides = {}) {
  const base = Math.floor((ANCHOR - 132 * MINUTE) / FIFTEEN) * FIFTEEN;
  const now = base + 132 * MINUTE + 30_000;
  const candles = [];
  const priceAt = index => {
    if (side === 'UP') {
      if (index < 100) return 100;
      if (index <= 119) return 100 - (index - 100) * .075;
      return 98.575 - (index - 119) * .055;
    }
    if (index < 100) return 200;
    if (index <= 119) return 200 + (index - 100) * .075;
    return 201.425 + (index - 119) * .09;
  };
  for (let index = 0; index < 132; index++) {
    const open = priceAt(index - 1);
    const close = priceAt(index);
    const high = Math.max(open, close) + .005;
    const low = Math.min(open, close) - .005;
    const start = base + index * MINUTE;
    candles.push({
      openTime: start, closeTime: start + MINUTE - 1,
      open, high, low, close, volume: 10, closed: true,
    });
  }
  const price = side === 'UP' ? 98.20 : 202.20;
  const currentStart = Math.floor(now / (5 * MINUTE)) * 5 * MINUTE;
  const currentOpen = side === 'UP' ? price * 1.005 : price * .995;
  const microExtreme = side === 'UP' ? 98.15 : 202.40;
  const flow = side === 'UP'
    ? { imbalance: .2, tradeCount: 5 }
    : { imbalance: -.2, tradeCount: 5 };
  return {
    now,
    input: {
      feedStatus: 'READY', streamStatus: 'CONNECTED',
      tickAt: now, price, minuteCandles: candles,
      currentCandle: {
        start: currentStart, open: currentOpen,
        high: Math.max(currentOpen, price), low: Math.min(currentOpen, price),
      },
      priceHistory: [
        { at: now - 30_000, price: microExtreme },
        { at: now, price },
      ],
      tradeFlow: flow,
      ...overrides,
    },
  };
}

test('aggregates complete aligned 1m candles and excludes incomplete groups', () => {
  const now = Math.floor(1800000000000 / FIFTEEN) * FIFTEEN;
  const rows = Array.from({ length: 16 }, (_, i) => ({
    start: now + i * MINUTE,
    open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i,
    volume: 2,
  }));
  const grouped = aggregateCandles(rows, FIFTEEN, now + 15 * MINUTE);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].open, 100);
  assert.equal(grouped[0].close, 114.5);
  assert.equal(grouped[0].volume, 30);
});

test('5m move uses only the active live 5m candle, not three 5m candles', () => {
  const { now, input } = chartInput('UP');
  input.currentCandle.open = input.price;
  const result = calculateChartSignal(input, now);
  assert.equal(result.move5mPct, 0);
  assert.equal(result.status, 'NEUTRAL');
});

test('READY UP requires a support selloff, live rebound, and positive aggressor flow', () => {
  const { now, input } = chartInput('UP');
  const result = calculateChartSignal(input, now);
  assert.equal(result.status, 'READY');
  assert.equal(result.side, 'UP');
  assert.equal(result.setup, 'SELL_OFF_EXHAUSTION');
  assert.ok(result.nearSupport);
  assert.ok(result.move5mPct <= -.0025);
  assert.ok(Math.abs(result.move5mPct - (input.price / input.currentCandle.open - 1)) < 1e-12);
  assert.ok(result.reboundFrom60sLowPct >= .00035);
  assert.ok(result.tradeFlowImbalance5s >= .12);
});

test('READY DOWN mirrors the rally-at-resistance and seller-flow conditions', () => {
  const { now, input } = chartInput('DOWN');
  const result = calculateChartSignal(input, now);
  assert.equal(result.status, 'READY');
  assert.equal(result.side, 'DOWN');
  assert.equal(result.setup, 'RALLY_EXHAUSTION');
  assert.ok(result.nearResistance);
  assert.ok(result.move5mPct >= .0025);
  assert.ok(result.pullbackFrom60sHighPct >= .00035);
  assert.ok(result.tradeFlowImbalance5s <= -.12);
});

test('widened setup gates accept a 0.30% move within 0.50% of 15m support', () => {
  const { now, input } = chartInput('UP');
  const baseline = calculateChartSignal(input, now);
  const price = baseline.support15m * 1.005;
  input.price = price;
  input.tickAt = now;
  input.currentCandle.open = price / (1 - .003);
  input.currentCandle.high = input.currentCandle.open;
  input.currentCandle.low = price;
  input.priceHistory = [
    { at: now - 30_000, price: price * (1 - .0004) },
    { at: now, price },
  ];
  input.tradeFlow = { imbalance: .2, tradeCount: 5 };

  const result = calculateChartSignal(input, now);
  assert.equal(result.status, 'READY');
  assert.equal(result.side, 'UP');
  assert.ok(result.nearSupport);
  assert.ok(Math.abs((input.price / result.support15m - 1) - .005) < 1e-9);
  assert.ok(result.move5mPct <= -.0025 && result.move5mPct > -.0035);
});

test('a stretched move at the range edge is WATCH until live turning flow appears', () => {
  const { now, input } = chartInput('UP');
  input.tradeFlow = { imbalance: 0, tradeCount: 5 };
  const result = calculateChartSignal(input, now);
  assert.equal(result.status, 'WATCH');
  assert.equal(result.side, 'UP');
});

test('stale spot data or insufficient one-minute history never produces a side', () => {
  const stale = chartInput('UP');
  stale.input.tickAt -= 3000;
  const staleSignal = calculateChartSignal(stale.input, stale.now);
  assert.equal(staleSignal.status, 'WARMING');
  assert.equal(staleSignal.side, null);

  const shortHistory = chartInput('UP');
  shortHistory.input.minuteCandles = shortHistory.input.minuteCandles.slice(-30);
  const warming = calculateChartSignal(shortHistory.input, shortHistory.now);
  assert.equal(warming.status, 'WARMING');
  assert.match(warming.reason, /one hour/i);
});

test('flat market away from range edges remains NEUTRAL', () => {
  const { now, input } = chartInput('UP');
  input.price = 99.2;
  input.tickAt = now;
  input.priceHistory = [{ at: now, price: 99.2 }];
  input.tradeFlow = { imbalance: 0, tradeCount: 1 };
  const result = calculateChartSignal(input, now);
  assert.equal(result.status, 'NEUTRAL');
  assert.equal(result.side, null);
});
