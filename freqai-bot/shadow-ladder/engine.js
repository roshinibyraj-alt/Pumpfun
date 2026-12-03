'use strict';

const LEGACY_STRATEGY_IDS = Object.freeze([
  'pumpfun-shadow-flat300-max048-tp99-sl01-wait30-v5',
  'pumpfun-shadow-binance-early-wick-flat300-max048-tp99-sl01-wait30-v7',
  'pumpfun-shadow-binance-early-wick-flat300-max048-immediate-v8',
  'pumpfun-shadow-binance-measured-wick-flat300-max048-immediate-v9',
  'pumpfun-shadow-binance-color-recovery-300-100x5-peak-v10',
  'pumpfun-shadow-binance-color-recovery-300-100x5-under045-v11',
  'pumpfun-shadow-independent-up-down-recovery-combined-peak-under045-v12',
  'pumpfun-shadow-independent-up-down-alternating-double-under045-v13',
]);

const STRATEGY = Object.freeze({
  id: 'pumpfun-shadow-btc-5m-candle-win-flip-under045-v15',
  name: 'BTC 5m candle signal · win-triggered next-window flip',
  mode: 'PAPER',
  initialCapital: 3000,
  targetShares: 300,
  doubleMultiplier: 2,
  entryTriggerPrice: .45,
  takeProfitBid: .99,
  takeProfitPayout: 1,
  stopLossBid: .01,
  stopLossPayout: 0,
  exitAccounting: 'MODELED_BINARY_THRESHOLD_PAYOUT',
  maxEntriesPerWindow: 1,
  maxEntriesPerSidePerWindow: 1,
  entryDelaySeconds: 0,
  entryCutoffSeconds: 180,
  latencyMs: 500,
  priceSource: 'Polymarket outcome order books',
  signalSource: 'Binance BTCUSDT previous completed 5-minute candle',
  description: 'Use the previous completed Binance BTCUSDT 5-minute candle as the signal: green=UP, red=DOWN, doji or missing/misaligned candle=no entry. Normally follow the signal. After a profitable signal-following trade closes, the next eligible window takes the side opposite that window’s candle signal exactly once; after that opposite trade closes, return to following the signal whether it won or lost. A non-profitable signal-following trade keeps the bot in signal-following mode. Allow one entry per window, only during the first 180 seconds, and only when the intended side’s ask is strictly below $0.45. The shared size sequence remains 300, then 600, alternating after every confirmed entry. Confirm on a later fresh Polymarket book after 500ms, then sweep that side’s asks; $0.45 is a trigger, not a fill-price cap. TP: held bid >= $0.99 counts as $1/share. SL: held bid <= $0.01 counts as $0/share. Confirm modeled TP/SL after 500ms on a fresh book; otherwise hold to official resolution.',
  exit: 'Modeled paper TP at bid $0.99 pays $1/share; SL at bid $0.01 pays $0/share. If neither confirms before window end, wait for official market resolution.',
  warning: 'Paper only. The previous completed Binance BTCUSDT 5-minute candle is the signal. After a profitable signal-following trade, the next eligible window takes the opposite side once; after that trade closes, return to following the signal regardless of its result. One entry per window, only in the first 180 seconds, and only if the intended side’s ask stays strictly below $0.45 through the 500ms confirmation. A qualifying trigger sweeps visible asks; later levels can cost more than $0.45. The shared 300/600 sizing sequence is unchanged. TP/SL are modeled binary payouts, not executable sales or guaranteed returns. Entry taker fees are deducted; modeled threshold exits have no additional fee.',
});
const SIDES = ['UP', 'DOWN'];
const EPS = 1e-6;
const CANDLE_MS = 300_000;
const CANDLE_SOURCE = 'Binance BTCUSDT previous completed 5-minute candle';
const SIGNAL_MODES = ['FOLLOW_SIGNAL', 'OPPOSITE_SIGNAL'];
const oppositeSide = side => side === 'UP' ? 'DOWN' : side === 'DOWN' ? 'UP' : null;
const finite = Number.isFinite;
const feePerShare = (price, fees) => fees.rate * (price * (1 - price)) ** fees.exponent;
const tradeFee = (shares, price, fees) => Number((shares * feePerShare(price, fees)).toFixed(5));
const newBetCycle = () => ({
  tradeSequence: 0,
  nextMultiplier: 1,
  lastMultiplier: null,
  lastShares: null,
  lastSide: null,
  lastAt: null,
});
const newSignalCycle = () => ({
  nextMode: 'FOLLOW_SIGNAL',
  lastEntryMode: null,
  lastOutcome: null,
  lastPositionId: null,
  lastUpdatedAt: null,
});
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

