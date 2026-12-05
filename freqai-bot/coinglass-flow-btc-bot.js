'use strict';

const WickReclaimBTCBot = require('./wick-reclaim-btc-bot');
const FreqAIOpenEntryBot = require('./freqai-open-entry-bot');
const { planTakerBuy } = require('./taker-fill');
const { STRATEGY, CONFIRM_BUCKETS, MIN_IMBALANCE, MIN_FRESH_VENUES, evaluate } = require('./exchange-flow-strategy');
const TwoBucketFlowShadow = require('./exchange-flow-two-bucket-shadow');

const RESET_REQUEST_ID = 'pumpfun-btc5m-coinglass-flow-paper-reset-v1';
const PAPER_SHARES = 100;
const MAX_SAMPLES = 500;
const TWO_BUCKET_RESOLUTION_POLL_MS = 10_000;

function publicSignal(signal) {
  return {
    at: signal.at,
    side: signal.side || null,
    ready: !!signal.ready,
    reason: signal.reason || 'Waiting for aggregated public trade flow.',
    rejectedReason: signal.rejectedReason || null,
    entryRejectedReason: signal.entryRejectedReason || null,
    requiredBuckets: signal.requiredBuckets ?? CONFIRM_BUCKETS,
    requiredImbalance: signal.requiredImbalance ?? MIN_IMBALANCE,
    freshVenueCount: signal.freshVenueCount ?? 0,
    usedBuckets: (signal.usedBuckets || []).map((bucket) => ({
      start: bucket.start,
      end: bucket.end,
      buysUsd: Number(bucket.buysUsd) || 0,
      sellsUsd: Number(bucket.sellsUsd) || 0,
      buyCount: Number(bucket.buyCount) || 0,
      sellCount: Number(bucket.sellCount) || 0,
      totalUsd: Number(bucket.totalUsd) || 0,
      imbalance: bucket.imbalance ?? null,
      venues: bucket.venues || [],
    })),
  };
}

class ExchangeFlowBTCBot extends WickReclaimBTCBot {
  constructor(options = {}) {
    super(options);
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    this.exchangeFlowFeed = options.exchangeFlowFeed || null;
    this.flowBias = null;
    this.flowLatestEvaluation = {
      at: this.now(),
      side: null,
      ready: false,
      reason: 'Waiting for fresh public exchange trade flow.',
      rejectedReason: 'No local exchange aggregation snapshot.',
      requiredBuckets: CONFIRM_BUCKETS,
      requiredImbalance: MIN_IMBALANCE,
      minimumFreshVenues: MIN_FRESH_VENUES,
      freshVenueCount: 0,
      usedBuckets: [],
    };
    this.flowSamples = [];
    this.flowResolutionAttempts = new Map();
    this.flowResolutionInFlight = new Set();
    this.flowSequence = 0;
    this.flowMetrics = { paperEntries: 0 };
    this.twoBucketShadow = new TwoBucketFlowShadow();
    this.twoBucketResolutionAttempts = new Map();
    this.twoBucketResolutionInFlight = new Set();
  }

  setMarketDataHelpers({ binanceFeed, exchangeFlowFeed, freqaiWorker } = {}) {
    super.setMarketDataHelpers({ binanceFeed, freqaiWorker });
    if (exchangeFlowFeed) this.exchangeFlowFeed = exchangeFlowFeed;
  }

