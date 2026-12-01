'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Bot = require('../fractal-btc-bot');
const Selector = require('../fractal-selector');
const BinanceTickFeed = require('../binance-tick-feed');
const { restoreOrResetLedger } = require('../index');

const START = 1_800_000_000_000;
const WINDOW = 300_000;

function fixture() {
  let now = START + 10_000;
  let signal = null;
  const bot = new Bot({ now: () => now, marketData: {}, initialCapital: 1000 });
  const record = bot.records.get('BTC:5m');
  record.marketStatus = 'OPEN';
  record.market = {
    id: 'btc-window',
    slug: 'btc-5m-window',
    start: START,
    end: START + WINDOW,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feeSchedule: { rate: 0.05 },
  };
  const setQuote = (side = 'UP', updatedAt = now, bid = 0.4, ask = 0.41, size = 100) => {
    record.quotes[side] = {
      bestBid: bid,
      bestAsk: ask,
      bids: [{ price: bid, size }],
      asks: [{ price: ask, size }],
      updatedAt,
      tokenId: record.market.tokens[side],
      marketId: record.market.id,
      windowStart: START,
    };
  };
  setQuote();
  setQuote('DOWN');
  bot.setMarketDataHelpers({
    binanceFeed: { fractalCandles: [], fractalHistoryStatus: 'READY', price: 60_000, tickAt: now },
  });
  bot.getSignal = () => signal;
  return {
    bot,
    record,
    setQuote,
    now: () => now,
    setNow: value => { now = value; },
    setSignal: (id, side, at = now - 1000, setup = 'BREAKOUT') => {
      signal = { id, side, action: side, at, setup, level: { type: 'HIGH', price: 60_000 }, reason: `${setup} ${side}` };
    },
    setNoSignal: () => { signal = { action: 'SKIP', reason: 'No new confirmed fractal.' }; },
    async enter(id, side, at) {
      now = at;
      this.setSignal(id, side, now - 1000);
      const buySide = Bot.executionSideForSignal(side, bot.fractalEntryMode);
      setQuote(buySide, now);
      bot.processShadowEntries(record);
      now += 500;
      setQuote(buySide, now);
      bot.processShadowEntries(record);
      return bot.shadowEntries[0];
    },
  };
}

test('selector keeps three entries, a strict $0.50 trigger and no time or spread cutoff', () => {
  assert.equal(Selector.CONFIG.maxEntriesPerWindow, 3);
  assert.equal(Selector.CONFIG.targetShares, 50);
  assert.equal(Selector.CONFIG.entryTriggerPrice, 0.5);
  assert.equal(Selector.CONFIG.maxSpread, null);
  assert.equal('entryStartSeconds' in Selector.CONFIG, false);
  assert.equal('entryEndSeconds' in Selector.CONFIG, false);
});

test('entry modes follow or oppose the confirmed signal as configured', () => {
  assert.equal(Bot.executionSideForSignal('UP', Bot.ENTRY_MODE.FOLLOW_SIGNAL), 'UP');
  assert.equal(Bot.executionSideForSignal('DOWN', Bot.ENTRY_MODE.FOLLOW_SIGNAL), 'DOWN');
  assert.equal(Bot.executionSideForSignal('UP', Bot.ENTRY_MODE.OPPOSITE_SIGNAL), 'DOWN');
  assert.equal(Bot.executionSideForSignal('DOWN', Bot.ENTRY_MODE.OPPOSITE_SIGNAL), 'UP');
  assert.equal(Bot.executionSideForSignal('SKIP', Bot.ENTRY_MODE.FOLLOW_SIGNAL), null);
});

test('starts by following and alternates after each $150 of realized net P&L', () => {
  const f = fixture();
  assert.equal(f.bot.fractalEntryMode, Bot.ENTRY_MODE.FOLLOW_SIGNAL);
  f.bot.shadowEntries.push({ status: 'OPEN', unrealizedPnl: 500 });
  assert.equal(f.bot.maybeSwitchEntryMode(), false);
  assert.equal(f.bot.fractalEntryMode, Bot.ENTRY_MODE.FOLLOW_SIGNAL);
  f.bot.shadowEntries = [];

  f.bot.shadowTotals[58].realizedPnl = 149.99;
  assert.equal(f.bot.maybeSwitchEntryMode(), false);
  f.bot.shadowTotals[58].realizedPnl = 150;
  assert.equal(f.bot.maybeSwitchEntryMode(), true);
  assert.equal(f.bot.fractalEntryMode, Bot.ENTRY_MODE.OPPOSITE_SIGNAL);
  assert.equal(f.bot.fractalModeCycleStartRealizedPnl, 150);

  f.bot.shadowTotals[58].realizedPnl = 299.99;
  assert.equal(f.bot.maybeSwitchEntryMode(), false);
  f.bot.shadowTotals[58].realizedPnl = 300;
  assert.equal(f.bot.maybeSwitchEntryMode(), true);
  assert.equal(f.bot.fractalEntryMode, Bot.ENTRY_MODE.FOLLOW_SIGNAL);
  assert.equal(f.bot.fractalModeCycleStartRealizedPnl, 300);
  assert.equal(f.bot.fractalModeSwitchCount, 2);

  const restarted = new Bot({ now: f.now, marketData: {}, initialCapital: 1000 });
  restarted.restoreLedger(f.bot.exportLedger());
  assert.equal(restarted.fractalEntryMode, Bot.ENTRY_MODE.FOLLOW_SIGNAL);
  assert.equal(restarted.fractalModeCycleStartRealizedPnl, 300);
  assert.equal(restarted.fractalModeSwitchCount, 2);
});

