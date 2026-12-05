'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ExchangeFlowFeed = require('../exchange-flow-feed');

const NOW = Date.UTC(2026, 11, 5, 12, 2, 15);
const OKX_SPEC = {
  instrumentId: 'BTC-USDT-SWAP',
  contractType: 'linear',
  contractValueCurrency: 'BTC',
  baseUnitsPerContract: 0.01,
};

class FakeSocket {
  static OPEN = 1;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    FakeSocket.instances.push(this);
  }

  addEventListener(name, callback) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(callback);
  }

  emit(name, event = {}) {
    for (const callback of this.listeners.get(name) || []) callback(event);
  }

  open() {
    this.readyState = FakeSocket.OPEN;
    this.emit('open');
  }

  message(value) {
    this.emit('message', { data: JSON.stringify(value) });
  }

  send(value) {
    this.sent.push(value);
  }

  close() {
    this.readyState = 3;
    this.emit('close', { code: 1000 });
  }
}

function okxMetadataResponse() {
  return {
    ok: true,
    json: async () => ({
      code: '0',
      data: [{
        instId: 'BTC-USDT-SWAP',
        ctType: 'linear',
        ctValCcy: 'BTC',
        ctVal: '0.01',
      }],
    }),
  };
}

test('Bybit linear trade parser normalizes side, notional, timestamp, and venue ID', () => {
  const [trade] = ExchangeFlowFeed.parseBybitTrades({
    topic: 'publicTrade.BTCUSDT',
    data: [{
      s: 'BTCUSDT', i: 'bybit-1', S: 'Buy', p: '50000', v: '1.2', T: NOW - 200,
    }],
  }, NOW);
  assert.equal(trade.side, 'buy');
  assert.equal(trade.notionalUsd, 60_000);
  assert.equal(trade.eventAt, NOW - 200);
  assert.equal(trade.source, 'bybit');
  assert.equal(trade.id, 'bybit:bybit-1');
});

test('Binance USD-M raw trade buyer-maker flag maps to taker side', () => {
  const [sell] = ExchangeFlowFeed.parseBinanceTrade({
    e: 'trade', s: 'BTCUSDT', t: 7, p: '50000', q: '12', T: NOW - 100, m: true,
  }, NOW);
  const [buy] = ExchangeFlowFeed.parseBinanceTrade({
    e: 'trade', s: 'BTCUSDT', t: 8, p: '50000', q: '12', T: NOW - 90, m: false,
  }, NOW);
  assert.equal(sell.side, 'sell');
  assert.equal(buy.side, 'buy');
  assert.equal(sell.notionalUsd, 600_000);
  assert.equal(sell.id, 'binance:7');
});

test('OKX swap trade notional uses validated BTC contract units and rejects unknown units', () => {
  const message = {
    arg: { channel: 'trades', instId: 'BTC-USDT-SWAP' },
    data: [{
      instId: 'BTC-USDT-SWAP', tradeId: 'okx-1', side: 'buy',
      px: '50000', sz: '120', ts: String(NOW - 250),
    }],
  };
  const [trade] = ExchangeFlowFeed.parseOkxTrades(message, NOW, OKX_SPEC);
  assert.equal(trade.notionalUsd, 60_000);
  assert.equal(trade.side, 'buy');
  assert.deepEqual(ExchangeFlowFeed.parseOkxTrades(message, NOW, null), []);
  assert.deepEqual(ExchangeFlowFeed.parseOkxTrades(message, NOW, {
    ...OKX_SPEC, contractType: 'inverse',
  }), []);
});

test('OKX contract metadata lookup requires a linear BTC-valued swap', async () => {
  const spec = await ExchangeFlowFeed.fetchOkxContractSpec(async (url) => {
    assert.match(String(url), /instId=BTC-USDT-SWAP/);
    return okxMetadataResponse();
  });
  assert.equal(spec.baseUnitsPerContract, 0.01);
  await assert.rejects(() => ExchangeFlowFeed.fetchOkxContractSpec(async () => ({
    ok: true,
    json: async () => ({
      code: '0',
      data: [{
        instId: 'BTC-USDT-SWAP',
        ctType: 'inverse',
        ctValCcy: 'USD',
        ctVal: '100',
      }],
    }),
  })), /refusing|supported linear BTC contract unit/i);
});

test('feed aggregates live venue buckets, suppresses duplicates, and marks flow as a paper signal input', async () => {
  FakeSocket.instances = [];
  const feed = new ExchangeFlowFeed({
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => okxMetadataResponse(),
    now: () => NOW,
  });
  await feed.start();
  assert.equal(FakeSocket.instances.length, 3);

  const bybit = FakeSocket.instances.find((socket) => socket.url.includes('bybit'));
  const binance = FakeSocket.instances.find((socket) => socket.url.includes('binance'));
  const okx = FakeSocket.instances.find((socket) => socket.url.includes('okx'));
  for (const socket of [bybit, binance, okx]) socket.open();
  bybit.message({ op: 'subscribe', success: true });
  okx.message({ event: 'subscribe' });

  const bybitTrade = {
    topic: 'publicTrade.BTCUSDT',
    data: [{ s: 'BTCUSDT', i: 'b-1', S: 'Sell', p: '50000', v: '1.2', T: NOW - 10_500 }],
  };
  bybit.message(bybitTrade);
  bybit.message(bybitTrade);
  binance.message({
    e: 'trade', s: 'BTCUSDT', t: 90, p: '50000', q: '12', T: NOW - 10_400, m: false,
  });
  okx.message({
    arg: { channel: 'trades', instId: 'BTC-USDT-SWAP' },
    data: [{ instId: 'BTC-USDT-SWAP', tradeId: 'o-1', side: 'buy', px: '50000', sz: '120', ts: String(NOW - 100) }],
  });

  const state = feed.snapshot();
  assert.match(binance.url, /@trade$/);
  assert.equal(state.mode, 'LOCAL_CROSS_EXCHANGE_COMPARISON');
  assert.equal(state.status, 'CONNECTED');
  assert.equal(state.currentBucket.display.buysUsd, 660_000);
  assert.equal(state.currentBucket.display.sellsUsd, 60_000);
  assert.equal(state.currentBucket.signal.buysUsd, 600_000);
  assert.equal(state.currentBucket.eventCount, 3);
  assert.equal(state.signalInput, true);
  assert.equal(state.signalBuckets[2].buysUsd, 600_000);
  assert.equal(state.signalBuckets[2].sellsUsd, 60_000);
  assert.equal(state.ordersEnabled, false);
  assert.equal(state.venues.find((venue) => venue.id === 'bybit').eventCount, 1);
  assert.equal(state.venues.find((venue) => venue.id === 'binance').connected, true);
  assert.equal(state.venues.find((venue) => venue.id === 'okx').latencySampleCount, 1);
  feed.stop();
});

test('stale venue is not reported as zero-valued live flow', async () => {
  FakeSocket.instances = [];
  let now = NOW;
  const feed = new ExchangeFlowFeed({
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => okxMetadataResponse(),
    now: () => now,
    staleAfterMs: 30_000,
  });
  await feed.start();
  const bybit = FakeSocket.instances.find((socket) => socket.url.includes('bybit'));
  bybit.open();
  bybit.message({ op: 'subscribe', success: true });
  now += 31_000;
  const state = feed.snapshot();
  const venue = state.venues.find((row) => row.id === 'bybit');
  assert.equal(venue.status, 'STALE');
  assert.equal(venue.connected, false);
  assert.equal(state.status, 'UNAVAILABLE');
  feed.stop();
});
