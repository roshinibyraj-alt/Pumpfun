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

function quote(m, side, updatedAt, ask) {
  const bid = Math.max(.001, ask - .01);
  return {
    tokenId: m.tokens[side],
    marketId: m.id,
    windowStart: m.start,
    updatedAt,
    bestBid: bid,
    bestAsk: ask,
    bids: [{ price: bid, size: 900 }],
    asks: [{ price: ask, size: 900 }],
  };
}

function previousCandle(m, color = 'GREEN') {
  return { start: m.start - 300_000, closeAt: m.start - 1,
    open: 100, close: color === 'GREEN' ? 101 : color === 'RED' ? 99 : 100 };
}

function observe(engine, m, at, side, ask, candle = previousCandle(m)) {
  engine.observe({
    market: m,
    marketStatus: 'OPEN',
    quotes: { [side]: quote(m, side, at, ask) },
  }, side, candle);
}

test('a green previous candle selects UP; DOWN cannot enter independently', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44);
  observe(engine, m, now, 'DOWN', .43);
  assert.equal(engine.positions.length, 0, 'selected UP waits for its 500ms confirmation');
  assert.equal(engine.windows[String(START)].pendingBySide.UP.side, 'UP');
  assert.equal(engine.windows[String(START)].pendingBySide.DOWN, null);
  assert.match(engine.windows[String(START)].decisions.DOWN.reason, /green.*only UP/i);

  now += 500;
  observe(engine, m, now, 'UP', .44);
  observe(engine, m, now, 'DOWN', .43);
  assert.deepEqual(engine.positions.map(p => p.side), ['UP']);
  assert.equal(engine.positions[0].shares, 300);
  assert.equal(engine.positions[0].entrySignal.type, 'PREVIOUS_CLOSED_CANDLE_COLOR');
  assert.equal(engine.positions[0].entrySignal.color, 'GREEN');
  assert.equal(engine.betCycle.nextMultiplier, 2);
  assert.equal(engine.windows[String(START)].entriesBySide.UP, 1);
  assert.equal(engine.windows[String(START)].entriesBySide.DOWN, 0);
  assert.equal(engine.snapshot().market.signal.side, 'UP');
  assert.equal(engine.snapshot().market.signal.color, 'GREEN');
});

test('a red previous candle selects DOWN even when UP is cheaper', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  const candle = previousCandle(m, 'RED');
  observe(engine, m, now, 'UP', .30, candle);
  observe(engine, m, now, 'DOWN', .44, candle);
  assert.equal(engine.windows[String(START)].pendingBySide.UP, null);
  assert.equal(engine.windows[String(START)].pendingBySide.DOWN.side, 'DOWN');

  now += 500;
  observe(engine, m, now, 'UP', .30, candle);
  observe(engine, m, now, 'DOWN', .44, candle);
  assert.deepEqual(engine.positions.map(p => p.side), ['DOWN']);
  assert.equal(engine.positions[0].entrySignal.color, 'RED');
});

test('missing, misaligned and doji candles block entries instead of guessing', () => {
  const m = market();
  for (const candle of [
    null,
    { ...previousCandle(m), start: m.start - 600_000 },
    { ...previousCandle(m), closeAt: m.start },
    previousCandle(m, 'DOJI'),
  ]) {
    let now = START;
    const engine = new Engine({ now: () => now });
    observe(engine, m, now, 'UP', .44, candle);
    observe(engine, m, now, 'DOWN', .44, candle);
    now += 500;
    observe(engine, m, now, 'UP', .44, candle);
    observe(engine, m, now, 'DOWN', .44, candle);
    assert.equal(engine.positions.length, 0);
    assert.equal(engine.betCycle.tradeSequence, 0);
  }
});

test('the selected side still requires an ask strictly below $0.45 through confirmation', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .45);
  assert.equal(engine.windows[String(START)].pendingBySide.UP, null);

  now += 500;
  observe(engine, m, now, 'UP', .449);
  assert.equal(engine.positions.length, 0);
  now += 500;
  observe(engine, m, now, 'UP', .45);
  assert.equal(engine.positions.length, 0, 'reaching $0.45 cancels the pending UP trigger');

  now += 500;
  observe(engine, m, now, 'UP', .449);
  now += 500;
  observe(engine, m, now, 'UP', .449);
  assert.equal(engine.positions.length, 1);
  assert.equal(engine.positions[0].side, 'UP');
  assert.equal(engine.positions[0].triggerAsk, .449);
});

