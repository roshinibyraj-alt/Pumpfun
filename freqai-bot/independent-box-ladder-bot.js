'use strict';

const FractalBTCBot = require('./fractal-btc-bot');
const TakerBot = require('./freqai-taker-btc-bot');
const { isFresh } = require('./freqai-open-entry-utils');

const SIDES = ['UP', 'DOWN'];
const LEGACY_STRATEGY_ID = 'pumpfun-btc5m-independent-limit-box-ladder-v1';
const ENTRY_PRICE = 0.01;
const EXIT_PRICE = 0.02;
const SHARES = 10;
const ENTRY_CUTOFF_MS = 45_000;
const THRESHOLD_PCT = 58;
const EPS = 1e-8;
const active = order => ['RESTING', 'PARTIAL'].includes(order.status);
const round = value => Number(Number(value).toFixed(8));
const queueAt = (levels, price) => round((Array.isArray(levels) ? levels : [])
  .filter(level => Math.abs(Number(level.price) - price) < EPS)
  .reduce((sum, level) => sum + Math.max(0, Number(level.size) || 0), 0));

const STRATEGY = Object.freeze({
  id: 'pumpfun-btc5m-independent-maker-001-buy-002-sell-flat10-cutoff45-v1',
  name: 'BTC 5m independent $0.01 / $0.02 maker strategy',
  version: 2,
  mode: 'PAPER ONLY',
  market: 'BTC Up/Down 5-minute market.',
  signal: 'No signal or direction filter. UP and DOWN each place their own order every eligible window.',
  entry: 'After a 5-minute window opens, place one resting $0.01 buy for 10 shares on each side. Cancel any unfilled entry remainder when 45 seconds remain.',
  execution: 'Paper-only maker limits. Partial entry fills are retained and each filled portion immediately creates its own resting $0.02 sell for the same quantity.',
  fillRule: 'Only subsequent public last-trade prints at the exact limit price can consume recorded queue-ahead and fill an order. Book touches, depth changes and cancellations alone never count as fills. Aggregated public prints cannot reveal individual queue priority, so the model is conservative, not guaranteed exact.',
  fees: 'No maker fees or rebates are modeled. These orders are simulated only; no live orders are sent.',
  exits: 'New fills have no legacy $0.99 take-profit or $0.01 stop-loss. A $0.02 sell print closes shares actually filled; cancel any unfilled sell remainder at window close and settle remaining shares at official resolution.',
  sizing: 'Fixed 10-share order on each side, every eligible window; no progression or cross-side transfer.',
  cadence: 'One independent $0.01 / 10-share entry per side per 5-minute window. Entry orders cancel at T−45 seconds. No live orders.',
  entryLimitPrice: ENTRY_PRICE,
  entryShares: SHARES,
  exitLimitPrice: EXIT_PRICE,
  entryCutoffSeconds: ENTRY_CUTOFF_MS / 1000,
});

function fixedBoxState(side) {
  return { side, nextPrice: ENTRY_PRICE, shares: SHARES, currentOrder: null, currentPosition: null };
}

function marketKey(market) {
  return String(market?.id || market?.slug || '');
}

