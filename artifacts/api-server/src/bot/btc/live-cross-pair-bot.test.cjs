'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  LiveCrossPairBot, LIVE_BOT_KEY, LEGACY_BOT_KEY, _test,
} = require('./live-cross-pair-bot.cjs');

const WINDOW_MS = 300_000;
const NOW = 1_800_000_000_000;

// A fake FOK trader. `fill(call)` returns { shares, cost } for a fill or null
// for a kill; the order lookup then reports the matched share count.
function makeBot({ fill, traderOverrides = {}, botOverrides = {}, collateral = 100, asks } = {}) {
  let currentTime = NOW;
  const saved = [];
  const calls = [];
  const auditRecords = [];
  const exchangeOrders = new Map();
  let orderNumber = 0;
  const trader = {
    async placeFokMarketBuy(tokenId, amountUsd, maxPrice) {
      const id = `exchange-${++orderNumber}`;
      calls.push({ tokenId, amountUsd, maxPrice, id, orderType: 'FOK', orderStyle: 'USD_NOTIONAL_MARKET_BUY' });
      const result = fill ? fill({ tokenId, amountUsd, maxPrice, id })
        : { shares: amountUsd / 0.5, cost: amountUsd };
      if (!result) {
        const error = new Error('order couldn\'t be fully filled. FOK orders are fully filled or killed.');
        error.noFill = true;
        error.submissionUncertain = false;
        error.code = 'fok_not_filled';
        throw error;
      }
      exchangeOrders.set(id, { id, status: 'MATCHED', sizeMatched: String(result.shares) });
      return {
        id,
        status: 'matched',
        makingAmount: String(result.cost),
        takingAmount: String(result.shares),
        tradeIds: ['trade-1'],
        transactionsHashes: [],
      };
    },
    async fetchOrder(id) { return exchangeOrders.get(id); },
    async cancelOrder(id) { return { canceled: [id] }; },
    ...traderOverrides,
  };
  const store = {
    async initialize() {},
    async loadState() { return null; },
    async saveState(state) { saved.push(JSON.parse(JSON.stringify(state))); },
  };
  const marketData = {
    async getAssetMarket() { return null; },
    async getBook() { return { bids: [], asks: [] }; },
    connectMarketStream() { return { close() {} }; },
    async getMarket() { return null; },
  };
  const candleFeed = {
    gate: {
      resolved: true,
      status: 'TEST_ALLOW_BOTH',
      allowedSides: ['UP', 'DOWN'],
      source: 'TEST',
      reason: 'Test fixture allows both sides.',
    },
    gateForWindow(windowStart) { return { ...this.gate, windowStart }; },
    snapshot() { return { status: 'TEST', source: 'TEST' }; },
    async start() {},
    stop() {},
  };
  const bot = new LiveCrossPairBot({
    stateStore: store,
    trader,
    tradingEnabled: true,
    marketData,
    candleFeed,
    auditLogger: record => auditRecords.push(record),
    now: () => currentTime,
    sleep: async () => { botOverrides.onSleep?.(bot, () => currentTime, value => { currentTime = value; }); },
    orderTimeoutMs: 500,
    orderPollMs: 100,
    ...botOverrides,
  });
  const windowStart = Math.floor(NOW / WINDOW_MS) * WINDOW_MS;
  bot.windowStart = windowStart;
  bot.windowEnd = windowStart + WINDOW_MS;
  bot.earliestTradableWindowStart = windowStart;
  bot.storageHealthy = true;
  bot.liveAccount = { authenticated: true, accountReady: true, status: 'READY', collateral };
  const market = {
    asset: 'BTC',
    id: `btc-${windowStart}`,
    conditionId: `condition-BTC-${windowStart}`,
    slug: `btc-updown-5m-${windowStart / 1000}`,
    start: windowStart,
    end: windowStart + WINDOW_MS,
    raw: { feesEnabled: false, orderMinSize: 5, orderPriceMinTickSize: 0.01 },
    tokens: { UP: `btc-up-${windowStart}`, DOWN: `btc-down-${windowStart}` },
  };
  bot.marketContexts = new Map([['BTC', market]]);
  for (const side of ['UP', 'DOWN']) {
    bot.tokenRefs.set(market.tokens[side], { asset: 'BTC', side, market });
  }
  bot.windows = new Map();
  // The fake trader has no account endpoints; keep the account ready between attempts.
  bot.refreshAccount = async () => {};
  void asks;
  return {
    bot, calls, saved, auditRecords, windowStart,
    setNow(value) { currentTime = value; },
    getNow() { return currentTime; },
    setCandleGate(gate) { candleFeed.gate = gate; },
  };
}

