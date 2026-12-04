'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const Bot = require('../independent-box-ladder-bot');
const { restoreOrResetLedger } = require('../index');

const START = 1_800_000_000_000;
const END = START + 300_000;

function fixture() {
  let now = START + 1000;
  const bot = new Bot({ now: () => now, marketData: {}, initialCapital: 1000 });
  const record = bot.records.get('BTC:5m');
  record.marketStatus = 'OPEN';
  record.market = { id: 'btc-window', slug: 'btc-window', start: START, end: END, tokens: { UP: 'up-token', DOWN: 'down-token' } };
  const setQuote = (side, at = now, bid = 0.39, ask = 0.41, size = 100, asks = null) => {
    record.quotes[side] = {
      status: 'LIVE', bestBid: bid, bestAsk: ask, bidSize: size, askSize: size,
      bids: [{ price: bid, size }], asks: asks || [{ price: ask, size }], updatedAt: at,
      tokenId: record.market.tokens[side], marketId: record.market.id, windowStart: START,
    };
  };
  setQuote('UP');
  setQuote('DOWN');
  return { bot, record, setQuote, now: () => now, setNow: value => { now = value; } };
}

function updateBoth(f, at, bid, asks) {
  f.setNow(at);
  f.setQuote('UP', at, bid, 0.41, 100, asks);
  f.setQuote('DOWN', at, bid, 0.41, 100, asks);
  f.bot.processShadowEntries(f.record);
}

test('both independent boxes post $0.40 / 100-share resting limits without a signal', () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  assert.equal(Bot.STRATEGY.id, 'pumpfun-btc5m-independent-limit-box-ladder-v1');
  assert.deepEqual(f.bot.boxOrders.map(order => [order.side, order.limitPrice, order.requestedShares]), [
    ['DOWN', 0.40, 100], ['UP', 0.40, 100],
  ]);
  assert.equal(f.bot.shadowEntries.length, 0);
  assert.equal(f.bot.reservedBoxCash(), 80);
});

test('only fresh strict-through ask depth fills, at the fixed limit, with partial fills and no maker fee', () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  updateBoth(f, START + 1500, 0.38, [{ price: 0.40, size: 100 }]);
  assert.equal(f.bot.shadowEntries.length, 0, 'equal-to-limit ask is not strict-through fill evidence');
  updateBoth(f, START + 2000, 0.38, [{ price: 0.39, size: 60 }]);
  assert.equal(f.bot.shadowEntries.length, 2);
  for (const entry of f.bot.shadowEntries) {
    assert.equal(entry.shares, 60);
    assert.equal(entry.entryPrice, 0.40);
    assert.equal(entry.totalCost, 24);
    assert.equal(entry.fees, 0);
  }
  updateBoth(f, START + 2500, 0.38, [{ price: 0.39, size: 100 }]);
  for (const entry of f.bot.shadowEntries) assert.equal(entry.shares, 100);
  assert.equal(f.bot.boxOrders.every(order => order.status === 'FILLED'), true);
});

test('TP and SL retain $0.99/$0.01 thresholds; each outcome changes only its own box', () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  updateBoth(f, START + 1500, 0.40, [{ price: 0.39, size: 100 }]);
  const up = f.bot.shadowEntries.find(entry => entry.side === 'UP');
  const down = f.bot.shadowEntries.find(entry => entry.side === 'DOWN');
  f.setNow(START + 2000);
  f.setQuote('UP', START + 2000, 0.99, 1, 100);
  f.bot.observeRecordMarks(f.record, START + 2000);
  assert.equal(up.exitReason, 'PAPER_TP');
  assert.equal(up.exitPayout, 1);
  assert.equal(f.bot.boxLadders.UP.levelIndex, 0);
  assert.equal(f.bot.boxLadders.UP.shares, 100);
  assert.equal(down.status, 'OPEN');
  assert.equal(f.bot.boxLadders.DOWN.levelIndex, 0);
  f.setNow(START + 2500);
  f.setQuote('DOWN', START + 2500, 0.01, 0.02, 100);
  f.bot.observeRecordMarks(f.record, START + 2500);
  assert.equal(down.exitReason, 'PAPER_SL');
  assert.equal(down.exitPayout, 0);
  assert.equal(f.bot.boxLadders.DOWN.levelIndex, 1);
  assert.equal(f.bot.boxLadders.DOWN.nextPrice, 0.35);
  assert.equal(f.bot.boxLadders.DOWN.shares, 100);
});