class IndependentBoxLadderBTCBot extends FractalBTCBot {
  constructor(options = {}) {
    super(options);
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    this.boxLadders = { UP: fixedBoxState('UP'), DOWN: fixedBoxState('DOWN') };
    this.boxOrders = [];
    this.makerExitOrders = [];
    this.legacyBoxOrders = [];
    this.legacyBoxLadders = null;
    this.strategyMigration = null;
    this.boxOrderSequence = 0;
    this.exitOrderSequence = 0;
    this.tradePrintKeys = new Set();
    this.restingEngine = {
      expire: now => this.expireBoxOrders(now),
      reserved: () => this.reservedBoxCash(),
      available: () => this.availablePaperCash(),
    };
    this.statusReason = 'Waiting for the current BTC 5-minute window; independent $0.01 / 10-share UP and DOWN limits will rest.';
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
    let candidates = [];
    for (const side of SIDES) {
      if (this.orderFor(market, side)) continue;
      const tokenId = String(market.tokens?.[side] || '');
      if (!tokenId) {
        this.setSideState(record, side, null, 'This side has no market token yet; its order was not posted.');
        continue;
      }
      candidates.push({ side, tokenId });
    }
    if (now >= Number(market.end) - ENTRY_CUTOFF_MS) {
      for (const item of candidates) this.setSideState(record, item.side, null, 'Entry window closed at T−45 seconds; no new buy order is posted.');
      return;
    }
    for (const item of candidates) {
      if (this.availablePaperCash() + EPS < ENTRY_PRICE * SHARES) {
        this.setSideState(record, item.side, null, 'Not enough unreserved paper cash for this fixed 10-share order.');
        continue;
      }
      const quote = record.quotes?.[item.side];
      const queueAhead = isFresh(quote, now) && String(quote.tokenId || item.tokenId) === item.tokenId
        ? queueAt(quote.bids, ENTRY_PRICE) : null;
      const order = {
        id: 'maker-buy-' + item.side.toLowerCase() + '-' + (++this.boxOrderSequence),
        marketId: marketKey(market),
        marketSlug: market.slug || null,
        marketTitle: market.title || null,
        tokenId: item.tokenId,
        side: item.side,
        asset: 'BTC',
        timeframe: '5m',
        windowStart: start,
        windowEnd: Number(market.end),
        limitPrice: ENTRY_PRICE,
        requestedShares: SHARES,
        filledShares: 0,
        remainingShares: SHARES,
        placedAt: now,
        status: 'RESTING',
        execution: 'MAKER_LIMIT',
        fees: 0,
        queueAhead,
        queueCapturedAt: queueAhead == null ? null : Number(quote.updatedAt),
        cutoffAt: Number(market.end) - ENTRY_CUTOFF_MS,
        reason: 'Resting $0.01 buy; fills only from subsequent SELL-aggressor trade prints at $0.01 after displayed queue-ahead is consumed.',
      };
      this.boxOrders.unshift(order);
      this.setSideState(record, item.side, order, order.reason);
      this.log(item.side + ' posted a resting $0.01 buy for 10 shares.', {
        type: 'MAKER_ENTRY_PLACED', asset: 'BTC', timeframe: '5m', side: item.side, now,
      });
    }
    this.lastDecision = {
      action: 'RESTING_LIMITS_PLACED',
      at: now,
      marketId: marketKey(market),
      orders: candidates.map(item => ({ side: item.side, limitPrice: ENTRY_PRICE, shares: SHARES })),
    };
    this.statusReason = 'UP and DOWN each have independent fixed $0.01 / 10-share entry limits; entry remainder cancels with 45 seconds left.';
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
    }
  }

  processShadowEntries(record) {
    const now = this.now();
    const market = record?.market;
    this.expireBoxOrders(now);
    if (!market || record.marketStatus !== 'OPEN' || now < Number(market.start) || now >= Number(market.end)) return;
    this.postMissingOrders(record, now);
  }

  processMarketTrade(record, side, trade) {
    if (!record?.market || !SIDES.includes(side) || !trade) return;
    const market = record.market;
    const key = String(trade.id || [trade.tokenId, trade.at, trade.price, trade.size, trade.side].join('|'));
    if (this.tradePrintKeys.has(key)) return;
    this.tradePrintKeys.add(key);
    if (this.tradePrintKeys.size > 20_000) this.tradePrintKeys.delete(this.tradePrintKeys.values().next().value);
    this.expireBoxOrders(this.now());
    if (record.marketStatus !== 'OPEN' || String(market.tokens?.[side] || '') !== String(trade.tokenId)
      || Number(trade.at) < Number(market.start) || Number(trade.at) >= Number(market.end)) return;

    const marketId = marketKey(market);
    const entry = this.orderFor(market, side);
    if (entry && active(entry) && trade.side === 'SELL' && Math.abs(Number(trade.price) - ENTRY_PRICE) < EPS
      && Number(trade.at) > Number(entry.placedAt)) {
      const quote = record.quotes?.[side];
      const captured = this.consumePrintAgainstOrders([entry], Number(trade.size), quote, Number(trade.at), 'bids', ENTRY_PRICE);
      if (captured > 0) this.fillOrder(entry, captured, quote, Number(trade.at), record);
    }

    if (trade.side === 'BUY' && Math.abs(Number(trade.price) - EXIT_PRICE) < EPS) {
      const sells = this.makerExitOrders.filter(order => active(order)
        && order.marketId === marketId && order.side === side && order.tokenId === String(trade.tokenId)
        && Number(trade.at) > Number(order.placedAt))
        .sort((a, b) => Number(a.placedAt) - Number(b.placedAt));
      const quote = record.quotes?.[side];
      let volume = Number(trade.size);
      for (let i = 0; i < sells.length && volume > EPS; i++) {
        const order = sells[i];
        const filled = this.consumePrintAgainstOrders([order], volume, quote, Number(trade.at), 'asks', EXIT_PRICE);
        const consumed = Number(order.lastTradeConsumed) || 0;
        delete order.lastTradeConsumed;
        volume = round(Math.max(0, volume - consumed));
        if (filled > EPS) this.fillExitOrder(order, filled, Number(trade.at));
        for (let j = i + 1; j < sells.length; j++) {
          sells[j].queueAhead = Math.max(0, round((Number(sells[j].queueAhead) || 0) - consumed));
        }
      }
    }
    this.scheduleLedgerSave();
  }

  onMarketTrade(record, side, trade) {
    this.processMarketTrade(record, side, trade);
  }

  consumePrintAgainstOrders(orders, volume, quote, at, bookSide, price) {
    const order = orders[0];
    if (!order || !active(order) || !(volume > EPS)) return 0;
    if (order.queueAhead == null) {
      if (!isFresh(quote, this.now()) || Number(quote.updatedAt) > at
        || Number(quote.updatedAt) < Number(order.placedAt)) return 0;
      order.queueAhead = queueAt(quote[bookSide], price);
      order.queueCapturedAt = Number(quote.updatedAt);
    }
    const ahead = Math.max(0, Number(order.queueAhead) || 0);
    const consumedAhead = Math.min(volume, ahead);
    order.queueAhead = round(ahead - consumedAhead);
    const availableAfterQueue = Math.max(0, volume - consumedAhead);
    const filled = round(Math.min(availableAfterQueue, Number(order.remainingShares) || 0));
    const consumed = round(consumedAhead + filled);
    order.lastTradeConsumed = consumed;
    return filled;
  }

  fillOrder(order, quantity, quote, now, record) {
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
        requestedShares: order.requestedShares,
        requestedSharesAtEntry: order.requestedShares,
        shares: 0,
        originalShares: 0,
        totalCost: 0,
        originalCost: 0,
        soldShares: 0,
        exitProceeds: 0,
        exitFills: [],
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
        strategyVersion: STRATEGY.version,
        fillRule: STRATEGY.fillRule,
      };
      this.shadowEntries.unshift(entry);
      this.shadowTotals[THRESHOLD_PCT].entries += 1;
    }
    const filled = round(Math.min(quantity, order.remainingShares));
    if (filled <= EPS) return;
    entry.shares = round(entry.shares + filled);
    entry.originalShares = round((Number(entry.originalShares) || 0) + filled);
    entry.totalCost = round(entry.totalCost + filled * order.limitPrice);
    entry.originalCost = round((Number(entry.originalCost) || 0) + filled * order.limitPrice);
    entry.fills.push({ price: order.limitPrice, shares: filled, fee: 0, liquidity: 'MAKER', at: now });
    entry.markBid = quote?.bestBid == null || quote.bestBid === '' ? null : Number(quote.bestBid);
    if (!Number.isFinite(entry.markBid)) entry.markBid = null;
    entry.markUpdatedAt = Number(quote?.updatedAt);
    entry.markStatus = entry.markBid == null ? 'WAITING_FOR_MARK' : 'LIVE';
    entry.unrealizedPnl = entry.markBid == null ? null : round(entry.markBid * entry.shares - entry.totalCost);
    order.filledShares = round(order.filledShares + filled);
    order.remainingShares = round(Math.max(0, order.requestedShares - order.filledShares));
    order.status = order.remainingShares <= EPS ? 'FILLED' : 'PARTIAL';
    order.lastFillAt = now;
    this.postExitOrder(order, entry, filled, now, record);
    this.setSideState(this.records.get('BTC:5m'), order.side, order,
      'Trade print filled ' + order.filledShares + ' / ' + order.requestedShares + ' shares at $0.01; a $0.02 sell was posted for this fill.');
    this.log(order.side + ' maker buy filled ' + filled + ' shares at $0.01; a same-quantity $0.02 maker sell is resting.', {
      type: 'MAKER_ENTRY_FILL', asset: 'BTC', timeframe: '5m', side: order.side, now,
    });
    this.statusReason = order.status === 'FILLED'
      ? order.side + ' entry is fully filled; each filled portion has a $0.02 sell order.'
      : order.side + ' entry partially filled; remaining $0.01 buy stays until T−45 seconds.';
    this.scheduleLedgerSave();
  }

  postExitOrder(entryOrder, entry, quantity, now, record) {
    const quote = record?.quotes?.[entryOrder.side];
    const validQuote = isFresh(quote, this.now())
      && String(quote.tokenId || entryOrder.tokenId) === entryOrder.tokenId;
    const ownAhead = this.makerExitOrders.filter(order => active(order)
      && order.marketId === entryOrder.marketId && order.tokenId === entryOrder.tokenId
      && Math.abs(Number(order.limitPrice) - EXIT_PRICE) < EPS)
      .reduce((sum, order) => sum + (Number(order.remainingShares) || 0), 0);
    const queueAhead = validQuote ? round(queueAt(quote.asks, EXIT_PRICE) + ownAhead) : null;
    const sell = {
      id: 'maker-sell-' + entryOrder.side.toLowerCase() + '-' + (++this.exitOrderSequence),
      entryId: entry.id,
      entryOrderId: entryOrder.id,
      marketId: entryOrder.marketId,
      marketSlug: entryOrder.marketSlug,
      tokenId: entryOrder.tokenId,
      side: entryOrder.side,
      asset: 'BTC',
      timeframe: '5m',
      windowStart: entryOrder.windowStart,
      windowEnd: entryOrder.windowEnd,
      limitPrice: EXIT_PRICE,
      requestedShares: quantity,
      filledShares: 0,
      remainingShares: quantity,
      placedAt: now,
      queueAhead,
      queueCapturedAt: queueAhead == null ? null : Number(quote.updatedAt),
      status: 'RESTING',
      execution: 'MAKER_LIMIT',
      fees: 0,
      reason: 'Resting $0.02 sell; fills only from subsequent BUY-aggressor prints after displayed queue-ahead is consumed.',
    };
    this.makerExitOrders.unshift(sell);
    this.log(entry.side + ' posted a $0.02 sell for ' + quantity + ' shares from this partial fill.', {
      type: 'MAKER_EXIT_PLACED', asset: 'BTC', timeframe: '5m', side: entry.side, now,
    });
  }

  fillExitOrder(order, quantity, now) {
    const entry = this.shadowEntries.find(item => item.id === order.entryId);
    if (!entry || !['OPEN', 'PENDING_RESOLUTION'].includes(entry.status)) {
      this.cancelExitOrder(order, 'CANCELLED_POSITION_CLOSED', now);
      return;
    }
    const filled = round(Math.min(quantity, order.remainingShares, entry.shares));
    if (filled <= EPS) return;
    const costBasis = entry.shares > EPS ? round(entry.totalCost * filled / entry.shares) : 0;
    const entryFeeBasis = entry.shares > EPS ? round(entry.fees * filled / entry.shares) : 0;
    const proceeds = round(filled * EXIT_PRICE);
    const realized = round(proceeds - costBasis - entryFeeBasis);
    entry.shares = round(Math.max(0, entry.shares - filled));
    entry.totalCost = round(Math.max(0, entry.totalCost - costBasis));
    entry.fees = round(Math.max(0, entry.fees - entryFeeBasis));
    entry.soldShares = round((Number(entry.soldShares) || 0) + filled);
    entry.exitProceeds = round((Number(entry.exitProceeds) || 0) + proceeds);
    entry.realizedPnl = round((Number(entry.realizedPnl) || 0) + realized);
    entry.exitFills.push({ price: EXIT_PRICE, shares: filled, proceeds, costBasis, realizedPnl: realized, fee: 0, liquidity: 'MAKER', at: now });
    order.filledShares = round(order.filledShares + filled);
    order.remainingShares = round(Math.max(0, order.requestedShares - order.filledShares));
    order.status = order.remainingShares <= EPS ? 'FILLED' : 'PARTIAL';
    order.lastFillAt = now;
    this.shadowTotals[THRESHOLD_PCT].realizedPnl = round(this.shadowTotals[THRESHOLD_PCT].realizedPnl + realized);
    if (entry.shares <= EPS) {
      entry.shares = 0;
      entry.totalCost = 0;
      entry.fees = 0;
    }
    this.maybeCloseEntry(entry, now);
    this.log(entry.side + ' maker sell filled ' + filled + ' shares at $0.02; realized net +$' + realized.toFixed(4) + '.', {
      type: 'MAKER_EXIT_FILL', asset: 'BTC', timeframe: '5m', side: entry.side, now,
    });
    this.scheduleLedgerSave();
  }

  maybeCloseEntry(entry, now) {
    if (!entry || !['OPEN', 'PENDING_RESOLUTION'].includes(entry.status)
      || Number(entry.shares) > EPS) return false;
    const buyOrder = this.boxOrders.find(order => order.id === entry.orderId);
    if (active(buyOrder) || this.makerExitOrders.some(order => order.entryId === entry.id && active(order))) return false;
    entry.status = Number(entry.realizedPnl) >= 0 ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
    entry.resolvedAt = now;
    entry.exitAt = now;
    entry.exitPrice = Number(entry.originalShares) > 0
      ? round((Number(entry.exitProceeds) || 0) / Number(entry.originalShares)) : EXIT_PRICE;
    entry.exitPayout = entry.exitPrice;
    entry.exitReason = 'LIMIT_SELL_FILLED';
    entry.settlementSource = 'MAKER_LIMIT_SELL';
    entry.markStatus = 'CLOSED';
    entry.unrealizedPnl = null;
    const totals = this.shadowTotals[THRESHOLD_PCT];
    totals.resolved += 1;
    totals[entry.realizedPnl >= 0 ? 'wins' : 'losses'] += 1;
    return true;
  }

  cancelOrder(order, status, now) {
    if (!order || !active(order)) return false;
    order.status = status;
    order.cancelledAt = now;
    order.cancelledShares = Number(order.remainingShares) || 0;
    order.remainingShares = 0;
    const record = this.records.get('BTC:5m');
    this.setSideState(record, order.side, order, 'Unfilled buy remainder ' + status.toLowerCase().replaceAll('_', ' ') + '; filled shares and their sell orders remain.');
    this.log(order.side + ' buy remainder ' + status.toLowerCase().replaceAll('_', ' ') + '; previously filled shares remain open.', {
      type: 'MAKER_ENTRY_' + status, asset: 'BTC', timeframe: '5m', side: order.side, now,
    });
    const entry = this.shadowEntries.find(item => item.orderId === order.id);
    if (entry) this.maybeCloseEntry(entry, now);
    this.scheduleLedgerSave();
    return true;
  }

  cancelExitOrder(order, status, now) {
    if (!order || !active(order)) return false;
    order.status = status;
    order.cancelledAt = now;
    order.cancelledShares = Number(order.remainingShares) || 0;
    order.remainingShares = 0;
    this.log(order.side + ' $0.02 sell remainder cancelled at window close; unsold shares remain for official resolution.', {
      type: 'MAKER_EXIT_' + status, asset: 'BTC', timeframe: '5m', side: order.side, now,
    });
    const entry = this.shadowEntries.find(item => item.id === order.entryId);
    if (entry) this.maybeCloseEntry(entry, now);
    this.scheduleLedgerSave();
    return true;
  }

  expireBoxOrders(now) {
    for (const order of this.boxOrders) {
      if (!active(order)) continue;
      if (now >= Number(order.windowEnd)) this.cancelOrder(order, 'CANCELLED_WINDOW_CLOSE', now);
      else if (now >= Number(order.windowEnd) - ENTRY_CUTOFF_MS) this.cancelOrder(order, 'CANCELLED_T45_CUTOFF', now);
    }
    for (const order of this.makerExitOrders) {
      if (active(order) && now >= Number(order.windowEnd)) this.cancelExitOrder(order, 'CANCELLED_WINDOW_CLOSE', now);
    }
  }

  settleMarket(marketId, winner, now) {
    this.expireBoxOrders(now);
    for (const entry of this.shadowEntries) {
      if (entry.marketId === marketId && entry.status === 'OPEN') {
        entry.status = 'PENDING_RESOLUTION';
        entry.pendingResolutionAt = now;
      }
    }
    const partialRealized = new Map(this.shadowEntries
      .filter(entry => entry.marketId === marketId && entry.status === 'PENDING_RESOLUTION')
      .map(entry => [entry.id, Number(entry.realizedPnl) || 0]));
    FractalBTCBot.prototype.settleMarket.call(this, marketId, winner, now);
    for (const entry of this.shadowEntries) {
      if (entry.marketId !== marketId || !partialRealized.has(entry.id)
        || !['RESOLVED_WIN', 'RESOLVED_LOSS'].includes(entry.status)) continue;
      const prior = partialRealized.get(entry.id);
      const remainingPnl = Number(entry.realizedPnl) || 0;
      const total = round(prior + remainingPnl);
      const previousStatus = entry.status;
      const finalStatus = total >= 0 ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
      if (previousStatus !== finalStatus) {
        const totals = this.shadowTotals[THRESHOLD_PCT];
        totals[previousStatus === 'RESOLVED_WIN' ? 'wins' : 'losses'] = Math.max(0, totals[previousStatus === 'RESOLVED_WIN' ? 'wins' : 'losses'] - 1);
        totals[finalStatus === 'RESOLVED_WIN' ? 'wins' : 'losses'] += 1;
      }
      entry.realizedPnl = total;
      entry.status = finalStatus;
      entry.exitProceeds = round(Number(entry.exitProceeds) || 0);
      if (entry.soldShares > 0) entry.exitPrice = round((entry.exitProceeds + (entry.resolutionWinner === entry.side ? Number(entry.shares) : 0)) / Math.max(1, Number(entry.originalShares) || 1));
    }
    this.scheduleLedgerSave();
  }

  pruneOrders() {
    while (this.boxOrders.length > 10_000) {
      const index = this.boxOrders.findLastIndex(order => !active(order));
      if (index < 0) break;
      this.boxOrders.splice(index, 1);
    }
    while (this.makerExitOrders.length > 10_000) {
      const index = this.makerExitOrders.findLastIndex(order => !active(order));
      if (index < 0) break;
      this.makerExitOrders.splice(index, 1);
    }
  }

  canMigrateLedger(ledger, targetStrategyId = STRATEGY.id) {
    const savedId = ledger?.snapshot?.strategy?.id || ledger?.strategyId;
    return targetStrategyId === STRATEGY.id && savedId === LEGACY_STRATEGY_ID
      && ledger?.snapshot?.boxLadders?.version === 1;
  }

  restoreLedger(ledger) {
    const saved = ledger?.snapshot || {};
    const legacy = this.canMigrateLedger(ledger);
    if (!legacy && (ledger?.strategyId !== STRATEGY.id || saved.strategy?.id !== STRATEGY.id
      || saved.makerStrategy?.version !== STRATEGY.version)) {
      throw new Error('Saved paper ledger is missing the fixed maker strategy state.');
    }
    const normalized = structuredClone(ledger);
    const snapshot = normalized.snapshot || (normalized.snapshot = {});
    this.legacyBoxLadders = legacy ? structuredClone(snapshot.boxLadders || null)
      : structuredClone(snapshot.legacyBoxLadders || null);
    this.legacyBoxOrders = legacy ? structuredClone(snapshot.boxOrders || [])
      : structuredClone(snapshot.legacyBoxOrders || []);
    this.boxOrders = legacy ? [] : structuredClone(snapshot.boxOrders || []);
    this.makerExitOrders = legacy ? [] : structuredClone(snapshot.makerExitOrders || []);
    if (legacy) {
      const now = this.now();
      for (const order of this.legacyBoxOrders) {
        if (active(order)) {
          order.status = 'CANCELLED_STRATEGY_CHANGE';
          order.cancelledAt = now;
          order.cancelledShares = Number(order.remainingShares) || 0;
          order.remainingShares = 0;
        }
      }
      this.strategyMigration = {
        fromStrategyId: LEGACY_STRATEGY_ID,
        toStrategyId: STRATEGY.id,
        at: now,
        accountPreserved: true,
        tradesPreserved: true,
        openPositionsPreserved: true,
        historyReset: false,
      };
      snapshot.legacyBoxLadders = structuredClone(this.legacyBoxLadders);
      snapshot.legacyBoxOrders = structuredClone(this.legacyBoxOrders);
      snapshot.strategyMigration = structuredClone(this.strategyMigration);
      snapshot.boxOrders = [];
      snapshot.makerExitOrders = [];
      snapshot.makerStrategy = { version: STRATEGY.version };
      normalized.strategyId = STRATEGY.id;
      snapshot.strategy = { ...snapshot.strategy, ...STRATEGY };
    } else {
      this.strategyMigration = structuredClone(snapshot.strategyMigration || null);
    }
    this.boxLadders = { UP: fixedBoxState('UP'), DOWN: fixedBoxState('DOWN') };
    this.boxOrderSequence = Math.max(0, Number(snapshot.boxOrderSequence) || this.boxOrders.length);
    this.exitOrderSequence = Math.max(0, Number(snapshot.exitOrderSequence) || this.makerExitOrders.length);
    this.fractalHistoryReset = snapshot.ledgerReset || snapshot.fractalHistoryReset || this.fractalHistoryReset || null;
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    TakerBot.prototype.restoreLedger.call(this, normalized);
    for (const order of this.boxOrders) {
      if (!Number.isFinite(Number(order.queueAhead)) || Number(order.queueAhead) < 0) order.queueAhead = null;
    }
    for (const order of this.makerExitOrders) {
      if (!Number.isFinite(Number(order.queueAhead)) || Number(order.queueAhead) < 0) order.queueAhead = null;
    }
    this.shadowRestingOrders = [];
    this.shadowSizing = { version: 2, currentShares: SHARES, startedAt: this.shadowSizing?.startedAt || this.now(), lastOutcome: null };
    if (legacy) this.log('Migrated the root paper strategy to fixed maker limits; account, trade history and reset marker were preserved.', {
      type: 'STRATEGY_MIGRATED', asset: 'BTC', timeframe: '5m', now: this.now(),
    });
    this.scheduleLedgerSave();
  }

  exportLedger() {
    const ledger = TakerBot.prototype.exportLedger.call(this);
    ledger.snapshot.boxLadders = {
      version: 2,
      fixed: true,
      entryPrice: ENTRY_PRICE,
      shares: SHARES,
      sides: structuredClone(this.boxLadders),
    };
    ledger.snapshot.boxOrders = structuredClone(this.boxOrders);
    ledger.snapshot.boxOrderSequence = this.boxOrderSequence;
    ledger.snapshot.makerExitOrders = structuredClone(this.makerExitOrders);
    ledger.snapshot.exitOrderSequence = this.exitOrderSequence;
    ledger.snapshot.makerStrategy = { version: STRATEGY.version };
    ledger.snapshot.legacyBoxLadders = structuredClone(this.legacyBoxLadders);
    ledger.snapshot.legacyBoxOrders = structuredClone(this.legacyBoxOrders);
    ledger.snapshot.strategyMigration = structuredClone(this.strategyMigration);
    ledger.snapshot.ledgerReset = structuredClone(this.fractalHistoryReset || null);
    ledger.snapshot.shadowSizing = { version: 2, currentShares: SHARES, startedAt: this.shadowSizing?.startedAt || this.now(), lastOutcome: null };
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
    const orders = [...this.boxOrders, ...this.makerExitOrders]
      .sort((a, b) => Number(b.placedAt) - Number(a.placedAt))
      .slice(0, 300).map(order => ({ ...order }));
    const boxes = {};
    for (const side of SIDES) {
      const box = this.boxLadders[side];
      const order = market ? this.orderFor(market, side) : null;
      const position = openEntries.find(entry => entry.side === side
        && (!currentId || entry.marketId === currentId));
      boxes[side] = {
        ...box,
        side,
        currentOrder: order ? { ...order } : null,
        currentExitOrders: market ? this.makerExitOrders.filter(item => item.marketId === currentId && item.side === side).slice(0, 10) : [],
        currentPosition: position ? { ...position, fills: (position.fills || []).map(fill => ({ ...fill })) } : null,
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
    state.boxLadders = { version: 2, fixed: true, entryPrice: ENTRY_PRICE, shares: SHARES, sides: boxes };
    state.boxOrders = orders;
    state.shadowRestingOrders = orders;
    state.restingOrderSummary = {
      active: this.boxOrders.filter(active).length + this.makerExitOrders.filter(active).length,
      activeEntries: this.boxOrders.filter(active).length,
      activeExits: this.makerExitOrders.filter(active).length,
      reservedCash: reserved,
      availableCash: this.availablePaperCash(),
    };
    state.entryOrders = this.boxOrders.slice(0, 300).map(order => ({ ...order }));
    state.exitOrders = this.makerExitOrders.slice(0, 300).map(order => ({ ...order }));
    state.legacyBoxOrders = this.legacyBoxOrders.slice(0, 300).map(order => ({ ...order }));
    state.legacyBoxLadders = this.legacyBoxLadders;
    state.strategyMigration = this.strategyMigration;
    state.tradePrintExecution = {
      source: 'Polymarket CLOB market-channel last_trade_price events',
      entryAggressor: 'SELL at exactly $0.01',
      exitAggressor: 'BUY at exactly $0.02',
      queueRule: 'Displayed queue at placement must be consumed first; book touches/cancellations do not fill.',
      exactQueuePriority: 'Not observable from aggregated public order-book/trade data; paper estimates are conservative, not guaranteed exact.',
    };
    state.shadowTakerOrders = this.shadowEntries.slice(0, 300).map(entry => ({ ...entry }));
    state.shadowEntries = this.shadowEntries.slice(0, 300).map(entry => ({ ...entry, fills: (entry.fills || []).map(fill => ({ ...fill })) }));
    state.shadowSizing = { version: 4, independentBoxes: true, fixedShares: SHARES, sides: {
      UP: { shares: SHARES, limitPrice: ENTRY_PRICE },
      DOWN: { shares: SHARES, limitPrice: ENTRY_PRICE },
    } };
    state.sizingByAsset = { BTC: { independentBoxes: true, UP: state.shadowSizing.sides.UP, DOWN: state.shadowSizing.sides.DOWN } };
    state.shadowTiers = (state.shadowTiers || []).map(tier => ({ ...tier, label: 'Independent fixed $0.01 maker orders' }));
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
    state.currentWindowStart = Number.isFinite(currentStart) ? currentStart : null;
    state.currentDecision = this.lastDecision;
    return state;
  }
}

IndependentBoxLadderBTCBot.STRATEGY = STRATEGY;
IndependentBoxLadderBTCBot.LEGACY_STRATEGY_ID = LEGACY_STRATEGY_ID;
IndependentBoxLadderBTCBot.ENTRY_PRICE = ENTRY_PRICE;
IndependentBoxLadderBTCBot.EXIT_PRICE = EXIT_PRICE;
IndependentBoxLadderBTCBot.SHARES = SHARES;
IndependentBoxLadderBTCBot.ENTRY_CUTOFF_MS = ENTRY_CUTOFF_MS;
IndependentBoxLadderBTCBot.fixedBoxState = fixedBoxState;
module.exports = IndependentBoxLadderBTCBot;
