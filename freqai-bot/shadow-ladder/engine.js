'use strict';

const { SHADOW_CANDLE_SOURCE } = require('../binance-tick-feed');

const LEGACY_STRATEGY_IDS = Object.freeze([
  'pumpfun-shadow-flat300-max048-tp99-sl01-wait30-v5',
  'pumpfun-shadow-binance-early-wick-flat300-max048-tp99-sl01-wait30-v7',
  'pumpfun-shadow-binance-early-wick-flat300-max048-immediate-v8',
  'pumpfun-shadow-binance-measured-wick-flat300-max048-immediate-v9',
  'pumpfun-shadow-binance-color-recovery-300-100x5-peak-v10',
]);

const STRATEGY = Object.freeze({
  id: 'pumpfun-shadow-binance-color-recovery-300-100x5-under045-v11',
  name: 'BTC 5m Binance candle-color · recovery sizing · flat 300 floor',
  mode: 'PAPER',
  initialCapital: 3000,
  targetShares: 300,
  shareStep: 100,
  maxLossAdditions: 5,
  maxTargetShares: 800,
  entryTriggerPrice: .45,
  takeProfitBid: .99,
  takeProfitPayout: 1,
  stopLossBid: .01,
  stopLossPayout: 0,
  exitAccounting: 'MODELED_BINARY_THRESHOLD_PAYOUT',
  maxEntriesPerWindow: 1,
  entryDelaySeconds: 0,
  entryCutoffSeconds: 0,
  latencyMs: 500,
  priceSource: SHADOW_CANDLE_SOURCE,
  description: 'Use the immediately previous, fully closed Binance BTCUSDT 5-minute candle color: GREEN selects UP, RED selects DOWN, and DOJI or missing/stale data blocks entry. Start at 300 shares; after a net loss add 100 shares, up to five additions (800 max). After a net win subtract 100 shares, never below 300. Once the five-addition tier has been reached, a new peak in realized capital resets the next target to 300 shares. During the active window, enter only when the selected-side ask is strictly below $0.45; no opening delay or late-window cutoff. Sweep visible asks and record actual fills and taker fees; $0.45 is the trigger, not a fill-price cap, so the sweep VWAP can exceed it. One entry per window. TP: held bid >= $0.99 counts as $1/share. SL: held bid <= $0.01 counts as $0/share. Confirm modeled TP/SL after 500ms on a fresh book; otherwise hold to official resolution.',
  exit: 'Modeled paper TP at bid $0.99 pays $1/share; SL at bid $0.01 pays $0/share. If neither confirms before window end, wait for official market resolution.',
  warning: 'Paper only. The public Binance BTCUSDT WebSocket feed is used for live price updates; candle history is read from Binance public data. Entry requires the selected-side ask to be strictly below $0.45, but $0.45 is not a maximum fill price; a variable-size sweep can execute higher and the VWAP may exceed it. TP/SL credits are modeled binary payouts, not executable sales or guaranteed returns. Entry taker fees are deducted; modeled threshold closes have no additional exit fee.',
});
const SIDES = ['UP', 'DOWN'];
const EPS = 1e-6;
const finite = Number.isFinite;
const feePerShare = (price, fees) => fees.rate * (price * (1 - price)) ** fees.exponent;
const tradeFee = (shares, price, fees) => Number((shares * feePerShare(price, fees)).toFixed(5));
const levels = (rows, descending = false) => (rows || [])
  .map(row => ({ price: Number(row.price), size: Number(row.size) }))
  .filter(row => finite(row.price) && row.price > 0 && row.price < 1 && finite(row.size) && row.size > 0)
  .sort((a, b) => descending ? b.price - a.price : a.price - b.price);

function entryPlan(book, budget, fees, depth, targetShares = STRATEGY.targetShares) {
  if (!book || !finite(budget) || budget <= 0
    || !finite(fees.rate) || !finite(fees.exponent)) return null;
  let shares = 0, cost = 0, feesPaid = 0;
  const fills = [];
  for (const level of levels(book.asks)) {
    const unitFee = feePerShare(level.price, fees);
    const available = Math.max(0, depth?.[level.price]?.available ?? level.size);
    const qty = Math.min(targetShares - shares, available,
      Math.max(0, budget - cost - feesPaid - .00001) / (level.price + unitFee));
    if (qty <= EPS) continue;
    const charged = tradeFee(qty, level.price, fees);
    shares += qty; cost += qty * level.price; feesPaid += charged;
    fills.push({ price: level.price, shares: qty, fee: charged });
    if (shares >= targetShares - EPS) break;
  }
  if (shares < 5 - EPS || cost + feesPaid > budget + EPS) return null;
  return { shares, targetShares, cost, fees: feesPaid, fills, entryPrice: cost / shares,
    allInPrice: (cost + feesPaid) / shares };
}