test('only one selected side may enter per window', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44);
  now += 500;
  observe(engine, m, now, 'UP', .44);
  assert.equal(engine.positions.length, 1);

  now += 500;
  observe(engine, m, now, 'UP', .44);
  observe(engine, m, now, 'DOWN', .44);
  assert.equal(engine.positions.length, 1, 'the signal-selected UP side remains capped at one entry');
  now += 500;
  observe(engine, m, now, 'DOWN', .44);
  assert.equal(engine.positions.length, 1, 'DOWN cannot enter independently in a green-candle window');
});

test('successful candle-selected entries retain the 300/600 cycle regardless of win or loss', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const enter = (side, start, color) => {
    const m = market(start);
    const candle = previousCandle(m, color);
    now = start;
    observe(engine, m, now, side, .44, candle);
    now += 500;
    observe(engine, m, now, side, .44, candle);
    return engine.positions[0];
  };

  const first = enter('UP', START, 'GREEN');
  assert.equal(first.shares, 300);
  first.exitProceeds = 0;
  engine.close(first, 'CLOSED_TEST_LOSS', 'test loss', now);
  assert.ok(first.realizedPnl < 0);

  const second = enter('DOWN', START + 300000, 'RED');
  assert.equal(second.shares, 600);
  second.exitProceeds = 600;
  second.proceeds = 600;
  engine.cash += 600;
  engine.close(second, 'CLOSED_TEST_WIN', 'test win', now);
  assert.ok(second.realizedPnl > 0);

  const third = enter('DOWN', START + 600000, 'GREEN');
  assert.equal(third.shares, 300);
  assert.equal(third.side, 'DOWN');
  assert.equal(third.betSequence, 3);
  assert.equal(engine.betCycle.nextMultiplier, 2);
});

test('the shared cycle advances only after a confirmed entry', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44);
  assert.equal(engine.betCycle.nextMultiplier, 1);
  now += 500;
  observe(engine, m, now, 'UP', .44);
  assert.equal(engine.betCycle.tradeSequence, 1);
  assert.equal(engine.betCycle.lastShares, 300);
  assert.equal(engine.betCycle.nextMultiplier, 2);
});

test('the candle-directed strategy retains the $0.45 gate, base/double cycle, and TP/SL payouts', () => {
  const engine = new Engine();
  const strategy = Engine.STRATEGY;
  assert.equal(strategy.targetShares, 300);
  assert.equal(strategy.doubleMultiplier, 2);
  assert.equal(strategy.entryTriggerPrice, .45);
  assert.equal(strategy.maxEntriesPerSidePerWindow, 1);
  assert.equal(strategy.takeProfitBid, .99);
  assert.equal(strategy.takeProfitPayout, 1);
  assert.equal(strategy.stopLossBid, .01);
  assert.equal(strategy.stopLossPayout, 0);
  assert.equal(strategy.maxEntriesPerWindow, 1);
  assert.match(strategy.signalSource, /Binance BTCUSDT previous completed 5-minute candle/);
  assert.match(strategy.description, /shared size sequence remains 300, then 600, alternating/i);
  assert.match(strategy.description, /profitable signal-following trade closes/i);
  assert.match(strategy.description, /after that opposite trade closes, return to following/i);
  assert.match(strategy.description, /green=UP, red=DOWN/i);
  assert.match(strategy.description, /doji.*no entry/i);
  assert.equal(strategy.entryCutoffSeconds, 180);
  assert.equal(engine.snapshot().strategy.nextBetShares, 300);
  assert.equal(engine.snapshot().betCycle.nextMultiplier, 1);
});

