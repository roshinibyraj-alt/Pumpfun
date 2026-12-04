'use strict';

const FractalBTCBot = require('./fractal-btc-bot');
const TakerBot = require('./freqai-taker-btc-bot');
const { isFresh } = require('./freqai-open-entry-utils');

const SIDES = ['UP', 'DOWN'];
const PRICES = Object.freeze([0.40, 0.35, 0.30, 0.25, 0.20, 0.15]);
const BASE_SHARES = 100;
const THRESHOLD_PCT = 58;
const EPS = 1e-8;
const active = order => ['RESTING', 'PARTIAL'].includes(order.status);
const round = value => Number(Number(value).toFixed(8));

const STRATEGY = Object.freeze({
  id: 'pumpfun-btc5m-independent-limit-box-ladder-v1',
  name: 'BTC 5m independent UP/DOWN limit-box ladder',
  version: 1,
  mode: 'PAPER ONLY',
  market: 'BTC Up/Down 5-minute market.',
  signal: 'No candle, fractal, model, or directional signal. UP and DOWN boxes operate independently.',
  entry: 'At the start of each open window, each ready box posts one resting limit buy: $0.40 for 100 shares initially.',
  ladder: 'After that box loses: $0.35, $0.30, $0.25, $0.20, then $0.15 with its current share size. A win resets that box to $0.40 and 100 shares. A loss at $0.15 wraps to $0.40 and doubles that box shares.',
  execution: 'Paper maker-limit simulation. Unfilled orders expire at window close. Partial fills remain held; fill price is the posted limit.',
  fillRule: 'A fill requires fresh, subsequent displayed ask depth strictly below the posted limit. Reused depth is not counted twice; queue priority is unknown.',
  fees: 'Maker entry fee modeled as $0; no rebate income assumed. TP/SL exit fees remain zero as in the existing paper model.',
  exits: 'Unchanged: fresh own-side best bid >= $0.99 models a $1/share take-profit; best bid <= $0.01 models a $0/share stop-loss. Otherwise hold for official resolution.',
  sizing: 'Independent per-side ladder. UP outcomes never change DOWN sizing, and DOWN outcomes never change UP sizing.',
  cadence: 'At most one resting order per side per five-minute window. No live orders.',
  takeProfitBid: 0.99,
  takeProfitPayoutPerShare: 1,
  stopLossBid: 0.01,
  stopLossPayoutPerShare: 0,
  limitPriceSteps: PRICES,
  baseShares: BASE_SHARES,
});

function freshBoxState() {
  return {
    levelIndex: 0,
    nextPrice: PRICES[0],
    shares: BASE_SHARES,
    wins: 0,
    losses: 0,
    wraps: 0,
    lastOutcome: null,
    lastOutcomeAt: null,
    lastEntryId: null,
    lastPrice: null,
  };
}

function advanceBoxState(box, won, entryId, now, entryLevelIndex, entryShares) {
  const level = Number.isInteger(entryLevelIndex) && entryLevelIndex >= 0 && entryLevelIndex < PRICES.length
    ? entryLevelIndex : box.levelIndex;
  const sharesAtEntry = Number(entryShares) > 0 ? Number(entryShares) : box.shares;
  if (won) {
    box.levelIndex = 0;
    box.shares = BASE_SHARES;
    box.wins = Number(box.wins || 0) + 1;
    box.lastOutcome = 'WIN';
  } else {
    box.losses = Number(box.losses || 0) + 1;
    if (level >= PRICES.length - 1) {
      box.levelIndex = 0;
      box.shares = sharesAtEntry * 2;
      box.wraps = Number(box.wraps || 0) + 1;
      box.lastOutcome = 'LOSS_WRAP_DOUBLE';
    } else {
      box.levelIndex = level + 1;
      box.shares = sharesAtEntry;
      box.lastOutcome = 'LOSS';
    }
  }
  box.nextPrice = PRICES[box.levelIndex];
  box.lastOutcomeAt = now;
  box.lastEntryId = entryId || null;
  box.lastPrice = PRICES[level] ?? null;
  return box;
}

