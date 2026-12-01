'use strict';

const { extractFeatures, predictUp, chooseSide } = require('../directional-selector');
const ProfitCycle = require('./profit-cycle');

const STRATEGY = Object.freeze({
  id: 'pumpfun-shadow-cycle100-200-tp99-sl01-wait30-v4',
  name: 'BTC 5m AI selector · 50/150 share cycles · TP/SL',
  mode: 'PAPER',
  initialCapital: 3000,
  targetShares: 50,
  sizingRevision: 'peak-drawdown100-priorpeak-plus200-net-v3',
  maxTargetShares: 150,
  profitCycle: ProfitCycle.CONFIG,
  takeProfitBid: .99,
  takeProfitPayout: 1,
  stopLossBid: .01,
  stopLossPayout: 0,
  exitAccounting: 'MODELED_BINARY_THRESHOLD_PAYOUT',
  entryCapitalPercent: 2,
  openCostPercent: 5,
  minEdge: .03,
  maxEntriesPerWindow: 1,
  entryDelaySeconds: 30,
  entryCutoffSeconds: 20,
  latencyMs: 500,
  description: 'Wait 30 seconds, then let the calibrated BTC selector choose UP or DOWN with at least 3¢ fee-adjusted edge. At 50 shares, track the peak net realized balance and switch to 150 after a $100 drawdown from that peak. At 150, track the lowest net realized balance but return to 50 only when balance reaches the prior peak plus $200. Start a new peak at the actual return-to-50 balance and repeat. Open marks never change sizing. TP: held bid >= $0.99 counts as $1/share. SL: held bid <= $0.01 counts as $0/share. These are modeled paper payouts, not market fills; confirm on a fresh held-side book after 500ms. Otherwise hold to official resolution. Only one entry per window, even after TP/SL. Cash, depth, 2%/6% entry budgets and a 5% total exposure cap still apply.',
  exit: 'Modeled paper TP at bid $0.99 pays $1/share; SL at bid $0.01 pays $0/share. If neither confirms before window end, wait for official market resolution.',
  warning: 'Paper only. TP/SL credits are modeled binary payouts, not executable sales or guaranteed returns. Entry taker fees are deducted; modeled threshold closes have no additional exit fee.',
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

function referencePrice(market) {
  const raw = market?.raw || {};
  const event = Array.isArray(raw.events) ? raw.events.find(row => row?.eventMetadata) : null;
  let metadata = raw.eventMetadata ?? raw.event?.eventMetadata ?? event?.eventMetadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch (_) { metadata = null; }
  }
  const candidates = [market?.priceToBeat, market?.beatPrice, raw?.priceToBeat,
    metadata?.priceToBeat];
  const price = candidates.map(Number).find(value => finite(value) && value > 0);
  return price ?? null;
}

function entryPlan(book, probability, budget, fees, depth, targetShares = STRATEGY.targetShares) {
  if (!book || !finite(probability) || !finite(budget) || budget <= 0
    || !finite(fees.rate) || !finite(fees.exponent)) return null;
  let shares = 0, cost = 0, feesPaid = 0;
  const fills = [];
  for (const level of book.asks || []) {
    const unitFee = feePerShare(level.price, fees);
    if (probability - level.price - unitFee < STRATEGY.minEdge - EPS) break;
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
    allInPrice: (cost + feesPaid) / shares,
    conservativeEdge: probability - (cost + feesPaid) / shares };
}

class ShadowLadderEngine {
  constructor({ now = Date.now, changed = () => {}, model = null } = {}) {
    this.now = now; this.changed = changed; this.model = model;
    this.modelStatus = model ? 'READY' : 'MODEL_MISSING';
    this.cash = STRATEGY.initialCapital;
    this.positions = []; this.orders = []; this.windows = {}; this.events = [];
    this.current = null; this.equityCurve = []; this.lastEquityAt = 0; this.lastError = null;
    this.orderSequence = 0;
    this.historyResetRequestId = null;
    this.historyReset = null;
    this.entryBlockedThroughWindowStart = null;
    this.sizing = ProfitCycle.initialize(STRATEGY.initialCapital, this.now());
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

  updateSizing() {
    const balance = STRATEGY.initialCapital + this.positions
      .filter(p => !['OPEN', 'PENDING_RESOLUTION'].includes(p.status))
      .reduce((sum, p) => sum + (p.realizedPnl || 0), 0);
    const before = this.sizing.switches.length;
    ProfitCycle.advance(this.sizing, balance, this.now());
    for (const event of this.sizing.switches.slice(before)) {
      this.log(event.reason === 'PRIOR_PEAK_PLUS_200_TARGET' ? 'CYCLE_COMPLETE' : 'SIZE_SWITCH',
        `${event.reason}: next entries target ${event.toShares} shares at realized balance $${event.balance.toFixed(2)}.`);
    }
  }

  riskBudget() {
    const closed = this.positions.filter(position => !['OPEN', 'PENDING_RESOLUTION'].includes(position.status));
    const settled = Math.max(0, STRATEGY.initialCapital
      + closed.reduce((sum, position) => sum + (position.realizedPnl || 0), 0));
    const openCost = this.positions.filter(position => ['OPEN', 'PENDING_RESOLUTION'].includes(position.status))
      .reduce((sum, position) => sum
        + (position.cost + position.entryFees) * position.remainingShares / position.initialShares, 0);
    const fraction = STRATEGY.entryCapitalPercent / 100 * this.sizing.targetShares / STRATEGY.targetShares;
    return Math.max(0, Math.min(this.cash, settled * fraction,
      settled * STRATEGY.openCostPercent / 100 - openCost));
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

  observe(record, side, priceHistory = [], directionalReference = null) {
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
        pending: null, decision: null, ai: null,
      };
      this.log('START', 'New BTC 5m window; calibrated AI selector is evaluating both sides.');
    }
    if (w.marketId !== String(market.id || market.slug) || w.tokens[side] !== String(q.tokenId)) return;
    if (!this.updateDepth(w, side, q)) return;
    w.fees = this.feesFor(market);
    w.beatPrice = directionalReference?.start === market.start
      && finite(directionalReference.price) && directionalReference.price > 0
      ? directionalReference.price : referencePrice(market);
    w.priceHistory = priceHistory;
    if (!this.current || w.start >= this.current.windowStart)
      this.current = { id: w.marketId, title: w.title, windowStart: w.start, windowEnd: w.end };
    this.consider(w, market, now);
    this.changed();
  }

  assess(w, market, now) {
    if (this.modelStatus !== 'READY') return { status: this.modelStatus, features: null, choice: null };
    if (!finite(w.beatPrice) || w.beatPrice <= 0) {
      return { status: 'WAITING_FOR_REFERENCE', features: null, choice: null };
    }
    const history = w.priceHistory;
    const latest = Array.isArray(history) ? history.at(-1) : null;
    if (!latest || !finite(latest.at) || latest.at > now || now - latest.at > 3000) {
      return { status: 'WAITING_FOR_LIVE_PRICE', features: null, choice: null };
    }
    const features = extractFeatures({ now, end: market.end, beatPrice: w.beatPrice,
      binance: history, maxAgeMs: 61000 });
    if (!features) return { status: 'COLLECTING_FEATURES', features: null, choice: null };
    const probabilityUp = predictUp(this.model, features);
    if (probabilityUp == null) return { status: 'MODEL_INVALID', features, choice: null };
    const asks = Object.fromEntries(SIDES.map(side => [side,
      this.fresh(w.quotes[side], market, side, now) ? w.quotes[side] : null]));
    const fees = w.fees;
    const choice = fees ? chooseSide({ probabilityUp, asks, feeRate: fees.rate,
      feeExponent: fees.exponent, minEdge: STRATEGY.minEdge })
      : { action: 'WAIT', reason: 'Waiting for a valid taker fee schedule.' };
    return { status: 'READY', features, probabilityUp, probabilityDown: 1 - probabilityUp, choice };
  }

  consider(w, market, now) {
    const assessment = this.assess(w, market, now);
    const held = this.positions.find(position => position.windowStart === w.start && position.status === 'OPEN');
    w.ai = {
      status: assessment.status, at: now,
      probabilityUp: assessment.probabilityUp ?? null,
      probabilityDown: assessment.probabilityDown ?? null,
      features: assessment.features,
      action: assessment.choice?.action || 'WAIT',
      side: assessment.choice?.side || null,
      edge: assessment.choice?.edge ?? null,
      reason: assessment.choice?.reason
        || (assessment.status === 'WAITING_FOR_REFERENCE'
          ? 'Waiting for the official Polymarket opening reference; no substitute price is used.'
          : assessment.status === 'WAITING_FOR_LIVE_PRICE'
            ? 'Waiting for a fresh live BTC spot price.'
            : assessment.status === 'COLLECTING_FEATURES'
              ? 'Waiting for 10 minutes of aligned BTC history.'
              : 'Waiting for a complete, fresh model input set.'),
      marketStart: w.start,
    };
    if (held) { this.managePosition(held, w, assessment, now); return; }
    if (this.entryBlockedThroughWindowStart !== null && w.start <= this.entryBlockedThroughWindowStart) {
      w.pending = null;
      this.decide(w, 'WAIT', 'An entry in this window was archived by the requested reset. Next window only; no duplicate entry.');
      return;
    }
    if (now < w.start + STRATEGY.entryDelaySeconds * 1000) {
      w.pending = null;
      this.decide(w, 'WAIT', `Opening wait: entries begin ${STRATEGY.entryDelaySeconds} seconds after window start (${Math.ceil((w.start + STRATEGY.entryDelaySeconds * 1000 - now) / 1000)}s remaining).`);
      return;
    }
    if (assessment.status !== 'READY' || !w.fees) {
      w.pending = null; this.decide(w, 'WAIT', w.ai.reason); return;
    }
    if (now >= market.end - STRATEGY.entryCutoffSeconds * 1000) {
      w.pending = null; this.decide(w, 'WAIT', 'Final 20 seconds: no new entries.'); return;
    }
    if (w.entries >= STRATEGY.maxEntriesPerWindow) {
      w.pending = null;
      this.decide(w, 'WAIT', 'One-entry window limit reached.');
      return;
    }
    if (assessment.choice?.action !== 'BUY') {
      w.pending = null; this.decide(w, 'WAIT', assessment.choice?.reason || w.ai.reason); return;
    }
    const side = assessment.choice.side, book = w.quotes[side];
    const plan = entryPlan(book, assessment.choice.probability, this.riskBudget(), w.fees,
      w.depths[side], this.sizing.targetShares);
    if (!plan) { w.pending = null; this.decide(w, 'WAIT', `No 5–${this.sizing.targetShares} share plan fits exposure, cash, depth, and the 3¢ edge.`); return; }
    if (!w.pending || w.pending.side !== side) {
      w.pending = { side, at: now, bookAt: book.updatedAt, probability: assessment.choice.probability };
      this.decide(w, 'BUY_PENDING', `AI chose ${side} at ${(assessment.choice.probability * 100).toFixed(1)}%; checking a later book after 500ms.`);
      return;
    }
    if (now - w.pending.at < STRATEGY.latencyMs || book.updatedAt <= w.pending.bookAt
      || book.updatedAt < w.pending.at + STRATEGY.latencyMs) return;
    const confirmation = this.assess(w, market, now);
    if (confirmation.status !== 'READY' || confirmation.choice?.action !== 'BUY'
      || confirmation.choice.side !== side) {
      w.pending = null; this.decide(w, 'WAIT', 'Candidate edge or side changed during execution delay.'); return;
    }
    const finalPlan = entryPlan(w.quotes[side], confirmation.choice.probability,
      this.riskBudget(), w.fees, w.depths[side], this.sizing.targetShares);
    if (!finalPlan) { w.pending = null; this.decide(w, 'WAIT', 'Edge, fresh depth, or cash changed before execution.'); return; }
    this.buy(w, market, side, finalPlan, confirmation, now);
  }

  decide(w, action, reason, extra = {}) {
    w.decision = { at: this.now(), action, reason, ...extra };
  }

  buy(w, market, side, plan, assessment, now) {
    const position = {
      id: `directional-${w.start}-${++this.orderSequence}`, timeframe: '5m',
      marketId: w.marketId, marketSlug: w.slug, title: w.title, tokenId: w.tokens[side],
      side, windowStart: w.start, windowEnd: w.end,
      shares: plan.shares, initialShares: plan.shares, remainingShares: plan.shares,
      cost: plan.cost, totalCost: plan.cost, entryFees: plan.fees, exitFees: 0,
      proceeds: 0, exitProceeds: 0, fees: plan.fees, sales: [], fills: plan.fills,
      feeRate: w.fees.rate, feeExponent: w.fees.exponent, openedAt: now, entryAt: now,
      entryPrice: plan.entryPrice, entryProbability: assessment.choice.probability,
      entryAllInPrice: plan.allInPrice, entryEdge: plan.conservativeEdge,
      sizingTargetShares: this.sizing.targetShares, sizingReason: this.sizing.lastReason,
      lastProbability: assessment.choice.probability, status: 'OPEN',
      markBid: null, unrealizedPnl: null, exitIntent: null, exitDepth: {},
    };
    this.cash -= plan.cost + plan.fees;
    for (const fill of plan.fills) w.depths[side][fill.price].available -= fill.shares;
    w.entries += 1; w.pending = null; position.markBid = w.quotes[side].bestBid;
    this.positions.unshift(position);
    this.orders.unshift({ id: `buy-${position.id}`, type: 'TAKER_ENTRY', side,
      status: 'FILLED', requestedShares: this.sizing.targetShares, filledShares: plan.shares,
      remainingShares: 0, canceledShares: Math.max(0, this.sizing.targetShares - plan.shares),
      averagePrice: plan.entryPrice, fees: plan.fees, placedAt: now,
      marketId: w.marketId, windowStart: w.start, windowEnd: w.end, limitPrice: null });
    this.log('AI_BUY', `${side}: ${plan.shares.toFixed(2)} shares at $${plan.entryPrice.toFixed(4)}; AI probability ${(assessment.choice.probability * 100).toFixed(1)}%; net fees $${plan.fees.toFixed(4)}.`);
    this.decide(w, 'BOUGHT', `AI selected ${side}; bought ${plan.shares.toFixed(2)} shares at actual VWAP $${plan.entryPrice.toFixed(4)}.`, { side });
  }

  managePosition(position, w, assessment, now) {
    if (assessment.status === 'READY') {
      position.lastProbability = position.side === 'UP'
        ? assessment.probabilityUp : assessment.probabilityDown;
    }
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
    this.updateSizing();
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
        w.pending = null; this.decide(w, 'WAIT', 'Final 20 seconds: no new entries.');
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
      ai: w?.ai || null, decision: w?.decision || null,
    } : null;
    return {
      now: this.now(), status: this.lastError ? 'ERROR' : 'RUNNING',
      lastError: this.lastError, mode: 'PAPER',
      strategy: { ...STRATEGY, targetShares: this.sizing.targetShares,
        baseShares: STRATEGY.targetShares,
        entryCapitalPercent: STRATEGY.entryCapitalPercent * this.sizing.targetShares / STRATEGY.targetShares },
      sizing: { ...structuredClone(this.sizing),
        basis: ProfitCycle.CONFIG.basis, status: this.sizing.targetShares === 150 ? 'RECOVERY' : 'BASE',
        currentBalance: account.settledBalance,
        cyclePnl: account.settledBalance - this.sizing.anchorBalance,
        drawdownFromPeak: Math.max(0, this.sizing.peakBalance - account.settledBalance),
        recoveryFromBottom: this.sizing.bottomBalance === null ? null
          : account.settledBalance - this.sizing.bottomBalance,
        lossTriggerBalance: this.sizing.peakBalance - ProfitCycle.CONFIG.lossTrigger,
        profitTargetBalance: this.sizing.targetShares === ProfitCycle.CONFIG.recoveryShares
          ? this.sizing.peakBalance + ProfitCycle.CONFIG.profitTarget : null,
        perEntryBudgetPercent: STRATEGY.entryCapitalPercent * this.sizing.targetShares / STRATEGY.targetShares },
      historyReset: this.historyReset,
      modelStatus: this.modelStatus,
      account, market, orders: this.orders.slice(0, 200),
      positions: this.positions.slice(0, 500), events: this.events, equityCurve: this.equityCurve,
    };
  }

  export() {
    const windows = structuredClone(this.windows);
    for (const w of Object.values(windows)) delete w.priceHistory;
    return structuredClone({ version: 4, strategyId: STRATEGY.id, cash: this.cash,
      positions: this.positions, orders: this.orders, windows, events: this.events,
      current: this.current, equityCurve: this.equityCurve, lastEquityAt: this.lastEquityAt,
      orderSequence: this.orderSequence, historyResetRequestId: this.historyResetRequestId,
      sizing: this.sizing, historyReset: this.historyReset,
      entryBlockedThroughWindowStart: this.entryBlockedThroughWindowStart });
  }

  restore(saved) {
    if (saved?.version !== 4 || saved.strategyId !== STRATEGY.id || !finite(saved.cash)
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
        || position.initialShares > STRATEGY.maxTargetShares + EPS
        || !finite(position.remainingShares) || position.remainingShares < 0
        || position.remainingShares > position.initialShares + EPS
        || !finite(position.cost) || !finite(position.entryFees) || !finite(position.proceeds)
        || !finite(position.exitFees) || !finite(position.feeRate) || !finite(position.feeExponent)) {
        throw new Error('Invalid directional shadow position.');
      }
    }
    const restoredSizing = ProfitCycle.restore(saved.sizing, saved.positions, STRATEGY.initialCapital, this.now());
    for (const key of ['cash', 'positions', 'orders', 'windows', 'events', 'current', 'equityCurve', 'lastEquityAt', 'orderSequence', 'historyResetRequestId', 'historyReset', 'entryBlockedThroughWindowStart']) {
      if (saved[key] !== undefined) this[key] = structuredClone(saved[key]);
    }
    this.sizing = restoredSizing;
    if (saved.sizing.version === 1) this.log('SIZING_MIGRATION',
      `Preserved paper history and reconstructed peak/bottom sizing from ${restoredSizing.migration.closedTradesReplayed} closed trades.`);
    this.updateSizing();
    this.tick();
  }
}

ShadowLadderEngine.STRATEGY = STRATEGY;
ShadowLadderEngine.entryPlan = entryPlan;
module.exports = ShadowLadderEngine;