function sideForPreviousCandle(candle, windowStart) {
  if (!candle || candle.complete !== true || candle.source !== SHADOW_CANDLE_SOURCE
    || Number(candle.start) !== Number(windowStart) - 300_000
    || Number(candle.end) !== Number(windowStart)
    || ![candle.open, candle.high, candle.low, candle.close].every(finite)
    || candle.low > Math.min(candle.open, candle.close)
    || candle.high < Math.max(candle.open, candle.close)) return null;
  if (candle.close > candle.open) return 'UP';
  if (candle.close < candle.open) return 'DOWN';
  return null;
}

class ShadowLadderEngine {
  constructor({ now = Date.now, changed = () => {} } = {}) {
    this.now = now; this.changed = changed;
    this.cash = STRATEGY.initialCapital;
    this.positions = []; this.orders = []; this.windows = {}; this.events = [];
    this.current = null; this.equityCurve = []; this.lastEquityAt = 0; this.lastError = null;
    this.orderSequence = 0;
    this.sizing = {
      floorShares: STRATEGY.targetShares,
      targetShares: STRATEGY.targetShares,
      stepShares: STRATEGY.shareStep,
      maxAdditions: STRATEGY.maxLossAdditions,
      additions: 0,
      maxAdditionsReached: false,
      realizedCapitalPeak: STRATEGY.initialCapital,
      lastOutcome: null,
      lastAdjustmentAt: null,
    };
    this.historyResetRequestId = null;
    this.historyReset = null;
    this.entryBlockedThroughWindowStart = null;
  }

  log(type, message) {
    this.events.unshift({ at: this.now(), type, message });
    this.events = this.events.slice(0, 100); this.changed();
  }

  freshBid(q, market, side, now = this.now()) {
    return !!q && q.tokenId === String(market.tokens?.[side])
      && q.marketId === String(market.id || market.slug)
      && q.windowStart === market.start
      && finite(q.updatedAt) && q.updatedAt <= now && now - q.updatedAt <= 2000
      && finite(q.bestBid) && q.bestBid >= 0 && q.bestBid <= 1
      && (q.bestAsk == null || (finite(q.bestAsk) && q.bestAsk <= 1 && q.bestBid <= q.bestAsk));
  }

  fresh(q, market, side, now = this.now()) {
    return this.freshBid(q, market, side, now)
      && finite(q.bestAsk) && q.bestAsk > 0 && q.bestAsk < 1;
  }

  updateDepth(w, side, q) {
    const prior = w.quotes[side];
    if (prior && q.updatedAt <= prior.updatedAt) return false;
    const asks = levels(q.asks), bids = levels(q.bids, true);
    const nextAsks = {}, nextBids = {};
    for (const row of asks) {
      const old = w.depths[side]?.[row.price];
      nextAsks[row.price] = { observed: row.size,
        available: old ? Math.min(row.size, old.available + Math.max(0, row.size - old.observed)) : row.size };
    }
    for (const row of bids) {
      const old = w.bidDepths[side]?.[row.price];
      nextBids[row.price] = { observed: row.size,
        available: old ? Math.min(row.size, old.available + Math.max(0, row.size - old.observed)) : row.size };
    }
    w.depths[side] = nextAsks; w.bidDepths[side] = nextBids;
    w.quotes[side] = { ...q, asks, bids };
    return true;
  }

  feesFor(market) {
    if (market.feesEnabled === false) return { rate: 0, exponent: 1 };
    const rate = Number(market.feeSchedule?.rate ?? .05);
    const exponent = Number(market.feeSchedule?.exponent ?? 1);
    return finite(rate) && rate >= 0 && rate < 1 && finite(exponent) && exponent >= 0
      ? { rate, exponent } : null;
  }

