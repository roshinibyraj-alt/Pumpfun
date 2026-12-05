'use strict';

const FractalBTCBot = require('./fractal-btc-bot');
const FreqAIOpenEntryBot = require('./freqai-open-entry-bot');
const { STRATEGY, ACTIVE_THRESHOLDS, BASELINE_THRESHOLDS, evaluate } = require('./wick-reclaim-strategy');
const { planVisibleBuy } = require('./wick-reclaim-execution');
const { WickThresholdShadow } = require('./wick-threshold-shadow');

const RESET_REQUEST_ID = 'pumpfun-btc5m-wick-reclaim-loose-reset-v1';
const BASE_SHARES = 100;
const MAX_ENTRY_ASK = 0.40;
const ENTRY_DELAY_MS = 500;
const PENDING_BOOK_TIMEOUT_MS = 5000;

class WickReclaimBTCBot extends FractalBTCBot {
  constructor(options = {}) {
    super({ ...options, initialCapital: options.initialCapital ?? 1000 });
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    this.paperExecutionDelayMs = ENTRY_DELAY_MS;
    this.wickPending = null;
    this.wickWindowStates = {};
    this.wickLatestEvaluation = {
      ready: false,
      side: null,
      reason: 'Waiting for three completed Binance 5-minute candles.',
    };
    this.wickSignal = this.wickLatestEvaluation;
    this.thresholdShadow = new WickThresholdShadow({ now: this.now });
    this.wickResolutionAttempts = new Map();
    this.statusReason = 'Waiting for fresh Binance 5-minute wick data and the current BTC Polymarket market.';
    this.shadowRestingOrders = [];
    this.restingEngine = {
      expire() {},
      reserved() { return 0; },
      available: () => this.availablePaperCash(),
    };
  }

  windowState(windowStart) {
    const key = String(windowStart);
    if (!this.wickWindowStates[key]) {
      this.wickWindowStates[key] = {
        windowStart: Number(windowStart),
        entries: 0,
        status: 'WAITING',
        lastEntryAt: null,
        lastSignal: null,
        reason: 'Waiting for a measured wick and snapback.',
      };
    }
    const keys = Object.keys(this.wickWindowStates).sort((a, b) => Number(a) - Number(b));
    for (const old of keys.slice(0, Math.max(0, keys.length - 100))) delete this.wickWindowStates[old];
    return this.wickWindowStates[key];
  }

  latestEntryForWindow(market) {
    if (!market) return null;
    const marketId = String(market.id || market.slug);
    return this.shadowEntries.find(entry =>
      entry.thresholdPct === 58
      && entry.marketId === marketId
      && Number(entry.windowStart) === Number(market.start));
  }

  currentSpotSnapshot() {
    try {
      return this.binanceFeed?.snapshot?.() || null;
    } catch (error) {
      return {
        status: 'ERROR',
        historyStatus: 'ERROR',
        error: error?.message || 'Could not read the Binance spot feed.',
      };
    }
  }

