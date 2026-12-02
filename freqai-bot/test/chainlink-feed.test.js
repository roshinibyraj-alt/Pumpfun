'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ChainlinkFeed, SOURCE, CHANNEL, STREAM_URL } = require('../shadow-ladder/chainlink-feed');

const WINDOW_START = 1_800_000_000_000;
const PREVIOUS_START = WINDOW_START - 300_000;
const SECRET_VALUES = {
  POLYMARKET_CLOB_API_KEY: 'clob-key-test',
  POLYMARKET_CLOB_API_SECRET: 'clob-secret-test',
  POLYMARKET_CLOB_API_PASSPHRASE: 'clob-passphrase-test',
  CHAINLINK_API_KEY: 'chainlink-key-test',
};

class FakeWebSocket {
  static latest = null;
  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    this.sent = [];
    this.readyState = 0;
    FakeWebSocket.latest = this;
  }
  addEventListener(name, handler) {
    const rows = this.listeners.get(name) || [];
    rows.push(handler);
    this.listeners.set(name, rows);
  }
  emit(name, data = {}) {
    for (const handler of this.listeners.get(name) || []) handler(data);
  }
  send(frame) { this.sent.push(JSON.parse(frame)); }
  open() { this.readyState = 1; this.emit('open'); }
  message(frame) { this.emit('message', { data: JSON.stringify(frame) }); }
  close() { this.readyState = 3; this.emit('close'); }
}

function feedWithSocket(now = () => WINDOW_START + 1000) {
  const feed = new ChainlinkFeed({
    env: SECRET_VALUES,
    WebSocketImpl: FakeWebSocket,
    now,
  });
  feed.start();
  const socket = FakeWebSocket.latest;
  socket.open();
  return { feed, socket };
}

test('missing PolyBolt credentials fail closed without opening a socket', () => {
  let constructed = false;
  class NoSocket {
    constructor() { constructed = true; }
  }
  const feed = new ChainlinkFeed({ env: {}, WebSocketImpl: NoSocket });

  feed.start();

  assert.equal(feed.snapshot().status, 'MISSING_CREDENTIALS');
  assert.equal(feed.snapshot().subscribed, false);
  assert.equal(constructed, false);
  assert.doesNotMatch(JSON.stringify(feed.snapshot()), /test-key|test-secret|passphrase/);
});

test('credentials removed before socket open do not cause reconnect churn', () => {
  const env = { ...SECRET_VALUES };
  const feed = new ChainlinkFeed({ env, WebSocketImpl: FakeWebSocket });
  feed.start();
  const socket = FakeWebSocket.latest;
  delete env.CHAINLINK_API_KEY;
  socket.open();
  socket.close();

  assert.equal(feed.snapshot().status, 'MISSING_CREDENTIALS');
  assert.equal(feed.reconnectTimer, null);
  feed.stop();
});

test('authenticates then subscribes only to Chainlink BTC/USD prices', () => {
  const { feed, socket } = feedWithSocket();

  assert.equal(socket.url, STREAM_URL);
  assert.equal(socket.sent.length, 1);
  assert.deepEqual(socket.sent[0], {
    op: 'auth',
    rid: 'chainlink-auth',
    auth: {
      apiKey: SECRET_VALUES.POLYMARKET_CLOB_API_KEY,
      secret: SECRET_VALUES.POLYMARKET_CLOB_API_SECRET,
      passphrase: SECRET_VALUES.POLYMARKET_CLOB_API_PASSPHRASE,
    },
    chainlink_api_key: SECRET_VALUES.CHAINLINK_API_KEY,
  });
  assert.doesNotMatch(JSON.stringify(feed.snapshot()), /test-key|test-secret|passphrase/);

  socket.message({ op: 'authed', rid: 'chainlink-auth' });

  assert.equal(socket.sent.length, 2);
  assert.deepEqual(socket.sent[1], {
    op: 'subscribe',
    rid: 'chainlink-btcusd',
    subscriptions: [{
      channel: CHANNEL,
      filter: { symbol: 'btcusd', provider: 'chainlink' },
    }],
  });
});

test('builds the previous closed candle from a complete Chainlink snapshot', () => {
  const { feed, socket } = feedWithSocket();
  socket.message({ op: 'authed' });
  socket.message({ op: 'subscribed', rid: 'chainlink-btcusd' });
  socket.message({
    channel: CHANNEL,
    snapshot: true,
    payload: {
      symbol: 'btcusd',
      source: 'chainlink',
      data: [
        { timestamp: PREVIOUS_START + 1000, full_accuracy_value: '100.125' },
        { timestamp: PREVIOUS_START + 299_000, full_accuracy_value: '101.25' },
      ],
    },
  });

  assert.deepEqual(feed.previousClosedCandle(WINDOW_START), {
    start: PREVIOUS_START,
    end: WINDOW_START,
    open: 100.125,
    high: 101.25,
    low: 100.125,
    close: 101.25,
    color: 'GREEN',
    source: SOURCE,
    complete: true,
    ticks: 2,
  });
});

test('wrong source, symbol, incomplete coverage, and stale ticks cannot provide a signal', () => {
  let now = WINDOW_START + 1000;
  const { feed, socket } = feedWithSocket(() => now);
  socket.message({ op: 'authed' });
  socket.message({ op: 'subscribed' });
  const add = (symbol, source, data) => socket.message({
    channel: CHANNEL, payload: { symbol, source, data },
  });

  add('btcusd', 'binance', [
    { timestamp: PREVIOUS_START + 1000, value: 100 },
    { timestamp: PREVIOUS_START + 299_000, value: 101 },
  ]);
  assert.equal(feed.previousClosedCandle(WINDOW_START), null);

  add('btcusd', 'chainlink', [
    { timestamp: PREVIOUS_START + 40_000, value: 100 },
    { timestamp: PREVIOUS_START + 299_000, value: 99 },
  ]);
  assert.equal(feed.previousClosedCandle(WINDOW_START), null);

  add('btcusd', 'chainlink', [
    { timestamp: WINDOW_START + 500, value: 102 },
  ]);
  now = WINDOW_START + 20_000;
  assert.equal(feed.previousClosedCandle(WINDOW_START), null);
});

test('red and doji candle colors are derived from Chainlink prices only', () => {
  const red = feedWithSocket();
  red.socket.message({ op: 'authed' });
  red.socket.message({ op: 'subscribed' });
  red.socket.message({
    channel: CHANNEL,
    payload: {
      symbol: 'btcusd', source: 'chainlink',
      data: [
        { timestamp: PREVIOUS_START + 1000, value: 101 },
        { timestamp: WINDOW_START - 1000, value: 100 },
      ],
    },
  });
  assert.equal(red.feed.previousClosedCandle(WINDOW_START).color, 'RED');

  const nextStart = WINDOW_START + 300_000;
  const doji = feedWithSocket(() => nextStart + 1000);
  doji.socket.message({ op: 'authed' });
  doji.socket.message({ op: 'subscribed' });
  doji.socket.message({
    channel: CHANNEL,
    payload: {
      symbol: 'btcusd', source: 'chainlink',
      data: [
        { timestamp: WINDOW_START + 1000, value: 100 },
        { timestamp: nextStart - 1000, value: 100 },
      ],
    },
  });
  assert.equal(doji.feed.previousClosedCandle(nextStart).color, 'DOJI');
});
