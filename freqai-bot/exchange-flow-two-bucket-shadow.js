'use strict';

const { evaluateTwoBucket, MIN_IMBALANCE, MIN_FRESH_VENUES } = require('./exchange-flow-strategy');
const { planTakerBuy } = require('./taker-fill');

const CONFIRM_BUCKETS = 2;
const PRICE_GATE = 0.48;
const SHARES_PER_ENTRY = 100;
const MAX_TRADES = 2000;
const MAX_QUOTE_AGE_MS = 2000;
const TWO_BUCKET_STRATEGY = Object.freeze({
  id: 'pumpfun-btc5m-flow-two-bucket-price-gate-paper-v1',
  name: 'BTC 5m · parallel 2-bucket price-gated paper test',
  mode: 'PAPER-ONLY COMPARATOR',
  compareAgainst: 'pumpfun-btc5m-free-exchange-flow-demo-v1',
  confirmBuckets: CONFIRM_BUCKETS,
  bucketSeconds: 10,
  minimumImbalance: MIN_IMBALANCE,
  minimumFreshVenues: MIN_FRESH_VENUES,
  entryAskStrictlyBelow: PRICE_GATE,
  sharesPerEntry: SHARES_PER_ENTRY,
  cadence: 'At most one comparator entry per five-minute market window.',
  signalChanges: 'While waiting for the price gate, a newly confirmed opposite-side signal replaces the waiting side.',
  execution: 'Paper-visible-book simulation only; eligible ask levels must be strictly below $0.48.',
  accountImpact: 'Comparator trades and P&L are separate from the active paper account.',
  ordersEnabled: false,
});

function validSide(side) {
  return side === 'UP' || side === 'DOWN';
}

function publicCandidate(candidate) {
  if (!candidate) return null;
  return {
    side: candidate.side,
    marketId: candidate.marketId,
    windowStart: candidate.windowStart,
    windowEnd: candidate.windowEnd,
    candidateSince: candidate.candidateSince,
    lastSignalAt: candidate.lastSignalAt,
    signalBuckets: Array.isArray(candidate.signalBuckets)
      ? candidate.signalBuckets.map((bucket) => ({ ...bucket }))
      : [],
    sideChanges: Array.isArray(candidate.sideChanges)
      ? candidate.sideChanges.map((change) => ({ ...change }))
      : [],
  };
}

function tradeKey(marketId, windowStart) {
  return `${String(marketId)}:${Number(windowStart)}`;
}

class TwoBucketFlowShadow {
  constructor() {
    this.sequence = 0;
    this.candidate = null;
    this.latestSignal = null;
    this.lastDecision = {
      at: null,
      action: 'WAITING_FOR_SIGNAL',
      side: null,
      reason: 'Waiting for two consecutive completed 10-second flow buckets.',
    };
    this.trades = [];
  }

  restore(saved, now = Date.now()) {
    if (!saved || typeof saved !== 'object') return;
    const trades = Array.isArray(saved.trades) ? saved.trades : [];
    this.trades = trades.filter((trade) =>
      trade && typeof trade.id === 'string'
      && validSide(trade.side)
      && ['OPEN', 'PENDING_RESOLUTION', 'RESOLVED_WIN', 'RESOLVED_LOSS'].includes(trade.status)
      && Number.isFinite(Number(trade.windowStart))
      && Number.isFinite(Number(trade.totalCost))
      && Number.isFinite(Number(trade.fees)),
    ).slice(0, MAX_TRADES).map((trade) => structuredClone(trade));
    this.sequence = Math.max(
      Number(saved.sequence) || 0,
      ...this.trades.map((trade) => Number(String(trade.id).split('-').at(-1)) || 0),
    );
    const candidate = saved.candidate;
    this.candidate = candidate && validSide(candidate.side)
      && Number.isFinite(Number(candidate.windowStart))
      && Number.isFinite(Number(candidate.windowEnd))
      && typeof candidate.marketId === 'string'
      ? structuredClone(candidate)
      : null;
    if (this.candidate && Number(this.candidate.windowEnd) <= now) this.candidate = null;
    for (const trade of this.trades) {
      if (trade.status === 'OPEN' && Number(trade.windowEnd) <= now) {
        trade.status = 'PENDING_RESOLUTION';
        trade.pendingResolutionAt = now;
        trade.unrealizedPnl = null;
        trade.markStatus = trade.markBid == null ? 'PENDING_RESOLUTION' : 'LAST_MARK_PENDING_RESOLUTION';
      }
    }
    this.lastDecision = saved.lastDecision && typeof saved.lastDecision === 'object'
      ? structuredClone(saved.lastDecision)
      : this.lastDecision;
  }