  processShadowEntries(record, side, quote, sequence) {
    // Base polling visits UP and DOWN separately. Evaluate the shared BTC
    // candle once per bot tick, while keeping both books available to fills.
    if (side !== 'UP') return;

    const now = this.now();
    const market = record?.market;
    const spot = this.currentSpotSnapshot();
    if (!market || record.marketStatus !== 'OPEN'
      || now < Number(market.start) || now >= Number(market.end)) {
      if (this.wickPending) this.wickPending = null;
      this.wickLatestEvaluation = {
        ready: false, side: null, at: now,
        reason: 'Waiting for the current open BTC 5-minute market.',
      };
      return;
    }

    const signal = evaluate({ spot, windowStart: Number(market.start), now });
    this.wickLatestEvaluation = signal;
    this.wickSignal = signal;
    const state = this.windowState(market.start);
    state.lastSignal = signal.ready ? { side: signal.side, setup: signal.setup, at: now } : null;

    const comparisonChanged = this.thresholdShadow.consider({
      spot,
      market,
      record,
      activeSignal: signal,
      activeCash: this.availablePaperCash(),
      now,
    });
    if (comparisonChanged) this.scheduleLedgerSave();

    const priorEntry = this.latestEntryForWindow(market);
    if (priorEntry) {
      this.wickPending = null;
      state.entries = 1;
      state.status = ['OPEN', 'PENDING_RESOLUTION'].includes(priorEntry.status)
        ? 'HOLDING' : 'USED';
      state.lastEntryAt = Number(priorEntry.entryAt);
      state.reason = signal.ready && signal.side !== priorEntry.side
        ? `Holding ${priorEntry.side} to official resolution; opposite ${signal.side} wick is informational only.`
        : `One entry was used this window; holding ${priorEntry.side} to official resolution.`;
      this.statusReason = state.reason;
      record.wickSignal = signal;
      record.wickDecision = {
        action: 'HOLD',
        at: now,
        side: priorEntry.side,
        signalSide: signal.side || null,
        reason: state.reason,
      };
      return;
    }

    if (this.wickPending && Number(this.wickPending.windowStart) !== Number(market.start)) {
      this.wickPending = null;
    }

    const pending = this.wickPending;
    if (pending && Number(pending.windowStart) === Number(market.start)) {
      const pendingQuote = record.quotes?.[pending.side];
      if (!signal.ready || signal.side !== pending.side) {
        this.wickPending = null;
        state.status = 'PENDING_CANCELLED';
        state.reason = 'Wick setup faded during the 500 ms execution delay; no order was assumed.';
        this.statusReason = state.reason;
        record.wickDecision = { action: 'WAIT', at: now, side: pending.side, reason: state.reason };
        this.scheduleLedgerSave();
        return;
      }
      if (now < pending.dueAt) {
        state.status = 'ENTRY_PENDING';
        state.reason = 'Wick setup is valid; waiting for the 500 ms submission delay.';
        this.statusReason = state.reason;
        record.wickDecision = {
          action: 'PENDING', at: now, side: pending.side, dueAt: pending.dueAt, reason: state.reason,
        };
        return;
      }
      const postLatencyBook = this.currentFreshQuote(record, pending.side, now)
        && Number.isFinite(Number(pendingQuote?.updatedAt))
        && Number(pendingQuote.updatedAt) > Number(pending.bookAt)
        && Number(pendingQuote.updatedAt) >= Number(pending.dueAt);
      if (!postLatencyBook) {
        if (now - pending.requestedAt <= PENDING_BOOK_TIMEOUT_MS) {
          state.status = 'WAITING_FOR_POST_LATENCY_BOOK';
          state.reason = 'Waiting for a fresh matching Polymarket book received after the 500 ms delay.';
          this.statusReason = state.reason;
          record.wickDecision = { action: 'PENDING', at: now, side: pending.side, reason: state.reason };
          return;
        }
        this.wickPending = null;
        state.status = 'NO_FRESH_BOOK';
        state.reason = 'No fresh post-latency book arrived; no fill was assumed.';
        this.statusReason = state.reason;
        record.wickDecision = { action: 'WAIT', at: now, side: pending.side, reason: state.reason };
        this.scheduleLedgerSave();
        return;
      }
      if (!(Number(pendingQuote.bestAsk) < MAX_ENTRY_ASK)) {
        this.wickPending = null;
        state.status = 'PRICE_GATE_BLOCKED';
        state.reason = `${pending.side} ask reached $0.40 during latency; only asks strictly below $0.40 qualify.`;
        this.statusReason = state.reason;
        record.wickDecision = {
          action: 'WAIT', at: now, side: pending.side,
          bestAsk: Number(pendingQuote.bestAsk), reason: state.reason,
        };
        this.scheduleLedgerSave();
        return;
      }
      this.executeEntry(record, market, state, pending, pendingQuote, signal, now);
      return;
    }

    if (state.entries >= STRATEGY.maxEntriesPerWindow) {
      state.status = 'WINDOW_USED';
      state.reason = 'One entry was already used this 5-minute window; no re-entry or reversal is allowed.';
      this.statusReason = state.reason;
      record.wickDecision = { action: 'WAIT', at: now, reason: state.reason };
      return;
    }
    if (!signal.ready) {
      state.status = 'WAITING_FOR_WICK';
      state.reason = signal.reason || 'Waiting for a measured BTC wick and snapback.';
      this.statusReason = state.reason;
      record.wickDecision = {
        action: 'WAIT', at: now, signalSide: signal.side || null, reason: state.reason,
      };
      return;
    }
    if (!this.currentFreshQuote(record, signal.side, now)) {
      state.status = 'WAITING_FOR_BOOK';
      state.reason = `${signal.side} wick setup is valid; waiting for a fresh matching Polymarket book.`;
      this.statusReason = state.reason;
      record.wickDecision = { action: 'WAIT', at: now, side: signal.side, reason: state.reason };
      return;
    }
    const signalQuote = record.quotes[signal.side];
    if (!(Number(signalQuote.bestAsk) < MAX_ENTRY_ASK)) {
      state.status = 'PRICE_GATE_BLOCKED';
      state.reason = `${signal.side} wick setup is valid, but the best ask is not strictly below $0.40.`;
      this.statusReason = state.reason;
      record.wickDecision = {
        action: 'WAIT', at: now, side: signal.side,
        bestAsk: Number(signalQuote.bestAsk), reason: state.reason,
      };
      return;
    }

    this.wickPending = {
      windowStart: Number(market.start),
      marketId: String(market.id || market.slug),
      side: signal.side,
      requestedAt: now,
      dueAt: now + ENTRY_DELAY_MS,
      bookAt: Number(signalQuote.updatedAt),
      signalId: signal.signalId,
    };
    state.status = 'ENTRY_PENDING';
    state.reason = `${signal.side} wick setup and ask below $0.40; waiting 500 ms before a visible-depth fill.`;
    this.statusReason = state.reason;
    record.wickDecision = {
      action: 'PENDING', at: now, side: signal.side,
      dueAt: this.wickPending.dueAt, reason: state.reason,
    };
    this.scheduleLedgerSave();
  }