  processShadowEntries(record, side) {
    const now = this.now();
    const market = record?.market;
    const comparison = this.twoBucketShadow.process(
      record,
      this.exchangeFlowFeed?.snapshot?.() || null,
      now,
    );
    if (record) record.twoBucketComparisonDecision = comparison.decision;
    if (comparison.changed) this.scheduleLedgerSave();
    if (side !== 'UP') return;

    const signal = this.evaluateFlow(record, now);
    this.statusReason = signal.reason;
    if (!market || record.marketStatus !== 'OPEN' || !signal.ready) return;

    const marketId = String(market.id || market.slug);
    const windowStart = Number(market.start);
    const priorEntry = this.shadowEntries.find((entry) =>
      entry.marketId === marketId && Number(entry.windowStart) === windowStart);
    if (priorEntry) {
      record.flowDecision = {
        action: 'ONE_ENTRY_ALREADY_USED',
        side: priorEntry.side,
        at: now,
        reason: 'This 5-minute window already has its single paper entry; hold it to official resolution.',
        ordersEnabled: false,
      };
      return;
    }

    const fill = planTakerBuy(
      record,
      signal.side,
      now,
      this.availablePaperCash(),
      PAPER_SHARES,
      0,
    );
    if (!fill) {
      const reason = 'Flow is confirmed, but the selected Polymarket book is stale, unavailable, or unaffordable; no paper fill was recorded.';
      this.flowLatestEvaluation = { ...signal, entryRejectedReason: reason };
      record.flowDecision = {
        action: 'ENTRY_REJECTED',
        side: signal.side,
        at: now,
        reason,
        ordersEnabled: false,
      };
      return;
    }

    const quote = record.quotes?.[signal.side];
    const entry = {
      ...fill,
      id: `shadow-flow-${++this.shadowSequence}`,
      thresholdPct: 58,
      marketId,
      marketSlug: market.slug,
      marketTitle: market.title,
      tokenId: String(market.tokens?.[signal.side] || ''),
      asset: 'BTC',
      timeframe: '5m',
      side: signal.side,
      windowStart,
      windowEnd: Number(market.end),
      entryAt: now,
      placedAt: now,
      filledAt: now,
      execution: 'TAKER',
      action: 'BUY_TAKER',
      orderStatus: fill.status,
      status: 'OPEN',
      requestedShares: PAPER_SHARES,
      originalShares: fill.shares,
      filledShares: fill.shares,
      remainingShares: 0,
      cancelledShares: fill.unfilledShares,
      reservedCash: 0,
      signalProbability: null,
      signalSource: 'PUBLIC_AGGREGATED_TRADE_FLOW',
      signalReason: signal.reason,
      flowBuckets: signal.usedBuckets.map((bucket) => ({ ...bucket })),
      flowFeedStatus: this.exchangeFlowFeed?.snapshot?.()?.status || 'UNKNOWN',
      signalBookAsk: quote?.bestAsk ?? null,
      markStatus: fill.markBid == null ? 'WAITING_FOR_MARK' : 'LIVE',
      unrealizedPnl: fill.markBid == null ? null
        : fill.markBid * fill.shares - fill.totalCost - fill.fees,
      realizedPnl: null,
      exitPrice: null,
      exitPayout: null,
      exitReason: null,
      fillRule: 'Immediate paper sweep of fresh visible Polymarket asks at the flow signal; actual modeled market fees; no BTC spot confirmation; hold to official resolution.',
    };
    this.shadowEntries.unshift(entry);
    this.shadowEntries = this.shadowEntries.slice(0, 1000);
    this.shadowTotals[58].entries += 1;
    this.shadowTotals[58].fees += fill.fees;
    this.flowMetrics.paperEntries += 1;
    this.lastDecision = {
      side: signal.side,
      source: 'PUBLIC_AGGREGATED_TRADE_FLOW',
      at: now,
      reason: signal.reason,
      requestedShares: PAPER_SHARES,
      filledShares: fill.shares,
      entryPrice: fill.entryPrice,
      fees: fill.fees,
      windowStart,
    };
    record.triggeredSide = signal.side;
    if (record.sideStates?.[signal.side]) {
      Object.assign(record.sideStates[signal.side], {
        entryConsumed: true,
        orderId: entry.id,
        orderStatus: fill.status,
        requestedShares: PAPER_SHARES,
        filledShares: fill.shares,
      });
    }
    record.flowDecision = {
      action: 'PAPER_ENTRY_OPEN',
      side: signal.side,
      at: now,
      entryPrice: fill.entryPrice,
      shares: fill.shares,
      fees: fill.fees,
      reason: signal.reason,
      ordersEnabled: false,
    };
    this.log(
      `Opened a ${signal.side} paper position: ${fill.shares.toFixed(2)} shares at $${fill.entryPrice.toFixed(4)} VWAP; fees $${fill.fees.toFixed(4)}.`,
      { type: 'FLOW_PAPER_ENTRY', asset: 'BTC', timeframe: '5m', side: signal.side, now },
    );
    this.scheduleLedgerSave();
  }

