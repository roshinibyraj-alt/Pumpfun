'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WickReclaimBTCBot = require('../wick-reclaim-btc-bot');
const Strategy = require('../wick-reclaim-strategy');
const { planVisibleBuy } = require('../wick-reclaim-execution');
const { restoreOrResetLedger } = require('../index');

const START = 1_800_000_000_000;
const WINDOW = 300_000;

function priorCandles() {
  return [
    { start: START - 900_000, open: 900, high: 950, low: 850, close: 900 },
    { start: START - 600_000, open: 900, high: 1010, low: 900, close: 1000 },
    { start: START - 300_000, open: 1000, high: 1130, low: 1000, close: 1120 },
  ];
}

function makeMarket() {
  return {
    id: `btc-${START}`,
    slug: `btc-updown-5m-${START}`,
    title: 'Bitcoin Up or Down · 5 minutes',
    start: START,
    end: START + WINDOW,
    tokens: { UP: `up-${START}`, DOWN: `down-${START}` },
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1 },
  };
}

function quote(market, side, now, ask = 0.30, bid = 0.25, size = 1000) {
  return {
    tokenId: market.tokens[side],
    marketId: market.id,
    windowStart: market.start,
    bestAsk: ask,
    bestBid: bid,
    asks: [{ price: ask, size }],
    bids: [{ price: bid, size }],
    updatedAt: now,
  };
}

function fixture({ now = START + 1000, ask = 0.30, low = 1150, high = 1200 } = {}) {
  let clock = now;
  let spot = {
    status: 'CONNECTED',
    historyStatus: 'READY',
    price: 1175,
    tickAt: clock,
    currentCandle: { start: START, open: 1200, high, low, close: 1175 },
    candles: priorCandles(),
  };
  const market = makeMarket();
  const feed = {
    snapshot: () => structuredClone(spot),
  };
  const marketData = {
    async getMarket(id) { return { id, closed: false }; },
    resolvedWinner() { return null; },
  };
  const bot = new WickReclaimBTCBot({ now: () => clock, marketData, initialCapital: 1000 });
  bot.setMarketDataHelpers({ binanceFeed: feed });
  const record = bot.records.get('BTC:5m');
  record.marketStatus = 'OPEN';
  record.market = market;
  record.quotes.UP = quote(market, 'UP', clock, ask);
  record.quotes.DOWN = quote(market, 'DOWN', clock, 0.31);

  return {
    bot, market, record,
    now: () => clock,
    setNow(value) { clock = value; spot.tickAt = value; record.quotes.UP.updatedAt = value; record.quotes.DOWN.updatedAt = value; },
    setSpot(next) { spot = structuredClone(next); },
    setAsk(side, value, at = clock, size = 1000) {
      record.quotes[side] = quote(market, side, at, value, 0.25, size);
    },
    setCandle({ open = 1200, high: candleHigh = 1200, low: candleLow = 1150, close = 1175, price: currentPrice = 1175 } = {}) {
      spot.currentCandle = { start: START, open, high: candleHigh, low: candleLow, close };
      spot.price = currentPrice;
      spot.tickAt = clock;
    },
    step(side = 'UP') {
      bot.processShadowEntries(record, side, record.quotes[side], record.quotes[side]?.updatedAt);
    },
  };
}

test('active wick gates are looser while baseline comparison keeps the original gates', () => {
  assert.deepEqual(WickReclaimBTCBot.STRATEGY.activeThresholds, {
    alignedWickR: 0.20, countertrendWickR: 0.25,
  });
  assert.deepEqual(WickReclaimBTCBot.STRATEGY.baselineThresholds, {
    alignedWickR: 0.25, countertrendWickR: 0.30,
  });
  const f = fixture({ low: 1150 });
  const signal = WickReclaimBTCBot.evaluate({
    spot: f.bot.currentSpotSnapshot(), windowStart: START, now: f.now(),
  });
  assert.equal(signal.ready, true);
  assert.equal(signal.side, 'UP');
  assert.equal(signal.candidateChecks.UP.wickPass, true);
  const baseline = Strategy.evaluate({
    spot: f.bot.currentSpotSnapshot(),
    windowStart: START,
    now: f.now(),
    thresholds: Strategy.BASELINE_THRESHOLDS,
  });
  assert.equal(baseline.ready, false);
  assert.equal(baseline.candidateChecks.UP.wickPass, false);
});

