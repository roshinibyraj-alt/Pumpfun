'use strict';

const WickReclaimBTCBot = require('./wick-reclaim-btc-bot');
const FreqAIOpenEntryBot = require('./freqai-open-entry-bot');
const FractalBTCBot = require('./fractal-btc-bot');
const {
  STRATEGY,
  DEFAULT_CONFIRM_BUCKETS,
  DEFAULT_REBALANCE_BAND,
  evaluate,
} = require('./coinglass-flow-strategy');

const RESET_REQUEST_ID = 'pumpfun-btc5m-coinglass-flow-paper-reset-v1';
const HORIZONS = [
  { key: '1s', ms: 1_000 },
  { key: '3s', ms: 3_000 },
  { key: '5s', ms: 5_000 },
  { key: '15s', ms: 15_000 },
];
const PAPER_SHARES = 100;
const MAX_SAMPLES = 500;

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function boundedRatio(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function freshSpot(spot, now) {
  return !!spot && spot.status === 'CONNECTED'
    && Number.isFinite(Number(spot.price))
    && Number.isFinite(Number(spot.tickAt))
    && Number(spot.tickAt) <= now + 1000
    && now - Number(spot.tickAt) <= 5_000;
}

function publicSignal(signal) {
  return {
    at: signal.at,
    bias: signal.bias || null,
    effectiveBias: signal.effectiveBias || 'NEUTRAL',
    ready: !!signal.ready,
    reason: signal.reason || 'Waiting for flow.',
    rejectedReason: signal.rejectedReason || null,
    confirmBuckets: signal.confirmBuckets,
    rebalanceBand: signal.rebalanceBand,
    latestImbalance: signal.latestImbalance,
    usedBuckets: (signal.usedBuckets || []).map((bucket) => ({
      start: bucket.start,
      end: bucket.end,
      buysUsd: Number(bucket.signal?.buysUsd) || 0,
      sellsUsd: Number(bucket.signal?.sellsUsd) || 0,
      buyCount: Number(bucket.signal?.buyCount) || 0,
      sellCount: Number(bucket.signal?.sellCount) || 0,
    })),
  };
}

class CoinGlassFlowBTCBot extends WickReclaimBTCBot {
  constructor(options = {}) {
    super(options);
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    this.coinGlassFeed = options.coinGlassFeed || null;
    this.flowSettings = {
      confirmBuckets: boundedInteger(
        process.env.COINGLASS_CONFIRM_BUCKETS,
        DEFAULT_CONFIRM_BUCKETS,
        1,
        6,
      ),
      rebalanceBand: boundedRatio(
        process.env.COINGLASS_REBALANCE_BAND,
        DEFAULT_REBALANCE_BAND,
        0.01,
        0.50,
      ),
    };
    this.flowBias = null;
    this.flowLatestEvaluation = {
      at: this.now(),
      bias: null,
      effectiveBias: 'NEUTRAL',
      ready: false,
      reason: 'Waiting for live CoinGlass BTC flow.',
      rejectedReason: 'No CoinGlass stream has been received.',
    };
    this.flowSamples = [];
    this.flowResolutionAttempts = new Map();
    this.flowResolutionInFlight = new Set();
    this.flowSequence = 0;
    this.flowLastSampledWindow = null;
    this.flowMetrics = { transitions: 0, clearedByRebalance: 0 };
  }

  setMarketDataHelpers({ binanceFeed, coinGlassFeed, freqaiWorker } = {}) {
    super.setMarketDataHelpers({ binanceFeed, freqaiWorker });
    if (coinGlassFeed) this.coinGlassFeed = coinGlassFeed;
  }

  processShadowEntries(record, side) {
    if (side !== 'UP') return;
    const now = this.now();
    const market = record?.market;
    const spot = this.currentSpotSnapshot();
    const feed = this.coinGlassFeed?.snapshot?.() || {
      status: 'MISSING_API_KEY',
      connected: false,
      dataFresh: false,
      reason: 'COINGLASS_API_KEY is not configured in Railway variables.',
      buckets: [],
    };
    const priorBias = this.flowBias;
    const signal = evaluate({
      feed,
      spot,
      now,
      previousBias: priorBias,
      confirmBuckets: this.flowSettings.confirmBuckets,
      rebalanceBand: this.flowSettings.rebalanceBand,
    });
    this.flowBias = signal.bias;
    this.flowLatestEvaluation = signal;

    if (priorBias !== 'DOWN' && signal.bias === 'DOWN') {
      this.flowMetrics.transitions += 1;
      this.log(signal.reason, {
        type: 'COINGLASS_DOWN_BIAS',
        asset: 'BTC',
        timeframe: '5m',
        now,
      });
      this.scheduleLedgerSave();
    } else if (priorBias === 'DOWN' && signal.bias !== 'DOWN') {
      this.flowMetrics.clearedByRebalance += 1;
      this.log(signal.reason, {
        type: 'COINGLASS_FLOW_REBALANCED',
        asset: 'BTC',
        timeframe: '5m',
        now,
      });
      this.scheduleLedgerSave();
    }

    if (market && record.marketStatus === 'OPEN'
      && signal.effectiveBias === 'DOWN'
      && freshSpot(spot, now)) {
      this.ensureWindowSample(record, signal, feed, spot, now);
    }
    if (market) {
      record.flowDecision = {
        action: signal.effectiveBias === 'DOWN' ? 'PAPER_SIGNAL' : 'WAIT',
        side: signal.effectiveBias === 'DOWN' ? 'DOWN' : null,
        at: now,
        reason: signal.reason,
        ordersEnabled: false,
      };
    }
    this.updateForwardResponses(record, spot, now);
    void this.checkFlowResolutions(now);
    this.statusReason = signal.reason;
  }

  async tick(now = this.now()) {
    await super.tick(now);
    if (!this.running || this.tickInFlight) return;
    const record = this.records.get('BTC:5m');
    if (!record?.market || record.marketStatus !== 'OPEN') {
      this.processShadowEntries(record || {}, 'UP');
    }
  }

  ensureWindowSample(record, signal, feed, spot, now) {
    const market = record.market;
    const marketId = String(market.id || market.slug);
    const windowStart = Number(market.start);
    if (this.flowSamples.some((sample) =>
      sample.marketId === marketId && Number(sample.windowStart) === windowStart)) return;
    const downQuote = record.quotes?.DOWN;
    const quoteFresh = this.currentFreshQuote(record, 'DOWN', now);
    const paperFill = quoteFresh
      ? FractalBTCBot.planEntry(record, 'DOWN', this.availablePaperCash(), PAPER_SHARES)
      : null;
    const entryModel = paperFill ? {
      shares: paperFill.shares,
      requestedShares: PAPER_SHARES,
      entryPrice: paperFill.entryPrice,
      totalCost: paperFill.totalCost,
      fees: paperFill.fees,
      feeRate: paperFill.feeRate,
      feeExponent: paperFill.feeExponent,
      fillStatus: paperFill.status,
      unfilledShares: paperFill.unfilledShares,
      fills: paperFill.fills.map((fill) => ({ ...fill })),
      orderSubmitted: false,
      model: 'visible-book taker sweep; hypothetical only',
    } : null;
    const sample = {
      id: `flow-${windowStart}-${++this.flowSequence}`,
      signalAt: now,
      side: 'DOWN',
      marketId,
      marketSlug: market.slug || null,
      marketTitle: market.title || null,
      windowStart,
      windowEnd: Number(market.end),
      signalReason: signal.reason,
      flowBias: 'DOWN',
      flowSource: 'COINGLASS_FUTURES_TRADES_LOCAL_AGGREGATION',
      spotAtSignal: Number(spot.price),
      spotTickAt: Number(spot.tickAt),
      candleContext: signal.usedBuckets
        .map((bucket) => ({ start: bucket.start, end: bucket.end }))
        .slice(-this.flowSettings.confirmBuckets),
      qualifyingFlow: signal.usedBuckets.map((bucket) => ({
        start: bucket.start,
        buysUsd: Number(bucket.signal?.buysUsd) || 0,
        sellsUsd: Number(bucket.signal?.sellsUsd) || 0,
      })),
      polymarketAtSignal: downQuote && quoteFresh ? {
        bestBid: Number(downQuote.bestBid),
        bestAsk: Number(downQuote.bestAsk),
        updatedAt: Number(downQuote.updatedAt),
      } : null,
      paperFill: entryModel,
      paperFillRejected: entryModel ? null
        : quoteFresh ? 'Visible DOWN ask depth or market fee schedule was unavailable.'
          : 'No fresh matching DOWN book at signal time.',
      horizons: {},
      outcome: 'PENDING',
      resolvedAt: null,
      winner: null,
      netPnl: null,
      resolvedPrice: null,
      resolvedPriceAt: null,
    };
    this.flowSamples.unshift(sample);
    this.flowSamples = this.flowSamples.slice(0, MAX_SAMPLES);
    this.flowLastSampledWindow = windowStart;
    this.log(`Paper DOWN signal recorded for ${market.slug || marketId}; no order was submitted.`, {
      type: 'COINGLASS_PAPER_SAMPLE',
      asset: 'BTC',
      timeframe: '5m',
      side: 'DOWN',
      now,
    });
    this.scheduleLedgerSave();
  }

  updateForwardResponses(record, spot, now) {
    for (const sample of this.flowSamples) {
      if (sample.outcome !== 'PENDING' && sample.outcome !== 'WIN' && sample.outcome !== 'LOSS') continue;
      if (!freshSpot(spot, now)) continue;
      const elapsed = Number(spot.tickAt) - Number(sample.signalAt);
      for (const horizon of HORIZONS) {
        const targetAt = Number(sample.signalAt) + horizon.ms;
        if (sample.horizons[horizon.key] || elapsed < horizon.ms
          || targetAt >= Number(sample.windowEnd)
          || Number(spot.tickAt) >= Number(sample.windowEnd)) continue;
        const quote = record?.quotes?.DOWN;
        const quoteFresh = this.currentFreshQuote(record, 'DOWN', now);
        const price = Number(spot.price);
        const anchor = Number(sample.spotAtSignal);
        sample.horizons[horizon.key] = {
          targetMs: horizon.ms,
          observedAt: Number(spot.tickAt),
          actualDelayMs: elapsed,
          btcPrice: price,
          btcMoveUsd: price - anchor,
          btcMovePct: anchor > 0 ? (price - anchor) / anchor * 100 : null,
          polymarketDownBid: quoteFresh ? Number(quote.bestBid) : null,
          polymarketDownAsk: quoteFresh ? Number(quote.bestAsk) : null,
          polymarketUpdatedAt: quoteFresh ? Number(quote.updatedAt) : null,
        };
        this.scheduleLedgerSave();
      }
    }
  }

  async checkFlowResolutions(now) {
    const pending = this.flowSamples.filter((sample) =>
      sample.outcome === 'PENDING' && now >= Number(sample.windowEnd));
    await Promise.all(pending.map(async (sample) => {
      if (this.flowResolutionInFlight.has(sample.marketId)) return;
      const lastAttempt = this.flowResolutionAttempts.get(sample.marketId) || 0;
      if (now - lastAttempt < 10_000) return;
      this.flowResolutionAttempts.set(sample.marketId, now);
      this.flowResolutionInFlight.add(sample.marketId);
      try {
        const market = await this.marketData.getMarket(sample.marketId);
        if (String(market?.id || market?.marketId || '') !== sample.marketId) {
          throw new Error('Resolution market did not match the recorded signal.');
        }
        const winner = this.marketData.resolvedWinner(market);
        if (!winner) return;
        sample.winner = winner;
        sample.outcome = winner === 'DOWN' ? 'WIN' : 'LOSS';
        sample.resolvedAt = now;
        sample.resolvedPrice = Number(market?.lastTradePrice ?? market?.outcomePrices?.[winner]);
        sample.resolvedPriceAt = now;
        if (sample.paperFill) {
          const payout = winner === 'DOWN' ? sample.paperFill.shares : 0;
          sample.netPnl = payout - sample.paperFill.totalCost - sample.paperFill.fees;
        }
        this.scheduleLedgerSave();
      } catch (error) {
        sample.resolutionError = error?.message || 'Official market resolution is not available yet.';
      } finally {
        this.flowResolutionInFlight.delete(sample.marketId);
      }
    }));
  }

  restoreLedger(ledger) {
    if (ledger?.strategyId !== STRATEGY.id
      || ledger?.snapshot?.strategy?.id !== STRATEGY.id) {
      throw new Error('Saved paper ledger belongs to a different CoinGlass flow strategy.');
    }
    FreqAIOpenEntryBot.prototype.restoreLedger.call(this, ledger);
    const snapshot = ledger.snapshot || {};
    this.flowBias = snapshot.flowBias === 'DOWN' ? 'DOWN' : null;
    this.flowLatestEvaluation = snapshot.flowLatestEvaluation || {
      at: this.now(),
      bias: this.flowBias,
      effectiveBias: 'NEUTRAL',
      ready: false,
      reason: 'Waiting for fresh CoinGlass flow after restart.',
      rejectedReason: null,
    };
    this.flowSamples = Array.isArray(snapshot.flowSamples)
      ? snapshot.flowSamples.slice(0, MAX_SAMPLES).map((sample) => structuredClone(sample))
      : [];
    this.flowSequence = Number(snapshot.flowSequence) || this.flowSamples.length;
    this.flowMetrics = {
      transitions: Math.max(0, Number(snapshot.flowMetrics?.transitions) || 0),
      clearedByRebalance: Math.max(0, Number(snapshot.flowMetrics?.clearedByRebalance) || 0),
    };
    this.fractalHistoryReset = snapshot.fractalHistoryReset || null;
    this.scheduleLedgerSave();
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
    ledger.snapshot.fractalHistoryReset = this.fractalHistoryReset || null;
    ledger.snapshot.historyResetRequestId = this.fractalHistoryReset?.requestId || RESET_REQUEST_ID;
    return ledger;
  }

  snapshot() {
    const state = WickReclaimBTCBot.prototype.snapshot.call(this);
    const now = Number(state.now) || this.now();
    const feed = this.coinGlassFeed?.snapshot?.() || {
      provider: 'CoinGlass',
      mode: 'LOCAL_CROSS_EXCHANGE_AGGREGATION',
      status: 'MISSING_API_KEY',
      connected: false,
      dataFresh: false,
      reason: 'COINGLASS_API_KEY is not configured in Railway variables.',
      buckets: [],
      recentEvents: [],
      channelCount: 0,
      exchangeCount: 0,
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
    const completedBuckets = (feed.buckets || []).filter((bucket) => Number(bucket.end) <= now);
    const resolved = this.flowSamples.filter((sample) =>
      (sample.outcome === 'WIN' || sample.outcome === 'LOSS') && sample.paperFill);
    const modeledShares = resolved.reduce((sum, sample) => sum + Number(sample.paperFill?.shares || 0), 0);
    const modeledPnl = resolved.reduce((sum, sample) => sum + Number(sample.netPnl || 0), 0);
    const empiricalWinRate = resolved.length
      ? resolved.filter((sample) => sample.outcome === 'WIN').length / resolved.length : null;
    const estimatedEdgePerShare = resolved.length >= 30 && modeledShares > 0
      ? modeledPnl / modeledShares : null;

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
      confirmBuckets: this.flowSettings.confirmBuckets,
      rebalanceBand: this.flowSettings.rebalanceBand,
      currentBias: this.flowLatestEvaluation?.effectiveBias || 'NEUTRAL',
      ordersEnabled: false,
    };
    state.statusReason = this.flowLatestEvaluation?.reason || 'Waiting for CoinGlass flow.';
    state.flow = {
      mode: 'PAPER_SIGNAL_ONLY',
      ordersEnabled: false,
      source: 'CoinGlass BTC futures trades; local cross-exchange aggregation',
      feed,
      spot: {
        source: 'Binance BTCUSDT 5-minute candle context only',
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
        signalMinUsd: 500_000,
        confirmBuckets: this.flowSettings.confirmBuckets,
        rebalanceBand: this.flowSettings.rebalanceBand,
        configurationSource: 'Railway variables COINGLASS_CONFIRM_BUCKETS / COINGLASS_REBALANCE_BAND',
      },
      signal: publicSignal(this.flowLatestEvaluation),
      completedBuckets: completedBuckets.slice(-24),
      samples: this.flowSamples.slice(0, 100).map((sample) => structuredClone(sample)),
      metrics: {
        totalSamples: this.flowSamples.length,
        resolvedSamples: this.flowSamples.filter((sample) => sample.outcome === 'WIN' || sample.outcome === 'LOSS').length,
        transitions: this.flowMetrics.transitions,
        clearedByRebalance: this.flowMetrics.clearedByRebalance,
        modeledSamples: resolved.length,
        empiricalWinRate,
        estimatedEdgePerShare,
        estimatedEdgeRequiresAtLeast: 30,
        modeledNetPnl: resolved.length >= 30 ? modeledPnl : null,
        modeledShares,
      },
      lastDecision: this.flowLatestEvaluation
        ? { at: this.flowLatestEvaluation.at, side: this.flowLatestEvaluation.effectiveBias, reason: this.flowLatestEvaluation.reason }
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

CoinGlassFlowBTCBot.STRATEGY = STRATEGY;
CoinGlassFlowBTCBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
CoinGlassFlowBTCBot.evaluateFlow = evaluate;
CoinGlassFlowBTCBot.HORIZONS = HORIZONS;
CoinGlassFlowBTCBot.PAPER_SHARES = PAPER_SHARES;
CoinGlassFlowBTCBot._test = { freshSpot, publicSignal };
module.exports = CoinGlassFlowBTCBot;