  evaluateFlow(record, now = this.now()) {
    const feed = this.exchangeFlowFeed?.snapshot?.() || null;
    const signal = evaluate({ feed, now });
    this.flowLatestEvaluation = signal;
    this.flowBias = signal.ready ? signal.side : null;
    if (record?.market) {
      record.flowDecision = {
        action: signal.ready ? 'FLOW_SIGNAL_READY' : 'WAIT',
        side: signal.ready ? signal.side : null,
        at: now,
        reason: signal.reason,
        ordersEnabled: false,
      };
    }
    this.statusReason = signal.reason;
    return signal;
  }

  expireMarket(record, now) {
    super.expireMarket(record, now);
    if (this.twoBucketShadow.expireMarket(record?.market, now)) this.scheduleLedgerSave();
  }

  settleMarket(marketId, winner, now) {
    super.settleMarket(marketId, winner, now);
    if (this.twoBucketShadow.settleMarket(marketId, winner, now) > 0) this.scheduleLedgerSave();
  }

  async checkResolutions(now) {
    await super.checkResolutions(now);
    const mainPending = new Set(this.shadowEntries
      .filter((entry) => entry.status === 'PENDING_RESOLUTION')
      .map((entry) => entry.marketId));
    const pendingIds = this.twoBucketShadow.pendingMarketIds()
      .filter((marketId) => !mainPending.has(marketId));
    await Promise.all(pendingIds.map(async (marketId) => {
      if (this.twoBucketResolutionInFlight.has(marketId)) return;
      const lastAttempt = this.twoBucketResolutionAttempts.get(marketId) || 0;
      if (now - lastAttempt < TWO_BUCKET_RESOLUTION_POLL_MS) return;
      this.twoBucketResolutionAttempts.set(marketId, now);
      this.twoBucketResolutionInFlight.add(marketId);
      const sample = this.twoBucketShadow.trades.find((trade) =>
        trade.marketId === marketId && trade.status === 'PENDING_RESOLUTION');
      try {
        const market = await this.marketData.getMarket(marketId);
        const winner = this.marketData.resolvedWinner(market);
        if (winner) this.settleMarket(marketId, winner, now);
      } catch (error) {
        if (sample) sample.resolutionError = error?.message || 'Comparator resolution check failed.';
      } finally {
        this.twoBucketResolutionInFlight.delete(marketId);
      }
    }));
  }

  async tick(now = this.now()) {
    await super.tick(now);
    if (!this.running || this.tickInFlight) return;
    const record = this.records.get('BTC:5m');
    if (!record?.market || record.marketStatus !== 'OPEN') {
      this.evaluateFlow(record || {}, now);
    }
  }

  restoreLedger(ledger) {
    const legacyId = 'pumpfun-btc5m-coinglass-flow-paper-v1';
    const isLegacy = ledger?.strategyId === legacyId && ledger?.snapshot?.strategy?.id === legacyId;
    if (ledger?.strategyId !== STRATEGY.id && !isLegacy) {
      throw new Error('Saved paper ledger belongs to an unsupported strategy.');
    }
    const restored = isLegacy ? structuredClone(ledger) : ledger;
    if (isLegacy) {
      restored.strategyId = STRATEGY.id;
      restored.snapshot.strategy = { ...STRATEGY };
    }
    if (restored?.snapshot?.strategy?.id !== STRATEGY.id) {
      throw new Error('Saved paper ledger strategy metadata is inconsistent.');
    }
    FreqAIOpenEntryBot.prototype.restoreLedger.call(this, restored);
    const snapshot = restored.snapshot || {};
    this.flowBias = null;
    this.flowLatestEvaluation = {
      at: this.now(),
      side: null,
      ready: false,
      reason: 'Waiting for fresh public exchange flow after restart.',
      rejectedReason: 'A live signal is recalculated from current data; old flow bias is not reused.',
      requiredBuckets: CONFIRM_BUCKETS,
      requiredImbalance: MIN_IMBALANCE,
      minimumFreshVenues: MIN_FRESH_VENUES,
      freshVenueCount: 0,
      usedBuckets: [],
    };
    this.flowSamples = Array.isArray(snapshot.flowSamples)
      ? snapshot.flowSamples.slice(0, MAX_SAMPLES).map((sample) => structuredClone(sample))
      : [];
    this.flowSequence = Number(snapshot.flowSequence) || this.flowSamples.length;
    this.twoBucketShadow.restore(snapshot.flowTwoBucketComparator, this.now());
    this.flowMetrics = {
      paperEntries: this.shadowEntries.filter((entry) =>
        entry.signalSource === 'PUBLIC_AGGREGATED_TRADE_FLOW').length,
    };
    this.fractalHistoryReset = snapshot.fractalHistoryReset || null;
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    this.scheduleLedgerSave();
  }

