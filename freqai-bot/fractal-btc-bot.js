'use strict';

const TakerBot = require('./freqai-taker-btc-bot');
const Selector = require('./fractal-selector');
const { isFresh } = require('./freqai-open-entry-utils');
const EPS = 1e-8;
const ENTRY_MODE = Object.freeze({
  FOLLOW_SIGNAL: 'FOLLOW_SIGNAL',
  OPPOSITE_SIGNAL: 'OPPOSITE_SIGNAL',
});
const MODE_SWITCH_PROFIT_TARGET = 150;
const STRATEGY = Object.freeze({
  id: 'pumpfun-btc5m-fractal1m-alt150-follow-first-v4',
  name: 'BTC 5m · $150 alternating fractal-side strategy',
  version: 4,
  mode: 'PAPER ONLY',
  market: 'BTC Up/Down 5-minute market.',
  signal: 'Binance 1-minute candles. Confirmed five-candle Williams fractals with EMA/ATR trend breakouts, retests or range failed-breakouts.',
  entry: 'Start by following the latest confirmed fractal direction. After each $150 of additional realized net P&L since the last mode switch, alternate between following and opposing the signal. Open P&L does not count.',
  execution: 'Paper-only taker sweep of fresh ask levels on the selected signal side after 500 ms; sweep to the 50-share target, including levels at or above $0.50, and record actual prices and fees.',
  costGuard: 'The selected side must first trigger with a fresh best ask strictly below $0.50. After the trigger and 500 ms fresh-book check, $0.50 is not a fill cap: sweep successive ask levels to the 50-share target, so VWAP may exceed $0.50. Visible ask depth and available paper cash still bound fills; entry fees are charged.',
  exits: 'Fresh best bid >= $0.99 credits a modeled $1/share TP; best bid <= $0.01 closes at a modeled $0/share SL. Otherwise hold for official resolution. No exit fee is charged.',
  cadence: 'The signal direction persists across windows until a confirmed opposite signal appears. Entry mode starts at FOLLOW_SIGNAL and alternates after each $150 of realized net P&L since the last switch; unrealized P&L is excluded.',
  sizing: '50 shares requested per signal, subject to available cash and visible ask depth.',
  takeProfitBid: 0.99,
  takeProfitPayoutPerShare: 1,
  stopLossBid: 0.01,
  stopLossPayoutPerShare: 0,
  targetShares: Selector.CONFIG.targetShares,
  maxEntriesPerWindow: Selector.CONFIG.maxEntriesPerWindow,
  submissionLatencyMs: Selector.CONFIG.submissionLatencyMs,
  entryTriggerPrice: Selector.CONFIG.entryTriggerPrice,
  maxSpread: null,
  signalPersistence: 'UNTIL_OPPOSITE_CONFIRMED_SIGNAL',
  signalToExecutionSide: 'FOLLOW_FIRST_ALTERNATE_EVERY_150_REALIZED_NET',
  entryModeCycle: Object.freeze({
    startMode: ENTRY_MODE.FOLLOW_SIGNAL,
    modes: Object.freeze([ENTRY_MODE.FOLLOW_SIGNAL, ENTRY_MODE.OPPOSITE_SIGNAL]),
    profitTarget: MODE_SWITCH_PROFIT_TARGET,
    profitBasis: 'REALIZED_NET_PNL_AFTER_ENTRY_FEES',
    openPnlCounts: false,
  }),
  strictBelowAskPrice: Selector.CONFIG.entryTriggerPrice,
  referenceAlignmentRequired: false,
  warning: 'Unproven paper-only strategy. Binance 1-minute candles are the signal source. TP payout is modeled, not a guaranteed executable sale.',
});

