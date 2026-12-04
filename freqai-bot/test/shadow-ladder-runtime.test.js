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

test('the $0.70 entry cap sweeps eligible depth without consuming a higher ask', () => {
  const plan = Engine.entryPlan({
    asks: [
      { price: .69, size: 100 },
      { price: .70, size: 500 },
      { price: .71, size: 500 },
    ],
  }, 1000, { rate: .05, exponent: 1 }, {}, 600, Engine.STRATEGY.maxEntryPrice);

  assert.equal(Engine.STRATEGY.entryTriggerPrice, .70);
  assert.equal(Engine.STRATEGY.maxEntryPrice, .70);
  assert.equal(plan.shares, 600);
  assert.deepEqual(plan.fills.map(fill => fill.price), [.69, .70]);
  assert.ok(plan.fills.every(fill => fill.price <= .70));

  const aboveCap = Engine.entryPlan({ asks: [{ price: .71, size: 1000 }] },
    1000, { rate: .05, exponent: 1 }, {}, 300, Engine.STRATEGY.maxEntryPrice);
  assert.equal(aboveCap, null);
});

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

test('the new reset archives the prior shadow ledger and starts chart-exhaustion v18 at $3000', async () => {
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
    assert.equal(runtime.engine.snapshot().strategy.id,
      'pumpfun-shadow-btc-human-exhaustion-live5m-cap070-v18');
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

test('v17 cap-only ledger migrates to v18 without archive, reset, or changing the loss cycle', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-cap-migration-'));
  const directory = path.join(root, 'shadow');
  const store = new LedgerStore(path.join(directory, 'ledger.json'));
  const prior = new Engine().export();
  prior.strategyId = 'pumpfun-shadow-btc-human-exhaustion-live5m-cap045-v17';
  prior.historyResetRequestId = ShadowLadderRuntime.HISTORY_RESET_REQUEST_ID;
  prior.cash = 2974.896;
  prior.positions = [{
    id: 'directional-prior-loss', side: 'DOWN', status: 'CLOSED_SL',
    windowStart: START - 300000, windowEnd: START,
    initialShares: 300, remainingShares: 0,
    cost: 24, entryFees: 1.104, proceeds: 0, exitProceeds: 0, exitFees: 0,
    feeRate: .05, feeExponent: 1, realizedPnl: -25.104,
  }];
  prior.betCycle = {
    tradeSequence: 1, nextMultiplier: 2, lastMultiplier: 1,
    lastShares: 300, lastSide: 'DOWN', lastAt: START - 1000,
  };
  prior.historyReset = { requestId: ShadowLadderRuntime.HISTORY_RESET_REQUEST_ID,
    at: START - 60_000, archived: true, previousPositions: 0, initialCapital: 3000 };
  await store.save(prior);
  const main = { applyBook() {}, marketData: { getMarket: async () => null, resolvedWinner: () => null } };
  const runtime = new ShadowLadderRuntime(main, { directory, now: () => START + 60_000 });

  try {
    await runtime.start();
    const state = runtime.engine.snapshot();
    assert.equal(state.account.cash, 2974.896);
    assert.equal(state.account.closedTrades, 1);
    assert.equal(state.account.losses, 1);
    assert.equal(state.strategy.id, 'pumpfun-shadow-btc-human-exhaustion-live5m-cap070-v18');
    assert.equal(state.strategy.entryTriggerPrice, .70);
    assert.equal(state.strategy.maxEntryPrice, .70);
    assert.equal(state.strategy.nextBetShares, 300);
    assert.equal(state.betCycle.nextMultiplier, 1);
    assert.equal(runtime.engine.historyReset.at, START - 60_000);
    assert.equal(runtime.engine.historyReset.requestId, ShadowLadderRuntime.HISTORY_RESET_REQUEST_ID);
    assert.equal(runtime.engine.historyReset.archived, true);
    assert.equal(fs.readdirSync(directory).filter(name => name.includes('.archive-')).length, 0);

    await runtime.stop();
    const saved = store.load();
    assert.equal(saved.strategyId, state.strategy.id);
    assert.equal(saved.historyResetRequestId, prior.historyResetRequestId);
    assert.equal(saved.cash, 2974.896);
    assert.equal(saved.positions.length, 1);
    assert.equal(saved.betCycle.nextMultiplier, 1);
    assert.equal(fs.readdirSync(directory).filter(name => name.includes('.archive-')).length, 0);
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

test('runtime passes live chart context to the engine and blocks while history warms', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-chart-runtime-'));
  let now = START;
  const feed = {
    status: 'CONNECTED', fractalHistoryStatus: 'READY',
    fractalCandles: [], currentCandle: { start: START, open: 100, high: 100, low: 100, close: 100 },
    directionalHistory: [{ at: START, price: 100 }],
    price: 100, tickAt: START, tradeFlow: () => ({ imbalance: 0, tradeCount: 0 }),
  };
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
    await runtime.start();
    main.applyBook(record(now, 'DOWN'), 'DOWN');
    assert.equal(runtime.engine.windows[String(START)].pendingBySide.DOWN, null);
    main.applyBook(record(now, 'UP'), 'UP');
    assert.equal(runtime.engine.windows[String(START)].pendingBySide.UP, null);
    assert.equal(runtime.engine.windows[String(START)].chartSignal.status, 'WARMING');
    now += 500;
    main.applyBook(record(now, 'UP'), 'UP');
    assert.equal(runtime.engine.positions.length, 0);
    assert.equal(runtime.snapshot().chartFeed.status, 'WARMING');
    assert.match(runtime.snapshot().market.signal.reason, /at least one hour/i);
    await runtime.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