function marketKey(market) {
  return String(market?.id || market?.slug || '');
}

class IndependentBoxLadderBTCBot extends FractalBTCBot {
  constructor(options = {}) {
    super(options);
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    this.boxLadders = { UP: freshBoxState(), DOWN: freshBoxState() };
    this.boxOrders = [];
    this.boxOrderSequence = 0;
    this.lastCapitalNoticeKey = null;
    this.restingEngine = {
      expire: now => this.expireBoxOrders(now),
      reserved: () => this.reservedBoxCash(),
      available: () => this.availablePaperCash(),
    };
    this.statusReason = 'Waiting for the current BTC 5-minute window; the UP and DOWN boxes will post independent resting limits.';
  }

  maybeSwitchEntryMode() { return false; }

  reservedBoxCash() {
    return this.boxOrders.filter(active)
      .reduce((sum, order) => sum + Number(order.remainingShares || 0) * Number(order.limitPrice || 0), 0);
  }

  availablePaperCash() {
    const realized = Number(this.shadowTotals?.[THRESHOLD_PCT]?.realizedPnl) || 0;
    const committed = (this.shadowEntries || []).filter(entry => ['OPEN', 'PENDING_RESOLUTION'].includes(entry.status))
      .reduce((sum, entry) => sum + (Number(entry.totalCost) || 0) + (Number(entry.fees) || 0), 0);
    return Math.max(0, round(this.initialCapital + realized - committed - this.reservedBoxCash()));
  }

  hasUnresolvedPriorEntry(side, windowStart) {
    return this.shadowEntries.some(entry => entry.side === side
      && entry.status === 'PENDING_RESOLUTION'
      && Number(entry.windowStart) < Number(windowStart));
  }

  orderFor(market, side) {
    const id = marketKey(market);
    const start = Number(market.start);
    return this.boxOrders.find(order => order.marketId === id
      && Number(order.windowStart) === start && order.side === side) || null;
  }

  setSideState(record, side, order, reason) {
    if (order && (!record?.market || marketKey(record.market) !== order.marketId
      || Number(record.market.start) !== Number(order.windowStart))) return;
    const state = record?.sideStates?.[side];
    if (!state) return;
    if (order) Object.assign(state, {
      orderId: order.id,
      orderStatus: order.status,
      limitPrice: order.limitPrice,
      requestedShares: order.requestedShares,
      filledShares: order.filledShares,
      reason: reason || order.reason,
    });
    else if (reason) state.reason = reason;
  }