  observe(record, side, previousCandle = null, binanceStatus = 'WAITING') {
    const market = record?.market, q = record?.quotes?.[side], now = this.now();
    if (!SIDES.includes(side) || !market || !market.tokens?.UP || !market.tokens?.DOWN
      || market.end - market.start !== 300000 || record.marketStatus !== 'OPEN'
      || now < market.start || now >= market.end || !this.freshBid(q, market, side, now)
      || q.updatedAt < market.start) return;
    const key = String(market.start);
    let w = this.windows[key];
    if (!w) {
      this.expire(now);
      w = this.windows[key] = {
        id: key, marketId: String(market.id || market.slug), slug: market.slug,
        title: market.title || market.slug, start: market.start, end: market.end,
        tokens: { UP: String(market.tokens.UP), DOWN: String(market.tokens.DOWN) },
        quotes: {}, depths: {}, bidDepths: {},
        entries: this.positions.some(p => p.windowStart === market.start) ? 1 : 0, lastExitAt: 0,
        pending: null, decision: null, signal: null,
      };
      this.log('START', 'New BTC 5m window; waiting for the previous closed Binance candle and the selected-side price trigger.');
    }
    if (w.marketId !== String(market.id || market.slug) || w.tokens[side] !== String(q.tokenId)) return;
    if (!this.updateDepth(w, side, q)) return;
    w.fees = this.feesFor(market);
    w.binanceStatus = binanceStatus;
    w.previousCandle = previousCandle ? structuredClone(previousCandle) : null;
    if (!this.current || w.start >= this.current.windowStart)
      this.current = { id: w.marketId, title: w.title, windowStart: w.start, windowEnd: w.end };
    this.consider(w, market, now);
    this.changed();
  }

  consider(w, market, now) {
    const candle = w.previousCandle;
    const side = sideForPreviousCandle(candle, w.start);
    const candleColor = candle && finite(candle.open) && finite(candle.close)
      ? candle.close > candle.open ? 'GREEN' : candle.close < candle.open ? 'RED' : 'DOJI'
      : null;
    const candleDescription = !candle || !candleColor
      ? `Waiting for a complete, fresh previous 5-minute Binance candle (${w.binanceStatus || 'WAITING'}).`
      : side
        ? `Previous closed Binance candle ${candleColor} selects ${side}.`
        : `Previous closed Binance candle is a doji; wait for a directional candle.`;
    const held = this.positions.find(position => position.windowStart === w.start && position.status === 'OPEN');
    w.signal = {
      status: side ? 'READY' : 'WAITING',
      at: now,
      side,
      candleColor,
      candleStart: candle?.start ?? null,
      candleOpen: candle?.open ?? null,
      candleHigh: candle?.high ?? null,
      candleLow: candle?.low ?? null,
      candleClose: candle?.close ?? null,
      source: candle?.source || STRATEGY.priceSource,
      reason: side ? `${candleDescription} Waiting for the selected-side ask trigger.` : candleDescription,
    };
    if (held) { this.managePosition(held, w, now); return; }
    if (this.entryBlockedThroughWindowStart !== null && w.start <= this.entryBlockedThroughWindowStart) {
      w.pending = null;
      this.decide(w, 'WAIT', 'An entry in this window was archived by the requested reset. Next window only; no duplicate entry.');
      return;
    }
    if (STRATEGY.entryDelaySeconds > 0 && now < w.start + STRATEGY.entryDelaySeconds * 1000) {
      w.pending = null;
      this.decide(w, 'WAIT', `Opening wait: entries begin ${STRATEGY.entryDelaySeconds} seconds after window start (${Math.ceil((w.start + STRATEGY.entryDelaySeconds * 1000 - now) / 1000)}s remaining).`);
      return;
    }
    if (!w.fees) {
      w.pending = null; this.decide(w, 'WAIT', 'Waiting for a valid taker fee schedule.'); return;
    }
    if (STRATEGY.entryCutoffSeconds > 0
      && now >= market.end - STRATEGY.entryCutoffSeconds * 1000) {
      w.pending = null;
      this.decide(w, 'WAIT', `Final ${STRATEGY.entryCutoffSeconds} seconds: no new entries.`);
      return;
    }
    if (w.entries >= STRATEGY.maxEntriesPerWindow) {
      w.pending = null;
      this.decide(w, 'WAIT', 'One-entry window limit reached.');
      return;
    }
    if (!side) {
      w.pending = null; this.decide(w, 'WAIT', candleDescription); return;
    }
    const book = w.quotes[side];
    if (!finite(book?.bestAsk) || book.bestAsk >= STRATEGY.entryTriggerPrice) {
      w.pending = null;
      this.decide(w, 'WAIT', `Selected-side ask is not below the $${STRATEGY.entryTriggerPrice.toFixed(2)} trigger; wait until it is strictly below before sweeping ${this.sizing.targetShares} shares.`);
      return;
    }
    const plan = entryPlan(book, this.cash, w.fees,
      w.depths[side], this.sizing.targetShares);
    if (!plan) {
      w.pending = null;
      this.decide(w, 'WAIT', 'No executable shares are available within visible ask depth and paper cash after taker fees.');
      return;
    }
    if (!w.pending || w.pending.side !== side) {
      w.pending = { side, at: now, bookAt: book.updatedAt,
        triggerPrice: STRATEGY.entryTriggerPrice, triggerAsk: book.bestAsk,
        targetShares: plan.targetShares };
      this.decide(w, 'BUY_PENDING', `${candleDescription} $${STRATEGY.entryTriggerPrice.toFixed(2)} trigger reached. Confirming a later book after 500ms, then sweeping up to ${plan.targetShares} shares.`, { side });
      return;
    }
    if (now - w.pending.at < STRATEGY.latencyMs || book.updatedAt <= w.pending.bookAt
      || book.updatedAt < w.pending.at + STRATEGY.latencyMs) return;
    if (sideForPreviousCandle(w.previousCandle, w.start) !== side) {
      w.pending = null; this.decide(w, 'WAIT', 'Binance candle is missing, stale, or no longer selects the pending side.'); return;
    }
    const requestedShares = w.pending.targetShares || this.sizing.targetShares;
    const finalPlan = entryPlan(w.quotes[side], this.cash, w.fees,
      w.depths[side], requestedShares);
    if (!finalPlan) {
      w.pending = null;
      this.decide(w, 'WAIT', `Visible depth or available paper cash changed before the ${requestedShares}-share sweep could execute.`);
      return;
    }
    this.buy(w, market, side, finalPlan, now);
  }