test('official-resolution net P&L includes entry fees before switching modes', () => {
  const f = fixture();
  f.bot.shadowTotals[58].realizedPnl = 100.75;
  const entry = {
    id: 'settled-entry',
    thresholdPct: 58,
    marketId: 'btc-window',
    side: 'UP',
    shares: 50,
    totalCost: 0.5,
    fees: 0.25,
    status: 'PENDING_RESOLUTION',
  };
  f.bot.shadowEntries.push(entry);
  f.bot.settleMarket('btc-window', 'UP', f.now());
  assert.equal(entry.realizedPnl, 49.25);
  assert.equal(f.bot.shadowTotals[58].realizedPnl, 150);
  assert.equal(f.bot.fractalEntryMode, Bot.ENTRY_MODE.OPPOSITE_SIGNAL);
});

test('taker sweep completes 50 shares across ask levels above the $0.50 trigger', () => {
  const f = fixture();
  f.record.quotes.UP.bestBid = 0.05;
  f.record.quotes.UP.bestAsk = 0.49;
  f.record.quotes.UP.asks = [
    { price: 0.49, size: 10 },
    { price: 0.5, size: 20 },
    { price: 0.51, size: 20 },
  ];
  const fill = Bot.planEntry(f.record, 'UP', 1000);
  assert.equal(fill.shares, 50);
  assert.ok(Math.abs(fill.entryPrice - 0.502) < 1e-9);
  assert.ok(fill.fees > 0);
  assert.equal(fill.status, 'FILLED');
  assert.deepEqual(fill.fills.map(x => [x.price, x.shares]), [
    [0.49, 10], [0.5, 20], [0.51, 20],
  ]);
  f.record.quotes.UP.asks = [{ price: 0.5, size: 100 }];
  assert.equal(Bot.planEntry(f.record, 'UP', 1000).shares, 50);
});

test('allows entries at the start and end of a window, up to three distinct signals', async () => {
  const f = fixture();
  const first = await f.enter('signal-1', 'UP', START + 10_000);
  const second = await f.enter('signal-2', 'DOWN', START + 150_000);
  const third = await f.enter('signal-3', 'UP', START + 285_000);
  assert.ok(first && second && third);
  assert.deepEqual(f.bot.shadowEntries.map(e => e.side), ['UP', 'DOWN', 'UP']);
  assert.deepEqual(f.bot.shadowEntries.map(e => e.signalSide), ['UP', 'DOWN', 'UP']);
  assert.equal(f.bot.shadowEntries.length, 3);
  assert.deepEqual(f.bot.shadowEntries.map(e => e.requestedShares), [50, 50, 50]);
  assert.equal(f.bot.fractalWindows[String(START)].count, 3);
  f.setNow(START + 286_000);
  f.setSignal('signal-4', 'DOWN', START + 285_500);
  f.setQuote('DOWN', f.now());
  f.bot.processShadowEntries(f.record);
  assert.equal(f.bot.shadowEntries.length, 3);
  assert.equal(f.bot.fractalWindows[String(START)].count, 3);
});