  exportState() {
    return {
      version: 1,
      sequence: this.sequence,
      candidate: this.candidate ? structuredClone(this.candidate) : null,
      lastDecision: this.lastDecision ? structuredClone(this.lastDecision) : null,
      trades: this.trades.map((trade) => structuredClone(trade)),
    };
  }

  setDecision(now, action, side, reason, extra = {}) {
    this.lastDecision = { at: now, action, side: side || null, reason, ...extra };
    return this.lastDecision;
  }

  updateCandidate(signal, market, marketId, windowStart, windowEnd, now) {
    let changed = false;
    const buckets = signal.usedBuckets.map((bucket) => ({ ...bucket }));
    if (!this.candidate) {
      this.candidate = {
        side: signal.side,
        marketId,
        windowStart,
        windowEnd,
        candidateSince: now,
        lastSignalAt: signal.at,
        signalBuckets: buckets,
        sideChanges: [],
      };
      return true;
    }
    if (this.candidate.side !== signal.side) {
      this.candidate.sideChanges = [
        ...(this.candidate.sideChanges || []),
        { at: now, from: this.candidate.side, to: signal.side },
      ].slice(-20);
      this.candidate.side = signal.side;
      this.candidate.candidateSince = now;
      changed = true;
    }
    const previousEnds = (this.candidate.signalBuckets || []).map((bucket) => Number(bucket.end)).join(',');
    const nextEnds = buckets.map((bucket) => Number(bucket.end)).join(',');
    if (previousEnds !== nextEnds || this.candidate.lastSignalAt !== signal.at) {
      this.candidate.lastSignalAt = signal.at;
      this.candidate.signalBuckets = buckets;
    }
    this.candidate.marketId = marketId;
    this.candidate.windowStart = windowStart;
    this.candidate.windowEnd = windowEnd;
    return changed;
  }