function setAsk(bot, side, ask, { at, size = 1000, levels = null } = {}) {
  const tokenId = bot.marketContexts.get('BTC').tokens[side];
  bot.books.set(tokenId, {
    bids: ask == null ? [] : [{ price: Math.max(0.01, ask - 0.01), size }],
    asks: levels || (ask == null ? [] : [{ price: ask, size }]),
    updatedAt: at,
    sourceTimestamp: at,
  });
}

function rungs(bot, side) {
  const state = bot.windowState().sides[side].rungs;
  return Object.fromEntries(Object.entries(state).map(([id, rung]) => [id, rung.status]));
}

async function step(ctx, at, books) {
  ctx.setNow(at);
  for (const [side, ask, opts] of books) setAsk(ctx.bot, side, ask, { at, ...(opts || {}) });
  await ctx.bot.evaluateNow(at);
}

test('dip arming is strictly below each threshold (equal prices do not arm)', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.40], ['DOWN', 0.50]]);
  assert.deepEqual(rungs(ctx.bot, 'UP'), { A: 'WAITING_DIP', B: 'WAITING_DIP', C: 'WAITING_DIP' });
  await step(ctx, t + 100, [['UP', 0.39]]);
  assert.deepEqual(rungs(ctx.bot, 'UP'), { A: 'ARMED', B: 'WAITING_DIP', C: 'WAITING_DIP' });
  await step(ctx, t + 200, [['UP', 0.30]]);
  assert.equal(rungs(ctx.bot, 'UP').B, 'WAITING_DIP');
  await step(ctx, t + 300, [['UP', 0.29]]);
  assert.equal(rungs(ctx.bot, 'UP').B, 'ARMED');
  assert.equal(rungs(ctx.bot, 'UP').C, 'WAITING_DIP');
  await step(ctx, t + 400, [['UP', 0.20]]);
  assert.equal(rungs(ctx.bot, 'UP').C, 'WAITING_DIP');
  await step(ctx, t + 500, [['UP', 0.19]]);
  assert.equal(rungs(ctx.bot, 'UP').C, 'ARMED');
  assert.equal(ctx.calls.length, 0);
});

test('recovery triggers are inclusive: A 0.48, B 0.40, C 0.35; unarmed rungs never trigger', async () => {
  for (const [dip, recover, rung] of [[0.39, 0.48, 'A'], [0.29, 0.40, 'B'], [0.19, 0.35, 'C']]) {
    const ctx = makeBot();
    const t = ctx.windowStart;
    await step(ctx, t, [['UP', 0.9], ['DOWN', 0.9]]);
    await step(ctx, t + 100, [['UP', dip]]);
    // Only rungs armed by this dip level can trigger: use a recovery just below.
    await step(ctx, t + 200, [['UP', Number((recover - 0.01).toFixed(2))]]);
    const before = ctx.calls.length;
    await step(ctx, t + 300, [['UP', recover]]);
    assert.ok(ctx.calls.length > before, `rung ${rung} triggers at ${recover}`);
    assert.equal(rungs(ctx.bot, 'UP')[rung], 'FILLED');
  }
  // A rung that never armed does not trigger even at a high ask.
  const ctx = makeBot();
  await step(ctx, ctx.windowStart, [['UP', 0.60], ['DOWN', 0.60]]);
  await step(ctx, ctx.windowStart + 100, [['UP', 0.95]]);
  assert.equal(ctx.calls.length, 0);
});

test('first triggered side locks the window; the other side is locked out', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.35]]);
  await step(ctx, t + 100, [['UP', 0.50], ['DOWN', 0.30]]);
  assert.equal(ctx.bot.windowState().lockedSide, 'UP');
  const callsAfterLock = ctx.calls.length;
  assert.ok(callsAfterLock >= 1);
  assert.ok(Object.values(rungs(ctx.bot, 'DOWN')).every(status => status === 'LOCKED_OUT'));
  // DOWN recovering later cannot enter.
  await step(ctx, t + 200, [['DOWN', 0.10]]);
  await step(ctx, t + 300, [['DOWN', 0.90], ['UP', 0.55]]);
  assert.ok(ctx.calls.every(call => call.tokenId === `btc-up-${t}`));
});

test('timestamp-identical simultaneous triggers lock UP deterministically; earlier quote wins otherwise', async () => {
  const same = makeBot();
  const t = same.windowStart;
  await step(same, t, [['UP', 0.35], ['DOWN', 0.35]]);
  await step(same, t + 100, [['DOWN', 0.60], ['UP', 0.60]]);
  assert.equal(same.bot.windowState().lockedSide, 'UP');
  assert.match(same.bot.windowState().lockReason, /UP tie-break/);

  const earlier = makeBot();
  await step(earlier, t, [['UP', 0.35], ['DOWN', 0.35]]);
  earlier.setNow(t + 200);
  setAsk(earlier.bot, 'DOWN', 0.60, { at: t + 150 });
  setAsk(earlier.bot, 'UP', 0.60, { at: t + 180 });
  await earlier.bot.evaluateNow(t + 200);
  assert.equal(earlier.bot.windowState().lockedSide, 'DOWN');
});