  decide(w, action, reason, extra = {}) {
    w.decision = { at: this.now(), action, reason, ...extra };
  }

  buy(w, market, side, plan, now) {
    const position = {
      id: `directional-${w.start}-${++this.orderSequence}`, timeframe: '5m',
      marketId: w.marketId, marketSlug: w.slug, title: w.title, tokenId: w.tokens[side],
      side, windowStart: w.start, windowEnd: w.end,
      shares: plan.shares, initialShares: plan.shares, remainingShares: plan.shares,
      cost: plan.cost, totalCost: plan.cost, entryFees: plan.fees, exitFees: 0,
      proceeds: 0, exitProceeds: 0, fees: plan.fees, sales: [], fills: plan.fills,
      feeRate: w.fees.rate, feeExponent: w.fees.exponent, openedAt: now, entryAt: now,
      entryPrice: plan.entryPrice, entryProbability: null,
      entryAllInPrice: plan.allInPrice, entryEdge: null,
       entryTriggerPrice: STRATEGY.entryTriggerPrice,
       triggerAsk: w.pending?.triggerAsk ?? STRATEGY.entryTriggerPrice,
       requestedShares: plan.targetShares,
       targetSharesAtEntry: plan.targetShares,
        entrySignal: w.previousCandle ? {
         source: w.previousCandle.source,
         candleStart: w.previousCandle.start,
         candleEnd: w.previousCandle.end,
         candleOpen: w.previousCandle.open,
          candleHigh: w.previousCandle.high,
          candleLow: w.previousCandle.low,
         candleClose: w.previousCandle.close,
          candleColor: sideForPreviousCandle(w.previousCandle, w.start) === 'UP' ? 'GREEN' : 'RED',
       } : null,
       lastProbability: null, status: 'OPEN',
      markBid: null, unrealizedPnl: null, exitIntent: null, exitDepth: {},
    };
    this.cash -= plan.cost + plan.fees;
    for (const fill of plan.fills) w.depths[side][fill.price].available -= fill.shares;
    w.entries += 1; w.pending = null; position.markBid = w.quotes[side].bestBid;
    this.positions.unshift(position);
    const unfilled = Math.max(0, plan.targetShares - plan.shares);
    this.orders.unshift({ id: `buy-${position.id}`, type: 'TAKER_ENTRY', side,
      status: unfilled > EPS ? 'PARTIALLY_FILLED' : 'FILLED',
      execution: 'ORDER_BOOK_SWEEP_IOC', requestedShares: plan.targetShares, filledShares: plan.shares,
      remainingShares: 0, canceledShares: unfilled,
      averagePrice: plan.entryPrice, fees: plan.fees, placedAt: now,
      marketId: w.marketId, windowStart: w.start, windowEnd: w.end,
      triggerPrice: STRATEGY.entryTriggerPrice, triggerAsk: position.triggerAsk,
      limitPrice: null, fills: plan.fills });
       const color = w.previousCandle?.close > w.previousCandle?.open ? 'GREEN' : 'RED';
       this.log('COLOR_BUY', `${side}: previous closed Binance candle ${color}; swept ${plan.shares.toFixed(2)} / ${plan.targetShares} target shares at $${plan.entryPrice.toFixed(4)} VWAP after the $${STRATEGY.entryTriggerPrice.toFixed(2)} trigger; fees $${plan.fees.toFixed(4)}.`);
       this.decide(w, 'BOUGHT', `Previous closed Binance candle ${color} selected ${side}; swept ${plan.shares.toFixed(2)} / ${plan.targetShares} target shares at actual VWAP $${plan.entryPrice.toFixed(4)} after the $${STRATEGY.entryTriggerPrice.toFixed(2)} trigger.`, { side });
  }

