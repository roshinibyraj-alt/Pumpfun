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
  record.market = {
    id: 'btc-window',
    slug: 'btc-window',
    start: START,
    end: END,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
  };
  const setQuote = (side, at = now, bids = [{ price: 0.01, size: 2 }], asks = [{ price: 0.02, size: 5 }], bid = 0.01) => {
    record.quotes[side] = {
      status: 'LIVE',
      bestBid: bid,
      bestAsk: asks[0]?.price ?? 0.03,
      bidSize: bids[0]?.size ?? 0,
      askSize: asks[0]?.size ?? 0,
      bids,
      asks,
      updatedAt: at,
      tokenId: record.market.tokens[side],
      marketId: record.market.id,
      windowStart: START,
    };
  };
  setQuote('UP');
  setQuote('DOWN');
  bot.tokenRefs.set('up-token', { recordKey: 'BTC:5m', side: 'UP' });
  bot.tokenRefs.set('down-token', { recordKey: 'BTC:5m', side: 'DOWN' });
  bot.bookSnapshotTokens.add('up-token');
  bot.bookSnapshotTokens.add('down-token');
  return { bot, record, setQuote, now: () => now, setNow: value => { now = value; } };
}

function print(f, side, aggressor, price, size, at = f.now(), id = `${side}-${aggressor}-${price}-${size}-${at}`) {
  f.bot.processMarketTrade(f.record, side, {
    id, tokenId: f.record.market.tokens[side], at, side: aggressor, price, size,
  });
}

test('posts independent fixed $0.01 / 10-share UP and DOWN entries', () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  assert.equal(Bot.STRATEGY.entryLimitPrice, 0.01);
  assert.equal(Bot.STRATEGY.entryShares, 10);
  assert.deepEqual(f.bot.boxOrders.map(order => [order.side, order.limitPrice, order.requestedShares]), [
    ['DOWN', 0.01, 10], ['UP', 0.01, 10],
  ]);
  assert.deepEqual(f.bot.boxOrders.map(order => order.queueAhead), [2, 2]);
  assert.equal(f.bot.shadowEntries.length, 0);
  assert.equal(f.bot.reservedBoxCash(), 0.2);
});

test('book touches do not fill; actual SELL trade prints consume queue and record partial fills', () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  f.setNow(START + 2000);
  f.setQuote('UP', START + 2000, [{ price: 0.01, size: 0 }], [{ price: 0.02, size: 1 }]);
  f.bot.processShadowEntries(f.record);
  assert.equal(f.bot.shadowEntries.length, 0);
  print(f, 'UP', 'SELL', 0.01, 5, START + 3000);
  const entry = f.bot.shadowEntries[0];
  assert.equal(entry.shares, 3);
  assert.equal(entry.entryPrice, 0.01);
  assert.equal(entry.totalCost, 0.03);
  assert.equal(entry.fees, 0);
  assert.equal(f.bot.boxOrders.find(order => order.side === 'UP').filledShares, 3);
  assert.equal(f.bot.makerExitOrders.length, 1);
  assert.equal(f.bot.makerExitOrders[0].requestedShares, 3);
  assert.equal(f.bot.makerExitOrders[0].limitPrice, 0.02);
});

