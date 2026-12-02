'use strict';

const { SHADOW_CANDLE_SOURCE } = require('../binance-tick-feed');

const LEGACY_STRATEGY_IDS = Object.freeze([
  'pumpfun-shadow-flat300-max048-tp99-sl01-wait30-v5',
  'pumpfun-shadow-binance-early-wick-flat300-max048-tp99-sl01-wait30-v7',
  'pumpfun-shadow-binance-early-wick-flat300-max048-immediate-v8',
]);

const STRATEGY = Object.freeze({
  id: 'pumpfun-shadow-binance-measured-wick-flat300-max048-immediate-v9',
  name: 'BTC 5m Binance measured-wick · immediate · flat 300 shares',
  mode: 'PAPER',
  initialCapital: 3000,
  targetShares: 300,
  entryTriggerPrice: .48,
  takeProfitBid: .99,
  takeProfitPayout: 1,
  stopLossBid: .01,
  stopLossPayout: 0,
  exitAccounting: 'MODELED_BINARY_THRESHOLD_PAYOUT',
  maxEntriesPerWindow: 1,
  entryDelaySeconds: 0,
  entryCutoffSeconds: 0,
  wickThresholdRangeRatio: .5,
  wickDominanceRatio: 1.5,
  latencyMs: 500,
  priceSource: SHADOW_CANDLE_SOURCE,
  description: 'Measure the immediately previous, fully closed Binance BTCUSDT 5-minute candle. A lower wick at least 50% of the candle range and at least 1.5x the upper wick selects UP; the mirrored upper wick selects DOWN. No following-candle rejection confirmation is required. Live ticks use Binance WebSocket; candle history uses Binance public data. During the active window, enter the selected side as soon as its ask reaches $0.48 or lower; there is no opening delay or late-window cutoff. Sweep the visible ask book toward a fixed 300-share target, recording actual fills and taker fees; $0.48 is a trigger, not a fill-price cap. Keep one entry per window. TP: held bid >= $0.99 counts as $1/share. SL: held bid <= $0.01 counts as $0/share. Require a fresh book after 500ms before modeled TP/SL payout; otherwise hold to official resolution.',
  exit: 'Modeled paper TP at bid $0.99 pays $1/share; SL at bid $0.01 pays $0/share. If neither confirms before window end, wait for official market resolution.',
  warning: 'Paper only. The public Binance BTCUSDT WebSocket feed is used for live price updates; candle history is read from Binance public data. $0.48 is an entry trigger, not a maximum fill price; a 300-share book sweep can execute above it and the VWAP may be higher. TP/SL credits are modeled binary payouts, not executable sales or guaranteed returns. Entry taker fees are deducted; modeled threshold closes have no additional exit fee.',
});
const SIDES = ['UP', 'DOWN'];
const EPS = 1e-6;
const WICK_THRESHOLD_RANGE_RATIO = STRATEGY.wickThresholdRangeRatio;
const WICK_DOMINANCE_RATIO = STRATEGY.wickDominanceRatio;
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
  return { shares, cost, fees: feesPaid, fills, entryPrice: cost / shares,
    allInPrice: (cost + feesPaid) / shares };
}

function analyzePreviousCandle(candle, windowStart) {
  if (!candle || candle.complete !== true || candle.source !== SHADOW_CANDLE_SOURCE
    || Number(candle.start) !== Number(windowStart) - 300_000
    || Number(candle.end) !== Number(windowStart)) return null;
  const { open, high, low, close } = candle;
  if (![open, high, low, close].every(finite)
    || low > Math.min(open, close) || high < Math.max(open, close)) return null;
  const range = high - low;
  if (!(range > 0)) return null;
  const lowerWick = Math.min(open, close) - low;
  const upperWick = high - Math.max(open, close);
  const lowerWickRatio = lowerWick / range;
  const upperWickRatio = upperWick / range;
  const lowerQualifies = lowerWickRatio + EPS >= WICK_THRESHOLD_RANGE_RATIO
    && lowerWick + EPS >= upperWick * WICK_DOMINANCE_RATIO;
  const upperQualifies = upperWickRatio + EPS >= WICK_THRESHOLD_RANGE_RATIO
    && upperWick + EPS >= lowerWick * WICK_DOMINANCE_RATIO;
  const side = lowerQualifies === upperQualifies ? null : lowerQualifies ? 'UP' : 'DOWN';
  return {
    side,
    range,
    body: Math.abs(close - open),
    lowerWick,
    upperWick,
    lowerWickRatio,
    upperWickRatio,
    dominantWick: side === 'UP' ? 'LOWER' : side === 'DOWN' ? 'UPPER' : null,
  };
}

function sideForPreviousCandle(candle, windowStart) {
  return analyzePreviousCandle(candle, windowStart)?.side || null;
}