  postMissingOrders(record, now) {
    const market = record.market;
    const start = Number(market.start);
    const candidates = [];
    for (const side of SIDES) {
      if (this.orderFor(market, side)) continue;
      if (this.hasUnresolvedPriorEntry(side, start)) {
        this.setSideState(record, side, null, 'Waiting for this side’s prior window to reach official resolution before selecting the next ladder rung.');
        continue;
      }
      const tokenId = String(market.tokens?.[side] || '');
      if (!tokenId) {
        this.setSideState(record, side, null, 'This side has no market token yet; its order was not posted.');
        continue;
      }
      const box = this.boxLadders[side];
      candidates.push({ side, tokenId, price: PRICES[box.levelIndex], shares: box.shares, levelIndex: box.levelIndex });
    }
    if (!candidates.length) return;
    const needed = candidates.reduce((sum, item) => sum + item.price * item.shares, 0);
    if (this.availablePaperCash() + EPS < needed) {
      const key = marketKey(market) + ':' + start + ':' + candidates.map(item => item.side).join(',');
      const reason = 'Not enough unreserved paper cash for all ready boxes; no order was partially resized.';
      for (const item of candidates) this.setSideState(record, item.side, null, reason);
      this.statusReason = reason;
      if (this.lastCapitalNoticeKey !== key) {
        this.lastCapitalNoticeKey = key;
        this.log(reason, { type: 'BOX_ORDERS_SKIPPED_CASH', asset: 'BTC', timeframe: '5m', now });
      }
      return;
    }
    for (const item of candidates) {
      const order = {
        id: 'box-' + item.side.toLowerCase() + '-' + (++this.boxOrderSequence),
        marketId: marketKey(market),
        marketSlug: market.slug || null,
        marketTitle: market.title || null,
        tokenId: item.tokenId,
        side: item.side,
        asset: 'BTC',
        timeframe: '5m',
        windowStart: start,
        windowEnd: Number(market.end),
        ladderLevelIndex: item.levelIndex,
        ladderPrice: item.price,
        limitPrice: item.price,
        requestedShares: item.shares,
        filledShares: 0,
        remainingShares: item.shares,
        placedAt: now,
        lastQuoteAt: null,
        status: 'RESTING',
        execution: 'MAKER_LIMIT',
        fees: 0,
        depthBudget: {},
        reason: 'Resting buy limit; waits for fresh ask depth strictly below the limit.',
      };
      this.boxOrders.unshift(order);
      this.setSideState(record, item.side, order, order.reason);
      this.log(item.side + ' box posted a resting ' + item.shares + '-share limit at $' + item.price.toFixed(2) + '.', {
        type: 'BOX_LIMIT_PLACED', asset: 'BTC', timeframe: '5m', side: item.side, now,
      });
    }
    this.lastDecision = {
      action: 'RESTING_LIMITS_PLACED',
      at: now,
      marketId: marketKey(market),
      orders: candidates.map(item => ({ side: item.side, limitPrice: item.price, shares: item.shares })),
    };
    this.statusReason = candidates.length === 2
      ? 'Both independent boxes have resting orders in the current window.'
      : 'A ready box has a resting order; the other box is awaiting its own prior resolution or token.';
    this.pruneOrders();
    this.scheduleLedgerSave();
  }

  observeRecordMarks(record, now = this.now()) {
    const market = record?.market;
    if (!market) return;
    for (const entry of this.shadowEntries) {
      if (entry.status !== 'OPEN' || entry.marketId !== String(market.id || market.slug)
        || Number(entry.windowStart) !== Number(market.start)) continue;
      const quote = record.quotes?.[entry.side];
      if (!quote || (quote.tokenId && String(quote.tokenId) !== entry.tokenId)
        || (quote.marketId && String(quote.marketId) !== entry.marketId)
        || !isFresh(quote, now) || quote.bestBid == null || quote.bestBid === '') continue;
      const bid = Number(quote.bestBid);
      if (!Number.isFinite(bid) || bid < 0 || bid > 1) continue;
      entry.markBid = bid;
      entry.markUpdatedAt = Number(quote.updatedAt);
      entry.markStatus = 'LIVE';
      entry.unrealizedPnl = round(bid * entry.shares - entry.totalCost - entry.fees);
      if (bid >= STRATEGY.takeProfitBid) this.closeFractalPosition(entry, 'PAPER_TP', entry.shares, now);
      else if (bid <= STRATEGY.stopLossBid) this.closeFractalPosition(entry, 'PAPER_SL', 0, now);
    }
  }

  processShadowEntries(record) {
    const now = this.now();
    const market = record?.market;
    this.expireBoxOrders(now);
    if (!market || record.marketStatus !== 'OPEN' || now < Number(market.start) || now >= Number(market.end)) return;
    this.postMissingOrders(record, now);
    for (const side of SIDES) {
      const order = this.orderFor(market, side);
      if (order && active(order)) this.processOrderFill(record, order, record.quotes?.[side], now);
    }
  }

  validQuote(record, order, quote, now) {
    const market = record?.market;
    return Boolean(market && isFresh(quote, now) && Array.isArray(quote.asks)
      && (!quote.tokenId || String(quote.tokenId) === order.tokenId)
      && (!quote.marketId || String(quote.marketId) === order.marketId)
      && (quote.windowStart == null || Number(quote.windowStart) === order.windowStart));
  }