class ShadowLadderEngine {
  constructor({ now = Date.now, changed = () => {} } = {}) {
    this.now = now; this.changed = changed;
    this.cash = STRATEGY.initialCapital;
    this.positions = []; this.orders = []; this.windows = {}; this.events = [];
    this.current = null; this.equityCurve = []; this.lastEquityAt = 0; this.lastError = null;
    this.orderSequence = 0;
    this.betCycle = newBetCycle();
    this.signalCycle = newSignalCycle();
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

  observe(record, side, previousCandle = null) {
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
        entries: this.positions.filter(p => p.windowStart === market.start).length,
        entriesBySide: Object.fromEntries(SIDES.map(boxSide => [boxSide,
          this.positions.filter(p => p.windowStart === market.start && p.side === boxSide).length])),
        lastExitAt: 0, pendingBySide: { UP: null, DOWN: null },
          decisions: {}, signals: {}, candleSignal: null,
      };
        this.log('START', 'New BTC 5m window; the previous completed Binance candle selects one side, which must pass the $0.45 ask gate.');
    }
    if (w.marketId !== String(market.id || market.slug) || w.tokens[side] !== String(q.tokenId)) return;
      const signal = this.candleSignalFor(market, previousCandle);
      if (!w.candleSignal || (signal.status !== 'WAITING' && w.candleSignal.status === 'WAITING'))
        w.candleSignal = signal;
    if (!this.updateDepth(w, side, q)) return;
    w.fees = this.feesFor(market);
    if (!this.current || w.start >= this.current.windowStart)
      this.current = { id: w.marketId, title: w.title, windowStart: w.start, windowEnd: w.end };
    this.consider(w, market, now, side);
    this.changed();
  }

  nextBetShares() {
    return STRATEGY.targetShares * this.betCycle.nextMultiplier;
  }

  candleSignalFor(market, candle) {
    const expectedStart = market.start - CANDLE_MS;
    const open = Number(candle?.open), close = Number(candle?.close);
    const start = Number(candle?.start ?? candle?.openTime);
    const closeAt = Number(candle?.closeAt ?? candle?.closeTime);
    if (!candle || start !== expectedStart || !finite(closeAt) || closeAt >= market.start
      || !finite(open) || open <= 0 || !finite(close) || close <= 0) {
      return { status: 'WAITING', side: null, source: CANDLE_SOURCE,
        expectedStart, reason: 'Waiting for the matching previous completed Binance BTCUSDT 5-minute candle; no entry without it.' };
    }
    const color = close > open ? 'GREEN' : close < open ? 'RED' : 'DOJI';
    const side = color === 'GREEN' ? 'UP' : color === 'RED' ? 'DOWN' : null;
    return { status: side ? 'READY' : 'DOJI', side, color, source: CANDLE_SOURCE,
      candleStart: start, closeAt, open, close,
      reason: side
        ? `Previous completed 5-minute BTC candle was ${color.toLowerCase()}; only ${side} may enter.`
        : 'Previous completed 5-minute BTC candle was a doji; no entry this window.' };
  }

  consider(w, market, now, side) {
    const held = this.positions.find(position => position.windowStart === w.start
      && position.side === side && position.status === 'OPEN');
    const signal = w.candleSignal || { status: 'WAITING', side: null,
      reason: 'Waiting for the previous completed 5-minute BTC candle.' };
    const mode = SIGNAL_MODES.includes(this.signalCycle?.nextMode)
      ? this.signalCycle.nextMode : 'FOLLOW_SIGNAL';
    const selectedSide = signal.status === 'READY'
      ? (mode === 'OPPOSITE_SIGNAL' ? oppositeSide(signal.side) : signal.side) : null;
    const selected = signal.status === 'READY' && selectedSide === side;
    const directionReason = signal.status !== 'READY' ? signal.reason
      : mode === 'OPPOSITE_SIGNAL'
        ? `${signal.reason} Opposite mode is active; only ${selectedSide} may enter.`
        : signal.reason;
    w.signals[side] = { status: signal.status === 'READY'
      ? (selected ? 'SELECTED' : 'NOT_SELECTED') : signal.status,
    at: now, side: selected ? side : null, color: signal.color || null,
    selectedSide, mode, reason: directionReason };
    if (held) { this.managePosition(held, w, now); return; }
    if (this.entryBlockedThroughWindowStart !== null && w.start <= this.entryBlockedThroughWindowStart) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', 'An entry in this window was archived by the requested reset. Next window only; no duplicate entry.');
      return;
    }
    if (signal.status === 'WAITING') {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', signal.reason);
      return;
    }
    if (signal.status === 'DOJI') {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', signal.reason);
      return;
    }
    if (!selected) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', directionReason);
      return;
    }
    if (STRATEGY.entryDelaySeconds > 0 && now < w.start + STRATEGY.entryDelaySeconds * 1000) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', `Opening wait: entries begin ${STRATEGY.entryDelaySeconds} seconds after window start (${Math.ceil((w.start + STRATEGY.entryDelaySeconds * 1000 - now) / 1000)}s remaining).`);
      return;
    }
    if (!w.fees) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', 'Waiting for a valid taker fee schedule.');
      return;
    }
    if (w.entries >= STRATEGY.maxEntriesPerWindow) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', 'This window has already used its single signal-selected entry.');
      return;
    }
    if (STRATEGY.entryCutoffSeconds > 0
      && now >= market.start + STRATEGY.entryCutoffSeconds * 1000) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', `The first ${STRATEGY.entryCutoffSeconds} seconds have elapsed; no new entries this window.`);
      return;
    }
    if ((w.entriesBySide?.[side] || 0) >= STRATEGY.maxEntriesPerSidePerWindow) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', `The ${side} box has used its one entry for this window.`);
      return;
    }
    const book = w.quotes[side];
    if (!finite(book?.bestAsk) || book.bestAsk >= STRATEGY.entryTriggerPrice) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', `${side} ask is not below the $${STRATEGY.entryTriggerPrice.toFixed(2)} trigger; wait until it is strictly below before confirming the next ${this.nextBetShares()}-share bet.`);
      return;
    }
    const plan = entryPlan(book, this.cash, w.fees,
      w.depths[side], this.nextBetShares());
    if (!plan) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', 'No executable shares are available within visible ask depth and paper cash after taker fees.');
      return;
    }
    const pending = w.pendingBySide[side];
    if (!pending) {
      w.pendingBySide[side] = { side, at: now, bookAt: book.updatedAt,
        triggerPrice: STRATEGY.entryTriggerPrice, triggerAsk: book.bestAsk };
      this.decide(w, side, 'BUY_PENDING', `${side} ask is below $${STRATEGY.entryTriggerPrice.toFixed(2)}. Confirming a later book after 500ms, then sweeping the next ${this.nextBetShares()}-share bet.`, { side });
      return;
    }
    if (now - pending.at < STRATEGY.latencyMs || book.updatedAt <= pending.bookAt
      || book.updatedAt < pending.at + STRATEGY.latencyMs) return;
    const requestedShares = this.nextBetShares();
    const finalPlan = entryPlan(w.quotes[side], this.cash, w.fees,
      w.depths[side], requestedShares);
    if (!finalPlan) {
      w.pendingBySide[side] = null;
      this.decide(w, side, 'WAIT', `Visible depth or available paper cash changed before the ${requestedShares}-share sweep could execute.`);
      return;
    }
    this.buy(w, market, side, finalPlan, now);
  }

  decide(w, side, action, reason, extra = {}) {
    const decision = { at: this.now(), action, reason, side, ...extra };
    w.decisions ||= {};
    w.decisions[side] = decision;
    w.decision = decision;
  }

  buy(w, market, side, plan, now) {
    const multiplier = this.betCycle.nextMultiplier;
    const sequence = this.betCycle.tradeSequence + 1;
    const entryMode = SIGNAL_MODES.includes(this.signalCycle?.nextMode)
      ? this.signalCycle.nextMode : 'FOLLOW_SIGNAL';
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
      triggerAsk: w.pendingBySide[side]?.triggerAsk ?? STRATEGY.entryTriggerPrice,
      requestedShares: plan.targetShares,
      targetSharesAtEntry: plan.targetShares,
      baseSharesAtEntry: STRATEGY.targetShares,
      sizingMultiplierAtEntry: multiplier,
      betSequence: sequence,
      entryMode,
      entrySignal: { type: 'PREVIOUS_CLOSED_CANDLE_COLOR', side,
        signalSide: w.candleSignal?.side || null, mode: entryMode,
        color: w.candleSignal?.color || null,
        candleStart: w.candleSignal?.candleStart ?? null,
        candleOpen: w.candleSignal?.open ?? null,
        candleClose: w.candleSignal?.close ?? null,
        source: CANDLE_SOURCE,
        triggerAsk: w.pendingBySide[side]?.triggerAsk ?? STRATEGY.entryTriggerPrice,
        triggerPrice: STRATEGY.entryTriggerPrice },
      lastProbability: null, status: 'OPEN',
      markBid: null, unrealizedPnl: null, exitIntent: null, exitDepth: {},
    };
    this.cash -= plan.cost + plan.fees;
    for (const fill of plan.fills) w.depths[side][fill.price].available -= fill.shares;
    w.entries += 1;
    w.entriesBySide[side] = (w.entriesBySide[side] || 0) + 1;
    w.pendingBySide[side] = null;
    this.betCycle = {
      tradeSequence: sequence,
      nextMultiplier: multiplier === 1 ? STRATEGY.doubleMultiplier : 1,
      lastMultiplier: multiplier,
      lastShares: plan.targetShares,
      lastSide: side,
      lastAt: now,
    };
    position.markBid = w.quotes[side].bestBid;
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
    this.log('CANDLE_SIGNAL_BUY', `${entryMode === 'OPPOSITE_SIGNAL' ? 'Opposite' : 'Signal-following'} entry: candle signal ${w.candleSignal?.side || 'unknown'}, selected ${side}; bet ${sequence} swept ${plan.shares.toFixed(2)} / ${plan.targetShares} shares (${multiplier}× base) at $${plan.entryPrice.toFixed(4)} VWAP; entry fees $${plan.fees.toFixed(4)}.`);
    this.decide(w, side, 'BOUGHT', `${entryMode === 'OPPOSITE_SIGNAL' ? 'Opposite' : 'Signal-following'} mode: candle signal ${w.candleSignal?.side || 'unknown'}, selected ${side}; swept ${plan.shares.toFixed(2)} / ${plan.targetShares} shares at actual VWAP $${plan.entryPrice.toFixed(4)}.`, { side });
  }

  managePosition(position, w, now) {
    const q = w.quotes[position.side];
    const market = { id: w.marketId, tokens: w.tokens, start: w.start };
    if (position.status !== 'OPEN' || now >= position.windowEnd
      || !this.freshBid(q, market, position.side, now) || q.updatedAt < position.openedAt) {
      this.decide(w, position.side, 'HOLD', 'Waiting for a fresh held-side bid; no modeled TP/SL close from stale quotes.');
      return;
    }
    const kind = q.bestBid >= STRATEGY.takeProfitBid ? 'TP'
      : q.bestBid <= STRATEGY.stopLossBid ? 'SL' : null;
    if (!kind) {
      position.exitIntent = null;
      this.decide(w, position.side, 'HOLD', 'Hold: TP at bid $0.99, SL at bid $0.01; otherwise await official resolution.',
        { side: position.side });
      return;
    }
    if (!position.exitIntent || position.exitIntent.kind !== kind) {
      position.exitIntent = { kind, at: now, bookAt: q.updatedAt, triggerBid: q.bestBid };
      this.decide(w, position.side, 'EXIT_PENDING', `Paper ${kind}: checking a later held-side book after 500ms; modeled payout $${kind === 'TP' ? 1 : 0}/share.`, { side: position.side });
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
    this.advanceSignalCycle(position, now);
    const w = this.windows[String(position.windowStart)];
    if (w) {
      w.lastExitAt = now;
      w.pendingBySide ||= { UP: null, DOWN: null };
      w.pendingBySide[position.side] = null;
    }
    this.log(status, `${position.side}: net ${position.realizedPnl >= 0 ? '+' : ''}$${position.realizedPnl.toFixed(4)}; ${reason}.`);
    if (w) this.decide(w, position.side, status.startsWith('CLOSED_') ? status : 'RESOLVED',
      status.startsWith('CLOSED_')
        ? `Modeled paper threshold payout recorded. The ${position.side} box cannot re-enter this window.`
        : 'Official market resolution settled this position.', { side: position.side });
  }

  advanceSignalCycle(position, now) {
    if (position.signalCycleApplied) return;
    const entryMode = SIGNAL_MODES.includes(position.entryMode || position.entrySignal?.mode)
      ? (position.entryMode || position.entrySignal.mode) : 'FOLLOW_SIGNAL';
    const won = finite(position.realizedPnl) && position.realizedPnl > 0;
    const outcome = won ? 'WIN'
      : finite(position.realizedPnl) && position.realizedPnl < 0 ? 'LOSS' : 'BREAKEVEN';
    const nextMode = entryMode === 'OPPOSITE_SIGNAL'
      ? 'FOLLOW_SIGNAL'
      : won ? 'OPPOSITE_SIGNAL' : 'FOLLOW_SIGNAL';
    this.signalCycle = {
      nextMode, lastEntryMode: entryMode, lastOutcome: outcome,
      lastPositionId: position.id, lastUpdatedAt: now,
    };
    position.signalCycleApplied = true;
    position.nextSignalMode = nextMode;
    const message = entryMode === 'OPPOSITE_SIGNAL'
      ? `The one opposite-signal trade closed (${outcome.toLowerCase()}); the next entry returns to following the candle signal.`
      : won
        ? 'The signal-following trade won; the next eligible window will take the side opposite its candle signal once.'
        : `The signal-following trade did not win (${outcome.toLowerCase()}); continue following the candle signal.`;
    this.log('SIGNAL_CYCLE', message);
  }

  settle(marketId, winner) {
    if (!SIDES.includes(winner)) return;
    const settling = this.positions.filter(p => p.marketId === String(marketId)
      && ['OPEN', 'PENDING_RESOLUTION'].includes(p.status));
    for (const position of settling) {
      const payout = position.side === winner ? position.remainingShares : 0;
      this.cash += payout; position.proceeds += payout; position.exitProceeds += payout;
      position.resolutionWinner = winner;
      position.sales.push({ at: this.now(), kind: 'OFFICIAL_RESOLUTION',
        price: position.side === winner ? 1 : 0, shares: position.remainingShares, fee: 0 });
      position.remainingShares = 0;
      this.close(position, position.side === winner ? 'RESOLVED_WIN' : 'RESOLVED_LOSS',
        'OFFICIAL_RESOLUTION', this.now());
    }
  }

  expire(now = this.now()) {
    for (const w of Object.values(this.windows)) {
      if (STRATEGY.entryCutoffSeconds > 0
        && now >= w.start + STRATEGY.entryCutoffSeconds * 1000) {
        for (const side of SIDES) {
          if (!w.pendingBySide?.[side]) continue;
          w.pendingBySide[side] = null;
          this.decide(w, side, 'WAIT',
            `The first ${STRATEGY.entryCutoffSeconds} seconds have elapsed; no new entries for ${side}.`);
        }
      }
    }
    for (const position of this.positions.filter(p => p.status === 'OPEN')) {
      if (now >= position.windowEnd) {
        position.status = 'PENDING_RESOLUTION'; position.exitIntent = null;
        position.markBid = null; position.unrealizedPnl = null;
        const w = this.windows[String(position.windowStart)];
        if (w) this.decide(w, position.side, 'AWAITING_RESOLUTION',
          'Window ended; waiting for official market resolution.', { side: position.side });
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
    const signal = w?.candleSignal;
    const signalMode = SIGNAL_MODES.includes(this.signalCycle?.nextMode)
      ? this.signalCycle.nextMode : 'FOLLOW_SIGNAL';
    const selectedSide = signal?.status === 'READY'
      ? (signalMode === 'OPPOSITE_SIGNAL' ? oppositeSide(signal.side) : signal.side) : null;
    const quotes = Object.fromEntries(SIDES.map(side => {
      const q = w?.quotes[side];
      return [side, q && this.now() - q.updatedAt <= 2000
        ? { bestBid: q.bestBid, bestAsk: q.bestAsk, updatedAt: q.updatedAt } : null];
    }));
    const market = this.current ? {
      ...this.current, quotes,
      secondsRemaining: Math.max(0, (this.current.windowEnd - this.now()) / 1000),
      signals: w?.signals || {},
      decisions: w?.decisions || {},
      signal: w?.candleSignal || null,
      selectedSide,
      decision: w?.decision || null,
      entriesBySide: w?.entriesBySide || { UP: 0, DOWN: 0 },
    } : null;
    return {
      now: this.now(), status: this.lastError ? 'ERROR' : 'RUNNING',
      lastError: this.lastError, mode: 'PAPER',
      strategy: { ...STRATEGY, baseShares: STRATEGY.targetShares,
        nextBetMultiplier: this.betCycle.nextMultiplier,
        nextBetShares: this.nextBetShares() },
      betCycle: structuredClone(this.betCycle),
      signalCycle: structuredClone(this.signalCycle),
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
    return structuredClone({ version: 9, strategyId: STRATEGY.id, cash: this.cash,
      positions: this.positions, orders: this.orders, windows, events: this.events,
      current: this.current, equityCurve: this.equityCurve, lastEquityAt: this.lastEquityAt,
      orderSequence: this.orderSequence, historyResetRequestId: this.historyResetRequestId,
      historyReset: this.historyReset, betCycle: this.betCycle,
      signalCycle: this.signalCycle,
      entryBlockedThroughWindowStart: this.entryBlockedThroughWindowStart });
  }

  restore(saved) {
    if (saved?.version !== 9 || saved.strategyId !== STRATEGY.id || !finite(saved.cash)
      || saved.cash < -EPS || !Array.isArray(saved.positions) || !Array.isArray(saved.orders)
      || !saved.windows || !saved.betCycle || !Number.isInteger(saved.betCycle.tradeSequence)
      || (saved.signalCycle !== undefined
        && (!saved.signalCycle || !SIGNAL_MODES.includes(saved.signalCycle.nextMode)))
      || saved.betCycle.tradeSequence < 0
      || ![1, STRATEGY.doubleMultiplier].includes(saved.betCycle.nextMultiplier)
      || !(saved.betCycle.lastMultiplier == null
        || [1, STRATEGY.doubleMultiplier].includes(saved.betCycle.lastMultiplier))
      || !(saved.betCycle.lastShares == null
        || saved.betCycle.lastShares === STRATEGY.targetShares
        || saved.betCycle.lastShares === STRATEGY.targetShares * STRATEGY.doubleMultiplier)
      || !(saved.betCycle.lastSide == null || SIDES.includes(saved.betCycle.lastSide))
      || !(saved.betCycle.lastAt == null || finite(saved.betCycle.lastAt))) {
      throw new Error('Invalid directional shadow ledger; refusing a silent reset.');
    }
    const maximumTarget = STRATEGY.targetShares * STRATEGY.doubleMultiplier;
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
    for (const key of ['cash', 'positions', 'orders', 'windows', 'events', 'current',
      'equityCurve', 'lastEquityAt', 'orderSequence', 'historyResetRequestId',
      'historyReset', 'betCycle', 'signalCycle',
      'entryBlockedThroughWindowStart']) {
      if (saved[key] !== undefined) this[key] = structuredClone(saved[key]);
    }
    this.signalCycle ||= newSignalCycle();
    for (const window of Object.values(this.windows)) {
      delete window.ai;
      delete window.beatPrice;
      delete window.priceHistory;
      window.pendingBySide ||= { UP: null, DOWN: null };
      window.entriesBySide ||= { UP: 0, DOWN: 0 };
      window.signals ||= {};
      window.decisions ||= {};
    }
    this.tick();
  }
}

ShadowLadderEngine.STRATEGY = STRATEGY;
ShadowLadderEngine.LEGACY_STRATEGY_IDS = LEGACY_STRATEGY_IDS;
ShadowLadderEngine.entryPlan = entryPlan;
module.exports = ShadowLadderEngine;
