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
    strategy: { baseShares: 0, entryPrice: .33, addOnTrigger: .7, addOnShares: 300,
      stopLossBid: .4, entryCutoffSeconds: 120, lateExitSeconds: 30, lateExitBid: .9,
      takeProfitBid: .99, takeProfitPayout: 1, initialCapital: 3000 },
    account: { initialCapital: 3000, realizedPnl: 50, equity: null, cash: 2900,
      availableCash: 2900, reservedCash: 0, totalFees: 2, wins: 2, losses: 1, closedTrades: 3 },
    market: { windowStart: START, windowEnd: START + 300000, secondsRemaining: 299, quotes: {} },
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
  assert.match(nodes.get('positions').innerHTML, /Calibrated model position/);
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

test('dashboard explains one entry and modeled threshold exits, never actual $1 fills', () => {
  assert.match(html, /at most one paper position in each 5-minute window/i);
  assert.match(html, /NOT executable sales/);
  assert.match(html, /No second entry in the same window/);
  assert.doesNotMatch(html, /never sells during the window|No intrawindow sells|settlement-only closes/i);
});

test('dashboard shows the tracked peak and bottom, with prior peak plus $200 as the recovery threshold', async () => {
  const s = state();
  s.strategy.targetShares = 150; s.strategy.entryCapitalPercent = 6;
  s.sizing = {
    status: 'RECOVERY', targetShares: 150, lossTriggerBalance: 3000, profitTargetBalance: 3300,
    cycleNumber: 1, cycleStartedAt: START, anchorBalance: 3000, cyclePnl: -25,
    peakBalance: 3100, bottomBalance: 2950, currentBalance: 3075,
    recoveryFromBottom: 125, drawdownFromPeak: 125,
    completedCycles: [],
    switches: [{ at: START + 200, balance: 2900, toShares: 150, reason: 'CYCLE_LOSS_TRIGGER' }],
  };
  const { nodes } = await render(s);
  const curve = nodes.get('curve').innerHTML;
  assert.doesNotMatch(curve, /data-series="cycle-loss"/);
  assert.match(curve, /data-series="cycle-profit"/);
  assert.doesNotMatch(curve, /channel-lower|channel-upper/);
  assert.match(curve, /data-size-switch="150"/);
  assert.doesNotMatch(curve, /NaN|Infinity/);
  assert.match(nodes.get('sizeTarget').innerHTML, /150 shares/);
  assert.match(nodes.get('sizingStatus').innerHTML, /150 share target/);
  assert.match(nodes.get('lowerLine').innerHTML, /3,000/);
  assert.match(nodes.get('upperLine').innerHTML, /3,300/);
  assert.match(nodes.get('cycleAnchor').innerHTML, /3,100/);
  assert.match(nodes.get('bottomBalance').innerHTML, /2,950/);
  assert.match(nodes.get('cyclePnl').innerHTML, /25\.00/);
  assert.match(nodes.get('progressLabel').innerHTML, /Change from prior peak/);
  assert.match(nodes.get('boostLabel').innerHTML, /inactive/);
  assert.equal(nodes.get('cycleNumber').innerHTML, '1');
  assert.match(nodes.get('sizingStatus').innerHTML, /prior peak \+\$200/);
  assert.match(nodes.get('tracking').innerHTML, /150 target shares/);
  assert.doesNotMatch(nodes.get('tracking').innerHTML, /Up to 50 shares/);
  assert.match(nodes.get('curveNote').innerHTML, /not trend lines/);
});

test('dashboard starts at 50 with cycle-one thresholds and no regression channel', async () => {
  const s = state();
  s.strategy.targetShares = 50; s.strategy.entryCapitalPercent = 2;
  s.sizing = { targetShares: 50, status: 'BASE', cycleNumber: 1, cycleStartedAt: START,
    anchorBalance: 3000, peakBalance: 3000, bottomBalance: null, drawdownFromPeak: 0,
    cyclePnl: 0, lossTriggerBalance: 2900, profitTargetBalance: null,
    completedCycles: [], switches: [] };
  const { nodes } = await render(s);
  assert.match(nodes.get('sizeTarget').innerHTML, /50 shares/);
  assert.match(nodes.get('lowerLine').innerHTML, /2,900/);
  assert.equal(nodes.get('upperLine').innerHTML, 'After boost');
  assert.equal(nodes.get('bottomBalance').innerHTML, 'After boost');
  assert.match(nodes.get('curve').innerHTML, /data-series="cycle-loss"/);
  assert.doesNotMatch(nodes.get('curve').innerHTML, /data-series="cycle-profit"/);
  assert.doesNotMatch(nodes.get('curve').innerHTML, /channel-lower|channel-upper|NaN/);
  assert.match(nodes.get('sizingStatus').innerHTML, /50 share target · BASE/);
  assert.equal(nodes.get('completedCycles').innerHTML, '0');
});

test('dashboard keeps the return target at prior peak plus $200 as the bottom changes', async () => {
  const s = state();
  s.sizing = { targetShares: 50, status: 'BASE', cycleNumber: 1, cycleStartedAt: START,
    anchorBalance: 3000, peakBalance: 3100, bottomBalance: null, drawdownFromPeak: 50,
    lossTriggerBalance: 3000, profitTargetBalance: null, switches: [] };
  let view = await render(s);
  assert.match(view.nodes.get('lowerLine').innerHTML, /3,000/);
  assert.match(view.nodes.get('sizingStatus').innerHTML, /track new peaks/);
  Object.assign(s.sizing, { targetShares: 150, status: 'RECOVERY', bottomBalance: 2850,
    currentBalance: 3049, profitTargetBalance: 3300, recoveryFromBottom: 199 });
  view = await render(s);
  assert.match(view.nodes.get('upperLine').innerHTML, /3,300/);
  assert.match(view.nodes.get('bottomBalance').innerHTML, /2,850/);
  assert.match(view.nodes.get('cyclePnl').innerHTML, /51\.00/);
  assert.match(view.nodes.get('progressLabel').innerHTML, /Change from prior peak/);
  assert.doesNotMatch(view.nodes.get('curve').innerHTML, /NaN|Infinity/);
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

test('initial sizing marker remains visible when the first saved timer sample is slightly later', async () => {
  const s = state();
  s.equityCurve = [{ at: START + 500, balance: 3000, equity: 3000 }];
  s.sizing = { targetShares: 50, status: 'BASE', cycleNumber: 1, cycleStartedAt: START,
    anchorBalance: 3000, cyclePnl: 0, lossTriggerBalance: 2900, profitTargetBalance: 3200,
    completedCycles: [], switches: [{ at: START, balance: 3000, toShares: 50, reason: 'START_BASE_50' }] };
  const { nodes } = await render(s);
  assert.match(nodes.get('curve').innerHTML, /data-size-switch="50"/);
  assert.doesNotMatch(nodes.get('curve').innerHTML, /NaN|Infinity/);
  s.sizing.switches[0].at = START - 1000000;
  const old = await render(s);
  assert.doesNotMatch(old.nodes.get('curve').innerHTML, /data-size-switch/);
});