  canMigrateLedger(ledger, strategyId) {
    const legacyId = 'pumpfun-btc5m-coinglass-flow-paper-v1';
    return strategyId === STRATEGY.id
      && ledger?.strategyId === legacyId
      && ledger?.snapshot?.strategy?.id === legacyId
      && !!ledger?.snapshot?.account;
  }

  exportLedger() {
    const ledger = FreqAIOpenEntryBot.prototype.exportLedger.call(this);
    ledger.strategyId = STRATEGY.id;
    ledger.snapshot.strategy = { ...STRATEGY };
    ledger.snapshot.flowBias = this.flowBias;
    ledger.snapshot.flowLatestEvaluation = publicSignal(this.flowLatestEvaluation);
    ledger.snapshot.flowSamples = this.flowSamples.map((sample) => structuredClone(sample));
    ledger.snapshot.flowSequence = this.flowSequence;
    ledger.snapshot.flowMetrics = { ...this.flowMetrics };
    ledger.snapshot.flowTwoBucketComparator = this.twoBucketShadow.exportState();
    ledger.snapshot.fractalHistoryReset = this.fractalHistoryReset || null;
    ledger.snapshot.historyResetRequestId = this.fractalHistoryReset?.requestId || RESET_REQUEST_ID;
    return ledger;
  }