test('a signal-side win flips one later window; the opposite trade then returns to signal mode', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const enter = (start, color) => {
    const m = market(start), signal = color === 'GREEN' ? 'UP' : 'DOWN';
    const side = engine.signalCycle.nextMode === 'OPPOSITE_SIGNAL'
      ? (signal === 'UP' ? 'DOWN' : 'UP') : signal;
    now = start;
    observe(engine, m, now, side, .44, previousCandle(m, color));
    now += 500;
    observe(engine, m, now, side, .44, previousCandle(m, color));
    return engine.positions[0];
  };
  const settleFor = (position, won) => {
    const payout = won ? position.initialShares : 0;
    position.exitProceeds = payout;
    position.proceeds = payout;
    engine.cash += payout;
    engine.close(position, won ? 'CLOSED_TEST_WIN' : 'CLOSED_TEST_LOSS', 'test result', now);
  };

  const signalTrade = enter(START, 'GREEN');
  assert.equal(signalTrade.side, 'UP');
  assert.equal(signalTrade.entryMode, 'FOLLOW_SIGNAL');
  settleFor(signalTrade, true);
  assert.equal(engine.signalCycle.nextMode, 'OPPOSITE_SIGNAL');

  const oppositeTrade = enter(START + 300000, 'RED');
  assert.equal(oppositeTrade.side, 'UP', 'opposite mode opposes the current red-candle DOWN signal');
  assert.equal(oppositeTrade.entryMode, 'OPPOSITE_SIGNAL');
  settleFor(oppositeTrade, false);
  assert.equal(engine.signalCycle.nextMode, 'FOLLOW_SIGNAL',
    'an opposite-mode loss still returns the next entry to signal mode');

  const nextSignalTrade = enter(START + 600000, 'RED');
  assert.equal(nextSignalTrade.side, 'DOWN');
  assert.equal(nextSignalTrade.entryMode, 'FOLLOW_SIGNAL');
});

test('a non-profitable signal-following trade does not switch to opposite mode', () => {
  let now = START;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44);
  now += 500;
  observe(engine, m, now, 'UP', .44);
  const position = engine.positions[0];
  engine.close(position, 'CLOSED_TEST_LOSS', 'test loss', now);
  assert.equal(engine.signalCycle.nextMode, 'FOLLOW_SIGNAL');
  assert.equal(engine.signalCycle.lastOutcome, 'LOSS');
});

test('entry cutoff is 180 seconds from window start and clears an unconfirmed trigger', () => {
  let now = START + 179900;
  const engine = new Engine({ now: () => now });
  const m = market();
  observe(engine, m, now, 'UP', .44);
  assert.equal(engine.windows[String(START)].pendingBySide.UP.side, 'UP');
  now = START + 180000;
  observe(engine, m, now, 'UP', .44);
  assert.equal(engine.positions.length, 0);
  assert.equal(engine.windows[String(START)].pendingBySide.UP, null);
  assert.match(engine.windows[String(START)].decisions.UP.reason, /first 180 seconds have elapsed/i);

  now = START + 300500;
  const next = market(START + 300000);
  observe(engine, next, now, 'UP', .44);
  assert.ok(engine.windows[String(next.start)].pendingBySide.UP,
    'the following window starts a fresh 180-second entry period');
});

test('signal-following versus opposite mode survives paper-ledger restore', () => {
  const engine = new Engine();
  engine.signalCycle = { nextMode: 'OPPOSITE_SIGNAL', lastEntryMode: 'FOLLOW_SIGNAL',
    lastOutcome: 'WIN', lastPositionId: 'p1', lastUpdatedAt: START };
  const restored = new Engine();
  restored.restore(engine.export());
  assert.deepEqual(restored.signalCycle, engine.signalCycle);
  assert.equal(restored.snapshot().market?.selectedSide ?? null, null);
});

test('the next doubled bet survives a paper-ledger restart', () => {
  const engine = new Engine();
  engine.betCycle = { tradeSequence: 5, nextMultiplier: 2,
    lastMultiplier: 1, lastShares: 300, lastSide: 'UP', lastAt: START };
  const saved = engine.export();
  assert.equal(saved.version, 9);

  const restored = new Engine();
  restored.restore(saved);
  assert.equal(restored.betCycle.tradeSequence, 5);
  assert.equal(restored.betCycle.nextMultiplier, 2);
  assert.equal(restored.snapshot().strategy.nextBetShares, 600);
});