  executeEntry(record, market, state, pending, quote, signal, now) {
    const plan = planVisibleBuy({
      record,
      side: pending.side,
      now,
      cash: this.availablePaperCash(),
      requestedShares: BASE_SHARES,
      maxAsk: MAX_ENTRY_ASK,
    });
    this.wickPending = null;
    if (!plan) {
      state.status = 'NO_VISIBLE_FILL';
      state.reason = 'No affordable visible shares strictly below $0.40, or the market fee schedule is unavailable.';
      this.statusReason = state.reason;
      record.wickDecision = { action: 'WAIT', at: now, side: pending.side, reason: state.reason };
      this.scheduleLedgerSave();
      return;
    }

    const fillId = `wick-${Number(market.start)}-${++this.shadowSequence}`;
    const entry = {
      id: fillId,
      thresholdPct: 58,
      strategyId: STRATEGY.id,
      marketId: String(market.id || market.slug),
      marketSlug: market.slug || null,
      marketTitle: market.title || null,
      tokenId: String(market.tokens?.[pending.side] || ''),
      asset: 'BTC',
      timeframe: '5m',
      side: pending.side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      entryAt: now,
      placedAt: pending.requestedAt,
      filledAt: now,
      entryPrice: plan.entryPrice,
      requestedShares: plan.requestedShares,
      shares: plan.shares,
      originalShares: plan.shares,
      filledShares: plan.shares,
      remainingShares: 0,
      cancelledShares: plan.unfilledShares,
      totalCost: plan.totalCost,
      fees: plan.fees,
      feeRate: plan.feeRate,
      feeExponent: plan.feeExponent,
      fills: plan.fills,
      execution: 'TAKER',
      action: 'BUY_TAKER',
      signalSource: 'BINANCE_BTCUSDT_LIVE_5M_WICK_RECLAIM',
      wickSignal: {
        signalId: signal.signalId,
        reason: signal.reason,
        setup: signal.setup,
        referenceRange: signal.referenceRange,
        bias: signal.bias,
        spotPrice: signal.spotPrice,
      },
      orderStatus: plan.status,
      status: 'OPEN',
      markBid: Number.isFinite(Number(quote.bestBid)) ? Number(quote.bestBid) : null,
      markUpdatedAt: quote.updatedAt,
      markStatus: Number.isFinite(Number(quote.bestBid)) ? 'LIVE' : 'WAITING_FOR_MARK',
      unrealizedPnl: Number.isFinite(Number(quote.bestBid))
        ? Number(quote.bestBid) * plan.shares - plan.totalCost - plan.fees : null,
      realizedPnl: null,
      exitPrice: null,
      exitPayout: null,
      exitReason: null,
      fillRule: 'After a valid live wick signal, a fresh ask below $0.40, and 500 ms latency, sweep only visible asks strictly below $0.40. Polymarket market fees are charged; partial depth is recorded; hold to official resolution.',
    };

    this.shadowEntries.unshift(entry);
    this.shadowEntries = this.shadowEntries.slice(0, 10_000);
    this.shadowTotals[58].entries += 1;
    this.shadowTotals[58].fees += plan.fees;
    this.lastDecision = {
      side: pending.side,
      at: now,
      source: 'BINANCE_BTCUSDT_LIVE_5M_WICK_RECLAIM',
      signalId: signal.signalId,
      setup: signal.setup,
      requestedShares: plan.requestedShares,
      filledShares: plan.shares,
      fillPrice: plan.entryPrice,
      windowStart: Number(market.start),
    };
    state.entries = 1;
    state.status = 'HOLDING';
    state.lastEntryAt = now;
    state.reason = `${pending.side} filled ${plan.shares.toFixed(2)} / ${BASE_SHARES} shares at $${plan.entryPrice.toFixed(4)}; fees $${plan.fees.toFixed(4)}. Holding to resolution.`;
    this.statusReason = state.reason;
    record.triggeredSide = pending.side;
    if (record.sideStates?.[pending.side]) {
      Object.assign(record.sideStates[pending.side], {
        entryConsumed: true,
        orderId: fillId,
        orderStatus: plan.status,
        requestedShares: BASE_SHARES,
        filledShares: plan.shares,
        reason: state.reason,
      });
    }
    record.wickDecision = {
      action: 'BOUGHT',
      at: now,
      side: pending.side,
      positionId: fillId,
      shares: plan.shares,
      entryPrice: plan.entryPrice,
      reason: state.reason,
    };
    this.log(state.reason, {
      type: plan.status === 'FILLED' ? 'WICK_BUY' : 'WICK_BUY_PARTIAL',
      asset: 'BTC',
      timeframe: '5m',
      side: pending.side,
      now,
    });
    this.scheduleLedgerSave();
  }