  managePosition(position, w, now) {
    const q = w.quotes[position.side];
    const market = { id: w.marketId, tokens: w.tokens, start: w.start };
    if (position.status !== 'OPEN' || now >= position.windowEnd
      || !this.freshBid(q, market, position.side, now) || q.updatedAt < position.openedAt) {
      this.decide(w, 'HOLD', 'Waiting for a fresh held-side bid; no modeled TP/SL close from stale quotes.');
      return;
    }
    const kind = q.bestBid >= STRATEGY.takeProfitBid ? 'TP'
      : q.bestBid <= STRATEGY.stopLossBid ? 'SL' : null;
    if (!kind) {
      position.exitIntent = null;
      this.decide(w, 'HOLD', 'Hold: TP at bid $0.99, SL at bid $0.01; otherwise await official resolution.',
        { side: position.side });
      return;
    }
    if (!position.exitIntent || position.exitIntent.kind !== kind) {
      position.exitIntent = { kind, at: now, bookAt: q.updatedAt, triggerBid: q.bestBid };
      this.decide(w, 'EXIT_PENDING', `Paper ${kind}: checking a later held-side book after 500ms; modeled payout $${kind === 'TP' ? 1 : 0}/share.`, { side: position.side });
      return;
    }
    const intent = position.exitIntent;
    if (now - intent.at < STRATEGY.latencyMs || q.updatedAt <= intent.bookAt
      || q.updatedAt < intent.at + STRATEGY.latencyMs) return;
    const shares = position.remainingShares;
    const payoutPrice = kind === 'TP' ? STRATEGY.takeProfitPayout : STRATEGY.stopLossPayout;
    const payout = shares * payoutPrice;
    this.cash += payout; position.proceeds += payout; position.exitProceeds += payout;
    position.sales.push({ at: now, kind: `MODELED_${kind}`, modeled: true,
      accounting: STRATEGY.exitAccounting, price: payoutPrice, shares, fee: 0,
      triggerAt: intent.at, triggerBid: intent.triggerBid, confirmationBid: q.bestBid,
      confirmationBookAt: q.updatedAt });
    position.remainingShares = 0;
    position.exitAccounting = STRATEGY.exitAccounting;
    this.orders.unshift({ id: `${kind.toLowerCase()}-${position.id}`, type: `PAPER_${kind}_EXIT`,
      status: 'MODELED_CLOSE', modeled: true, side: position.side,
      requestedShares: shares, filledShares: shares, remainingShares: 0, canceledShares: 0,
      averagePrice: payoutPrice, fees: 0, placedAt: now, triggerAt: intent.at,
      triggerBid: intent.triggerBid, confirmationBid: q.bestBid,
      marketId: w.marketId, windowStart: w.start, windowEnd: w.end, limitPrice: null });
    this.close(position, `CLOSED_${kind}`, `PAPER_${kind}_${kind === 'TP' ? '099_AS_1' : '001_AS_0'}`, now);
  }