  processOrderFill(record, order, quote, now) {
    if (!active(order) || !this.validQuote(record, order, quote, now)
      || Number(quote.updatedAt) <= Number(order.placedAt)
      || Number(quote.updatedAt) <= Number(order.lastQuoteAt || 0)) return;
    order.lastQuoteAt = Number(quote.updatedAt);
    order.depthBudget = order.depthBudget || {};
    const levels = new Map();
    for (const level of quote.asks) {
      const price = Number(level.price);
      const size = Number(level.size);
      if (!(price > 0 && price < 1) || !(size > 0) || !Number.isFinite(size)) continue;
      levels.set(String(price), { price, size });
    }
    for (const price of Object.keys(order.depthBudget)) {
      if (!levels.has(price)) order.depthBudget[price] = { visible: 0, remaining: 0 };
    }
    let quantity = 0;
    for (const [key, level] of [...levels].sort((a, b) => a[1].price - b[1].price)) {
      const old = order.depthBudget[key];
      const remaining = old ? Math.max(0, Math.min(level.size,
        old.remaining + Math.max(0, level.size - old.visible))) : level.size;
      const budget = order.depthBudget[key] = { visible: level.size, remaining };
      if (level.price >= order.limitPrice || order.remainingShares <= quantity) continue;
      const take = Math.min(budget.remaining, order.remainingShares - quantity);
      budget.remaining = round(budget.remaining - take);
      quantity = round(quantity + take);
    }
    if (quantity > EPS) this.fillOrder(order, quantity, quote, now);
  }

  fillOrder(order, quantity, quote, now) {
    let entry = this.shadowEntries.find(item => item.orderId === order.id);
    if (entry && entry.status !== 'OPEN') {
      this.cancelOrder(order, 'CANCELLED_POSITION_CLOSED', now);
      return;
    }
    if (!entry) {
      entry = {
        id: 'box-entry-' + (++this.shadowSequence),
        orderId: order.id,
        thresholdPct: THRESHOLD_PCT,
        marketId: order.marketId,
        marketSlug: order.marketSlug,
        marketTitle: order.marketTitle,
        tokenId: order.tokenId,
        asset: 'BTC',
        timeframe: '5m',
        side: order.side,
        boxSide: order.side,
        windowStart: order.windowStart,
        windowEnd: order.windowEnd,
        entryAt: now,
        orderPlacedAt: order.placedAt,
        entryPrice: order.limitPrice,
        limitPrice: order.limitPrice,
        ladderPriceAtEntry: order.ladderPrice,
        ladderLevelIndexAtEntry: order.ladderLevelIndex,
        requestedShares: order.requestedShares,
        requestedSharesAtEntry: order.requestedShares,
        shares: 0,
        originalShares: 0,
        totalCost: 0,
        fees: 0,
        fills: [],
        status: 'OPEN',
        realizedPnl: null,
        markBid: null,
        markStatus: 'WAITING_FOR_MARK',
        unrealizedPnl: null,
        exitPrice: null,
        exitPayout: null,
        exitReason: null,
        boxLadderApplied: false,
        fillRule: STRATEGY.fillRule,
      };
      this.shadowEntries.unshift(entry);
      this.shadowTotals[THRESHOLD_PCT].entries += 1;
    }
    const filled = round(Math.min(quantity, order.remainingShares));
    if (filled <= EPS) return;
    entry.shares = round(entry.shares + filled);
    entry.originalShares = entry.shares;
    entry.totalCost = round(entry.totalCost + filled * order.limitPrice);
    entry.fills.push({ price: order.limitPrice, shares: filled, fee: 0, liquidity: 'MAKER', at: now });
    entry.markBid = quote.bestBid == null || quote.bestBid === '' ? null : Number(quote.bestBid);
    if (!Number.isFinite(entry.markBid)) entry.markBid = null;
    entry.markUpdatedAt = Number(quote.updatedAt);
    entry.markStatus = entry.markBid == null ? 'WAITING_FOR_MARK' : 'LIVE';
    entry.unrealizedPnl = entry.markBid == null ? null : round(entry.markBid * entry.shares - entry.totalCost);
    order.filledShares = round(order.filledShares + filled);
    order.remainingShares = round(Math.max(0, order.requestedShares - order.filledShares));
    order.status = order.remainingShares <= EPS ? 'FILLED' : 'PARTIAL';
    order.lastFillAt = now;
    this.setSideState(this.records.get('BTC:5m'), order.side, order,
      'Filled ' + order.filledShares + ' / ' + order.requestedShares + ' at the posted $' + order.limitPrice.toFixed(2) + ' limit.');
    this.log(order.side + ' box maker fill: ' + filled + ' shares at the posted $' + order.limitPrice.toFixed(2) + ' limit (' + order.filledShares + '/' + order.requestedShares + ').', {
      type: 'BOX_LIMIT_FILL', asset: 'BTC', timeframe: '5m', side: order.side, now,
    });
    this.statusReason = order.status === 'FILLED'
      ? order.side + ' box is fully filled; the shares remain open until TP, SL, or official resolution.'
      : order.side + ' box is partially filled; the remaining limit quantity is still resting.';
    this.scheduleLedgerSave();
  }