test('at most three entries per window, one per rung, never re-triggered', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.15], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.60]]);
  assert.equal(ctx.calls.length, 3);
  assert.deepEqual(rungs(ctx.bot, 'UP'), { A: 'FILLED', B: 'FILLED', C: 'FILLED' });
  assert.equal(ctx.bot.windowState().entriesFilled, 3);
  await step(ctx, t + 150, [['UP', 0.10]]);
  await step(ctx, t + 200, [['UP', 0.70]]);
  await step(ctx, t + 250, [['UP', 0.20], ['DOWN', 0.10]]);
  await step(ctx, t + 280, [['DOWN', 0.80]]);
  assert.equal(ctx.calls.length, 3);
  assert.equal(ctx.bot.positions.length, 3);
  assert.deepEqual(ctx.bot.positions.map(p => p.rung).sort(), ['A', 'B', 'C']);
});

test('entries remain eligible late in the window and stop at market close', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t + 10_000, [['DOWN', 0.35], ['UP', 0.80]]);
  await step(ctx, t + 290_000, [['DOWN', 0.60]]);
  assert.equal(ctx.calls.length, 1, 'rung A enters after 150 seconds, at 290 seconds');
  const closed = makeBot();
  await step(closed, t + 10_000, [['DOWN', 0.35], ['UP', 0.80]]);
  closed.setNow(t + WINDOW_MS);
  setAsk(closed.bot, 'DOWN', 0.60, { at: t + WINDOW_MS });
  await closed.bot.evaluateNow(t + WINDOW_MS);
  assert.equal(closed.calls.length, 0);
});

test('green candle gate permits UP only, and the window decision stays fixed', async () => {
  const ctx = makeBot();
  ctx.setCandleGate({
    resolved: true, status: 'GREEN_CANDLE', allowedSide: 'UP',
    source: 'BINANCE_SPOT_5M', reason: 'Previous BTC candle was green.',
  });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.35]]);
  assert.equal(rungs(ctx.bot, 'UP').A, 'ARMED');
  assert.equal(rungs(ctx.bot, 'DOWN').A, 'CANDLE_FILTERED');
  assert.equal(ctx.bot.windowState().candleGate.allowedSide, 'UP');

  ctx.setCandleGate({
    resolved: true, status: 'RED_CANDLE', allowedSide: 'DOWN',
    source: 'BINANCE_SPOT_5M', reason: 'A later change cannot change this window.',
  });
  await step(ctx, t + 100, [['UP', 0.60], ['DOWN', 0.60]]);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.bot.orders[0].side, 'UP');
});

test('red candle gate permits DOWN only and unresolved or directionless gate blocks entries', async () => {
  const down = makeBot();
  down.setCandleGate({
    resolved: true, status: 'RED_CANDLE', allowedSide: 'DOWN',
    source: 'BINANCE_SPOT_5M', reason: 'Previous BTC candle was red.',
  });
  const t = down.windowStart;
  await step(down, t, [['UP', 0.35], ['DOWN', 0.35]]);
  assert.equal(rungs(down.bot, 'DOWN').A, 'ARMED');
  assert.equal(rungs(down.bot, 'UP').A, 'CANDLE_FILTERED');
  await step(down, t + 100, [['UP', 0.60], ['DOWN', 0.60]]);
  assert.equal(down.calls.length, 1);
  assert.equal(down.bot.orders[0].side, 'DOWN');

  const noDirection = makeBot();
  noDirection.setCandleGate({
    resolved: true, status: 'DOJI_WITHOUT_PRIOR_DIRECTION', allowedSide: null,
    source: 'BINANCE_SPOT_5M', reason: 'Two dojis provide no direction.',
  });
  await step(noDirection, noDirection.windowStart, [['UP', 0.35], ['DOWN', 0.35]]);
  await step(noDirection, noDirection.windowStart + 100, [['UP', 0.60], ['DOWN', 0.60]]);
  assert.equal(noDirection.calls.length, 0);
});

test('each entry requests at least the 5-share market minimum in USD, FOK capped at $0.99', async () => {
  const fills = [
    { shares: 9.9, cost: 4.95 },
    { shares: 7.92, cost: 4.95 },
    { shares: 5, cost: 4.95 },
  ];
  let index = 0;
  const ctx = makeBot({ fill: () => fills[index++] });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.15], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.60]]);
  assert.equal(ctx.calls.length, 3);
  assert.ok(ctx.calls.every(call => call.amountUsd === 4.95 && call.maxPrice === 0.99
    && call.orderType === 'FOK' && call.orderStyle === 'USD_NOTIONAL_MARKET_BUY'));
  const positions = ctx.bot.positions.slice().reverse();
  assert.deepEqual(positions.map(p => p.shares), [9.9, 7.92, 5]);
  assert.deepEqual(positions.map(p => p.totalCostEstimate), [4.95, 4.95, 4.95]);
  assert.equal(positions[0].entryPrice, 0.5);
  assert.equal(positions[1].entryPrice, 0.625);
  assert.equal(positions[2].entryPrice, 0.99);
  const orders = ctx.bot.orders;
  assert.ok(orders.every(o => o.orderType === 'FOK' && o.amountUsd === 4.95
    && o.baseNotionalUsd === 1 && o.minimumOrderShares === 5 && o.requestedShares === null));
  assert.ok(positions.every(p => p.submittedAt != null && p.entryAt != null && p.orderId));
});