  process(record, feed, now = Date.now()) {
    const signal = evaluateTwoBucket({ feed, now });
    this.latestSignal = signal;
    const market = record?.market;
    const marketId = market ? String(market.id || market.slug || '') : '';
    const windowStart = Number(market?.start);
    const windowEnd = Number(market?.end);
    let changed = false;

    if (!market || !marketId || record.marketStatus !== 'OPEN'
      || !Number.isFinite(windowStart) || !Number.isFinite(windowEnd)
      || now < windowStart || now >= windowEnd) {
      if (this.candidate && (now >= Number(this.candidate.windowEnd)
        || (marketId && this.candidate.marketId !== marketId))) {
        this.candidate = null;
        changed = true;
      }
      const reason = !market
        ? 'No current BTC five-minute market.'
        : record.marketStatus !== 'OPEN'
          ? 'The current BTC market is not open.'
          : 'The current five-minute window is outside its entry period.';
      return {
        changed,
        trade: null,
        decision: this.setDecision(now, 'MARKET_NOT_OPEN', null, reason),
      };
    }

    if (this.candidate && (this.candidate.marketId !== marketId
      || Number(this.candidate.windowStart) !== windowStart)) {
      this.candidate = null;
      changed = true;
    }

    const key = tradeKey(marketId, windowStart);
    const priorTrade = this.trades.find((trade) => tradeKey(trade.marketId, trade.windowStart) === key);
    if (priorTrade) {
      this.updateMark(priorTrade, record, now);
      return {
        changed,
        trade: null,
        decision: this.setDecision(
          now,
          'ENTRY_ALREADY_USED',
          priorTrade.side,
          'This comparator already recorded its single paper entry for the current five-minute window.',
          { tradeId: priorTrade.id },
        ),
      };
    }

    if (signal.ready) {
      changed = this.updateCandidate(signal, market, marketId, windowStart, windowEnd, now) || changed;
    }
    if (!this.candidate) {
      return {
        changed,
        trade: null,
        decision: this.setDecision(
          now,
          'WAITING_FOR_SIGNAL',
          null,
          signal.reason || 'Waiting for two consecutive same-direction flow buckets.',
        ),
      };
    }

    const side = this.candidate.side;
    const freshVenueCount = Number(feed?.connectedVenueCount) || 0;
    if (freshVenueCount < MIN_FRESH_VENUES) {
      return {
        changed,
        trade: null,
        decision: this.setDecision(
          now,
          'WAITING_FOR_FRESH_FEEDS',
          side,
          `Waiting for at least ${MIN_FRESH_VENUES} fresh venues before using the remembered ${side} signal.`,
          { freshVenueCount },
        ),
      };
    }

    const quote = record.quotes?.[side];
    const updatedAt = Number(quote?.updatedAt);
    if (!quote || !Number.isFinite(updatedAt) || updatedAt > now
      || now - updatedAt > MAX_QUOTE_AGE_MS
      || (quote.tokenId && quote.tokenId !== String(market.tokens?.[side] || ''))
      || (quote.marketId && quote.marketId !== marketId)
      || (quote.windowStart != null && Number(quote.windowStart) !== windowStart)) {
      return {
        changed,
        trade: null,
        decision: this.setDecision(now, 'WAITING_FOR_FRESH_BOOK', side,
          `Waiting for a fresh ${side} ask book before checking the $0.48 price gate.`),
      };
    }

    const bestAsk = Number(quote.bestAsk);
    if (!Number.isFinite(bestAsk) || bestAsk <= 0 || bestAsk >= PRICE_GATE) {
      return {
        changed,
        trade: null,
        decision: this.setDecision(
          now,
          'WAITING_FOR_PRICE_BELOW_GATE',
          side,
          Number.isFinite(bestAsk)
            ? `${side} best ask is $${bestAsk.toFixed(4)}; wait until it is strictly below $0.48.`
            : `The ${side} best ask is unavailable; wait for a price strictly below $0.48.`,
          { bestAsk: Number.isFinite(bestAsk) ? bestAsk : null, entryAskStrictlyBelow: PRICE_GATE },
        ),
      };
    }

    const fill = planTakerBuy(
      record,
      side,
      now,
      Number.MAX_SAFE_INTEGER,
      SHARES_PER_ENTRY,
      0,
      PRICE_GATE,
    );
    if (!fill) {
      return {
        changed,
        trade: null,
        decision: this.setDecision(
          now,
          'WAITING_FOR_ELIGIBLE_DEPTH',
          side,
          `The ${side} ask is below $0.48, but no fresh executable ask depth below $0.48 is available.`,
          { bestAsk, entryAskStrictlyBelow: PRICE_GATE },
        ),
      };
    }

    const trade = {
      id: `flow-2bucket-${++this.sequence}`,
      strategyId: TWO_BUCKET_STRATEGY.id,
      marketId,
      marketSlug: market.slug || null,
      marketTitle: market.title || null,
      tokenId: String(market.tokens?.[side] || ''),
      asset: 'BTC',
      timeframe: '5m',
      windowStart,
      windowEnd,
      side,
      status: 'OPEN',
      signalSource: 'PUBLIC_AGGREGATED_TRADE_FLOW_2_BUCKET_COMPARATOR',
      signalAt: this.candidate.lastSignalAt,
      signalReason: signal.ready
        ? signal.reason
        : `Candidate ${side} signal retained while waiting for the price gate; a confirmed opposite signal will replace it.`,
      flowBuckets: this.candidate.signalBuckets.map((bucket) => ({ ...bucket })),
      sideChanges: (this.candidate.sideChanges || []).map((change) => ({ ...change })),
      signalAsk: bestAsk,
      entryAskStrictlyBelow: PRICE_GATE,
      entryAt: now,
      placedAt: now,
      filledAt: now,
      execution: 'PAPER_TAKER_VISIBLE_BOOK',
      requestedShares: SHARES_PER_ENTRY,
      filledShares: fill.shares,
      shares: fill.shares,
      unfilledShares: fill.unfilledShares,
      entryPrice: fill.entryPrice,
      totalCost: fill.totalCost,
      fees: fill.fees,
      feeRate: fill.feeRate,
      fills: fill.fills.map((level) => ({ ...level })),
      markBid: fill.markBid,
      markUpdatedAt: fill.markUpdatedAt,
      markStatus: fill.markBid == null ? 'WAITING_FOR_MARK' : 'LIVE',
      unrealizedPnl: fill.markBid == null
        ? null
        : fill.markBid * fill.shares - fill.totalCost - fill.fees,
      realizedPnl: null,
      resolvedAt: null,
      resolutionWinner: null,
      exitPrice: null,
      exitPayout: null,
      exitReason: null,
      fillRule: 'Independent paper comparator; sweep only fresh visible asks strictly below $0.48. Does not spend or alter the active strategy account.',
    };
    this.trades.unshift(trade);
    this.trades = this.trades.slice(0, MAX_TRADES);
    changed = true;
    return {
      changed,
      trade,
      decision: this.setDecision(
        now,
        'PAPER_ENTRY_OPEN',
        side,
        `Two-bucket ${side} signal entered at $${fill.entryPrice.toFixed(4)} VWAP after the best ask fell below $0.48.`,
        { tradeId: trade.id, bestAsk, entryPrice: fill.entryPrice, filledShares: fill.shares },
      ),
    };
  }