test('no 45-second entry delay: an early live wick can enter after the 500 ms book recheck', () => {
  const f = fixture({ now: START + 1000, low: 1150, ask: 0.30 });
  assert.equal(WickReclaimBTCBot.STRATEGY.maxEntriesPerWindow, 1);
  f.step();
  assert.equal(f.bot.wickPending.side, 'UP');
  assert.equal(f.bot.shadowEntries.length, 0);

  const due = START + 1501;
  f.setNow(due);
  f.setAsk('UP', 0.30, due);
  f.step();
  const entry = f.bot.shadowEntries[0];
  assert.ok(entry);
  assert.equal(entry.side, 'UP');
  assert.equal(entry.shares, 100);
  assert.equal(entry.entryAt, due);
  assert.equal(entry.placedAt, START + 1000);
  assert.equal(entry.fills[0].price, 0.30);
  assert.ok(entry.fees > 0);
  assert.equal(f.bot.wickWindowStates[String(START)].entries, 1);
});

test('the ask cap is strict and excludes $0.40 depth even when cheaper levels exist', () => {
  const f = fixture({ now: START + 20_000, low: 1150, ask: 0.40 });
  f.record.quotes.UP.asks = [{ price: 0.39, size: 20 }, { price: 0.40, size: 100 }];
  f.step();
  assert.equal(f.bot.wickPending, null);
  assert.equal(f.bot.shadowEntries.length, 0);
  assert.equal(f.bot.wickWindowStates[String(START)].status, 'PRICE_GATE_BLOCKED');

  const plan = planVisibleBuy({
    record: f.record, side: 'UP', now: f.now(), cash: 1000,
    requestedShares: 100, maxAsk: 0.40,
  });
  assert.equal(plan.shares, 20);
  assert.equal(plan.entryPrice, 0.39);
  assert.ok(plan.fees > 0);
});

test('a late-window setup has no cutoff but still needs a fresh post-delay book', () => {
  const f = fixture({ now: START + 289_000, low: 1150, ask: 0.30 });
  f.step();
  assert.equal(f.bot.wickPending.side, 'UP');
  const due = START + 289_501;
  f.setNow(due);
  f.setAsk('UP', 0.30, due);
  f.step();
  assert.equal(f.bot.shadowEntries.length, 1);
  assert.equal(f.bot.shadowEntries[0].entryAt, due);
});

test('one entry per window; an opposite wick is informational and never exits or reverses', () => {
  const f = fixture({ now: START + 1000, low: 1150 });
  f.step();
  let now = START + 1501;
  f.setNow(now);
  f.setAsk('UP', 0.30, now);
  f.step();
  const original = f.bot.shadowEntries[0];
  f.setCandle({ open: 1200, close: 1205, high: 1240, low: 1200, price: 1210 });
  now += 1000;
  f.setNow(now);
  f.setAsk('UP', 0.99, now);
  f.step();
  f.bot.observeRecordMarks(f.record, now);
  assert.equal(f.bot.shadowEntries.length, 1);
  assert.equal(original.status, 'OPEN');
  assert.equal(original.exitReason, null);
  assert.equal(original.side, 'UP');
  assert.equal(f.bot.wickWindowStates[String(START)].entries, 1);
  assert.equal(f.record.wickDecision.action, 'HOLD');
  assert.match(f.record.wickDecision.reason, /opposite .* informational only/i);
});

test('positions close only on official resolution and record exit price and time', () => {
  const f = fixture({ now: START + 1000, low: 1150 });
  f.step();
  const due = START + 1501;
  f.setNow(due);
  f.setAsk('UP', 0.30, due);
  f.step();
  const entry = f.bot.shadowEntries[0];
  f.bot.observeRecordMarks(f.record, due + 10);
  assert.equal(entry.status, 'OPEN');
  entry.status = 'PENDING_RESOLUTION';
  const resolvedAt = START + WINDOW + 20_000;
  f.bot.settleMarket(f.market.id, 'UP', resolvedAt);
  assert.equal(entry.status, 'RESOLVED_WIN');
  assert.equal(entry.exitPrice, 1);
  assert.equal(entry.resolvedAt, resolvedAt);
  assert.ok(entry.realizedPnl < entry.shares - entry.totalCost);
});

test('the baseline threshold comparison has its own cash and positions', () => {
  const f = fixture({ now: START + 1000, low: 1080 });
  f.step();
  assert.equal(f.bot.wickPending.side, 'UP');
  assert.equal(f.bot.thresholdShadow.state.pendingEntry.side, 'UP');

  const due = START + 1501;
  f.setNow(due);
  f.setAsk('UP', 0.30, due);
  f.step();
  assert.equal(f.bot.shadowEntries.length, 1);
  assert.equal(f.bot.thresholdShadow.state.account.positions.length, 1);
  assert.equal(f.bot.thresholdShadow.state.account.cash, f.bot.availablePaperCash());
  const comparison = f.bot.snapshot().thresholdComparison;
  assert.equal(comparison.active.label, 'Active · 0.20R / 0.25R');
  assert.equal(comparison.baseline.label, 'Shadow · 0.25R / 0.30R');
  assert.equal(comparison.baseline.openTrades, 1);
});