test('USD size rises with the live market minimum and fails closed when that minimum is unknown', async () => {
  const raised = makeBot();
  const raisedMarket = raised.bot.marketContexts.get('BTC');
  raisedMarket.minimumOrderSizeBySide = { UP: 7, DOWN: 5 };
  const t = raised.windowStart;
  await step(raised, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(raised, t + 100, [['UP', 0.50]]);
  assert.equal(raised.calls[0].amountUsd, 6.93);
  assert.equal(raised.bot.orders[0].minimumOrderShares, 7);
  assert.equal(raised.bot.orders[0].minimumNotionalUsd, 6.93);

  const unknown = makeBot();
  unknown.bot.marketContexts.get('BTC').raw = { feesEnabled: false };
  await step(unknown, unknown.windowStart, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(unknown, unknown.windowStart + 100, [['UP', 0.50]]);
  assert.equal(unknown.calls.length, 0);
  assert.equal(unknown.bot.orders.length, 0);
  assert.equal(rungs(unknown.bot, 'UP').A, 'ARMED');
  assert.equal(unknown.bot.windowState().sides.UP.rungs.A.lastAttempt.outcome, 'SKIPPED_MINIMUM_SIZE');
});

function round6(v) { return Math.round(v * 1e6) / 1e6; }

test('a fresh trigger submits immediately without a post-trigger book or depth check', async () => {
  let sleeps = 0;
  const ctx = makeBot({
    fill: () => null,
    botOverrides: { onSleep: () => { sleeps += 1; } },
  });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50, { size: 8 }]]);
  assert.equal(ctx.calls.length, 1, 'the FOK request reaches the trader despite thin local depth');
  assert.equal(sleeps, 0, 'there is no post-trigger wait');
  assert.equal(ctx.calls[0].amountUsd, 4.95);
  assert.equal(ctx.calls[0].maxPrice, 0.99);
  assert.equal(ctx.bot.orders[0].status, 'NO_FILL', 'the venue-side FOK result decides the fill');
  assert.equal(ctx.bot.orders[0].secondBook, undefined);
  assert.equal(ctx.bot.windowState().sides.UP.rungs.A.lastAttempt.outcome, 'NO_FILL');
});

test('stale feed quotes do not trigger; a fresh quote can trigger normally', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  ctx.setNow(t + 100);
  setAsk(ctx.bot, 'UP', 0.50, { at: t + 100 });
  ctx.setNow(t + 2_101);
  await ctx.bot.evaluateNow(t + 2_101);
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.bot.windowState().lockedSide, null);

  await step(ctx, t + 2_200, [['UP', 0.50]]);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.bot.windowState().lockedSide, 'UP');
});

test('FOK kill is a recorded no-fill with diagnostics; no retry while the ask stays above the trigger', async () => {
  const ctx = makeBot({ fill: () => null });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  assert.equal(ctx.calls.length, 1);
  assert.equal(rungs(ctx.bot, 'UP').A, 'ARMED');
  assert.equal(ctx.bot.windowState().sides.UP.rungs.A.lastAttempt.outcome, 'NO_FILL');
  const order = ctx.bot.orders[0];
  assert.equal(order.status, 'NO_FILL');
  assert.equal(order.matchedShares, 0);
  assert.equal(order.noFillDiagnostics.maxPrice, 0.99);
  assert.equal(order.noFillDiagnostics.requestedShares, null);
  assert.equal(order.noFillDiagnostics.requestedUsd, 4.95);
  assert.equal(order.noFillDiagnostics.errorCode, 'fok_not_filled');
  assert.equal(order.noFillDiagnostics.askAtSecondBookCheck, undefined);
  assert.equal(ctx.bot.positions.length, 0);
  await step(ctx, t + 200, [['UP', 0.55]]);
  await step(ctx, t + 300, [['UP', 0.60]]);
  assert.equal(ctx.calls.length, 1);
  // The window stays locked to UP even without a fill.
  assert.equal(ctx.bot.windowState().lockedSide, 'UP');
});