test('ladder descends by $0.05; a win resets price and shares; a $0.15 loss wraps and doubles shares', () => {
  const box = Bot.freshBoxState();
  for (let i = 1; i <= 5; i++) {
    Bot.advanceBoxState(box, false, 'loss-' + i, START + i, i - 1, 100);
    assert.equal(box.nextPrice, Bot.PRICES[i]);
    assert.equal(box.shares, 100);
  }
  Bot.advanceBoxState(box, false, 'loss-six', START + 6, 5, 100);
  assert.equal(box.nextPrice, 0.40);
  assert.equal(box.levelIndex, 0);
  assert.equal(box.shares, 200);
  Bot.advanceBoxState(box, true, 'win', START + 7, 0, 200);
  assert.equal(box.nextPrice, 0.40);
  assert.equal(box.shares, 100);
});

test('a prior unresolved UP result delays only UP; unfilled orders expire without changing either ladder', () => {
  const f = fixture();
  f.bot.shadowEntries.push({ id: 'old-up', side: 'UP', marketId: 'old', windowStart: START - 300_000,
    status: 'PENDING_RESOLUTION', shares: 100, totalCost: 40, fees: 0, thresholdPct: 58 });
  f.bot.processShadowEntries(f.record);
  assert.deepEqual(f.bot.boxOrders.map(order => order.side), ['DOWN']);
  const down = f.bot.boxLadders.DOWN;
  f.bot.restingEngine.expire(END);
  assert.equal(f.bot.boxOrders[0].status, 'EXPIRED');
  assert.equal(f.bot.boxLadders.DOWN.levelIndex, 0);
  assert.equal(f.bot.boxLadders.DOWN.shares, down.shares);
});

test('the new root strategy archives old history and resets only its account to $1,000', async () => {
  const f = fixture();
  let archived = false;
  f.bot.ledgerStore = { archive: async () => { archived = true; return '/data/old.json'; }, save: async () => {} };
  const result = await restoreOrResetLedger(f.bot, {
    strategyId: 'pumpfun-btc5m-fractal1m-alt150-follow-first-v4',
    snapshot: { shadowEntries: [{ status: 'RESOLVED_LOSS' }, { status: 'OPEN' }] },
  }, Bot.STRATEGY.id);
  assert.equal(result, 'reset');
  assert.equal(archived, true);
  assert.equal(f.bot.fractalHistoryReset.archived, true);
  assert.equal(f.bot.fractalHistoryReset.previousClosed, 1);
  assert.equal(f.bot.fractalHistoryReset.previousOpen, 1);
  assert.equal(f.bot.initialCapital, 1000);
  assert.equal(f.bot.shadowEntries.length, 0);
  assert.deepEqual(f.bot.boxLadders.UP, f.bot.boxLadders.DOWN);
});

test('mobile dashboard script renders the independent boxes and reset marker', async () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  const html = fs.readFileSync(path.join(__dirname, '../public/freqai-dashboard.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const makeElement = () => ({ textContent: '', innerHTML: '', className: '', style: {}, classList: { add() {}, remove() {} } });
  vm.runInNewContext(script, {
    document: { getElementById(id) { if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); } },
    fetch: async () => ({ ok: true, json: async () => ({ ...f.bot.snapshot(), ledgerReset: { archived: true, fromStrategyId: 'old', toStrategyId: Bot.STRATEGY.id }, boxLadders: f.bot.snapshot().boxLadders }) }),
    setTimeout: () => 0, clearTimeout() {}, Date, Intl, console,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements.get('upBox').innerHTML, /\$0\.40/);
  assert.match(elements.get('downBox').innerHTML, /100 shares/);
  assert.match(elements.get('resetMarker').textContent, /archived/i);
  assert.match(html, /Independent UP and DOWN/);
  assert.doesNotMatch(html, /fractal/i);
});