  cancelOrder(order, status, now) {
    if (!order || !active(order)) return false;
    order.status = status;
    order.cancelledAt = now;
    order.cancelledShares = Number(order.remainingShares) || 0;
    order.remainingShares = 0;
    const record = this.records.get('BTC:5m');
    this.setSideState(record, order.side, order, 'Unfilled remainder ' + status.toLowerCase().replaceAll('_', ' ') + '; filled shares remain held.');
    this.log(order.side + ' box limit remainder ' + status.toLowerCase().replaceAll('_', ' ') + '; filled shares remain held.', {
      type: 'BOX_LIMIT_' + status, asset: 'BTC', timeframe: '5m', side: order.side, now,
    });
    this.scheduleLedgerSave();
    return true;
  }

  expireBoxOrders(now) {
    for (const order of this.boxOrders) {
      if (active(order) && now >= Number(order.windowEnd)) this.cancelOrder(order, 'EXPIRED', now);
    }
  }

  cancelOrderForEntry(entry, reason, now) {
    const order = this.boxOrders.find(item => item.id === entry?.orderId);
    if (order && active(order)) this.cancelOrder(order, reason, now);
  }

  closeFractalPosition(entry, source, payout, now) {
    const closed = FractalBTCBot.prototype.closeFractalPosition.call(this, entry, source, payout, now);
    if (!closed) return false;
    const reason = source === 'PAPER_TP' ? 'CANCELLED_TP' : source === 'PAPER_SL' ? 'CANCELLED_SL' : 'CANCELLED_POSITION_CLOSED';
    this.cancelOrderForEntry(entry, reason, now);
    this.applyBoxOutcome(entry, entry.status === 'RESOLVED_WIN', now);
    return true;
  }

  applyBoxOutcome(entry, won, now) {
    if (!entry || entry.boxLadderApplied) return false;
    const side = entry.boxSide || entry.side;
    if (!SIDES.includes(side)) return false;
    const box = this.boxLadders[side];
    const savedLevel = Number(entry.ladderLevelIndexAtEntry);
    const level = Number.isInteger(savedLevel) && savedLevel >= 0 && savedLevel < PRICES.length
      ? savedLevel : box.levelIndex;
    const shares = Number(entry.requestedSharesAtEntry) > 0
      ? Number(entry.requestedSharesAtEntry) : box.shares;
    advanceBoxState(box, won, entry.id, now, level, shares);
    entry.boxLadderApplied = true;
    entry.boxOutcome = won ? 'WIN' : 'LOSS';
    entry.boxOutcomeAt = now;
    this.log(side + ' box ' + (won ? 'won' : 'lost') + ' at $' + PRICES[level].toFixed(2)
      + '; next order is $' + box.nextPrice.toFixed(2) + ' for ' + box.shares + ' shares.', {
      type: won ? 'BOX_LADDER_RESET' : 'BOX_LADDER_ADVANCE', asset: 'BTC', timeframe: '5m', side, now,
    });
    this.scheduleLedgerSave();
    return true;
  }

