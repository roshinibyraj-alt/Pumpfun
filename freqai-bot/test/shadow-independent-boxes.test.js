'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Engine = require('../shadow-ladder/engine');

const START = 1_800_000_000_000;

function market(start = START) {
  return {
    id: `btc-${start}`,
    start,
    end: start + 300_000,
    tokens: { UP: `up-${start}`, DOWN: `down-${start}` },
    feesEnabled: true,
    feeSchedule: { rate: .05, exponent: 1 },
  };
}

function quote(m, side, updatedAt, ask = .44, asks = null) {
  const bid = Math.max(.001, ask - .01);
  return {
    tokenId: m.tokens[side],
    marketId: m.id,
    windowStart: m.start,
    updatedAt,
    bestBid: bid,
    bestAsk: ask,
    bids: [{ price: bid, size: 900 }],
    asks: asks || [{ price: ask, size: 900 }],
  };
}

function signal(side, asOf, status = 'READY') {
  return {
    status,
    side: status === 'READY' || status === 'WATCH' ? side : null,
    asOf,
    setup: side === 'UP' ? 'SELL_OFF_EXHAUSTION' : 'RALLY_EXHAUSTION',
    reason: status === 'READY'
      ? `${side} chart exhaustion setup confirmed.`
      : `Watching ${side}; waiting for a live turn.`,
    bias15m: side,
    move5mPct: side === 'UP' ? -.004 : .004,
    tradeFlowImbalance5s: side === 'UP' ? .2 : -.2,
  };
}

function observe(engine, m, at, side, ask = .44, chart = signal('UP', at), asks = null) {
  engine.observe({
    market: m,
    marketStatus: 'OPEN',
    quotes: { [side]: quote(m, side, at, ask, asks) },
  }, side, chart);
}

test('a live WATCH is not enough; wait for a confirmed 1m turn before an order', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44, signal('UP', now, 'WATCH'));
  now += 500;
  observe(engine, m, now, 'UP', .44, signal('UP', now, 'WATCH'));
  assert.equal(engine.positions.length, 0);
  assert.equal(engine.orders.length, 0);
  assert.equal(engine.windows[String(START)].pendingBySide.UP, null);
  assert.match(engine.windows[String(START)].decisions.UP.reason, /waiting for a live turn/i);
});

test('a READY UP reversal selects only UP, then sweeps after fresh-book confirmation', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44, signal('UP', now));
  observe(engine, m, now, 'DOWN', .43, signal('UP', now));
  assert.equal(engine.positions.length, 0, 'entry waits for the 500ms confirmation');
  assert.equal(engine.windows[String(START)].pendingBySide.UP.side, 'UP');
  assert.equal(engine.windows[String(START)].pendingBySide.DOWN, null);
  assert.match(engine.windows[String(START)].decisions.DOWN.reason, /UP chart exhaustion setup confirmed/i);

  now += 500;
  observe(engine, m, now, 'UP', .44, signal('UP', now));
  observe(engine, m, now, 'DOWN', .43, signal('UP', now));
  assert.deepEqual(engine.positions.map(position => position.side), ['UP']);
  assert.equal(engine.positions[0].shares, 300);
  assert.equal(engine.positions[0].entrySignal.type, 'BTC_CHART_EXHAUSTION');
  assert.equal(engine.positions[0].entrySignal.setup, 'SELL_OFF_EXHAUSTION');
  assert.equal(engine.positions[0].entrySignal.bias15m, 'UP');
  assert.equal(engine.betCycle.nextMultiplier, 2);
  assert.equal(engine.windows[String(START)].entriesBySide.UP, 1);
  assert.equal(engine.windows[String(START)].entriesBySide.DOWN, 0);
  assert.equal(engine.snapshot().market.signal.side, 'UP');
});

test('selected-side sweep never takes an ask above the $0.45 cap', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  const asks = [{ price: .44, size: 50 }, { price: .45, size: 300 }, { price: .46, size: 500 }];
  observe(engine, m, now, 'UP', .44, signal('UP', now), asks);
  now += 500;
  observe(engine, m, now, 'UP', .44, signal('UP', now), asks);
  assert.equal(engine.positions.length, 1);
  const position = engine.positions[0];
  assert.equal(position.shares, 300);
  assert.equal(position.maxEntryPrice, .45);
  assert.ok(position.fills.every(fill => fill.price <= .45));
  assert.ok(Math.abs(position.entryPrice - ((50 * .44 + 250 * .45) / 300)) < 1e-12);
});