test('uncertain submissions are retained and never retried', async () => {
  const ctx = makeBot({
    traderOverrides: {
      async placeFokMarketBuy() { throw new Error('socket hang up'); },
    },
  });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  await step(ctx, t + 200, [['UP', 0.52]]);
  assert.equal(ctx.bot.orders.length, 1);
  assert.equal(ctx.bot.orders[0].status, 'SUBMISSION_UNCERTAIN');
  assert.equal(ctx.bot.orders[0].retryPolicy, 'DO_NOT_RETRY_THIS_RUNG_WINDOW');
  assert.equal(rungs(ctx.bot, 'UP').A, 'UNCERTAIN');
  assert.equal(ctx.bot.positions.length, 0);
});

test('a $0.99 ask is accepted inclusively', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.99]]);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].maxPrice, 0.99);
});

test('collateral must cover the adjusted USD amount, maximum modeled fees, and buffer', async () => {
  for (const collateral of [5.34, 5.343, null]) {
    const ctx = makeBot({ collateral });
    ctx.bot.marketContexts.get('BTC').raw = { feesEnabled: true, orderMinSize: 5, orderPriceMinTickSize: 0.01 };
    const t = ctx.windowStart;
    await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
    await step(ctx, t + 100, [['UP', 0.50]]);
    assert.equal(ctx.calls.length, 0, String(collateral));
    assert.equal(rungs(ctx.bot, 'UP').A, 'ARMED');
    assert.equal(ctx.bot.windowState().sides.UP.rungs.A.lastAttempt.outcome, 'SKIPPED_COLLATERAL');
  }
  const enough = makeBot({ collateral: 5.35 });
  enough.bot.marketContexts.get('BTC').raw = { feesEnabled: true, orderMinSize: 5, orderPriceMinTickSize: 0.01 };
  await step(enough, enough.windowStart, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(enough, enough.windowStart + 100, [['UP', 0.50]]);
  assert.equal(enough.calls.length, 1);
});

test('fees are estimated from the market fee schedule and charged against cost and P&L', async () => {
  const ctx = makeBot({ fill: () => ({ shares: 9.9, cost: 4.95 }) });
  ctx.bot.marketContexts.get('BTC').raw = { feesEnabled: true, orderMinSize: 5, orderPriceMinTickSize: 0.01 };
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  const position = ctx.bot.positions[0];
  // default fee schedule: 0.07 * p * (1 - p) * shares at p = 0.5, 9.9 shares
  assert.equal(position.entryFeesEstimate, 0.17325);
  assert.equal(ctx.bot.orders[0].feesEstimate, 0.17325);
  assert.match(ctx.bot.orders[0].feeBasis, /ESTIMATED/);
  // Resolve as a win: payout 9.9 shares - 4.95 cost - 0.17325 fee.
  ctx.bot.marketData.getMarket = async () => ({ outcomes: ['Up', 'Down'], outcomePrices: ['1', '0'] });
  position.status = 'PENDING_RESOLUTION';
  await ctx.bot.resolveDue(t + WINDOW_MS + 10_000);
  assert.equal(position.status, 'RESOLVED_WIN');
  assert.equal(position.realizedPnlEstimate, 4.77675);
});

test('shares and times come from exchange data; disagreements are recorded', async () => {
  const ctx = makeBot({
    fill: () => ({ shares: 8, cost: 4.95 }),
    traderOverrides: {
      async fetchOrderFills() {
        return [
          { price: 0.62, shares: 3, feeRateBps: 720, matchedAt: '2027-01-15T08:00:01.250Z' },
          { price: 0.618, shares: 5, feeRateBps: 720, matchedAt: '2027-01-15T08:00:01.500Z' },
        ];
      },
    },
  });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  const order = ctx.bot.orders[0];
  assert.equal(order.fillDetailsStatus, 'EXCHANGE_TRADES');
  assert.equal(order.matchedShares, 8);
  assert.equal(order.matchedAt, Date.parse('2027-01-15T08:00:01.250Z'));
  assert.equal(order.matchedAtSource, 'exchange trade timestamp');
  assert.equal(order.averagePrice, 0.61875);
  assert.equal(order.fillDiscrepancy, undefined);
  assert.equal(ctx.bot.positions[0].entryAt, order.matchedAt);
  assert.equal(ctx.bot.positions[0].submittedAt, order.submittedAt);
});

test('read-only mode and unready accounts never lock or submit', async () => {
  const ctx = makeBot();
  ctx.bot.tradingEnabled = false;
  await step(ctx, ctx.windowStart, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, ctx.windowStart + 100, [['UP', 0.50]]);
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.bot.windowState().lockedSide, null);
});

test('mid-window starts skip the partially observed window', async () => {
  const ctx = makeBot();
  ctx.bot.earliestTradableWindowStart = ctx.windowStart + WINDOW_MS;
  await step(ctx, ctx.windowStart, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, ctx.windowStart + 100, [['UP', 0.50]]);
  assert.equal(ctx.calls.length, 0);
});