  close(position, status, reason, now = this.now()) {
    position.status = status; position.closedAt = now; position.exitAt = now; position.exitReason = reason;
    position.exitPrice = position.exitProceeds / position.initialShares;
    position.realizedPnl = position.exitProceeds - position.cost - position.entryFees - position.exitFees;
    position.settlementSequence = this.positions.filter(p => !['OPEN', 'PENDING_RESOLUTION'].includes(p.status)).length;
    position.unrealizedPnl = null; position.markBid = null; position.exitIntent = null;
    const w = this.windows[String(position.windowStart)];
    if (w) { w.lastExitAt = now; w.pending = null; }
    this.log(status, `${position.side}: net ${position.realizedPnl >= 0 ? '+' : ''}$${position.realizedPnl.toFixed(4)}; ${reason}.`);
    this.adjustSizingAfterClose(position, now);
    if (w) this.decide(w, status.startsWith('CLOSED_') ? status : 'RESOLVED',
      status.startsWith('CLOSED_')
        ? 'Modeled paper threshold payout recorded. One entry already used; no re-entry this window.'
        : 'Official market resolution settled this position.', { side: position.side });
  }

  adjustedRealizedCapital() {
    const realized = this.positions
      .filter(p => !['OPEN', 'PENDING_RESOLUTION'].includes(p.status))
      .reduce((sum, p) => sum + (finite(p.realizedPnl) ? p.realizedPnl : 0), 0);
    return STRATEGY.initialCapital + realized;
  }

  adjustSizingAfterClose(position, now = this.now()) {
    if (position.sizeOutcomeApplied) return;
    const sizing = this.sizing;
    const before = sizing.targetShares;
    const peakBefore = sizing.realizedCapitalPeak;
    const realizedCapital = this.adjustedRealizedCapital();
    const pnl = position.realizedPnl;
    const outcome = pnl > EPS ? 'WIN' : pnl < -EPS ? 'LOSS' : 'FLAT';
    let resetToFloor = false;

    if (outcome === 'LOSS') {
      sizing.targetShares = Math.min(
        sizing.floorShares + sizing.stepShares * sizing.maxAdditions,
        sizing.targetShares + sizing.stepShares,
      );
      sizing.additions = Math.round((sizing.targetShares - sizing.floorShares) / sizing.stepShares);
      if (sizing.additions >= sizing.maxAdditions) sizing.maxAdditionsReached = true;
    } else if (outcome === 'WIN') {
      sizing.targetShares = Math.max(sizing.floorShares, sizing.targetShares - sizing.stepShares);
      sizing.additions = Math.round((sizing.targetShares - sizing.floorShares) / sizing.stepShares);
    }

    const newPeak = realizedCapital > peakBefore + EPS;
    if (sizing.maxAdditionsReached && newPeak) {
      sizing.targetShares = sizing.floorShares;
      sizing.additions = 0;
      sizing.maxAdditionsReached = false;
      resetToFloor = true;
    }
    if (newPeak) sizing.realizedCapitalPeak = realizedCapital;
    sizing.lastOutcome = outcome;
    sizing.lastAdjustmentAt = now;
    position.sizeOutcomeApplied = true;
    position.sizingOutcome = {
      outcome, netPnl: pnl, targetBefore: before, targetAfter: sizing.targetShares,
      realizedCapital, previousPeak: peakBefore, newPeak,
      resetToFloor, additions: sizing.additions,
    };
    this.log('SIZE_ADJUST', `${outcome}: next target ${sizing.targetShares} shares (${before} before); ${sizing.additions}/${sizing.maxAdditions} loss additions, realized-capital peak $${sizing.realizedCapitalPeak.toFixed(2)}${resetToFloor ? '; new peak after five additions, reset to 300-share floor' : ''}.`);
  }

  settle(marketId, winner) {
    if (!SIDES.includes(winner)) return;
    for (const position of this.positions.filter(p => p.marketId === String(marketId)
      && ['OPEN', 'PENDING_RESOLUTION'].includes(p.status))) {
      const payout = position.side === winner ? position.remainingShares : 0;
      this.cash += payout; position.proceeds += payout; position.exitProceeds += payout;
      position.resolutionWinner = winner;
      position.sales.push({ at: this.now(), kind: 'OFFICIAL_RESOLUTION',
        price: position.side === winner ? 1 : 0, shares: position.remainingShares, fee: 0 });
      position.remainingShares = 0;
      this.close(position, position.side === winner ? 'RESOLVED_WIN' : 'RESOLVED_LOSS',
        'OFFICIAL_RESOLUTION');
    }
  }