test('a READY DOWN reversal selects DOWN even when the UP ask is cheaper', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .30, signal('DOWN', now));
  observe(engine, m, now, 'DOWN', .44, signal('DOWN', now));
  assert.equal(engine.windows[String(START)].pendingBySide.UP, null);
  assert.equal(engine.windows[String(START)].pendingBySide.DOWN.side, 'DOWN');
  now += 500;
  observe(engine, m, now, 'DOWN', .44, signal('DOWN', now));
  assert.deepEqual(engine.positions.map(position => position.side), ['DOWN']);
  assert.equal(engine.positions[0].entrySignal.setup, 'RALLY_EXHAUSTION');
});

test('the selected side still needs an ask strictly below $0.45 through confirmation', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .45, signal('UP', now));
  assert.equal(engine.windows[String(START)].pendingBySide.UP, null);

  now += 500;
  observe(engine, m, now, 'UP', .449, signal('UP', now));
  assert.equal(engine.positions.length, 0);
  now += 500;
  observe(engine, m, now, 'UP', .45, signal('UP', now));
  assert.equal(engine.positions.length, 0, 'reaching $0.45 cancels the pending trigger');

  now += 500;
  observe(engine, m, now, 'UP', .449, signal('UP', now));
  now += 500;
  observe(engine, m, now, 'UP', .449, signal('UP', now));
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'UP');
  assert.equal(engine.positions[0].triggerAsk, .449);
});

test('only one chart-selected entry may open in a 5-minute window', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44, signal('UP', now));
  now += 500;
  observe(engine, m, now, 'UP', .44, signal('UP', now));
  assert.equal(engine.positions.length, 1);

  now += 500;
  observe(engine, m, now, 'DOWN', .44, signal('DOWN', now));
  now += 500;
  observe(engine, m, now, 'DOWN', .44, signal('DOWN', now));
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.windows[String(START)].entries, 1);
  assert.equal(engine.windows[String(START)].entriesBySide.DOWN, 0);
});

test('the next window can take the opposite chart setup while retaining the shared 300/600 sequence', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const enter = (start, side) => {
    const m = market(start);
    now = start;
    observe(engine, m, now, side, .44, signal(side, now));
    now += 500;
    observe(engine, m, now, side, .44, signal(side, now));
    return engine.positions.find(position => position.windowStart === start);
  };
  const first = enter(START, 'UP');
  assert.equal(first.shares, 300);
  const second = enter(START + 300_000, 'DOWN');
  assert.equal(second.side, 'DOWN');
  assert.equal(second.shares, 600);
  assert.equal(second.betSequence, 2);
  assert.equal(engine.betCycle.nextMultiplier, 1);
});

test('chart strategy removes the timing cutoff and preserves sizing, price gate and binary TP/SL', () => {
  const engine = new Engine();
  const strategy = Engine.STRATEGY;
  assert.equal(strategy.targetShares, 300);
  assert.equal(strategy.doubleMultiplier, 2);
  assert.equal(strategy.entryTriggerPrice, .45);
  assert.equal(strategy.maxEntryPrice, .45);
  assert.equal(strategy.maxEntriesPerWindow, 1);
  assert.equal(strategy.entryCutoffSeconds, 0);
  assert.equal(strategy.takeProfitBid, .99);
  assert.equal(strategy.takeProfitPayout, 1);
  assert.equal(strategy.stopLossBid, .01);
  assert.equal(strategy.stopLossPayout, 0);
  assert.match(strategy.signalSource, /1m candles \+ live aggTrade/);
  assert.match(strategy.description, /15m range edges/i);
  assert.match(strategy.description, /last-minute low plus positive 5s Binance aggressor flow/i);
  assert.equal(engine.snapshot().strategy.nextBetShares, 300);
});

test('a READY chart signal may enter after 180 seconds but before the window closes', () => {
  let now = START + 240_000;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44, signal('UP', now));
  assert.equal(engine.positions.length, 0, 'wait for the fresh-book confirmation');
  assert.equal(engine.windows[String(START)].pendingBySide.UP.side, 'UP');

  now += 500;
  observe(engine, m, now, 'UP', .44, signal('UP', now));
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'UP');
  assert.equal(engine.positions[0].windowEnd, m.end);
});
