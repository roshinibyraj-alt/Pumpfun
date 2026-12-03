'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Engine = require('../shadow-ladder/engine');
const ShadowLadderRuntime = require('../shadow-ladder/runtime');
const LedgerStore = require('../paper-ledger-store');
const START = 1_800_000_000_000;

test('shadow history reset archives once, starts fresh, and survives restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-reset-'));
  const directory = path.join(root, 'shadow');
  const store = new LedgerStore(path.join(directory, 'ledger.json'));
  const prior = new Engine().export();
  prior.cash = 2800;
  prior.positions = [{ id: 'prior-position', status: 'RESOLVED_LOSS' }];
  await store.save(prior);
  const main = { applyBook() {}, marketData: { getMarket: async () => null, resolvedWinner: () => null } };

  try {
    const first = new ShadowLadderRuntime(main, { directory, historyResetRequestId: 'test-reset-1' });
    await first.start();
    assert.equal(first.engine.cash, 3000);
    assert.equal(first.engine.positions.length, 0);
    await first.stop();

    const saved = store.load();
    assert.equal(saved.historyResetRequestId, 'test-reset-1');
    assert.equal(saved.positions.length, 0);
    assert.equal(fs.readdirSync(directory).filter(name => name.includes('.archive-')).length, 1);

    const second = new ShadowLadderRuntime(main, { directory, historyResetRequestId: 'test-reset-1' });
    await second.start();
    assert.equal(second.engine.cash, 3000);
    assert.equal(second.engine.positions.length, 0);
    await second.stop();
    assert.equal(fs.readdirSync(directory).filter(name => name.includes('.archive-')).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('switching from a legacy strategy archives its ledger and starts fresh independent boxes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-strategy-migration-'));
  const directory = path.join(root, 'shadow');
  const store = new LedgerStore(path.join(directory, 'ledger.json'));
  const prior = new Engine().export();
  prior.strategyId = 'pumpfun-shadow-binance-measured-wick-flat300-max048-immediate-v9';
  prior.historyResetRequestId = ShadowLadderRuntime.HISTORY_RESET_REQUEST_ID;
  prior.positions = [{
    id: 'legacy-position', side: 'UP', status: 'RESOLVED_LOSS',
    initialShares: 50, remainingShares: 0, cost: 25, entryFees: .625,
    proceeds: 0, exitProceeds: 0, exitFees: 0, feeRate: .05,
    feeExponent: 1, realizedPnl: -25.625,
  }];
  prior.cash = 2974.375;
  await store.save(prior);
  const main = { applyBook() {}, marketData: { getMarket: async () => null, resolvedWinner: () => null } };

  try {
    const runtime = new ShadowLadderRuntime(main, { directory, now: () => START });
    await runtime.start();
    assert.equal(runtime.engine.cash, 3000);
    assert.equal(runtime.engine.positions.length, 0);
    assert.equal(runtime.engine.historyReset.archived, true);
    assert.equal(runtime.engine.historyReset.previousStrategyId, 'pumpfun-shadow-binance-measured-wick-flat300-max048-immediate-v9');
    assert.equal(runtime.engine.historyReset.previousPositions, 1);
    assert.equal(runtime.engine.snapshot().strategy.id, Engine.STRATEGY.id);
    assert.equal(runtime.engine.snapshot().strategy.nextBetShares, 300);
    assert.equal(runtime.engine.betCycle.nextMultiplier, 1);
    assert.equal(fs.readdirSync(directory).filter(name => name.includes('.archive-')).length, 1);

    await runtime.stop();
    const saved = store.load();
    assert.equal(saved.strategyId, Engine.STRATEGY.id);
    assert.equal(saved.cash, 3000);
    assert.equal(saved.positions.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the new reset archives the v14 shadow ledger and starts v15 at $3000', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-win-flip-reset-'));
  const directory = path.join(root, 'shadow');
  const store = new LedgerStore(path.join(directory, 'ledger.json'));
  const oldId = 'pumpfun-shadow-btc-5m-candle-color-alternating-double-under045-v14';
  const oldResetId = 'shadow-btc-5m-candle-color-alternating-double-reset-v1';
  const prior = new Engine().export();
  prior.strategyId = oldId;
  prior.historyResetRequestId = oldResetId;
  prior.cash = 3193.16454;
  prior.positions = Array.from({ length: 42 }, (_, i) => ({
    id: `old-${i + 1}`, side: i % 2 ? 'UP' : 'DOWN', status: 'CLOSED_SL',
  }));
  await store.save(prior);
  const main = { applyBook() {}, untouched: { marker: true },
    marketData: { getMarket: async () => null, resolvedWinner: () => null } };
  const runtime = new ShadowLadderRuntime(main, { directory, now: () => START + 60000 });

  try {
    await runtime.start();
    assert.equal(runtime.failedStartup, undefined);
    assert.equal(runtime.engine.cash, 3000);
    assert.equal(runtime.engine.positions.length, 0);
    assert.equal(runtime.engine.historyReset.archived, true);
    assert.equal(runtime.engine.historyReset.previousStrategyId, oldId);
    assert.equal(runtime.engine.historyReset.previousPositions, 42);
    assert.equal(runtime.engine.historyReset.previousCash, 3193.16454);
    assert.equal(runtime.engine.historyReset.requestId, ShadowLadderRuntime.HISTORY_RESET_REQUEST_ID);
    assert.equal(runtime.engine.signalCycle.nextMode, 'FOLLOW_SIGNAL');
    await runtime.stop();

    const saved = store.load();
    assert.equal(saved.cash, 3000);
    assert.equal(saved.strategyId, Engine.STRATEGY.id);
    assert.equal(saved.historyResetRequestId, ShadowLadderRuntime.HISTORY_RESET_REQUEST_ID);
    assert.equal(saved.positions.length, 0);
    const archives = fs.readdirSync(directory).filter(name => name.includes('.archive-'));
    assert.equal(archives.length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, archives[0]), 'utf8')), prior);
    assert.deepEqual(main.untouched, { marker: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('independent-box reset archives the prior shadow ledger and creates fresh $3000 capital', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-binance-reset-'));
  const directory = path.join(root, 'shadow');
  const store = new LedgerStore(path.join(directory, 'ledger.json'));
  const prior = new Engine().export();
  prior.strategyId = 'pumpfun-shadow-binance-color-recovery-300-100x5-peak-v10';
  prior.historyResetRequestId = 'shadow-binance-color-recovery-ladder-reset-v1';
  prior.positions = [{
    id: 'old-open-paper-position', side: 'UP', status: 'OPEN',
    initialShares: 50, remainingShares: 50,
    cost: 25, entryFees: .625, proceeds: 0, exitFees: 0,
    feeRate: .05, feeExponent: 1,
  }];
  prior.cash = 2974.375;
  await store.save(prior);
  const main = { applyBook() {}, marketData: { getMarket: async () => null, resolvedWinner: () => null } };

  try {
    const runtime = new ShadowLadderRuntime(main, { directory, now: () => START });
    await runtime.start();
    assert.equal(runtime.engine.cash, 3000);
    assert.equal(runtime.engine.positions.length, 0);
    assert.equal(runtime.engine.historyReset.requestId, ShadowLadderRuntime.HISTORY_RESET_REQUEST_ID);
    assert.equal(runtime.engine.historyReset.archived, true);
    assert.equal(runtime.engine.historyReset.previousPositions, 1);
    assert.equal(runtime.engine.snapshot().strategy.nextBetShares, 300);
    assert.equal(runtime.engine.betCycle.nextMultiplier, 1);
    assert.equal(fs.readdirSync(directory).filter(name => name.includes('.archive-')).length, 1);
    await runtime.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runtime passes only the matching previous completed Binance candle to the engine', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-candle-runtime-'));
  let now = START;
  const candle = { start: START - 300000, closeAt: START - 1, open: 100, close: 101 };
  const feed = { historyStatus: 'READY', candles: [candle], error: null };
  const main = { applyBook() {}, marketData: { getMarket: async () => null, resolvedWinner: () => null } };
  const runtime = new ShadowLadderRuntime(main, { directory: root, now: () => now, binanceFeed: feed });
  const market = { id: `btc-${START}`, start: START, end: START + 300000,
    tokens: { UP: `up-${START}`, DOWN: `down-${START}` }, feesEnabled: true,
    feeSchedule: { rate: .05, exponent: 1 } };
  const record = (at, side) => ({
    market, marketStatus: 'OPEN',
    quotes: { [side]: {
      tokenId: market.tokens[side], marketId: market.id, windowStart: market.start,
      updatedAt: at, bestBid: .43, bestAsk: .44,
      bids: [{ price: .43, size: 900 }], asks: [{ price: .44, size: 900 }],
    } },
  });

  try {
    assert.equal(runtime.previousClosedCandle(market), candle);
    feed.candles = [{ ...candle, start: START - 600000 }];
    assert.equal(runtime.previousClosedCandle(market), null, 'a mismatched earlier candle is not used');
    feed.candles = [{ ...candle, closeAt: START }];
    assert.equal(runtime.previousClosedCandle(market), null, 'a candle not closed before the window is rejected');
    feed.candles = [candle];

    await runtime.start();
    main.applyBook(record(now, 'DOWN'), 'DOWN');
    assert.equal(runtime.engine.windows[String(START)].pendingBySide.DOWN, null);
    main.applyBook(record(now, 'UP'), 'UP');
    assert.equal(runtime.engine.windows[String(START)].pendingBySide.UP.side, 'UP');
    now += 500;
    main.applyBook(record(now, 'UP'), 'UP');
    assert.equal(runtime.engine.positions.length, 1);
    assert.equal(runtime.engine.positions[0].side, 'UP');
    assert.equal(runtime.snapshot().candleFeed.status, 'READY');
    assert.equal(runtime.snapshot().candleFeed.source,
      'Binance BTCUSDT previous completed 5-minute candle');
    await runtime.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
