'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Engine = require('../shadow-ladder/engine');
const ShadowLadderRuntime = require('../shadow-ladder/runtime');
const LedgerStore = require('../paper-ledger-store');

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