  observeRecordMarks(record, now = this.now()) {
    const market = record?.market;
    if (!market) return;
    for (const entry of this.shadowEntries) {
      if (entry.status !== 'OPEN'
        || entry.marketId !== String(market.id || market.slug)
        || Number(entry.windowStart) !== Number(market.start)) continue;
      const quote = record.quotes?.[entry.side];
      if (!quote || !this.currentFreshQuote(record, entry.side, now)) continue;
      const bid = Number(quote.bestBid);
      if (!Number.isFinite(bid) || bid < 0 || bid > 1) continue;
      entry.markBid = bid;
      entry.markUpdatedAt = Number(quote.updatedAt);
      entry.markStatus = 'LIVE';
      entry.unrealizedPnl = bid * entry.shares - entry.totalCost - entry.fees;
    }
    // There is deliberately no TP, SL, opposite-wick exit, or reversal here.
  }

  maybeSwitchEntryMode() {
    return false;
  }

  settleMarket(marketId, winner, now) {
    FreqAIOpenEntryBot.prototype.settleMarket.call(this, marketId, winner, now);
    this.thresholdShadow.settleMarket(marketId, winner, now);
    this.scheduleLedgerSave();
  }

  async checkResolutions(now) {
    await FreqAIOpenEntryBot.prototype.checkResolutions.call(this, now);
    const shadow = this.thresholdShadow.state;
    if (!shadow) return;
    for (const position of shadow.account.positions) {
      if (now < Number(position.windowEnd)) continue;
      position.status = 'PENDING_RESOLUTION';
      const marketId = String(position.marketId);
      if (this.wickResolutionAttempts.has(marketId)
        && now - this.wickResolutionAttempts.get(marketId) < 10_000) continue;
      this.wickResolutionAttempts.set(marketId, now);
      try {
        const market = await this.marketData.getMarket(marketId);
        if (String(market?.id || market?.marketId || '') !== marketId) {
          throw new Error('Baseline shadow resolution market mismatch.');
        }
        const winner = this.marketData.resolvedWinner(market);
        if (winner) this.thresholdShadow.settleMarket(marketId, winner, now);
      } catch (error) {
        position.resolutionError = error?.message || 'Baseline shadow resolution is not available yet.';
      }
    }
  }

  restoreLedger(ledger) {
    if (ledger?.strategyId !== STRATEGY.id
      || ledger?.snapshot?.strategy?.id !== STRATEGY.id) {
      throw new Error('Saved paper ledger belongs to a different root strategy.');
    }
    FreqAIOpenEntryBot.prototype.restoreLedger.call(this, ledger);
    this.wickWindowStates = structuredClone(ledger.snapshot.wickWindowStates || {});
    this.wickPending = null;
    this.wickLatestEvaluation = ledger.snapshot.wickLatestEvaluation || {
      ready: false, side: null, reason: 'Waiting for live wick evaluation.',
    };
    this.wickSignal = this.wickLatestEvaluation;
    this.fractalHistoryReset = ledger.snapshot.fractalHistoryReset || null;
    this.thresholdShadow.restore(ledger.snapshot.wickThresholdComparison || null);
    this.wickResolutionAttempts = new Map();
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    this.scheduleLedgerSave();
  }