  snapshot() {
    const state = WickReclaimBTCBot.prototype.snapshot.call(this);
    const now = Number(state.now) || this.now();
    const feed = this.exchangeFlowFeed?.snapshot?.() || {
      provider: 'Public exchange trade WebSockets',
      mode: 'LOCAL_CROSS_EXCHANGE_COMPARISON',
      status: 'WAITING',
      connected: false,
      dataFresh: false,
      reason: 'Waiting for public exchange trade streams.',
      buckets: [],
      signalBuckets: [],
      recentEvents: [],
      connectedVenueCount: 0,
      venues: [],
      latencyMedianMs: null,
    };
    const spot = this.currentSpotSnapshot();
    const record = this.records.get('BTC:5m');
    const market = record?.market || null;
    const quotes = Object.fromEntries(['UP', 'DOWN'].map((side) => {
      const quote = record?.quotes?.[side];
      return [side, quote ? {
        bestBid: quote.bestBid ?? null,
        bestAsk: quote.bestAsk ?? null,
        bidSize: quote.bidSize ?? 0,
        askSize: quote.askSize ?? 0,
        updatedAt: quote.updatedAt ?? null,
        status: quote.status || null,
      } : null];
    }));
    const paperTrades = this.shadowEntries.filter((entry) =>
      entry.signalSource === 'PUBLIC_AGGREGATED_TRADE_FLOW');
    const resolvedTrades = paperTrades.filter((entry) =>
      entry.status === 'RESOLVED_WIN' || entry.status === 'RESOLVED_LOSS');
    const openTrades = paperTrades.filter((entry) =>
      entry.status === 'OPEN' || entry.status === 'PENDING_RESOLUTION');
    const realizedPnl = resolvedTrades.reduce((sum, entry) => sum + (Number(entry.realizedPnl) || 0), 0);
    const totalFees = paperTrades.reduce((sum, entry) => sum + (Number(entry.fees) || 0), 0);

    delete state.wick;
    delete state.fractal;
    delete state.chart;
    delete state.thresholdComparison;
    delete state.thresholds;
    delete state.shadowTiers;
    delete state.shadowRestingOrders;
    state.mode = 'DEMO';
    state.strategy = {
      ...STRATEGY,
      confirmBuckets: CONFIRM_BUCKETS,
      minimumImbalance: MIN_IMBALANCE,
      minimumFreshVenues: MIN_FRESH_VENUES,
      currentSide: this.flowLatestEvaluation?.ready ? this.flowLatestEvaluation.side : null,
      ordersEnabled: false,
    };
    state.statusReason = this.flowLatestEvaluation?.reason || 'Waiting for public exchange flow.';
    state.flow = {
      mode: 'PAPER_TRADING',
      ordersEnabled: false,
      source: 'Free public exchange trades aggregated locally; no CoinGlass feed or BTC spot confirmation.',
      feed,
      spot: {
        source: 'Binance BTCUSDT spot context; not used to confirm or reject flow entries.',
        usedForSignal: false,
        status: spot?.status || 'WAITING',
        historyStatus: spot?.historyStatus || 'WAITING',
        price: spot?.price ?? null,
        tickAt: spot?.tickAt ?? null,
        currentCandle: spot?.currentCandle || null,
        candles: (spot?.candles || []).slice(-12),
      },
      currentMarket: market ? {
        id: String(market.id || market.slug),
        slug: market.slug || null,
        title: market.title || null,
        start: Number(market.start),
        end: Number(market.end),
        status: record.marketStatus,
        quotes,
        flowDecision: record.flowDecision || null,
      } : null,
      thresholds: {
        displayMinUsd: 50_000,
        signalMinUsd: 50_000,
        confirmBuckets: CONFIRM_BUCKETS,
        bucketSeconds: 10,
        minimumImbalance: MIN_IMBALANCE,
        minimumFreshVenues: MIN_FRESH_VENUES,
        sharesPerWindow: PAPER_SHARES,
        entryPriceCap: null,
        configurationSource: 'Visible strategy defaults; qualifying $50k+ trades are locally aggregated.',
      },
      signal: publicSignal(this.flowLatestEvaluation),
      twoBucketComparator: this.twoBucketShadow.snapshot({ now, record }),
      completedBuckets: (feed.buckets || []).filter((bucket) => Number(bucket.end) <= now).slice(-24),
      signalBuckets: (feed.signalBuckets || []).slice(-3),
      paperTrades: paperTrades.slice(0, 100).map((entry) => ({ ...entry })),
      metrics: {
        paperEntries: paperTrades.length,
        openPositions: openTrades.length,
        resolvedTrades: resolvedTrades.length,
        wins: resolvedTrades.filter((entry) => entry.status === 'RESOLVED_WIN').length,
        losses: resolvedTrades.filter((entry) => entry.status === 'RESOLVED_LOSS').length,
        realizedNetPnl: realizedPnl,
        fees: totalFees,
        legacyFlowSamplesPreserved: this.flowSamples.length,
      },
      lastDecision: this.flowLatestEvaluation
        ? {
          at: this.flowLatestEvaluation.at,
          side: this.flowLatestEvaluation.ready ? this.flowLatestEvaluation.side : null,
          reason: this.flowLatestEvaluation.reason,
        }
        : null,
      ledgerReset: this.fractalHistoryReset || null,
      historyResetRequestId: this.fractalHistoryReset?.requestId || RESET_REQUEST_ID,
    };
    state.ledgerReset = this.fractalHistoryReset || null;
    state.historyResetRequestId = this.fractalHistoryReset?.requestId || RESET_REQUEST_ID;
    state.currentDecision = state.flow.lastDecision;
    return state;
  }
}

ExchangeFlowBTCBot.STRATEGY = STRATEGY;
ExchangeFlowBTCBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
ExchangeFlowBTCBot.evaluateFlow = evaluate;
ExchangeFlowBTCBot.PAPER_SHARES = PAPER_SHARES;
ExchangeFlowBTCBot.TwoBucketShadow = TwoBucketFlowShadow;
ExchangeFlowBTCBot._test = { publicSignal };
module.exports = ExchangeFlowBTCBot;