test('partial fills each create $0.02 sells and actual BUY prints realize gains without double counting', () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  print(f, 'UP', 'SELL', 0.01, 5, START + 2000); // 2 ahead, fills 3
  print(f, 'UP', 'SELL', 0.01, 4, START + 3000); // fills 4 more
  const entry = f.bot.shadowEntries[0];
  assert.equal(entry.shares, 7);
  assert.equal(f.bot.makerExitOrders.length, 2);
  assert.deepEqual(f.bot.makerExitOrders.map(order => order.requestedShares), [4, 3]);
  assert.deepEqual(f.bot.makerExitOrders.map(order => order.queueAhead), [8, 5]);

  print(f, 'UP', 'BUY', 0.02, 8, START + 4000); // 5 ask queue + first 3 shares
  assert.equal(f.bot.makerExitOrders[1].status, 'FILLED');
  assert.equal(entry.shares, 4);
  assert.equal(entry.realizedPnl, 0.03);
  assert.equal(f.bot.shadowTotals[58].realizedPnl, 0.03);

  print(f, 'UP', 'BUY', 0.02, 4, START + 5000);
  assert.equal(entry.shares, 0);
  assert.equal(entry.status, 'OPEN', 'unfilled entry remainder remains live until cutoff');
  assert.equal(f.bot.shadowTotals[58].resolved, 0);
  print(f, 'UP', 'SELL', 0.01, 3, START + 6000);
  assert.equal(entry.shares, 3);
  assert.equal(f.bot.boxOrders.find(order => order.side === 'UP').status, 'FILLED');
  print(f, 'UP', 'BUY', 0.02, 8, START + 7000); // 5 ahead, sells the final 3 shares
  assert.equal(entry.shares, 0);
  assert.equal(entry.status, 'RESOLVED_WIN');
  assert.equal(entry.realizedPnl, 0.1);
  assert.equal(f.bot.shadowTotals[58].realizedPnl, 0.1);
  assert.equal(f.bot.shadowTotals[58].resolved, 1);
  assert.equal(f.bot.shadowTotals[58].wins, 1);
});

test('new fills have no legacy $0.99 TP or $0.01 SL; unfilled entry cancels at T−45s', () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  print(f, 'UP', 'SELL', 0.01, 3, START + 2000);
  const entry = f.bot.shadowEntries[0];
  f.setNow(START + 3000);
  f.setQuote('UP', START + 3000, [{ price: 0.01, size: 2 }], [{ price: 0.99, size: 2 }], 0.99);
  f.bot.observeRecordMarks(f.record, f.now());
  assert.equal(entry.status, 'OPEN');
  assert.equal(entry.shares, 1);

  f.setNow(END - 45_000);
  f.bot.expireBoxOrders(f.now());
  assert.equal(f.bot.boxOrders.find(order => order.side === 'UP').status, 'CANCELLED_T45_CUTOFF');
  assert.equal(f.bot.boxOrders.find(order => order.side === 'DOWN').status, 'CANCELLED_T45_CUTOFF');
  assert.equal(entry.status, 'OPEN');

  const late = fixture();
  late.setNow(END - 45_000);
  late.bot.processShadowEntries(late.record);
  assert.equal(late.bot.boxOrders.length, 0);
});

test('sell remainder cancels at close and remaining shares settle once at official resolution', () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  print(f, 'UP', 'SELL', 0.01, 4, START + 2000); // 2 ahead, fills 2
  const entry = f.bot.shadowEntries[0];
  f.setNow(END);
  f.bot.expireBoxOrders(f.now());
  entry.status = 'PENDING_RESOLUTION';
  assert.equal(f.bot.makerExitOrders[0].status, 'CANCELLED_WINDOW_CLOSE');
  f.bot.settleMarket('btc-window', 'UP', f.now());
  assert.equal(entry.status, 'RESOLVED_WIN');
  assert.equal(entry.shares, 2);
  assert.equal(entry.realizedPnl, 1.98); // $2.00 resolution payout less the $0.02 entry cost
  assert.equal(f.bot.shadowTotals[58].realizedPnl, 1.98);
  assert.equal(f.bot.shadowTotals[58].resolved, 1);
});

test('entry is never posted at or inside the final 45 seconds', () => {
  const f = fixture();
  f.setNow(END - 44_999);
  f.bot.processShadowEntries(f.record);
  assert.equal(f.bot.boxOrders.length, 0);
});

