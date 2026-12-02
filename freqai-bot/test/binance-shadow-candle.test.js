'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BinanceTickFeed = require('../binance-tick-feed');

const WINDOW_START = 1_800_000_000_000;
const NOW = WINDOW_START + 31_000;

function readyFeed(overrides = {}) {
  const feed = new BinanceTickFeed({ now: () => NOW });
  Object.assign(feed, {
    status: 'CONNECTED',
    historyStatus: 'READY',
    tickAt: NOW - 500,
    candles: [{
      start: WINDOW_START - 300_000,
      closeAt: WINDOW_START - 1,
      open: 100,
      high: 102,
      low: 99,
      close: 101,
    }],
    ...overrides,
  });
  return feed;
}

test('shadow reads the fully closed previous Binance BTCUSDT candle', () => {
  const candle = readyFeed().previousClosedCandle(WINDOW_START);
  assert.deepEqual(candle, {
    start: WINDOW_START - 300_000,
    end: WINDOW_START,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    color: 'GREEN',
    source: 'Binance BTCUSDT 5-minute candle',
    complete: true,
  });
});

test('red and doji colors come from the Binance candle open and close', () => {
  const red = readyFeed({ candles: [{
    start: WINDOW_START - 300_000, closeAt: WINDOW_START - 1,
    open: 101, high: 102, low: 99, close: 100,
  }] }).previousClosedCandle(WINDOW_START);
  const doji = readyFeed({ candles: [{
    start: WINDOW_START - 300_000, closeAt: WINDOW_START - 1,
    open: 100, high: 102, low: 99, close: 100,
  }] }).previousClosedCandle(WINDOW_START);
  assert.equal(red.color, 'RED');
  assert.equal(doji.color, 'DOJI');
});

test('missing, stale, unready, disconnected, or misaligned Binance history fails closed', () => {
  const invalid = [
    readyFeed({ historyStatus: 'WAITING' }),
    readyFeed({ status: 'RECONNECTING' }),
    readyFeed({ tickAt: NOW - 16_000 }),
    readyFeed({ candles: [] }),
    readyFeed({ candles: [{
      start: WINDOW_START - 300_000, closeAt: WINDOW_START - 2,
      open: 100, high: 102, low: 99, close: 101,
    }] }),
  ];
  for (const feed of invalid) {
    assert.equal(feed.previousClosedCandle(WINDOW_START), null);
  }
});