test('only asks strictly below $0.50 trigger; the confirmed sweep can fill above $0.50', () => {
  const f = fixture();
  f.setSignal('same-signal', 'UP', f.now() - 1000);
  f.setQuote('UP', f.now(), 0.49, 0.5);
  f.bot.processShadowEntries(f.record);
  assert.equal(f.bot.fractalWindows[String(START)].count, 0);
  assert.equal(f.bot.fractalPending, null);

  f.setNow(f.now() + 1000);
  f.setQuote('UP', f.now(), 0.48, 0.49);
  f.record.quotes.UP.asks = [
    { price: 0.49, size: 10 },
    { price: 0.5, size: 20 },
    { price: 0.51, size: 20 },
  ];
  f.bot.processShadowEntries(f.record);
  assert.ok(f.bot.fractalPending);
  assert.equal(f.bot.fractalWindows[String(START)].count, 0);

  f.setNow(f.now() + 500);
  f.setQuote('UP', f.now(), 0.48, 0.49);
  f.record.quotes.UP.asks = [
    { price: 0.49, size: 10 },
    { price: 0.5, size: 20 },
    { price: 0.51, size: 20 },
  ];
  f.bot.processShadowEntries(f.record);
  assert.equal(f.bot.fractalWindows[String(START)].count, 1);
  assert.equal(f.bot.shadowEntries[0].shares, 50);
  assert.ok(Math.abs(f.bot.shadowEntries[0].entryPrice - 0.502) < 1e-9);
  assert.deepEqual(f.bot.shadowEntries[0].fills.map(x => [x.price, x.shares]), [
    [0.49, 10], [0.5, 20], [0.51, 20],
  ]);
  assert.equal(f.bot.fractalOrders[0].triggerPrice, 0.5);
  assert.equal(f.bot.fractalOrders[0].limitPrice, undefined);
  assert.equal(f.bot.fractalOrders[0].status, 'FILLED');
});

test('active direction persists across windows and survives a ledger restart', async () => {
  const f = fixture();
  await f.enter('persistent-up', 'UP', START + 10_000);
  const ledger = f.bot.exportLedger();
  const restarted = new Bot({ now: f.now, marketData: {}, initialCapital: 1000 });
  restarted.restoreLedger(ledger);
  assert.equal(restarted.fractalWindows[String(START)].count, 1);
  assert.equal(restarted.fractalActiveSignal.action, 'UP');
  const record = restarted.records.get('BTC:5m');
  const nextStart = START + WINDOW;
  Object.assign(record, {
    market: { ...f.record.market, start: nextStart, end: nextStart + WINDOW, id: 'next-window' },
    marketStatus: 'OPEN',
    quotes: f.record.quotes,
  });
  Object.assign(record.quotes.UP, { marketId: 'next-window', windowStart: nextStart });
  f.setNow(nextStart + 1000);
  record.quotes.UP.updatedAt = f.now();
  restarted.getSignal = () => ({ action: 'SKIP', reason: 'No new confirmed fractal.' });
  restarted.processShadowEntries(record);
  assert.equal(restarted.fractalWindows[String(nextStart)].count, 0);
  f.setNow(f.now() + 500);
  record.quotes.UP.updatedAt = f.now();
  restarted.processShadowEntries(record);
  assert.equal(restarted.fractalWindows[String(nextStart)].count, 1);
  assert.equal(restarted.shadowEntries[0].side, 'UP');
  assert.equal(restarted.shadowEntries[0].signalSide, 'UP');
  assert.ok(restarted.shadowEntries[0].entryPrice < 0.5);
});

test('a confirmed opposite signal replaces the persistent side', async () => {
  const f = fixture();
  await f.enter('persistent-up', 'UP', START + 10_000);
  f.setSignal('confirmed-down', 'DOWN', f.now());
  f.setQuote('DOWN', f.now(), 0.4, 0.41);
  f.bot.processShadowEntries(f.record);
  assert.equal(f.bot.fractalActiveSignal.action, 'DOWN');
  assert.equal(f.bot.fractalPending.side, 'DOWN');
  f.setNow(f.now() + 500);
  f.setQuote('DOWN', f.now(), 0.4, 0.41);
  f.bot.processShadowEntries(f.record);
  assert.equal(f.bot.shadowEntries[0].side, 'DOWN');
  assert.equal(f.bot.shadowEntries[0].signalSide, 'DOWN');
  assert.equal(f.bot.fractalWindows[String(START)].count, 2);
});

test('TP and SL use the modeled $1 and $0 per-share payouts with no exit fee', async () => {
  const tp = fixture();
  const winner = await tp.enter('tp-signal', 'UP', START + 60_000);
  tp.setNow(tp.now() + 500);
  tp.setQuote('UP', tp.now(), 0.99, 1);
  tp.bot.observeRecordMarks(tp.record, tp.now());
  assert.equal(winner.exitReason, 'PAPER_TP');
  assert.equal(winner.exitPayout, 1);
  assert.equal(winner.realizedPnl, 50 - winner.totalCost - winner.fees);

  const sl = fixture();
  const loser = await sl.enter('sl-signal', 'DOWN', START + 60_000);
  sl.setNow(sl.now() + 500);
  sl.setQuote('DOWN', sl.now(), 0.01, 0.02);
  sl.bot.observeRecordMarks(sl.record, sl.now());
  assert.equal(loser.exitReason, 'PAPER_SL');
  assert.equal(loser.exitPayout, 0);
  assert.equal(loser.realizedPnl, -loser.totalCost - loser.fees);
});