  updateMark(trade, record, now) {
    if (!trade || trade.status !== 'OPEN') return;
    const quote = record?.quotes?.[trade.side];
    const updatedAt = Number(quote?.updatedAt);
    if (!quote || !Number.isFinite(updatedAt) || updatedAt > now
      || now - updatedAt > MAX_QUOTE_AGE_MS || quote.bestBid == null
      || !Number.isFinite(Number(quote.bestBid))) {
      trade.markBid = null;
      trade.markUpdatedAt = quote?.updatedAt ?? null;
      trade.markStatus = 'STALE';
      trade.unrealizedPnl = null;
      return;
    }
    trade.markBid = Number(quote.bestBid);
    trade.markUpdatedAt = updatedAt;
    trade.markStatus = 'LIVE';
    trade.unrealizedPnl = trade.markBid * trade.shares - trade.totalCost - trade.fees;
  }

  expireMarket(market, now) {
    if (!market) return false;
    const marketId = String(market.id || market.slug || '');
    let changed = false;
    for (const trade of this.trades) {
      if (trade.marketId === marketId && trade.status === 'OPEN') {
        trade.status = 'PENDING_RESOLUTION';
        trade.pendingResolutionAt = now;
        trade.unrealizedPnl = null;
        trade.markStatus = trade.markBid == null ? 'PENDING_RESOLUTION' : 'LAST_MARK_PENDING_RESOLUTION';
        changed = true;
      }
    }
    if (this.candidate?.marketId === marketId) {
      this.candidate = null;
      changed = true;
    }
    return changed;
  }

  settleMarket(marketIdValue, winner, now) {
    if (!validSide(winner)) return 0;
    const marketId = String(marketIdValue);
    let count = 0;
    for (const trade of this.trades) {
      if (trade.marketId !== marketId || !['OPEN', 'PENDING_RESOLUTION'].includes(trade.status)) continue;
      const won = trade.side === winner;
      const payout = won ? Number(trade.shares) : 0;
      trade.status = won ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
      trade.resolvedAt = now;
      trade.resolutionWinner = winner;
      trade.exitPrice = won ? 1 : 0;
      trade.exitPayout = payout;
      trade.exitReason = 'OFFICIAL_RESOLUTION';
      trade.realizedPnl = payout - Number(trade.totalCost) - Number(trade.fees);
      trade.unrealizedPnl = null;
      trade.markStatus = 'CLOSED';
      count += 1;
    }
    return count;
  }

  pendingMarketIds() {
    return [...new Set(this.trades
      .filter((trade) => trade.status === 'PENDING_RESOLUTION')
      .map((trade) => trade.marketId))];
  }

  snapshot({ now = Date.now(), record = null } = {}) {
    if (record?.market) {
      for (const trade of this.trades) {
        if (trade.marketId === String(record.market.id || record.market.slug || '')) {
          this.updateMark(trade, record, now);
        }
      }
    }
    const resolved = this.trades.filter((trade) =>
      trade.status === 'RESOLVED_WIN' || trade.status === 'RESOLVED_LOSS');
    const pending = this.trades.filter((trade) =>
      trade.status === 'OPEN' || trade.status === 'PENDING_RESOLUTION');
    return {
      ...TWO_BUCKET_STRATEGY,
      latestSignal: this.latestSignal ? structuredClone(this.latestSignal) : null,
      candidate: publicCandidate(this.candidate),
      lastDecision: this.lastDecision ? structuredClone(this.lastDecision) : null,
      metrics: {
        entries: this.trades.length,
        resolved: resolved.length,
        wins: resolved.filter((trade) => trade.status === 'RESOLVED_WIN').length,
        losses: resolved.filter((trade) => trade.status === 'RESOLVED_LOSS').length,
        openPositions: pending.filter((trade) => trade.status === 'OPEN').length,
        pendingResolution: pending.filter((trade) => trade.status === 'PENDING_RESOLUTION').length,
        fees: this.trades.reduce((sum, trade) => sum + (Number(trade.fees) || 0), 0),
        realizedNetPnl: resolved.reduce((sum, trade) => sum + (Number(trade.realizedPnl) || 0), 0),
      },
      trades: this.trades.slice(0, 100).map((trade) => structuredClone(trade)),
    };
  }
}

TwoBucketFlowShadow.STRATEGY = TWO_BUCKET_STRATEGY;
TwoBucketFlowShadow.PRICE_GATE = PRICE_GATE;
TwoBucketFlowShadow.SHARES_PER_ENTRY = SHARES_PER_ENTRY;
module.exports = TwoBucketFlowShadow;