test('filled positions are held to resolution: no sells, no early exits', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  await step(ctx, t + 200, [['UP', 0.99]]);
  await step(ctx, t + 300, [['UP', 0.01]]);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.bot.positions[0].status, 'OPEN');
  assert.equal(typeof ctx.bot.sellPosition, 'undefined');
  assert.equal(ctx.bot.positions[0].shares, 9.9);
  await ctx.bot.advanceWindow(t + WINDOW_MS, t + WINDOW_MS);
  assert.equal(ctx.bot.positions[0].status, 'PENDING_RESOLUTION');
});

test('state key is new; the legacy ledger is loaded read-only with its reset marker and never written', async () => {
  assert.notEqual(LIVE_BOT_KEY, LEGACY_BOT_KEY);
  assert.equal(LEGACY_BOT_KEY, 'btc-eth-live-cross-pair');
  const legacyState = {
    strategy: { id: 'btc-eth-mixed-pairs-live', version: 'old' },
    positions: [{ id: 'cross-position-1', status: 'RESOLVED_WIN', realizedPnlEstimate: 1.25 }],
    orders: [{ localId: 'cross-live-1' }],
    cycles: [{ id: 'cycle-1' }],
    historyResetRequestId: 'reset-2026-11-14',
  };
  const writes = [];
  const legacyStateStore = {
    async loadState() { return legacyState; },
    async loadResetMarkers() { return [{ requestId: 'reset-2026-11-14', completedAt: 1 }]; },
    async saveState(s) { writes.push(s); },
    async resetHistoryOnce() { writes.push('reset'); },
  };
  const ctx = makeBot({ botOverrides: { legacyStateStore } });
  await ctx.bot.loadLegacyHistory();
  const snapshot = ctx.bot.snapshot();
  assert.equal(snapshot.legacy.readOnly, true);
  assert.equal(snapshot.legacy.counts.positions, 1);
  assert.equal(snapshot.legacy.realizedPnlEstimate, 1.25);
  assert.equal(snapshot.legacy.resetMarkers[0].requestId, 'reset-2026-11-14');
  assert.equal(snapshot.legacy.historyResetRequestId, 'reset-2026-11-14');
  // Persisting the new strategy never touches the legacy store.
  await ctx.bot.persist();
  assert.ok(ctx.saved.length > 0);
  assert.equal(writes.length, 0);
  assert.deepEqual(legacyState.positions, [{ id: 'cross-position-1', status: 'RESOLVED_WIN', realizedPnlEstimate: 1.25 }]);
});

test('new-strategy state round-trips through persistence', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  const persisted = ctx.saved.at(-1);
  assert.equal(persisted.strategy.id, _test.STRATEGY_ID);
  const restored = makeBot().bot;
  restored.restoreState(persisted);
  assert.equal(restored.positions.length, 1);
  assert.equal(restored.orders.length, 1);
  assert.equal(restored.windowState(t).lockedSide, 'UP');
  assert.equal(restored.windowState(t).sides.UP.rungs.A.status, 'FILLED');
});

test('start() on a new key with legacy data does not call any legacy write path', async () => {
  const writes = [];
  const store = {
    async initialize() {},
    async loadState() { return null; },
    async saveState(state) { writes.push(['new', state.strategy.id]); },
  };
  const legacyStateStore = {
    async loadState() { return { strategy: { id: 'btc-eth-mixed-pairs-live' }, positions: [], orders: [], cycles: [] }; },
    async loadResetMarkers() { return []; },
    async saveState() { writes.push(['legacy']); },
  };
  const bot = new LiveCrossPairBot({
    stateStore: store,
    legacyStateStore,
    tradingEnabled: false,
    marketData: {
      async getAssetMarket() { return null; },
      connectMarketStream() { return { close() {} }; },
    },
    candleFeed: {
      async start() {},
      stop() {},
      gateForWindow(windowStart) {
        return { resolved: true, status: 'TEST', allowedSides: ['UP', 'DOWN'], windowStart };
      },
      snapshot() { return { status: 'TEST' }; },
    },
    now: () => NOW,
  });
  await bot.start();
  await bot.stop();
  assert.ok(writes.length > 0);
  assert.ok(writes.every(([kind]) => kind === 'new'));
  assert.equal(bot.snapshot().legacy.status, 'LOADED');
});

