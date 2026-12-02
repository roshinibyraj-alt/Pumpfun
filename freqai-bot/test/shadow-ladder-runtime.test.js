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

test('strategy migration preserves the existing shadow ledger without archiving or resetting it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-strategy-migration-'));
  const directory = path.join(root, 'shadow');
  const store = new LedgerStore(path.join(directory, 'ledger.json'));
  const prior = new Engine().export();
  prior.strategyId = 'pumpfun-shadow-binance-measured-wick-flat300-max048-immediate-v9';
  prior.historyResetRequestId = ShadowLadderRuntime.HISTORY_RESET_REQUEST_ID;
  prior.historyReset = { requestId: prior.historyResetRequestId, at: START - 10_000,
    archived: true, archiveFile: 'prior-paper-history.json', initialCapital: 3000 };
  prior.windows[String(START - 300_000)] = {
    start: START - 300_000, pending: { side: 'DOWN', at: START - 280_000 },
    ai: { action: 'BUY', side: 'DOWN' }, priceHistory: [{ at: START, price: 1 }],
  };
  prior.positions = [{
    id: 'legacy-position', side: 'UP', status: 'CLOSED_TP',
    initialShares: 50, remainingShares: 0,
    cost: 25, entryFees: .625, proceeds: 50, exitFees: 0,
    feeRate: .05, feeExponent: 1, realizedPnl: 24.375,
  }];
  prior.cash = 3024.375;
  await store.save(prior);
  const main = { applyBook() {}, marketData: { getMarket: async () => null, resolvedWinner: () => null } };

  try {
    const runtime = new ShadowLadderRuntime(main, { directory, now: () => START });
    await runtime.start();
    assert.equal(runtime.engine.cash, 3024.375);
    assert.equal(runtime.engine.positions.length, 1);
    assert.equal(runtime.engine.positions[0].id, 'legacy-position');
    assert.equal(runtime.engine.historyReset.at, START - 10_000);
    assert.equal(runtime.engine.snapshot().strategy.id, Engine.STRATEGY.id);
    assert.match(runtime.engine.events[0].type, /STRATEGY_MIGRATION/);
    assert.equal(runtime.engine.windows[String(START - 300_000)].pending, null);
    assert.equal(Object.hasOwn(runtime.engine.windows[String(START - 300_000)], 'ai'), false);
    assert.equal(fs.readdirSync(directory).filter(name => name.includes('.archive-')).length, 0);

    await runtime.stop();
    const saved = store.load();
    assert.equal(saved.strategyId, Engine.STRATEGY.id);
    assert.equal(saved.cash, 3024.375);
    assert.equal(saved.positions.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('strict-$0.45 strategy reset archives the prior shadow ledger and creates a fresh account', async () => {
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
    assert.equal(runtime.engine.historyReset.requestId, 'shadow-binance-color-recovery-ladder-under045-reset-v1');
    assert.equal(runtime.engine.historyReset.archived, true);
    assert.equal(runtime.engine.historyReset.previousPositions, 1);
    assert.equal(fs.readdirSync(directory).filter(name => name.includes('.archive-')).length, 1);
    await runtime.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
