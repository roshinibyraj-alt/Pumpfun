'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BinanceClosedCandleFeed } = require('./binance-closed-candle-feed.cjs');

function candle(start, open, close) {
  return {
    start,
    end: start + 300_000,
    open,
    close,
    closeAt: start + 299_999,
    source: 'TEST',
    receivedAt: start + 300_000,
  };
}

test('Binance candle gate maps green to UP and red to DOWN', () => {
  const feed = new BinanceClosedCandleFeed({ WebSocketImpl: null });
  feed.mergeClosedCandle(candle(0, 100, 101));
  feed.mergeClosedCandle(candle(300_000, 101, 100));
  assert.equal(feed.gateForWindow(300_000).allowedSide, 'UP');
  assert.equal(feed.gateForWindow(600_000).allowedSide, 'DOWN');
});

test('doji candle inverts the immediately preceding color; consecutive dojis block both sides', () => {
  const feed = new BinanceClosedCandleFeed({ WebSocketImpl: null });
  feed.mergeClosedCandle(candle(0, 100, 101));
  feed.mergeClosedCandle(candle(300_000, 101, 101));
  assert.equal(feed.gateForWindow(600_000).status, 'DOJI_AFTER_GREEN');
  assert.equal(feed.gateForWindow(600_000).allowedSide, 'DOWN');
  feed.mergeClosedCandle(candle(600_000, 101, 101));
  assert.equal(feed.gateForWindow(900_000).status, 'DOJI_WITHOUT_PRIOR_DIRECTION');
  assert.equal(feed.gateForWindow(900_000).allowedSide, null);
});

test('missing exact previous candle stays unresolved rather than using a stale candle', () => {
  const feed = new BinanceClosedCandleFeed({ WebSocketImpl: null });
  feed.mergeClosedCandle(candle(0, 100, 101));
  assert.equal(feed.gateForWindow(900_000).resolved, false);
});

test('history seed ignores the currently open 5-minute candle', async () => {
  const feed = new BinanceClosedCandleFeed({
    WebSocketImpl: null,
    now: () => 600_000,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return [
          [0, '100', '102', '99', '101', '1', 299_999],
          [300_000, '101', '102', '99', '100', '1', 599_999],
          [600_000, '100', '103', '99', '102', '1', 899_999],
        ];
      },
    }),
  });
  await feed.refreshHistory();
  assert.equal(feed.candles.length, 2);
  assert.equal(feed.gateForWindow(600_000).allowedSide, 'DOWN');
});

test('only final 5-minute WebSocket klines enter the gate history', () => {
  const feed = new BinanceClosedCandleFeed({ WebSocketImpl: null, now: () => 600_000 });
  const message = closed => JSON.stringify({
    e: 'kline',
    s: 'BTCUSDT',
    k: { i: '5m', x: closed, t: 0, T: 299_999, o: '100', c: '101' },
  });
  feed.handleMessage(message(false));
  assert.equal(feed.candles.length, 0);
  feed.handleMessage(message(true));
  assert.equal(feed.gateForWindow(300_000).allowedSide, 'UP');
});