  expire(now = this.now()) {
    for (const w of Object.values(this.windows)) {
      if (now >= w.end - STRATEGY.entryCutoffSeconds * 1000 && w.pending) {
        w.pending = null;
        this.decide(w, 'WAIT', STRATEGY.entryCutoffSeconds > 0
          ? `Final ${STRATEGY.entryCutoffSeconds} seconds: no new entries.`
          : 'Window ended before the fresh-book confirmation; no entry.');
      }
    }
    for (const position of this.positions.filter(p => p.status === 'OPEN')) {
      if (now >= position.windowEnd) {
        position.status = 'PENDING_RESOLUTION'; position.exitIntent = null;
        position.markBid = null; position.unrealizedPnl = null;
        const w = this.windows[String(position.windowStart)];
        if (w) this.decide(w, 'AWAITING_RESOLUTION', 'Window ended; waiting for official market resolution.', { side: position.side });
      }
    }
  }

  tick() {
    const now = this.now();
    this.expire(now);
    for (const [id, w] of Object.entries(this.windows)) {
      if (now - w.end > 600000
        && !this.positions.some(p => p.windowStart === w.start && ['OPEN', 'PENDING_RESOLUTION'].includes(p.status))) {
        delete this.windows[id];
      }
    }
    if (now - this.lastEquityAt >= 10000) {
      const account = this.account();
      this.equityCurve.push({ at: now, equity: account.equity, balance: account.settledBalance });
      this.equityCurve = this.equityCurve.slice(-3000); this.lastEquityAt = now;
    }
    this.changed();
  }

  account() {
    const active = this.positions.filter(p => ['OPEN', 'PENDING_RESOLUTION'].includes(p.status));
    let marked = 0, unrealized = 0, unknown = false;
    for (const position of active) {
      const w = this.windows[String(position.windowStart)], q = w?.quotes[position.side];
      const known = position.status === 'OPEN' && this.now() < position.windowEnd
        && !!w && this.freshBid(q, { id: position.marketId, tokens: w.tokens, start: w.start }, position.side);
      position.markBid = known ? q.bestBid : null;
      position.unrealizedPnl = known
        ? position.remainingShares * q.bestBid + position.proceeds - position.exitFees
          - position.cost - position.entryFees : null;
      if (known) { marked += position.remainingShares * q.bestBid; unrealized += position.unrealizedPnl; }
      else unknown = true;
    }
    const closed = this.positions.filter(p => !['OPEN', 'PENDING_RESOLUTION'].includes(p.status));
    const realizedPnl = closed.reduce((sum, p) => sum + (p.realizedPnl || 0), 0);
    return {
      initialCapital: STRATEGY.initialCapital, cash: this.cash,
      reservedCash: 0, availableCash: this.cash,
      settledBalance: STRATEGY.initialCapital + realizedPnl,
      realizedPnl, equity: unknown ? null : this.cash + marked,
      knownPositionValue: marked, valuationComplete: !unknown,
      unrealizedPnl: unknown ? null : unrealized,
      totalFees: this.positions.reduce((sum, p) => sum + p.fees, 0),
      wins: closed.filter(p => p.realizedPnl > 0).length,
      losses: closed.filter(p => p.realizedPnl < 0).length,
      closedTrades: closed.length, openPositions: active.filter(p => p.status === 'OPEN').length,
      pendingResolution: active.filter(p => p.status === 'PENDING_RESOLUTION').length,
    };
  }

  snapshot() {
    const account = this.account(), w = this.current && this.windows[String(this.current.windowStart)];
    const quotes = Object.fromEntries(SIDES.map(side => {
      const q = w?.quotes[side];
      return [side, q && this.now() - q.updatedAt <= 2000
        ? { bestBid: q.bestBid, bestAsk: q.bestAsk, updatedAt: q.updatedAt } : null];
    }));
    const market = this.current ? {
      ...this.current, quotes,
      secondsRemaining: Math.max(0, (this.current.windowEnd - this.now()) / 1000),
      signal: w?.signal || null, decision: w?.decision || null,
    } : null;
    return {
      now: this.now(), status: this.lastError ? 'ERROR' : 'RUNNING',
      lastError: this.lastError, mode: 'PAPER',
      strategy: { ...STRATEGY, targetShares: this.sizing.targetShares },
      sizing: structuredClone(this.sizing),
      historyReset: this.historyReset,
      account, market, orders: this.orders.slice(0, 200),
      positions: this.positions.slice(0, 500), events: this.events, equityCurve: this.equityCurve,
    };
  }