  exportLedger() {
    const ledger = FreqAIOpenEntryBot.prototype.exportLedger.call(this);
    ledger.strategyId = STRATEGY.id;
    ledger.snapshot.strategy = { ...STRATEGY };
    ledger.snapshot.wickWindowStates = structuredClone(this.wickWindowStates);
    ledger.snapshot.wickLatestEvaluation = this.wickLatestEvaluation;
    ledger.snapshot.wickPending = null;
    ledger.snapshot.wickThresholdComparison = this.thresholdShadow.serialize();
    ledger.snapshot.fractalHistoryReset = this.fractalHistoryReset || null;
    ledger.snapshot.historyResetRequestId = this.fractalHistoryReset?.requestId || RESET_REQUEST_ID;
    return ledger;
  }

  snapshot() {
    const state = FreqAIOpenEntryBot.prototype.snapshot.call(this);
    const now = Number(state.now) || this.now();
    const record = this.records.get('BTC:5m');
    const market = record?.market || null;
    const spot = this.currentSpotSnapshot();
    const windowState = market ? this.wickWindowStates[String(market.start)] || null : null;
    const quoteSummary = Object.fromEntries(['UP', 'DOWN'].map(side => {
      const quote = record?.quotes?.[side];
      return [side, quote ? {
        bestBid: quote.bestBid ?? null,
        bestAsk: quote.bestAsk ?? null,
        updatedAt: quote.updatedAt ?? null,
        tokenId: quote.tokenId ?? null,
      } : null];
    }));
    state.mode = 'DEMO';
    state.strategy = { ...STRATEGY };
    state.statusReason = this.statusReason;
    state.scanner = {
      ...state.scanner,
      assets: ['BTC'],
      timeframes: ['5m'],
      totalMarkets: 1,
      marketData: 'Binance BTCUSDT 5m spot candles for signals; Polymarket CLOB books, fees and official resolutions for paper execution.',
    };
    delete state.freqai;
    delete state.fractal;
    delete state.shadowTiers;
    delete state.shadowRestingOrders;
    delete state.restingOrderSummary;
    delete state.shadowTakerOrders;
    delete state.takerOrderSummary;
    state.shadowRestingOrders = [];
    state.restingOrderSummary = {
      active: 0,
      reservedCash: 0,
      availableCash: this.availablePaperCash(),
    };
    state.wick = {
      source: 'BINANCE_BTCUSDT',
      status: this.wickLatestEvaluation?.ready ? 'SIGNAL' : 'WAITING',
      reason: this.wickLatestEvaluation?.reason || this.statusReason,
      activeThresholds: { ...ACTIVE_THRESHOLDS },
      baselineThresholds: { ...BASELINE_THRESHOLDS },
      baseShares: BASE_SHARES,
      maxEntryAsk: MAX_ENTRY_ASK,
      submissionLatencyMs: ENTRY_DELAY_MS,
      entryCutoffSeconds: 0,
      maxEntriesPerWindow: 1,
      maxReversalsPerWindow: 0,
      exits: STRATEGY.exits,
      spot,
      signal: this.wickLatestEvaluation,
      pending: this.wickPending,
      currentWindow: market ? {
        id: String(market.id || market.slug),
        slug: market.slug || null,
        start: Number(market.start),
        end: Number(market.end),
        title: market.title || null,
        secondsElapsed: Math.max(0, Math.floor((now - Number(market.start)) / 1000)),
        secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
        status: record.marketStatus,
        decision: record.wickDecision || null,
        windowState,
        quotes: quoteSummary,
      } : null,
    };
    state.thresholdComparison = this.thresholdShadow.snapshot(this.shadowEntries, now);
    state.ledgerReset = this.fractalHistoryReset || null;
    state.historyResetRequestId = this.fractalHistoryReset?.requestId || RESET_REQUEST_ID;
    state.currentDecision = this.lastDecision;
    return state;
  }
}

WickReclaimBTCBot.STRATEGY = STRATEGY;
WickReclaimBTCBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
WickReclaimBTCBot.evaluate = evaluate;
WickReclaimBTCBot._test = { ACTIVE_THRESHOLDS, BASELINE_THRESHOLDS, planVisibleBuy };

module.exports = WickReclaimBTCBot;