function knownFeeConfig(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = market?.feeSchedule?.exponent == null ? 1 : Number(market.feeSchedule.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate < 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

function executionSideForSignal(signalSide, mode = ENTRY_MODE.FOLLOW_SIGNAL) {
  if (!['UP', 'DOWN'].includes(signalSide)) return null;
  if (mode === ENTRY_MODE.FOLLOW_SIGNAL) return signalSide;
  if (mode === ENTRY_MODE.OPPOSITE_SIGNAL) return signalSide === 'UP' ? 'DOWN' : 'UP';
  return null;
}

function planEntry(record, side, cash, requestedShares = Selector.CONFIG.targetShares) {
  const market = record?.market, quote = record?.quotes?.[side];
  const feeConfig = knownFeeConfig(market);
  if (!market || !quote || !feeConfig || !Number.isFinite(cash) || cash <= 0
    || !Array.isArray(quote.asks)) return null;
  let remaining = requestedShares, cost = 0, fees = 0;
  const fills = [];
  for (const level of [...quote.asks].sort((a, b) => Number(a.price) - Number(b.price))) {
    const price = Number(level.price), available = Number(level.size);
    if (!(price > 0 && price < 1)
      || !Number.isFinite(available) || available <= 0) continue;
    const feePerShare = feeConfig.rate * (price * (1 - price)) ** feeConfig.exponent;
    const shares = Math.floor(Math.min(remaining, available,
      Math.max(0, cash - cost - fees - 0.00001) / (price + feePerShare)) * 1e6) / 1e6;
    if (shares <= EPS) continue;
    const fee = Number((shares * feePerShare).toFixed(5));
    fills.push({ price, shares, fee, liquidity: 'TAKER' });
    cost += shares * price;
    fees += fee;
    remaining -= shares;
    if (remaining <= EPS) break;
  }
  const shares = requestedShares - remaining;
  if (shares <= EPS || cost + fees > cash + EPS) return null;
  return {
    requestedShares,
    shares,
    unfilledShares: Math.max(0, remaining),
    totalCost: cost,
    fees,
    entryPrice: cost / shares,
    feeRate: feeConfig.rate,
    feeExponent: feeConfig.exponent,
    fills,
    status: remaining > EPS ? 'PARTIALLY_FILLED' : 'FILLED',
  };
}

class FractalBTCBot extends TakerBot {
  constructor(options = {}) {
    super({ ...options, initialCapital: options.initialCapital ?? 1000 });
    this.strategyId = STRATEGY.id;
    this.strategyDefinition = STRATEGY;
    this.paperExecutionDelayMs = Selector.CONFIG.submissionLatencyMs;
    this.fractalWindows = {};
    this.fractalOrders = [];
    this.fractalOrderSequence = 0;
    this.fractalSignalLog = [];
    this.fractalPending = null;
    this.fractalActiveSignal = null;
    this.fractalEntryMode = ENTRY_MODE.FOLLOW_SIGNAL;
    this.fractalModeCycleStartRealizedPnl = 0;
    this.fractalModeSwitchCount = 0;
    this.fractalModeSwitches = [];
    this.fractalLatestEvaluation = { action: 'SKIP', reason: 'Waiting for completed Binance 1-minute candles.' };
    this.fractalSignal = { action: 'SKIP', reason: 'Waiting for completed Binance 1-minute candles.' };
    this.fractalHistoryReset = null;
    this.fractalTickInFlight = false;
    this.statusReason = 'Waiting for 35 consecutive completed Binance 1-minute candles and a confirmed fractal signal.';
  }

  setMarketDataHelpers({ binanceFeed, freqaiWorker } = {}) {
    super.setMarketDataHelpers({ binanceFeed, freqaiWorker });
  }

  getSignal(now = this.now()) {
    return Selector.evaluate(this.binanceFeed?.fractalCandles || [], now);
  }

  maybeSwitchEntryMode(now = this.now()) {
    const realizedPnl = Number(this.shadowTotals?.[58]?.realizedPnl) || 0;
    const profitSinceSwitch = realizedPnl - this.fractalModeCycleStartRealizedPnl;
    if (profitSinceSwitch + EPS < MODE_SWITCH_PROFIT_TARGET) return false;

    const fromMode = this.fractalEntryMode;
    const toMode = fromMode === ENTRY_MODE.FOLLOW_SIGNAL
      ? ENTRY_MODE.OPPOSITE_SIGNAL
      : ENTRY_MODE.FOLLOW_SIGNAL;
    this.fractalEntryMode = toMode;
    this.fractalModeCycleStartRealizedPnl = realizedPnl;
    this.fractalModeSwitchCount += 1;
    this.fractalModeSwitches.unshift({
      at: now,
      fromMode,
      toMode,
      realizedPnl,
      profitSinceSwitch,
      target: MODE_SWITCH_PROFIT_TARGET,
    });
    this.fractalModeSwitches = this.fractalModeSwitches.slice(0, 100);
    this.log(
      `Realized net profit since the last mode switch reached $${profitSinceSwitch.toFixed(2)}; now ${toMode === ENTRY_MODE.FOLLOW_SIGNAL ? 'following' : 'opposing'} the fractal signal.`,
      { type: 'ENTRY_MODE_SWITCH', asset: 'BTC', timeframe: '5m', now },
    );
    this.scheduleLedgerSave();
    return true;
  }

  currentFreshQuote(record, side, now) {
    const market = record?.market, quote = record?.quotes?.[side];
    return !!market && !!quote && isFresh(quote, now)
      && (!quote.tokenId || String(quote.tokenId) === String(market.tokens?.[side]))
      && (!quote.marketId || String(quote.marketId) === String(market.id || market.slug))
      && (quote.windowStart == null || Number(quote.windowStart) === Number(market.start));
  }

  windowState(windowStart) {
    const key = String(windowStart);
    if (!this.fractalWindows[key]) this.fractalWindows[key] = { count: 0, attempts: [] };
    return this.fractalWindows[key];
  }

  cancelPending(reason, now = this.now()) {
    const pending = this.fractalPending;
    if (!pending) return;
    const wasSubmitted = !!pending.orderId;
    const window = this.windowState(pending.windowStart);
    const attempt = wasSubmitted && window.attempts.find(a => a.signalId === pending.signalId);
    if (attempt) Object.assign(attempt, { status: 'CANCELLED', cancelledAt: now, reason });
    const row = this.fractalOrders.find(o => o.id === pending.orderId);
    if (row) Object.assign(row, { status: 'CANCELLED', cancelledAt: now, reason });
    this.log(`${pending.side} entry wait cleared: ${reason}`, {
      type: wasSubmitted ? 'FRACTAL_ORDER_CANCELLED' : 'FRACTAL_ENTRY_WAIT_CLEARED',
      asset: 'BTC', timeframe: '5m', side: pending.side, now,
    });
    this.fractalPending = null;
    this.scheduleLedgerSave();
  }

  rememberSignal(signal) {
    if (!signal || signal.action === 'SKIP' || !signal.id
      || this.fractalSignalLog.some(row => row.id === signal.id)) return;
    this.fractalSignalLog.unshift({ ...signal });
    this.fractalSignalLog = this.fractalSignalLog.slice(0, 100);
  }

  setActiveSignal(signal, now = this.now()) {
    if (signal && ['UP', 'DOWN'].includes(signal.action) && signal.id) {
      const sameDirection = this.fractalActiveSignal?.action === signal.action;
      this.fractalActiveSignal = {
        ...signal,
        activeSince: sameDirection
          ? Number(this.fractalActiveSignal.activeSince ?? this.fractalActiveSignal.at ?? signal.at)
          : Number(signal.at ?? now),
      };
      this.rememberSignal(signal);
    }
    if (this.fractalActiveSignal) {
      const opposite = this.fractalActiveSignal.action === 'UP' ? 'DOWN' : 'UP';
      this.fractalSignal = {
        ...this.fractalActiveSignal,
        active: true,
        reason: `${this.fractalActiveSignal.action} remains active until a confirmed ${opposite} signal appears.`,
      };
    } else {
      this.fractalSignal = signal || { action: 'SKIP', reason: 'Waiting for the first confirmed fractal signal.' };
    }
  }

  hasTriggerAsk(record, side, now = this.now()) {
    if (!this.currentFreshQuote(record, side, now)) return false;
    return (record.quotes[side].asks || []).some(level => {
      const price = Number(level.price), size = Number(level.size);
      return price > 0 && price < Selector.CONFIG.entryTriggerPrice
        && Number.isFinite(size) && size > 0;
    });
  }

  processShadowEntries(record) {
    const now = this.now(), market = record?.market;
    if (!market || record.marketStatus !== 'OPEN' || now < Number(market.start) || now >= Number(market.end)) {
      if (this.fractalPending) this.cancelPending('The five-minute market is no longer open.', now);
      return;
    }

    this.maybeSwitchEntryMode(now);
    const observed = this.getSignal(now);
    this.fractalLatestEvaluation = observed || { action: 'SKIP', reason: 'No new signal evaluation.' };
    this.setActiveSignal(observed, now);
    const signal = this.fractalActiveSignal;
    if (!signal) {
      if (this.fractalPending) this.cancelPending('No active direction is available.', now);
      this.statusReason = observed?.reason || 'Waiting for the first confirmed fractal signal.';
      return;
    }

    const signalSide = signal.action;
    const entryMode = this.fractalEntryMode;
    const side = executionSideForSignal(signalSide, entryMode);
    if (!side) {
      this.statusReason = 'Waiting for a valid UP or DOWN signal before selecting the entry side.';
      return;
    }
    const window = this.windowState(market.start);
    if (this.fractalPending && (this.fractalPending.windowStart !== Number(market.start)
      || this.fractalPending.signalId !== signal.id || this.fractalPending.side !== side
      || this.fractalPending.entryMode !== entryMode)) {
      this.cancelPending('The signal or entry mode changed before execution.', now);
      return;
    }
    if (!this.fractalPending && window.attempts.some(a => a.signalId === signal.id)) {
      this.statusReason = `The active ${signalSide} signal already used its BUY ${side} request in this window.`;
      return;
    }
    if (!this.fractalPending && window.count >= Selector.CONFIG.maxEntriesPerWindow) {
      this.statusReason = 'This window has reached its three-order limit.';
      return;
    }

    if (!this.fractalPending) {
      if (!this.hasTriggerAsk(record, side, now)) {
        this.statusReason = `${signalSide} signal active; ${entryMode === ENTRY_MODE.FOLLOW_SIGNAL ? 'following' : 'opposing'} it by buying ${side}; waiting for a fresh ask strictly below $0.50 to trigger.`;
        return;
      }
      this.fractalPending = {
        windowStart: Number(market.start),
        marketId: String(market.id || market.slug),
        side,
        signalSide,
        entryMode,
        signalId: signal.id,
        setup: signal.setup,
        requestedAt: now,
        dueAt: now + this.paperExecutionDelayMs,
        expiresAt: now + 5000,
        triggerPrice: Selector.CONFIG.entryTriggerPrice,
        triggerAsk: Number(record.quotes[side].bestAsk),
        signal,
      };
      this.statusReason = `${signalSide} signal active; ${entryMode === ENTRY_MODE.FOLLOW_SIGNAL ? 'following' : 'opposing'} it; trigger reached below $0.50. Confirming a fresh book after 500 ms, then sweeping ask levels to 50 shares.`;
      this.scheduleLedgerSave();
      return;
    }

    const pending = this.fractalPending;
    if (now > pending.expiresAt) {
      this.cancelPending('No suitable post-latency order book arrived within five seconds.', now);
      return;
    }
    if (now < pending.dueAt) return;
    if (!this.currentFreshQuote(record, side, now)
      || !Number.isFinite(Number(record.quotes[side].updatedAt))
      || Number(record.quotes[side].updatedAt) < pending.dueAt) {
      this.statusReason = 'Waiting for a fresh matching-token order book received after the 500 ms delay.';
      return;
    }

    const fill = planEntry(record, side, this.availablePaperCash());
    if (!fill) {
      this.statusReason = knownFeeConfig(market) == null
        ? 'Entry paused: the market fee schedule is unavailable.'
        : 'Waiting for eligible visible depth and available paper cash.';
      return;
    }

    const orderId = `fractal-request-${++this.fractalOrderSequence}`;
    const attempt = {
      signalId: signal.id,
      side,
      setup: signal.setup,
      status: fill.status,
      requestedAt: pending.requestedAt,
      executedAt: now,
      requestedShares: Selector.CONFIG.targetShares,
      filledShares: fill.shares,
    };
    window.attempts.push(attempt);
    window.count = window.attempts.length;
    this.fractalOrders.unshift({
      id: orderId,
      windowStart: Number(market.start),
      marketId: String(market.id || market.slug),
      side,
      signalSide,
      entryMode,
      signalId: signal.id,
      setup: signal.setup,
      requestedShares: Selector.CONFIG.targetShares,
      filledShares: fill.shares,
      status: fill.status,
      requestedAt: pending.requestedAt,
      dueAt: pending.dueAt,
      executedAt: now,
      averagePrice: fill.entryPrice,
      triggerPrice: Selector.CONFIG.entryTriggerPrice,
      triggerAsk: pending.triggerAsk,
      fees: fill.fees,
      cancelledShares: fill.unfilledShares,
    });
    this.fractalOrders = this.fractalOrders.slice(0, 500);

    const entry = {
      id: `fractal-${Number(market.start)}-${++this.shadowSequence}`,
      thresholdPct: 58,
      strategyId: STRATEGY.id,
      marketId: String(market.id || market.slug),
      marketSlug: market.slug || null,
      marketTitle: market.title || null,
      tokenId: String(market.tokens?.[side] || ''),
      asset: 'BTC',
      timeframe: '5m',
      side,
      signalSide,
      entryMode,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      entryAt: now,
      placedAt: pending.requestedAt,
      filledAt: now,
      entryPrice: fill.entryPrice,
      requestedShares: fill.requestedShares,
      shares: fill.shares,
      originalShares: fill.shares,
      filledShares: fill.shares,
      remainingShares: 0,
      cancelledShares: fill.unfilledShares,
      totalCost: fill.totalCost,
      fees: fill.fees,
      feeRate: fill.feeRate,
      feeExponent: fill.feeExponent,
      fills: fill.fills.map(f => ({ ...f, at: now })),
      execution: 'TAKER',
      action: 'BUY_TAKER',
      signalSource: 'WILLIAMS_FRACTAL_1M',
      fractalSignal: signal,
      orderStatus: fill.status,
      status: 'OPEN',
      markBid: Number.isFinite(Number(record.quotes[side].bestBid))
        ? Number(record.quotes[side].bestBid) : null,
      markUpdatedAt: record.quotes[side].updatedAt,
      markStatus: Number.isFinite(Number(record.quotes[side].bestBid)) ? 'LIVE' : 'WAITING_FOR_MARK',
      unrealizedPnl: Number.isFinite(Number(record.quotes[side].bestBid))
        ? Number(record.quotes[side].bestBid) * fill.shares - fill.totalCost - fill.fees : null,
      realizedPnl: null,
      exitPrice: null,
      exitPayout: null,
      exitReason: null,
      entryTriggerPrice: Selector.CONFIG.entryTriggerPrice,
      triggerAsk: pending.triggerAsk,
      fillRule: `After a strict below-$0.50 trigger and 500 ms fresh-book confirmation, sweep successive ${entryMode === ENTRY_MODE.FOLLOW_SIGNAL ? 'signal-side' : 'opposite-side'} asks to the 50-share target; fills may exceed $0.50 and use market taker fees.`,
    };
    this.shadowEntries.unshift(entry);
    this.shadowTotals[58].entries += 1;
    this.shadowTotals[58].fees += fill.fees;
    this.lastDecision = {
      side,
      signalSide,
      entryMode,
      at: now,
      source: 'WILLIAMS_FRACTAL_1M',
      setup: signal.setup,
      signalId: signal.id,
      requestedShares: fill.requestedShares,
      filledShares: fill.shares,
      fillPrice: fill.entryPrice,
      windowStart: Number(market.start),
    };
    record.triggeredSide = side;
    Object.assign(record.sideStates[side], {
      entryConsumed: false,
      orderId,
      orderStatus: fill.status,
      requestedShares: fill.requestedShares,
      filledShares: fill.shares,
      reason: `${signalSide} signal → ${entryMode === ENTRY_MODE.FOLLOW_SIGNAL ? 'followed' : 'opposed'} by buying ${side}: ${fill.shares.toFixed(2)} / ${Selector.CONFIG.targetShares} shares at $${fill.entryPrice.toFixed(4)} VWAP after a below-$0.50 trigger; fees $${fill.fees.toFixed(5)}.`,
    });
    attempt.entryId = entry.id;
    const order = this.fractalOrders.find(o => o.id === orderId);
    if (order) order.fills = fill.fills;
    this.fractalPending = null;
    this.statusReason = record.sideStates[side].reason;
    this.log(record.sideStates[side].reason, {
      type: fill.status === 'FILLED' ? 'BUY_TAKER' : 'BUY_TAKER_PARTIAL',
      asset: 'BTC',
      timeframe: '5m',
      side,
      now,
    });
    this.maybeSwitchEntryMode(now);
    this.scheduleLedgerSave();
  }

  closeFractalPosition(entry, source, payout, now) {
    if (!entry || entry.status !== 'OPEN') return false;
    const pnl = payout - entry.totalCost - entry.fees;
    const won = pnl >= 0;
    Object.assign(entry, {
      status: won ? 'RESOLVED_WIN' : 'RESOLVED_LOSS',
      resolvedAt: now,
      exitAt: now,
      exitPrice: entry.shares ? payout / entry.shares : 0,
      exitPayout: entry.shares ? payout / entry.shares : 0,
      terminalPayout: payout,
      exitReason: source,
      settlementSource: source,
      modeledPayout: source !== 'OFFICIAL_RESOLUTION',
      realizedPnl: pnl,
      markStatus: 'CLOSED',
      unrealizedPnl: null,
    });
    const totals = this.shadowTotals[58];
    totals.resolved += 1;
    totals.realizedPnl += pnl;
    totals[won ? 'wins' : 'losses'] += 1;
    this.log(`${entry.side} ${source}: ${won ? 'WIN' : 'LOSS'}; modeled payout $${Number(payout).toFixed(4)}; net $${pnl.toFixed(4)}.`, {
      type: source,
      asset: 'BTC',
      timeframe: '5m',
      side: entry.side,
      now,
    });
    this.maybeSwitchEntryMode(now);
    this.scheduleLedgerSave();
    return true;
  }

  settleMarket(marketId, winner, now) {
    super.settleMarket(marketId, winner, now);
    this.maybeSwitchEntryMode(now);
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
        || !isFresh(quote, now)) continue;
      const bid = Number(quote.bestBid);
      if (!Number.isFinite(bid) || bid < 0 || bid > 1) continue;
      entry.markBid = bid;
      entry.markUpdatedAt = Number(quote.updatedAt);
      entry.markStatus = 'LIVE';
      entry.unrealizedPnl = bid * entry.shares - entry.totalCost - entry.fees;
      if (bid >= STRATEGY.takeProfitBid) this.closeFractalPosition(entry, 'PAPER_TP', entry.shares, now);
      else if (bid <= STRATEGY.stopLossBid) this.closeFractalPosition(entry, 'PAPER_SL', 0, now);
    }
  }

  async tick(now = this.now()) {
    if (!this.running || this.fractalTickInFlight) return;
    this.fractalTickInFlight = true;
    try {
      for (const record of this.records.values()) this.observeRecordMarks(record, now);
      await super.tick(now);
      for (const record of this.records.values()) this.observeRecordMarks(record, this.now());
    } finally {
      this.fractalTickInFlight = false;
    }
  }

  restoreLedger(ledger) {
    if (ledger?.strategyId !== STRATEGY.id) throw new Error('Unexpected strategy in saved fractal ledger.');
    super.restoreLedger(ledger);
    const snapshot = ledger.snapshot || {};
    this.fractalEntryMode = Object.values(ENTRY_MODE).includes(snapshot.fractalEntryMode)
      ? snapshot.fractalEntryMode : ENTRY_MODE.FOLLOW_SIGNAL;
    const savedModeAnchor = Number(snapshot.fractalModeCycleStartRealizedPnl);
    this.fractalModeCycleStartRealizedPnl = snapshot.fractalModeCycleStartRealizedPnl != null
      && Number.isFinite(savedModeAnchor) ? savedModeAnchor : Number(this.shadowTotals[58].realizedPnl) || 0;
    this.fractalModeSwitchCount = Math.max(0, Number(snapshot.fractalModeSwitchCount) || 0);
    this.fractalModeSwitches = structuredClone(snapshot.fractalModeSwitches || []);
    this.fractalWindows = structuredClone(snapshot.fractalWindows || {});
    this.fractalOrders = structuredClone(snapshot.fractalOrders || []);
    this.fractalOrderSequence = Number(snapshot.fractalOrderSequence) || this.fractalOrders.length;
    this.fractalSignalLog = structuredClone(snapshot.fractalSignalLog || []);
    this.fractalActiveSignal = structuredClone(snapshot.fractalActiveSignal || null);
    this.fractalLatestEvaluation = structuredClone(snapshot.fractalLatestEvaluation || {
      action: 'SKIP', reason: 'Waiting for a new confirmed fractal signal.',
    });
    this.setActiveSignal(null, this.now());
    this.fractalHistoryReset = snapshot.fractalHistoryReset || null;
    this.fractalPending = null;
    for (const state of Object.values(this.fractalWindows)) {
      state.attempts = Array.isArray(state.attempts) ? state.attempts : [];
      state.count = Math.max(Number(state.count) || 0, state.attempts.length);
      for (const attempt of state.attempts) {
        if (attempt.status === 'PENDING') {
          attempt.status = 'CANCELLED';
          attempt.cancelledAt = this.now();
          attempt.reason = 'Restart cancelled an unfilled request; its window slot remains consumed.';
        }
      }
    }
    for (const order of this.fractalOrders) {
      if (order.status === 'PENDING') {
        order.status = 'CANCELLED';
        order.cancelledAt = this.now();
        order.reason = 'Restart cancelled an unfilled request; its window slot remains consumed.';
      }
    }
    this.scheduleLedgerSave();
  }

  exportLedger() {
    const ledger = super.exportLedger();
    ledger.snapshot.fractalEntryMode = this.fractalEntryMode;
    ledger.snapshot.fractalModeCycleStartRealizedPnl = this.fractalModeCycleStartRealizedPnl;
    ledger.snapshot.fractalModeSwitchCount = this.fractalModeSwitchCount;
    ledger.snapshot.fractalModeSwitches = structuredClone(this.fractalModeSwitches);
    ledger.snapshot.fractalWindows = structuredClone(this.fractalWindows);
    ledger.snapshot.fractalOrders = structuredClone(this.fractalOrders);
    ledger.snapshot.fractalOrderSequence = this.fractalOrderSequence;
    ledger.snapshot.fractalSignalLog = structuredClone(this.fractalSignalLog);
    ledger.snapshot.fractalActiveSignal = structuredClone(this.fractalActiveSignal);
    ledger.snapshot.fractalLatestEvaluation = structuredClone(this.fractalLatestEvaluation);
    ledger.snapshot.fractalHistoryReset = structuredClone(this.fractalHistoryReset);
    // The parent validator uses a legacy 100-share sentinel; this strategy's
    // actual order size is recorded independently as 50 shares.
    ledger.snapshot.shadowSizing = { ...this.shadowSizing, version: 2, currentShares: 100 };
    return ledger;
  }

  snapshot() {
    const state = super.snapshot();
    const now = this.now();
    const market = (state.markets || []).find(m => m.asset === 'BTC' && m.timeframe === '5m'
      && m.marketStatus === 'OPEN');
    const start = Number(market?.start);
    const attempts = Number.isFinite(start) ? (this.fractalWindows[String(start)]?.attempts || []) : [];
    const open = this.shadowEntries.filter(e => e.status === 'OPEN');
    const realized = this.shadowTotals[58].realizedPnl;
    const floatingKnown = open.every(e => Number.isFinite(Number(e.unrealizedPnl)));
    const modeProfitProgress = realized - this.fractalModeCycleStartRealizedPnl;
    const nextMode = this.fractalEntryMode === ENTRY_MODE.FOLLOW_SIGNAL
      ? ENTRY_MODE.OPPOSITE_SIGNAL
      : ENTRY_MODE.FOLLOW_SIGNAL;
    state.strategy = { ...STRATEGY, currentEntryMode: this.fractalEntryMode };
    state.statusReason = this.statusReason;
    state.freqai = {
      status: 'NOT_USED_FOR_ENTRIES',
      usedForEntry: false,
      model: null,
      prediction: null,
      lastError: null,
    };
    state.fractal = {
      interval: '1m',
      source: 'Binance BTCUSDT',
      historyStatus: this.binanceFeed?.fractalHistoryStatus || 'WAITING',
      historyError: this.binanceFeed?.fractalHistoryError || null,
      candles: (this.binanceFeed?.fractalCandles || []).slice(-120),
      fractals: Selector.fractals(this.binanceFeed?.fractalCandles || [], now),
      signal: this.fractalSignal,
      activeSignal: this.fractalActiveSignal,
      buySide: executionSideForSignal(this.fractalActiveSignal?.action, this.fractalEntryMode),
      signalToExecutionSide: this.fractalEntryMode,
      entryMode: this.fractalEntryMode,
      entryModeCycle: {
        startingMode: ENTRY_MODE.FOLLOW_SIGNAL,
        currentMode: this.fractalEntryMode,
        nextMode,
        profitTarget: MODE_SWITCH_PROFIT_TARGET,
        profitBasis: 'REALIZED_NET_PNL_AFTER_ENTRY_FEES',
        realizedPnlSinceSwitch: modeProfitProgress,
        remainingProfit: Math.max(0, MODE_SWITCH_PROFIT_TARGET - modeProfitProgress),
        cycleStartRealizedPnl: this.fractalModeCycleStartRealizedPnl,
        currentRealizedPnl: realized,
        switchCount: this.fractalModeSwitchCount,
        openPnlCounts: false,
        recentSwitches: this.fractalModeSwitches.slice(0, 12),
      },
      latestEvaluation: this.fractalLatestEvaluation,
      signals: this.fractalSignalLog.slice(0, 30),
      pending: this.fractalPending ? { ...this.fractalPending } : null,
      maxOrdersPerWindow: Selector.CONFIG.maxEntriesPerWindow,
      currentWindowOrders: attempts.length,
      currentWindowAttempts: attempts.map(a => ({ ...a })),
      priceAndSpreadGates: true,
      entryTriggerPrice: Selector.CONFIG.entryTriggerPrice,
      maxSpread: null,
      lastTick: { price: this.binanceFeed?.price ?? null, at: this.binanceFeed?.tickAt ?? null },
    };
    state.chart = state.fractal;
    state.sizingByAsset = {
      BTC: {
        targetShares: Selector.CONFIG.targetShares,
        currentShares: Selector.CONFIG.targetShares,
        maxEntriesPerWindow: Selector.CONFIG.maxEntriesPerWindow,
        entryCutoff: null,
        entryTriggerPrice: Selector.CONFIG.entryTriggerPrice,
        maxSpread: null,
      },
    };
    state.shadowSizing = { version: 3, currentShares: Selector.CONFIG.targetShares };
    state.shadowTiers = (state.shadowTiers || []).map(t => ({
      ...t,
      label: 'Fractal 1m signals',
      totalPnl: floatingKnown ? realized + open.reduce((sum, e) => sum + e.unrealizedPnl, 0) : null,
    }));
    state.shadowEntries = this.shadowEntries.slice(0, 300).map(e => ({ ...e }));
    state.shadowTakerOrders = this.fractalOrders.slice(0, 300).map(e => ({ ...e }));
    state.fractalOrders = this.fractalOrders.slice(0, 300).map(e => ({ ...e }));
    state.fractalWindows = structuredClone(this.fractalWindows);
    state.ledgerReset = this.fractalHistoryReset;
    state.takerOrderSummary = {
      entries: this.shadowTotals[58].entries,
      reservedCash: 0,
      availableCash: this.availablePaperCash(),
    };
    state.shadowAccount = {
      ...state.shadowAccount,
      initialCapital: this.initialCapital,
      cash: this.availablePaperCash(),
      availableCash: this.availablePaperCash(),
      realizedPnl: realized,
      settledBalance: this.initialCapital + realized,
      totalFees: this.shadowTotals[58].fees,
      settledPositions: this.shadowTotals[58].resolved,
      openPositions: open.length,
      winRate: this.shadowTotals[58].resolved
        ? 100 * this.shadowTotals[58].wins / this.shadowTotals[58].resolved : null,
    };
    state.entryOrders = state.fractalOrders;
    state.currentDecision = this.lastDecision;
    state.statusReason = market && attempts.length >= Selector.CONFIG.maxEntriesPerWindow
      ? 'Three distinct fractal orders have been requested in this window.'
      : this.statusReason;
    return state;
  }
}

FractalBTCBot.STRATEGY = STRATEGY;
FractalBTCBot.ENTRY_MODE = ENTRY_MODE;
FractalBTCBot.MODE_SWITCH_PROFIT_TARGET = MODE_SWITCH_PROFIT_TARGET;
FractalBTCBot.executionSideForSignal = executionSideForSignal;
FractalBTCBot.planEntry = planEntry;
FractalBTCBot.knownFeeConfig = knownFeeConfig;
FractalBTCBot.CONFIG = Selector.CONFIG;
module.exports = FractalBTCBot;