test('legacy ladder migration preserves cash, completed trades, reset marker and old order history', async () => {
  const f = fixture();
  let archived = false;
  let saved = null;
  f.bot.ledgerStore = {
    archive: async () => { archived = true; return '/data/should-not-exist.json'; },
    save: async ledger => { saved = structuredClone(ledger); },
  };
  const prior = f.bot.exportLedger();
  prior.strategyId = Bot.LEGACY_STRATEGY_ID;
  prior.snapshot.strategy.id = Bot.LEGACY_STRATEGY_ID;
  prior.snapshot.strategy.version = 1;
  prior.snapshot.shadowSizing = { version: 2, currentShares: 100, startedAt: START, lastOutcome: null };
  prior.snapshot.boxLadders = { version: 1, sides: {
    UP: { levelIndex: 2, shares: 100 }, DOWN: { levelIndex: 1, shares: 200 },
  } };
  prior.snapshot.boxOrders = [{
    id: 'old-order', side: 'UP', status: 'EXPIRED', requestedShares: 100, filledShares: 0, remainingShares: 0,
  }];
  prior.snapshot.ledgerReset = { requestId: 'existing-reset-marker', archived: true, initialCapital: 1000 };
  prior.snapshot.shadowEntries = [{
    id: 'closed-prior', thresholdPct: 58, side: 'UP', status: 'RESOLVED_LOSS',
    shares: 10, originalShares: 10, totalCost: 4, fees: 0, realizedPnl: -4,
  }];
  prior.snapshot.shadowTotals[58] = { entries: 1, resolved: 1, wins: 0, losses: 1, fees: 0, realizedPnl: -4 };
  prior.snapshot.account.cash = 996;
  prior.snapshot.account.initialCapital = 1000;

  const result = await restoreOrResetLedger(f.bot, prior, Bot.STRATEGY.id);
  assert.equal(result, 'migrated');
  assert.equal(archived, false);
  assert.equal(f.bot.initialCapital, 1000);
  assert.equal(f.bot.shadowEntries.length, 1);
  assert.equal(f.bot.shadowEntries[0].id, 'closed-prior');
  assert.equal(f.bot.shadowTotals[58].realizedPnl, -4);
  assert.equal(f.bot.fractalHistoryReset.requestId, 'existing-reset-marker');
  assert.equal(f.bot.legacyBoxOrders[0].id, 'old-order');
  assert.equal(f.bot.strategyMigration.historyReset, false);
  assert.equal(saved.strategyId, Bot.STRATEGY.id);
  assert.equal(saved.snapshot.shadowEntries.length, 1);
  assert.equal(saved.snapshot.ledgerReset.requestId, 'existing-reset-marker');
});

test('official last_trade_price event envelope routes the aggressor print to this bot', () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  f.setNow(START + 2000);
  const seen = [];
  f.bot.onMarketTrade = (record, side, trade) => seen.push([record.key, side, trade.side, trade.price, trade.size]);
  f.bot.handleMarketMessage({
    topic: 'market',
    type: 'last_trade_price',
    payload: {
      asset_id: 'up-token',
      price: '0.01',
      size: '4',
      side: 'SELL',
      timestamp: String(START + 2000),
      transaction_hash: 'tx-1',
    },
  });
  assert.deepEqual(seen, [['BTC:5m', 'UP', 'SELL', 0.01, 4]]);
});

test('mobile dashboard describes fixed maker orders, trade-print fills, cutoff and migration', async () => {
  const f = fixture();
  f.bot.processShadowEntries(f.record);
  f.bot.strategyMigration = { fromStrategyId: Bot.LEGACY_STRATEGY_ID, toStrategyId: Bot.STRATEGY.id, historyReset: false };
  const html = fs.readFileSync(path.join(__dirname, '../public/freqai-dashboard.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const makeElement = () => ({ textContent: '', innerHTML: '', className: '', style: {}, classList: { add() {}, remove() {} } });
  vm.runInNewContext(script, {
    document: { getElementById(id) { if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); } },
    fetch: async () => ({ ok: true, json: async () => f.bot.snapshot() }),
    setTimeout: () => 0, clearTimeout() {}, Date, Intl, console,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements.get('upBox').innerHTML, /\$0\.01/);
  assert.match(elements.get('upBox').innerHTML, /10 shares/);
  assert.match(html, /SELL-aggressor trade prints/);
  assert.match(html, /45 seconds/);
  assert.match(html, /Strategy migration/);
  assert.doesNotMatch(html, /Next rung|step down/i);
});