test('strategy snapshot and dashboard carry the new strategy markers', () => {
  const { bot } = makeBot();
  const strategy = bot.strategySnapshot();
  assert.equal(strategy.orderType, 'FOK');
  assert.equal(strategy.entryShares, null);
  assert.equal(strategy.entryNotionalUsd, 1);
  assert.equal(strategy.minimumOrderSizeShares, 5);
  assert.equal(strategy.minimumEffectiveNotionalUsd, 4.95);
  assert.equal(strategy.currentEffectiveNotionalUsd, 4.95);
  assert.equal(strategy.orderStyle, 'USD-notional FOK market buy; actual share count depends on fill price');
  assert.equal(strategy.buyPriceCap, 0.99);
  assert.equal(strategy.secondBookDelayMs, 0);
  assert.equal(strategy.maxEntriesPerWindow, 3);
  assert.match(strategy.sizing, /Base target is \$1 USD per triggered rung/);
  assert.match(strategy.execution, /USD-notional FOK market BUY/);
  assert.match(strategy.execution, /current market minimum shares/);
  assert.match(strategy.execution, /No post-trigger wait/);
  assert.match(strategy.execution, /or local depth pre-check/i);
  assert.match(strategy.quoteRequirements, /2000ms/);
  assert.equal(strategy.entryCutoffSeconds, null);
  assert.deepEqual(strategy.rungs.map(r => [r.id, r.armBelow, r.triggerAtLeast]),
    [['A', 0.4, 0.48], ['B', 0.3, 0.4], ['C', 0.2, 0.35]]);
  const html = fs.readFileSync(path.join(__dirname, '../../../public/live-mispricing.html'), 'utf8');
  for (const marker of ['BTC 5m Dip-Recovery Rungs', 'Side lock', 'BTC candle gate',
    'Execution (FOK)', 'Entry rungs', 'state.sides', 'Legacy ledger (read-only)']) {
    assert.ok(html.includes(marker), marker);
  }
  for (const stale of ['Mixed Pairs', 'about 7 shares', 'below $0.80', 'Inverse-pair exit',
    'Exactly 6 shares per trigger', 'fixed 6-share FOK entries']) {
    assert.equal(html.includes(stale), false, stale);
  }
  const snapshot = bot.snapshot();
  assert.deepEqual(snapshot.sides.map(s => s.side), ['UP', 'DOWN']);
  assert.equal(snapshot.window.maxEntries, 3);
});

test('audit records carry no token IDs, order IDs or collateral', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  const text = JSON.stringify(ctx.auditRecords);
  assert.ok(ctx.auditRecords.some(r => r.type === 'ORDER_RESULT'));
  assert.equal(text.includes(`btc-up-${t}`), false);
  assert.equal(text.includes('exchange-'), false);
  assert.equal(text.includes('collateral'), false);
});

// --- Demo-matching retry / cap semantics -----------------------------------

function killThenFill(killCount) {
  let seen = 0;
  return () => (++seen <= killCount ? null : { shares: 10, cost: 5 });
}

test('a FOK no-fill leaves the rung armed and eligible; filled-entry cap is untouched', async () => {
  const ctx = makeBot({ fill: killThenFill(1) });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  const rung = ctx.bot.windowState().sides.UP.rungs.A;
  assert.equal(rung.status, 'ARMED');
  assert.equal(rung.armed, true);
  assert.equal(rung.attemptCount, 1);
  assert.equal(rung.attempts[0].outcome, 'NO_FILL');
  assert.equal(ctx.bot.windowState().entriesFilled, 0);
  assert.equal(ctx.bot.windowState().lockedSide, 'UP');
});

test('retry needs a fresh below-trigger then upward crossing; staying above never retries', async () => {
  const ctx = makeBot({ fill: killThenFill(1) });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  assert.equal(ctx.calls.length, 1);
  for (const [i, ask] of [0.52, 0.60, 0.48, 0.70].entries()) {
    await step(ctx, t + 200 + i * 100, [['UP', ask]]);
  }
  assert.equal(ctx.calls.length, 1, 'no retry while ask stays at or above trigger');
  // Dip below the trigger (but not necessarily below the dip level), then cross up.
  await step(ctx, t + 700, [['UP', 0.47]]);
  assert.equal(ctx.calls.length, 1, 'falling below trigger alone does not retry');
  await step(ctx, t + 800, [['UP', 0.48]]);
  assert.equal(ctx.calls.length, 2, 'new upward crossing retries');
  assert.equal(rungs(ctx.bot, 'UP').A, 'FILLED');
  assert.equal(ctx.bot.windowState().sides.UP.rungs.A.attemptCount, 2);
  // A filled rung never fires again, even after another crossing.
  await step(ctx, t + 900, [['UP', 0.10]]);
  await step(ctx, t + 1000, [['UP', 0.70]]);
  const rungA = ctx.bot.windowState().sides.UP.rungs.A;
  assert.equal(rungA.attemptCount, 2, 'filled rung A is never attempted again');
  assert.equal(rungA.status, 'FILLED');
  // Only B and C (fresh dip and crossing) add entries.
  assert.equal(ctx.bot.windowState().entriesFilled, 3);
});

test('a crossing is required: armed with a first observation already above trigger does not fire', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  // The first fresh observation is already above every trigger: no dip, no arm.
  await step(ctx, t, [['UP', 0.60], ['DOWN', 0.60]]);
  await step(ctx, t + 100, [['UP', 0.62]]);
  assert.equal(ctx.calls.length, 0);
});

