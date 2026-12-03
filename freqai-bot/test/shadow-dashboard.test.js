'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/shadow-ladder-dashboard.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const START = 1800000000000;
function state() {
  return {
    now: START + 1000, status: 'RUNNING',
    strategy: { id: 'pumpfun-shadow-btc-5m-candle-win-flip-under045-v15',
      name: 'BTC 5m candle signal · win-triggered next-window flip', targetShares: 300, baseShares: 300, doubleMultiplier: 2,
      nextBetMultiplier: 1, nextBetShares: 300, entryTriggerPrice: .45, entryDelaySeconds: 0,
      entryCutoffSeconds: 180,
      signalSource: 'Binance BTCUSDT previous completed 5-minute candle',
      takeProfitBid: .99, takeProfitPayout: 1,
      stopLossBid: .01, stopLossPayout: 0, initialCapital: 3000 },
    betCycle: { tradeSequence: 0, nextMultiplier: 1, lastMultiplier: null,
      lastShares: null, lastSide: null, lastAt: null },
    signalCycle: { nextMode: 'FOLLOW_SIGNAL', lastEntryMode: null,
      lastOutcome: null, lastPositionId: null, lastUpdatedAt: null },
    account: { initialCapital: 3000, realizedPnl: 50, equity: null, cash: 2900,
      availableCash: 2900, reservedCash: 0, totalFees: 2, wins: 2, losses: 1, closedTrades: 3 },
    market: { windowStart: START, windowEnd: START + 300000, secondsRemaining: 299,
      quotes: {}, signals: {}, decisions: {}, entriesBySide: { UP: 0, DOWN: 0 },
      signal: { status: 'READY', side: 'UP', color: 'GREEN', open: 100, close: 101,
        candleStart: START - 300000, closeAt: START - 1, source: 'Binance BTCUSDT previous completed 5-minute candle' } },
    dataFeed: { status: 'READY', source: 'Polymarket outcome order books' },
    candleFeed: { status: 'READY', source: 'Binance BTCUSDT previous completed 5-minute candle',
      matchedStart: START - 300000, open: 100, close: 101 },
    positions: [], orders: [], events: [],
    equityCurve: [{ at: START, equity: null, balance: 3000 },
      { at: START + 500, equity: null, balance: 3050 }],
  };
}
async function render(s) {
  const nodes = new Map(), moves = [], timers = [];
  const context = {
    document: { getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, { innerHTML: '', className: '', style: {},
        before(other) { moves.push([id, other]); } });
      return nodes.get(id);
    } },
    fetch: async () => ({ ok: true, json: async () => s }),
    setTimeout(fn) { timers.push(fn); }, Date, console,
  };
  vm.runInNewContext(script, context);
  await new Promise(resolve => setImmediate(resolve));
  return { nodes, moves, timers };
}
test('equity section moves above market; settled balance remains visible during unknown live equity', async () => {
  const { nodes, moves } = await render(state());
  assert.equal(moves[0][0], 'marketCard');
  assert.equal(moves[0][1], nodes.get('equityCard'));
  assert.match(nodes.get('settled').innerHTML, /3,050\.00/);
  assert.match(nodes.get('equity').innerHTML, /Awaiting marks/);
  assert.match(nodes.get('curve').innerHTML, /data-series="b"/);
  assert.doesNotMatch(nodes.get('curve').innerHTML, /data-series="v"|NaN|Infinity/);
  assert.match(nodes.get('curveNote').innerHTML, /2 unavailable samples/);
  assert.match(html, /<details>[\s\S]*?Cash, fees and account details/);
});
test('chart preserves live-equity gaps instead of drawing a line across missing values', async () => {
  const s = state();
  s.equityCurve = [{ at: START, equity: 3020, balance: 3000 },
    { at: START + 300, equity: null, balance: 3000 },
    { at: START + 600, equity: 3050, balance: 3050 }];
  const { nodes } = await render(s);
  const curve = nodes.get('curve').innerHTML;
  assert.equal((curve.match(/data-series="v"/g) || []).length, 2);
  assert.equal((curve.match(/data-series="b"/g) || []).length, 1);
  assert.match(curve, /H[\d.]+V/);
  assert.doesNotMatch(curve, /NaN|Infinity/);
});
test('current active position and orders exclude expired history; older results are collapsed and bounded', async () => {
  const s = state();
  const position = i => ({ side: 'UP', shares: 200, totalCost: 66, entryPrice: .33,
    windowStart: START - i * 300000, windowEnd: START + (1 - i) * 300000,
    entryAt: START, exitAt: START - i, entryFees: 0, exitProceeds: 200,
    realizedPnl: 134, addOn: { state: 'WAITING', filledShares: 0 }, fills: [] });
  s.positions = [{ ...position(0), status: 'OPEN' },
    ...Array.from({ length: 10 }, (_, i) => ({ ...position(i + 1), status: 'PENDING_RESOLUTION' })),
    ...Array.from({ length: 12 }, (_, i) => ({ ...position(i + 20), status: 'CLOSED_TP' }))];
  s.orders = [{ side: 'DOWN', status: 'RESTING', windowStart: START, requestedShares: 200 },
    { side: 'UP', status: 'EXPIRED', windowStart: START - 300000, requestedShares: 200 }];
  const { nodes, timers } = await render(s);
  assert.equal(nodes.get('posN').innerHTML, '1');
  assert.equal(nodes.get('pendingN').innerHTML, '10');
  assert.equal((nodes.get('positions').innerHTML.match(/class="row p"/g) || []).length, 1);
  assert.match(nodes.get('positions').innerHTML, /Position · OPEN/);
  assert.equal((nodes.get('pending').innerHTML.match(/class="row p"/g) || []).length, 5);
  assert.match(nodes.get('pending').innerHTML, /5 more pending/);
  nodes.get('morePending').onclick();
  assert.equal((nodes.get('pending').innerHTML.match(/class="row p"/g) || []).length, 10);
  assert.equal(nodes.get('morePending').style.display, 'none');
  assert.equal(nodes.get('ordN').innerHTML, '1');
  assert.doesNotMatch(nodes.get('orders').innerHTML, /EXPIRED/);
  assert.equal(nodes.get('cloN').innerHTML, '5 of 12');
  assert.equal((nodes.get('closed').innerHTML.match(/class="row /g) || []).length, 5);
  nodes.get('moreClosed').onclick();
  assert.equal(nodes.get('cloN').innerHTML, '12 of 12');
  assert.equal(nodes.get('moreClosed').style.display, 'none');
  // Polling does not reset the user's expanded history limit.
  await timers[0]();
  assert.equal(nodes.get('cloN').innerHTML, '12 of 12');
  assert.match(html, /<details class="card" id="pendingDetails">/);
});
test('empty history gives an honest initial balance point, and hides empty pending/results controls', async () => {
  const s = state(); s.equityCurve = [];
  const { nodes } = await render(s);
  assert.match(nodes.get('curve').innerHTML, /data-series="b"/);
  assert.equal(nodes.get('pendingDetails').style.display, 'none');
  assert.equal(nodes.get('moreClosed').style.display, 'none');
  assert.match(nodes.get('positions').innerHTML, /No open position/);
  assert.equal(nodes.get('status').innerHTML, 'RUNNING');
});

test('dashboard explains the signal flip, one-per-window limit and modeled exits', () => {
  assert.match(html, /green signal = UP; red = DOWN; doji or missing candle = no entry/i);
  assert.match(html, /signal-following win switches the next entry to opposite mode/i);
  assert.match(html, /opposite-mode trade always returns the next entry to signal mode/i);
  assert.match(html, /alternating after every confirmed entry/i);
  assert.doesNotMatch(html, /adds 100 after a net loss|combined realized peak|800 max/i);
  assert.match(html, /1 \/ window · first 180 sec/i);
  assert.match(html, /one entry per window/i);
  assert.match(html, /not executable sales/i);
  assert.match(html, /selected ask must stay strictly below/i);
  assert.match(html, /Binance BTCUSDT 5-minute candle/i);
  assert.match(html, /trigger is not a fill-price cap/i);
  assert.doesNotMatch(html, /never sells during the window|No intrawindow sells|settlement-only closes/i);
  assert.match(html, /doji or missing\/misaligned candle means no entry/i);
});

test('dashboard shows the shared next bet size and strict $0.45 gate', async () => {
  const s = state();
  s.betCycle = { tradeSequence: 4, nextMultiplier: 2, lastMultiplier: 1,
    lastShares: 300, lastSide: 'UP', lastAt: START };
  s.strategy.nextBetMultiplier = 2;
  s.strategy.nextBetShares = 600;
  s.strategy.entryTriggerPrice = .45;
  const { nodes } = await render(s);
  const curve = nodes.get('curve').innerHTML;
  assert.doesNotMatch(curve, /data-series="cycle-|data-size-switch/);
  assert.doesNotMatch(curve, /NaN|Infinity/);
  assert.match(nodes.get('sizeTarget').innerHTML, /600 · 300 \/ 600 shares/);
  assert.match(nodes.get('entryTriggerPrice').innerHTML, /0\.45/);
  assert.match(nodes.get('fillMethod').innerHTML, /Book sweep/);
  assert.match(nodes.get('entryStatus').innerHTML, /Next bet 600 shares · base 300 \/ double 600/i);
  assert.match(nodes.get('entryStatus').innerHTML, /signal-following win switches the next entry to opposite mode/i);
  assert.match(nodes.get('entryStatus').innerHTML, /opposite-mode trade always returns the next entry to signal mode/i);
  assert.match(nodes.get('entryStatus').innerHTML, /green signal = UP; red = DOWN/i);
  assert.match(nodes.get('entryStatus').innerHTML, /strictly below \$0\.45/i);
  assert.match(nodes.get('entryStatus').innerHTML, /through the 500ms confirmation/i);
  assert.match(nodes.get('entryStatus').innerHTML, /VWAP may exceed the trigger/i);
  assert.match(nodes.get('tracking').innerHTML, /Previous completed 5m candle GREEN/);
  assert.match(nodes.get('tracking').innerHTML, /one entry per window/i);
  assert.match(nodes.get('rules').innerHTML, /first 180 seconds after the window starts/i);
  assert.match(nodes.get('rules').innerHTML, /first 180 seconds after the window starts/i);
  assert.match(nodes.get('rules').innerHTML, /Only one entry per 5-minute window/i);
  assert.match(nodes.get('curveNote').innerHTML, /alternate between the base size and 2× base regardless of outcome/i);
});

test('dashboard clearly shows opposite-signal mode and the 180-second cutoff', async () => {
  const s = state();
  s.signalCycle = { nextMode: 'OPPOSITE_SIGNAL', lastEntryMode: 'FOLLOW_SIGNAL',
    lastOutcome: 'WIN', lastPositionId: 'p1', lastUpdatedAt: START };
  s.market.selectedSide = 'DOWN';
  s.market.quotes = {
    UP: { bestBid: .42, bestAsk: .43, updatedAt: START + 1000 },
    DOWN: { bestBid: .43, bestAsk: .44, updatedAt: START + 1000 },
  };
  const { nodes } = await render(s);
  assert.match(nodes.get('tracking').innerHTML, /signal UP.*opposite mode selects DOWN/i);
  assert.match(nodes.get('tracking').innerHTML, /one opposite-signal trade next/i);
  assert.match(nodes.get('entryStatus').innerHTML, /opposite the current window’s candle signal/i);
  assert.match(nodes.get('entryStatus').innerHTML, /first 180 seconds/i);
  assert.match(nodes.get('quotes').innerHTML, /Not selected · current mode selects DOWN/);
});

test('dashboard shows selected candle, blocked opposite side and both feed states', async () => {
  const s = state();
  s.market.signal = { status: 'READY', side: 'UP', color: 'GREEN', open: 100, close: 101,
    candleStart: START - 300000, closeAt: START - 1 };
  s.market.signals = {
    UP: { status: 'SELECTED', side: 'UP', color: 'GREEN', reason: 'Previous candle selected UP.' },
    DOWN: { status: 'NOT_SELECTED', side: null, color: 'GREEN', reason: 'Previous candle selects UP.' },
  };
  s.market.decisions = {
    UP: { action: 'BUY_PENDING', reason: 'UP selected by previous green candle; ask below $0.45; confirming.' },
    DOWN: { action: 'WAIT', reason: 'Previous completed 5-minute candle was green; only UP may enter.' },
  };
  s.candleFeed.status = 'READY';
  s.market.quotes = {
    UP: { bestBid: .40, bestAsk: .41, updatedAt: START + 1000 },
    DOWN: { bestBid: .49, bestAsk: .50, updatedAt: START + 1000 },
  };
  const { nodes } = await render(s);
  assert.match(nodes.get('tracking').innerHTML, /GREEN.*UP/);
  assert.match(nodes.get('tracking').innerHTML, /UP: BUY_PENDING/);
  assert.match(nodes.get('tracking').innerHTML, /DOWN: WAIT/);
  assert.match(nodes.get('quotes').innerHTML, /Eligible: ask 0\.41/);
  assert.match(nodes.get('quotes').innerHTML, /Not selected · current mode selects UP/);
  assert.match(nodes.get('feed').innerHTML, /book source Polymarket outcome order books/);
  assert.match(nodes.get('feed').innerHTML, /candle feed READY/);
  assert.match(nodes.get('feed').innerHTML, /Binance BTCUSDT previous completed 5-minute candle/);
});

test('dashboard lists every price level filled by a triggered book sweep', async () => {
  const s = state();
  s.orders = [{ id: 'buy-position-1', type: 'TAKER_ENTRY', status: 'FILLED',
    side: 'DOWN', windowStart: START, windowEnd: START + 300000,
    requestedShares: 300, filledShares: 300, canceledShares: 0,
    triggerPrice: .45, averagePrice: (200 * .45 + 100 * .46) / 300,
    fees: 3.7455, fills: [{ price: .45, shares: 200 }, { price: .46, shares: 100 }] }];
  const { nodes } = await render(s);
  assert.match(nodes.get('orders').innerHTML, /Sweep from 0\.450 trigger/);
  assert.match(nodes.get('orders').innerHTML, /200 @ 0\.450 \+ 100 @ 0\.460/);
  assert.match(nodes.get('orders').innerHTML, /VWAP 0\.453/);
});

test('modeled closes are identified in trade logs and do not look like real market sales', async () => {
  const s = state();
  s.positions = [{ id: 'tp', side: 'UP', status: 'CLOSED_TP',
    shares: 50, entryPrice: .5, exitPrice: 1, realizedPnl: 24.375,
    exitAccounting: 'MODELED_BINARY_THRESHOLD_PAYOUT', entryFees: .625, exitFees: 0,
    windowStart: START, windowEnd: START + 300000, exitAt: START + 1000 }];
  s.orders = [{ type: 'PAPER_TP_EXIT', modeled: true, status: 'MODELED_CLOSE', side: 'UP',
    windowStart: START, requestedShares: 50, filledShares: 50, averagePrice: 1 }];
  const { nodes } = await render(s);
  assert.match(nodes.get('closed').innerHTML, /PAPER TP|Modeled payout/);
  assert.match(nodes.get('orders').innerHTML, /MODELED CLOSE/);
  assert.match(nodes.get('orders').innerHTML, /Paper TP @ 1.000/);
});

test('reset starting balance remains visible when the first saved timer sample is slightly later', async () => {
  const s = state();
  s.equityCurve = [{ at: START + 500, balance: 3000, equity: 3000 }];
  s.historyReset = { at: START, initialCapital: 3000 };
  const { nodes } = await render(s);
  assert.match(nodes.get('curve').innerHTML, /data-series="b"/);
  assert.doesNotMatch(nodes.get('curve').innerHTML, /NaN|Infinity/);
  assert.match(nodes.get('curve').innerHTML, /3,000\.00/);
});