  export() {
    const windows = structuredClone(this.windows);
    for (const w of Object.values(windows)) {
      delete w.ai;
      delete w.beatPrice;
      delete w.priceHistory;
    }
    return structuredClone({ version: 6, strategyId: STRATEGY.id, cash: this.cash,
      positions: this.positions, orders: this.orders, windows, events: this.events,
      current: this.current, equityCurve: this.equityCurve, lastEquityAt: this.lastEquityAt,
      orderSequence: this.orderSequence, historyResetRequestId: this.historyResetRequestId,
      historyReset: this.historyReset, sizing: this.sizing,
      entryBlockedThroughWindowStart: this.entryBlockedThroughWindowStart });
  }

  restore(saved) {
    if (saved?.version !== 6 || saved.strategyId !== STRATEGY.id || !finite(saved.cash)
      || saved.cash < -EPS || !Array.isArray(saved.positions) || !Array.isArray(saved.orders)
      || !saved.windows || !saved.sizing) {
      throw new Error('Invalid directional shadow ledger; refusing a silent reset.');
    }
    const maximumTarget = STRATEGY.targetShares + STRATEGY.shareStep * STRATEGY.maxLossAdditions;
    if (saved.sizing.floorShares !== STRATEGY.targetShares
      || saved.sizing.stepShares !== STRATEGY.shareStep
      || saved.sizing.maxAdditions !== STRATEGY.maxLossAdditions
      || !Number.isInteger(saved.sizing.targetShares)
      || saved.sizing.targetShares < STRATEGY.targetShares
      || saved.sizing.targetShares > maximumTarget
      || !Number.isInteger(saved.sizing.additions)
      || saved.sizing.additions < 0 || saved.sizing.additions > STRATEGY.maxLossAdditions
      || saved.sizing.targetShares !== saved.sizing.floorShares
        + saved.sizing.additions * saved.sizing.stepShares
      || typeof saved.sizing.maxAdditionsReached !== 'boolean'
      || (saved.sizing.additions === STRATEGY.maxLossAdditions
        && !saved.sizing.maxAdditionsReached)
      || !finite(saved.sizing.realizedCapitalPeak)) {
      throw new Error('Invalid saved shadow sizing state; refusing a silent reset.');
    }
    const cash = saved.positions.reduce((sum, p) => {
      const net = p.proceeds - p.exitFees - p.cost - p.entryFees;
      return sum + (['OPEN', 'PENDING_RESOLUTION'].includes(p.status)
        ? p.proceeds - p.exitFees - p.cost - p.entryFees
        : net);
    }, STRATEGY.initialCapital);
    if (!finite(cash) || Math.abs(cash - saved.cash) > .0001) {
      throw new Error('Directional shadow cash failed full-ledger reconciliation.');
    }
    for (const position of saved.positions) {
      if (!SIDES.includes(position.side) || !(position.initialShares >= 5 - EPS)
        || position.initialShares > maximumTarget + EPS
        || !finite(position.remainingShares) || position.remainingShares < 0
        || position.remainingShares > position.initialShares + EPS
        || !finite(position.cost) || !finite(position.entryFees) || !finite(position.proceeds)
        || !finite(position.exitFees) || !finite(position.feeRate) || !finite(position.feeExponent)) {
        throw new Error('Invalid directional shadow position.');
      }
    }
    for (const key of ['cash', 'positions', 'orders', 'windows', 'events', 'current', 'equityCurve', 'lastEquityAt', 'orderSequence', 'historyResetRequestId', 'historyReset', 'sizing', 'entryBlockedThroughWindowStart']) {
      if (saved[key] !== undefined) this[key] = structuredClone(saved[key]);
    }
    for (const window of Object.values(this.windows)) {
      delete window.ai;
      delete window.beatPrice;
      delete window.priceHistory;
    }
    this.tick();
  }
}

ShadowLadderEngine.STRATEGY = STRATEGY;
ShadowLadderEngine.LEGACY_STRATEGY_IDS = LEGACY_STRATEGY_IDS;
ShadowLadderEngine.entryPlan = entryPlan;
ShadowLadderEngine.sideForPreviousCandle = sideForPreviousCandle;
module.exports = ShadowLadderEngine;