test('failed attempts do not consume the three-entry filled cap', async () => {
  // Rung A fails twice (with fresh crossings), then fills; B and C still fill.
  const ctx = makeBot({ fill: killThenFill(2) });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.15], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]); // A,B,C trigger together: A, B killed, C fills
  assert.equal(ctx.calls.length, 3);
  assert.equal(ctx.bot.windowState().entriesFilled, 1);
  assert.equal(ctx.bot.windowState().attemptCount, 3);
  await step(ctx, t + 200, [['UP', 0.30]]);
  await step(ctx, t + 300, [['UP', 0.50]]); // fresh crossings for A and B
  assert.equal(ctx.calls.length, 5);
  assert.equal(ctx.bot.windowState().entriesFilled, 3);
  assert.deepEqual(rungs(ctx.bot, 'UP'), { A: 'FILLED', B: 'FILLED', C: 'FILLED' });
  assert.equal(ctx.bot.positions.length, 3);
});

test('an uncertain submission blocks that rung from retrying, even after fresh crossings', async () => {
  const ctx = makeBot({
    traderOverrides: { async placeFokMarketBuy() { throw new Error('socket hang up'); } },
  });
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.50]]);
  assert.equal(rungs(ctx.bot, 'UP').A, 'UNCERTAIN');
  await step(ctx, t + 200, [['UP', 0.30]]);
  await step(ctx, t + 300, [['UP', 0.55]]);
  assert.equal(ctx.calls.length, 0);
  assert.equal(ctx.bot.orders.length, 1);
  assert.equal(rungs(ctx.bot, 'UP').A, 'UNCERTAIN');
  assert.equal(ctx.bot.windowState().entriesFilled, 0);
});

test('an uncertain order reconciled as unfilled re-arms the rung (fresh crossing still required); reconciled fill records a position', async () => {
  for (const reconciledAs of ['CANCELLED', 'MATCHED']) {
    let lookup = null;
    const ctx = makeBot({
      traderOverrides: {
        async placeFokMarketBuy() {
          const error = new Error('socket hang up');
          // An exchange ID is known, but the submission result is uncertain.
          error.orderId = 'exchange-lost';
          throw error;
        },
        async fetchOrder() { return lookup; },
      },
    });
    const t = ctx.windowStart;
    await step(ctx, t, [['UP', 0.35], ['DOWN', 0.9]]);
    await step(ctx, t + 100, [['UP', 0.50]]);
    const order = ctx.bot.orders[0];
    order.id = 'exchange-lost';
    order.tokenId = order.tokenId;
    // Still unknown at the exchange: remains blocked.
    ctx.setNow(t + 10_000);
    await ctx.bot.reconcileUncertainOrders(t + 10_000);
    assert.equal(rungs(ctx.bot, 'UP').A, 'UNCERTAIN');
    lookup = { id: 'exchange-lost', status: reconciledAs, sizeMatched: reconciledAs === 'MATCHED' ? '10' : '0' };
    setAsk(ctx.bot, 'UP', 0.50, { at: t + 20_000 });
    ctx.setNow(t + 20_000);
    await ctx.bot.reconcileUncertainOrders(t + 20_000);
    if (reconciledAs === 'MATCHED') {
      assert.equal(rungs(ctx.bot, 'UP').A, 'FILLED');
      assert.equal(ctx.bot.windowState().entriesFilled, 1);
      assert.equal(ctx.bot.positions.length, 1);
    } else {
      assert.equal(rungs(ctx.bot, 'UP').A, 'ARMED');
      assert.equal(ctx.bot.windowState().entriesFilled, 0);
      // The ask is still above trigger: no retry without a fresh crossing.
      await step(ctx, t + 21_000, [['UP', 0.52]]);
      assert.equal(ctx.calls.length, 0);
    }
  }
});

test('simultaneous confirmed fills cap at three, and pending attempts reserve slots', async () => {
  const ctx = makeBot();
  const t = ctx.windowStart;
  await step(ctx, t, [['UP', 0.15], ['DOWN', 0.9]]);
  await step(ctx, t + 100, [['UP', 0.60]]);
  assert.equal(ctx.bot.windowState().entriesFilled, 3);
  assert.equal(ctx.bot.positions.length, 3);
  // Two filled entries already: only one slot remains for two simultaneous triggers.
  const reserved = makeBot();
  await step(reserved, t, [['UP', 0.15], ['DOWN', 0.9]]);
  reserved.bot.windowState().entriesFilled = 2;
  await step(reserved, t + 100, [['UP', 0.60]]);
  assert.equal(reserved.calls.length, 1);
  const states = rungs(reserved.bot, 'UP');
  assert.equal(Object.values(states).filter(status => status === 'FILLED').length, 1);
  assert.equal(Object.values(states).filter(status => status === 'ARMED').length, 2);
  assert.equal(reserved.bot.windowState().entriesFilled, 3);
});