test('a new strategy archives the prior root ledger and starts a clean $1,000 account', async () => {
  const f = fixture();
  let archived = false;
  f.bot.ledgerStore = {
    archive: async () => { archived = true; return '/data/archive-old.json'; },
    save: async () => {},
  };
  const result = await restoreOrResetLedger(
    f.bot,
    {
      strategyId: 'pumpfun-btc5m-fractal1m-opposite-persist50-v3',
      snapshot: { shadowEntries: [{ status: 'RESOLVED_LOSS' }, { status: 'OPEN' }] },
    },
    Bot.STRATEGY.id,
  );
  assert.equal(result, 'reset');
  assert.equal(archived, true);
  assert.equal(f.bot.fractalHistoryReset.archived, true);
  assert.equal(f.bot.fractalHistoryReset.previousClosed, 1);
  assert.equal(f.bot.fractalHistoryReset.previousOpen, 1);
  assert.equal(f.bot.fractalHistoryReset.fromStrategyId, 'pumpfun-btc5m-fractal1m-opposite-persist50-v3');
  assert.equal(f.bot.fractalHistoryReset.requestId, 'pumpfun-btc-fractal-alternating150-follow-reset-v1');
  assert.equal(f.bot.fractalHistoryReset.toStrategyId, Bot.STRATEGY.id);
  assert.equal(f.bot.initialCapital, 1000);
  assert.equal(f.bot.shadowEntries.length, 0);
  assert.equal(f.bot.fractalEntryMode, Bot.ENTRY_MODE.FOLLOW_SIGNAL);
  assert.equal(f.bot.fractalModeCycleStartRealizedPnl, 0);
});

test('Binance feed refresh exposes enough one-minute candles for the chart and selector', async () => {
  const now = START + 120 * 60_000;
  const rows = Array.from({ length: 40 }, (_, i) => {
    const openTime = now - (40 - i) * 60_000;
    return [openTime, '60000', '60100', '59900', '60050', '1', openTime + 59_999];
  });
  const feed = new BinanceTickFeed({
    now: () => now,
    fetchImpl: async url => ({
      ok: true,
      json: async () => {
        assert.match(url, /interval=1m&limit=120/);
        return rows;
      },
    }),
  });
  await feed.refreshFractalHistory();
  assert.equal(feed.fractalHistoryStatus, 'READY');
  assert.equal(feed.fractalCandles.length, 40);
  assert.equal(feed.fractalCandles.at(-1).closed, true);
});

test('dashboard shows the full cross-level sweep and fractal state', async () => {
  const f = fixture();
  f.setSignal('dashboard-signal', 'UP', f.now() - 1000);
  f.setQuote('UP', f.now(), 0.48, 0.49);
  f.record.quotes.UP.asks = [{ price: 0.49, size: 30 }, { price: 0.5, size: 20 }];
  f.bot.processShadowEntries(f.record);
  f.setNow(f.now() + 500);
  f.setQuote('UP', f.now(), 0.48, 0.49);
  f.record.quotes.UP.asks = [{ price: 0.49, size: 30 }, { price: 0.5, size: 20 }];
  f.bot.processShadowEntries(f.record);
  const fs = require('node:fs');
  const vm = require('node:vm');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '../public/freqai-dashboard.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const element = () => ({
    textContent: '',
    innerHTML: '',
    className: '',
    style: { width: '' },
    addEventListener() {},
    setAttribute() {},
    classList: { add() {}, remove() {} },
    querySelectorAll() { return []; },
    querySelector() { return {}; },
  });
  vm.runInNewContext(script, {
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
      addEventListener() {},
      visibilityState: 'visible',
    },
    fetch: async () => ({ ok: true, json: async () => f.bot.snapshot() }),
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    AbortController,
    Date,
    Intl,
    console,
    navigator: { onLine: true },
    window: { addEventListener() {} },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements.get('fractalStatus').textContent, /UP SIGNAL/);
  assert.match(elements.get('recoveryState').textContent, /1 \/ 3/);
  assert.match(elements.get('fractalSummary').textContent, /BREAKOUT UP/);
  assert.match(elements.get('modelDecision').textContent, /buys UP/);
  assert.equal(elements.get('pUp').textContent, 'ACTIVE');
  assert.equal(elements.get('pDown').textContent, '—');
  assert.equal(elements.get('entryModeStatus').textContent, 'FOLLOW SIGNAL');
  assert.match(elements.get('entryModeProgress').textContent, /\$150\.00 target/);
  assert.match(elements.get('equityLabel').textContent, /Alternating fractal strategy/);
  assert.match(elements.get('restingOrders').innerHTML, /30 @ \$0\.490 \+ 20 @ \$0\.500/);
  assert.match(elements.get('restingOrders').innerHTML, /VWAP \$0\.494/);
  assert.match(html, /This is a trigger, not a maximum fill price/);
});