class ShadowLadderEngine {
  constructor({ now = Date.now, changed = () => {} } = {}) {
    this.now = now; this.changed = changed;
    this.cash = STRATEGY.initialCapital;
    this.positions = []; this.orders = []; this.windows = {}; this.events = [];
    this.current = null; this.equityCurve = []; this.lastEquityAt = 0; this.lastError = null;
    this.orderSequence = 0;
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
    const wick = analyzePreviousCandle(candle, w.start);
    const side = wick?.side || null;
    const candleDescription = !wick
      ? `Waiting for a complete, fresh previous 5-minute Binance candle (${w.binanceStatus || 'WAITING'}).`
      : side
        ? `Previous closed candle has a dominant ${wick.dominantWick.toLowerCase()} wick (lower ${ (wick.lowerWickRatio * 100).toFixed(1) }%, upper ${ (wick.upperWickRatio * 100).toFixed(1) }% of range), selecting ${side}.`
        : `No qualifying dominant wick: lower ${(wick.lowerWickRatio * 100).toFixed(1)}%, upper ${(wick.upperWickRatio * 100).toFixed(1)}% of range; require at least ${(WICK_THRESHOLD_RANGE_RATIO * 100).toFixed(0)}% and ${WICK_DOMINANCE_RATIO}x the opposite wick.`;
    const held = this.positions.find(position => position.windowStart === w.start && position.status === 'OPEN');
    w.signal = {
      status: side ? 'READY' : wick ? 'NO_QUALIFYING_WICK' : 'WAITING',
      at: now,
      side,
      candleColor: candle?.color || null,
      candleStart: candle?.start ?? null,
      candleOpen: candle?.open ?? null,
      candleHigh: candle?.high ?? null,
      candleLow: candle?.low ?? null,
      candleClose: candle?.close ?? null,
      candleRange: wick?.range ?? null,
      candleBody: wick?.body ?? null,
      lowerWickSize: wick?.lowerWick ?? null,
      upperWickSize: wick?.upperWick ?? null,
      lowerWickRatio: wick?.lowerWickRatio ?? null,
      upperWickRatio: wick?.upperWickRatio ?? null,
      dominantWick: wick?.dominantWick ?? null,
      wickThresholdRangeRatio: WICK_THRESHOLD_RANGE_RATIO,
      wickDominanceRatio: WICK_DOMINANCE_RATIO,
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
    if (!finite(book?.bestAsk) || book.bestAsk > STRATEGY.entryTriggerPrice + EPS) {
      w.pending = null;
      this.decide(w, 'WAIT', `Best ask is above the $${STRATEGY.entryTriggerPrice.toFixed(2)} trigger; wait for the trigger before sweeping 300 shares.`);
      return;
    }
    const plan = entryPlan(book, this.cash, w.fees,
      w.depths[side], STRATEGY.targetShares);
    if (!plan) {
      w.pending = null;
      this.decide(w, 'WAIT', 'No executable shares are available within visible ask depth and paper cash after taker fees.');
      return;
    }
    if (!w.pending || w.pending.side !== side) {
      w.pending = { side, at: now, bookAt: book.updatedAt,
        triggerPrice: STRATEGY.entryTriggerPrice, triggerAsk: book.bestAsk };
      this.decide(w, 'BUY_PENDING', `${candleDescription} $${STRATEGY.entryTriggerPrice.toFixed(2)} trigger reached. Confirming a later book after 500ms, then sweeping up to 300 shares.`, { side });
      return;
    }
    if (now - w.pending.at < STRATEGY.latencyMs || book.updatedAt <= w.pending.bookAt
      || book.updatedAt < w.pending.at + STRATEGY.latencyMs) return;
    if (sideForPreviousCandle(w.previousCandle, w.start) !== side) {
      w.pending = null; this.decide(w, 'WAIT', 'Binance candle is missing, stale, or no longer selects the pending side.'); return;
    }
    const finalPlan = entryPlan(w.quotes[side], this.cash, w.fees,
      w.depths[side], STRATEGY.targetShares);
    if (!finalPlan) {
      w.pending = null;
      this.decide(w, 'WAIT', 'Visible depth or available paper cash changed before the 300-share sweep could execute.');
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
      requestedShares: STRATEGY.targetShares,
        entrySignal: w.previousCandle ? {
         source: w.previousCandle.source,
         candleStart: w.previousCandle.start,
         candleEnd: w.previousCandle.end,
         candleOpen: w.previousCandle.open,
          candleHigh: w.previousCandle.high,
          candleLow: w.previousCandle.low,
         candleClose: w.previousCandle.close,
         candleColor: w.previousCandle.color,
          lowerWickSize: analyzePreviousCandle(w.previousCandle, w.start)?.lowerWick ?? null,
          upperWickSize: analyzePreviousCandle(w.previousCandle, w.start)?.upperWick ?? null,
          lowerWickRatio: analyzePreviousCandle(w.previousCandle, w.start)?.lowerWickRatio ?? null,
          upperWickRatio: analyzePreviousCandle(w.previousCandle, w.start)?.upperWickRatio ?? null,
          dominantWick: analyzePreviousCandle(w.previousCandle, w.start)?.dominantWick ?? null,
       } : null,
       lastProbability: null, status: 'OPEN',
      markBid: null, unrealizedPnl: null, exitIntent: null, exitDepth: {},
    };
    this.cash -= plan.cost + plan.fees;
    for (const fill of plan.fills) w.depths[side][fill.price].available -= fill.shares;
    w.entries += 1; w.pending = null; position.markBid = w.quotes[side].bestBid;
    this.positions.unshift(position);
    const unfilled = Math.max(0, STRATEGY.targetShares - plan.shares);
    this.orders.unshift({ id: `buy-${position.id}`, type: 'TAKER_ENTRY', side,
      status: unfilled > EPS ? 'PARTIALLY_FILLED' : 'FILLED',
      execution: 'ORDER_BOOK_SWEEP_IOC', requestedShares: STRATEGY.targetShares, filledShares: plan.shares,
      remainingShares: 0, canceledShares: unfilled,
      averagePrice: plan.entryPrice, fees: plan.fees, placedAt: now,
      marketId: w.marketId, windowStart: w.start, windowEnd: w.end,
      triggerPrice: STRATEGY.entryTriggerPrice, triggerAsk: position.triggerAsk,
      limitPrice: null, fills: plan.fills });
      const wick = analyzePreviousCandle(w.previousCandle, w.start);
      this.log('WICK_BUY', `${side}: prior closed Binance candle ${wick?.dominantWick?.toLowerCase() || 'wick'} measured ${(side === 'UP' ? wick?.lowerWickRatio : wick?.upperWickRatio) != null ? ((side === 'UP' ? wick.lowerWickRatio : wick.upperWickRatio) * 100).toFixed(1) : 'unknown'}% of range; swept ${plan.shares.toFixed(2)} / ${STRATEGY.targetShares} target shares after the $${STRATEGY.entryTriggerPrice.toFixed(2)} trigger at $${plan.entryPrice.toFixed(4)} VWAP; fees $${plan.fees.toFixed(4)}.`);
      this.decide(w, 'BOUGHT', `Measured prior-candle ${wick?.dominantWick?.toLowerCase() || ''} wick selected ${side}; swept ${plan.shares.toFixed(2)} / ${STRATEGY.targetShares} target shares at actual VWAP $${plan.entryPrice.toFixed(4)} after the $${STRATEGY.entryTriggerPrice.toFixed(2)} trigger.`, { side });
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
    if (w) this.decide(w, status.startsWith('CLOSED_') ? status : 'RESOLVED',
      status.startsWith('CLOSED_')
        ? 'Modeled paper threshold payout recorded. One entry already used; no re-entry this window.'
        : 'Official market resolution settled this position.', { side: position.side });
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
      strategy: { ...STRATEGY },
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
    return structuredClone({ version: 5, strategyId: STRATEGY.id, cash: this.cash,
      positions: this.positions, orders: this.orders, windows, events: this.events,
      current: this.current, equityCurve: this.equityCurve, lastEquityAt: this.lastEquityAt,
      orderSequence: this.orderSequence, historyResetRequestId: this.historyResetRequestId,
      historyReset: this.historyReset,
      entryBlockedThroughWindowStart: this.entryBlockedThroughWindowStart });
  }

  restore(saved) {
    if (saved?.version !== 5 || saved.strategyId !== STRATEGY.id || !finite(saved.cash)
      || saved.cash < -EPS || !Array.isArray(saved.positions) || !Array.isArray(saved.orders) || !saved.windows) {
      throw new Error('Invalid directional shadow ledger; refusing a silent reset.');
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
        || position.initialShares > STRATEGY.targetShares + EPS
        || !finite(position.remainingShares) || position.remainingShares < 0
        || position.remainingShares > position.initialShares + EPS
        || !finite(position.cost) || !finite(position.entryFees) || !finite(position.proceeds)
        || !finite(position.exitFees) || !finite(position.feeRate) || !finite(position.feeExponent)) {
        throw new Error('Invalid directional shadow position.');
      }
    }
    for (const key of ['cash', 'positions', 'orders', 'windows', 'events', 'current', 'equityCurve', 'lastEquityAt', 'orderSequence', 'historyResetRequestId', 'historyReset', 'entryBlockedThroughWindowStart']) {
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
ShadowLadderEngine.analyzePreviousCandle = analyzePreviousCandle;
module.exports = ShadowLadderEngine;