  settleMarket(marketId, winner, now) {
    const candidates = this.shadowEntries.filter(entry => entry.marketId === marketId
      && entry.status === 'PENDING_RESOLUTION' && !entry.boxLadderApplied);
    FractalBTCBot.prototype.settleMarket.call(this, marketId, winner, now);
    for (const entry of candidates) {
      if (entry.status === 'RESOLVED_WIN' || entry.status === 'RESOLVED_LOSS') {
        this.applyBoxOutcome(entry, entry.status === 'RESOLVED_WIN', now);
      }
    }
    this.scheduleLedgerSave();
  }

  pruneOrders() {
    while (this.boxOrders.length > 10_000) {
      const index = this.boxOrders.findLastIndex(order => !active(order));
      if (index < 0) break;
      this.boxOrders.splice(index, 1);
    }
  }

  restoreLedger(ledger) {
    const snapshot = ledger?.snapshot || {};
    if (ledger?.strategyId && ledger.strategyId !== STRATEGY.id) throw new Error('Saved ledger strategy ID does not match the independent box ladder.');
    if (snapshot.strategy?.id !== STRATEGY.id || snapshot.boxLadders?.version !== 1) {
      throw new Error('Saved paper ledger is missing the independent box ladder state.');
    }
    const restoredLadders = {};
    for (const side of SIDES) {
      const saved = snapshot.boxLadders.sides?.[side];
      const levelIndex = Number(saved?.levelIndex);
      const shares = Number(saved?.shares);
      if (!Number.isInteger(levelIndex) || levelIndex < 0 || levelIndex >= PRICES.length
        || !Number.isFinite(shares) || shares < BASE_SHARES) throw new Error('Saved ' + side + ' box ladder state is invalid.');
      restoredLadders[side] = {
        ...freshBoxState(),
        ...saved,
        levelIndex,
        nextPrice: PRICES[levelIndex],
        shares,
        wins: Math.max(0, Number(saved.wins) || 0),
        losses: Math.max(0, Number(saved.losses) || 0),
        wraps: Math.max(0, Number(saved.wraps) || 0),
      };
    }
    this.boxLadders = restoredLadders;
    this.boxOrders = structuredClone(snapshot.boxOrders || []);
    this.boxOrderSequence = Math.max(0, Number(snapshot.boxOrderSequence) || this.boxOrders.length);
    this.fractalHistoryReset = snapshot.ledgerReset || snapshot.fractalHistoryReset || this.fractalHistoryReset || null;
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    TakerBot.prototype.restoreLedger.call(this, ledger);
    this.shadowRestingOrders = [];
    this.shadowSizing = { version: 2, currentShares: BASE_SHARES, startedAt: this.now(), lastOutcome: null };
    this.scheduleLedgerSave();
  }

  exportLedger() {
    const ledger = TakerBot.prototype.exportLedger.call(this);
    ledger.snapshot.boxLadders = { version: 1, sides: structuredClone(this.boxLadders) };
    ledger.snapshot.boxOrders = structuredClone(this.boxOrders);
    ledger.snapshot.boxOrderSequence = this.boxOrderSequence;
    ledger.snapshot.ledgerReset = structuredClone(this.fractalHistoryReset || null);
    ledger.snapshot.shadowSizing = { version: 2, currentShares: BASE_SHARES, startedAt: this.shadowSizing?.startedAt || this.now(), lastOutcome: null };
    ledger.snapshot.shadowRestingOrders = [];
    ledger.snapshot.shadowOrderSequence = 0;
    return ledger;
  }