test('restart restores active and baseline open positions without merging their cash', () => {
  const f = fixture({ now: START + 1000, low: 1080 });
  f.step();
  const due = START + 1501;
  f.setNow(due);
  f.setAsk('UP', 0.30, due);
  f.step();
  const saved = f.bot.exportLedger();
  const restarted = new WickReclaimBTCBot({
    marketData: {},
    now: f.now,
  });
  restarted.setMarketDataHelpers({ binanceFeed: { snapshot: () => f.bot.currentSpotSnapshot() } });
  restarted.restoreLedger(saved);
  assert.equal(restarted.shadowEntries.length, 1);
  assert.equal(restarted.shadowEntries[0].status, 'OPEN');
  assert.equal(restarted.thresholdShadow.state.account.positions.length, 1);
  assert.notStrictEqual(
    restarted.shadowEntries,
    restarted.thresholdShadow.state.account.positions,
    'active and baseline positions must live in separate ledgers',
  );
  const activeCash = restarted.availablePaperCash();
  restarted.thresholdShadow.state.account.cash -= 1;
  assert.equal(restarted.availablePaperCash(), activeCash);
  assert.equal(restarted.wickPending, null, 'unfilled latency intents are not replayed after restart');
});

test('strategy change archives old root ledger and starts a clean $1,000 root ledger', async () => {
  const f = fixture();
  let archivePayload;
  let saved;
  f.bot.ledgerStore = {
    async archive(payload) { archivePayload = structuredClone(payload); return '/data/archive-old-root.json'; },
    async save(payload) { saved = structuredClone(payload); },
  };
  const old = {
    strategyId: 'pumpfun-btc-independent-box-ladder-old',
    snapshot: {
      strategy: { id: 'pumpfun-btc-independent-box-ladder-old' },
      shadowEntries: [{ status: 'RESOLVED_LOSS' }, { status: 'OPEN' }],
    },
  };
  const result = await restoreOrResetLedger(f.bot, old, WickReclaimBTCBot.STRATEGY.id);
  assert.equal(result, 'reset');
  assert.equal(archivePayload.strategyId, old.strategyId);
  assert.equal(f.bot.initialCapital, 1000);
  assert.equal(f.bot.shadowEntries.length, 0);
  assert.equal(f.bot.shadowTotals[58].realizedPnl, 0);
  assert.equal(f.bot.fractalHistoryReset.requestId, WickReclaimBTCBot.RESET_REQUEST_ID);
  assert.equal(f.bot.fractalHistoryReset.archived, true);
  assert.equal(f.bot.fractalHistoryReset.previousClosed, 1);
  assert.equal(f.bot.fractalHistoryReset.previousOpen, 1);
  assert.equal(saved.strategyId, WickReclaimBTCBot.STRATEGY.id);
  assert.equal(saved.snapshot.account.initialCapital, 1000);
  assert.equal(saved.snapshot.shadowEntries.length, 0);

  const restored = new WickReclaimBTCBot({ marketData: {}, now: f.now });
  restored.ledgerStore = f.bot.ledgerStore;
  assert.equal(await restoreOrResetLedger(restored, saved, WickReclaimBTCBot.STRATEGY.id), 'restored');
  assert.equal(restored.fractalHistoryReset.requestId, WickReclaimBTCBot.RESET_REQUEST_ID);
  assert.equal(restored.shadowEntries.length, 0);
  assert.equal(restored.initialCapital, 1000);
});

test('dashboard and reset ID identify the replacement strategy and preserve /shadow page', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '../public');
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'wick-reclaim-dashboard.html'), 'utf8');
  const shadowHtml = fs.readFileSync(path.join(root, 'shadow-ladder-dashboard.html'), 'utf8');
  assert.match(server, /wick-reclaim-dashboard\.html/);
  assert.match(server, /shadow-ladder-dashboard\.html/);
  assert.match(html, /BTC Wick Reclaim/);
  assert.match(html, /Active gate 0\.20R \/ 0\.25R/);
  assert.match(html, /strictly below \$0\.40/);
  assert.match(html, /Threshold comparison/);
  assert.match(html, /Ledger reset and archive/);
  assert.doesNotMatch(html, /buy \$0\.01 × 10|same-size \$0\.02 sell/i);
  assert.match(shadowHtml, /shadow/i);
});