  snapshot() {
    const state = TakerBot.prototype.snapshot.call(this);
    const now = Number(state.now) || this.now();
    const market = (state.markets || []).find(item => item.asset === 'BTC'
      && item.timeframe === '5m' && item.marketStatus === 'OPEN');
    const currentId = market ? String(market.id || market.slug) : null;
    const currentStart = Number(market?.start);
    const openEntries = this.shadowEntries.filter(entry => ['OPEN', 'PENDING_RESOLUTION'].includes(entry.status));
    const orders = this.boxOrders.slice(0, 300).map(order => {
      const copy = { ...order };
      delete copy.depthBudget;
      return copy;
    });
    const boxes = {};
    for (const side of SIDES) {
      const box = this.boxLadders[side];
      const order = market ? this.orderFor(market, side) : null;
      const position = openEntries.find(entry => entry.side === side
        && (!currentId || entry.marketId === currentId));
      const awaitingResolution = this.hasUnresolvedPriorEntry(side, Number.isFinite(currentStart) ? currentStart : Infinity);
      boxes[side] = {
        ...box,
        side,
        level: box.levelIndex + 1,
        levels: PRICES.length,
        nextPrice: PRICES[box.levelIndex],
        shares: box.shares,
        currentOrder: order ? { ...order, depthBudget: undefined } : null,
        currentPosition: position ? { ...position, fills: (position.fills || []).map(fill => ({ ...fill })) } : null,
        waitingForPriorResolution: awaitingResolution,
      };
    }
    const reserved = this.reservedBoxCash();
    state.strategy = { ...STRATEGY };
    state.statusReason = this.statusReason;
    state.freqai = { status: 'NOT_USED_FOR_ENTRIES', usedForEntry: false, model: null, prediction: null, lastError: null };
    delete state.fractal;
    delete state.chart;
    delete state.fractalOrders;
    delete state.fractalWindows;
    state.boxLadders = { version: 1, sides: boxes };
    state.boxOrders = orders;
    state.shadowRestingOrders = orders;
    state.restingOrderSummary = { active: this.boxOrders.filter(active).length, reservedCash: reserved, availableCash: this.availablePaperCash() };
    state.entryOrders = orders;
    state.shadowTakerOrders = this.shadowEntries.slice(0, 300).map(entry => ({ ...entry }));
    state.shadowEntries = this.shadowEntries.slice(0, 300).map(entry => ({ ...entry, fills: (entry.fills || []).map(fill => ({ ...fill })) }));
    state.shadowSizing = { version: 3, independentBoxes: true, sides: {
      UP: { shares: this.boxLadders.UP.shares, limitPrice: PRICES[this.boxLadders.UP.levelIndex] },
      DOWN: { shares: this.boxLadders.DOWN.shares, limitPrice: PRICES[this.boxLadders.DOWN.levelIndex] },
    } };
    state.sizingByAsset = { BTC: { independentBoxes: true, UP: state.shadowSizing.sides.UP, DOWN: state.shadowSizing.sides.DOWN } };
    state.shadowTiers = (state.shadowTiers || []).map(tier => ({ ...tier, label: 'Independent UP/DOWN boxes' }));
    state.ledgerReset = this.fractalHistoryReset || null;
    state.shadowAccount = {
      ...(state.shadowAccount || {}),
      initialCapital: this.initialCapital,
      cash: this.availablePaperCash(),
      availableCash: this.availablePaperCash(),
      reservedCash: reserved,
      totalFees: Number(this.shadowTotals[THRESHOLD_PCT].fees) || 0,
      realizedPnl: Number(this.shadowTotals[THRESHOLD_PCT].realizedPnl) || 0,
      settledBalance: this.initialCapital + (Number(this.shadowTotals[THRESHOLD_PCT].realizedPnl) || 0),
      openPositions: openEntries.filter(entry => entry.status === 'OPEN').length,
      pendingResolution: openEntries.filter(entry => entry.status === 'PENDING_RESOLUTION').length,
    };
    state.takerOrderSummary = { entries: Number(this.shadowTotals[THRESHOLD_PCT].entries) || 0, reservedCash: reserved, availableCash: this.availablePaperCash() };
    state.currentDecision = this.lastDecision;
    return state;
  }
}

IndependentBoxLadderBTCBot.STRATEGY = STRATEGY;
IndependentBoxLadderBTCBot.PRICES = PRICES;
IndependentBoxLadderBTCBot.BASE_SHARES = BASE_SHARES;
IndependentBoxLadderBTCBot.advanceBoxState = advanceBoxState;
IndependentBoxLadderBTCBot.freshBoxState = freshBoxState;
module.exports = IndependentBoxLadderBTCBot;
