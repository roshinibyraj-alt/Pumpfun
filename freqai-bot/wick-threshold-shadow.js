'use strict';

const { BASELINE_THRESHOLDS, WINDOW_MS, evaluate } = require('./wick-reclaim-strategy');
const { planVisibleBuy } = require('./wick-reclaim-execution');

const PROFILE = Object.freeze({
  id: 'pumpfun-btc5m-wick-reclaim-baseline-shadow-v1',
  name: 'Baseline wick gates · shadow only',
  thresholds: BASELINE_THRESHOLDS,
  baseShares: 100,
  maxEntryAsk: 0.40,
  submissionLatencyMs: 500,
  maxEntriesPerWindow: 1,
});

function compactSignal(signal) {
  return {
    ready: !!signal?.ready,
    side: signal?.side || null,
    reason: signal?.reason || null,
    setup: signal?.setup || null,
  };
}

function pnlOf(trades) {
  return trades.reduce((sum, trade) => sum + (Number(trade.realizedPnl) || 0), 0);
}

function feesOf(trades) {
  return trades.reduce((sum, trade) => sum + (Number(trade.fees) || 0), 0);
}

function closedDrawdown(trades, startingCash) {
  let equity = startingCash;
  let peak = equity;
  let maxDrawdown = 0;
  for (const trade of trades.slice().sort((a, b) => Number(a.resolvedAt) - Number(b.resolvedAt))) {
    equity += Number(trade.realizedPnl) || 0;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  return { maxDrawdown, endingEquity: equity };
}

class WickThresholdShadow {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.state = null;
  }

  ensureState(activeCash, now) {
    if (this.state) return false;
    const startingCash = Number.isFinite(Number(activeCash)) ? Number(activeCash) : 1000;
    this.state = {
      version: 1,
      startedAt: now,
      startingCash,
      account: {
        initialCapital: startingCash,
        cash: startingCash,
        positions: [],
        history: [],
      },
      pendingEntry: null,
      windows: [],
      counters: {
        comparedWindows: 0,
        activeSignalWindows: 0,
        baselineSignalWindows: 0,
        activeOnlySignalWindows: 0,
      },
      currentWindow: null,
    };
    return true;
  }

  restore(saved) {
    if (!saved || saved.version !== 1 || !saved.account
      || !Number.isFinite(Number(saved.account.cash))
      || !Array.isArray(saved.account.positions)
      || !Array.isArray(saved.account.history)
      || !Array.isArray(saved.windows)) {
      this.state = null;
      return;
    }
    this.state = structuredClone(saved);
    if (this.state.pendingEntry) {
      const row = this.state.windows.find(item =>
        String(item.windowStart) === String(this.state.pendingEntry.windowStart));
      if (row && row.entries === 0) row.status = 'RESTART_CANCELLED';
      this.state.currentWindow = {
        ...(this.state.currentWindow || {}),
        status: 'RESTART_CANCELLED',
        reason: 'Unfilled baseline-shadow request cleared on restart; no fill was assumed.',
      };
      this.state.pendingEntry = null;
    }
  }

  serialize() {
    return this.state ? structuredClone(this.state) : null;
  }

  windowState(start) {
    const key = String(start);
    let row = this.state.windows.find(item => String(item.windowStart) === key);
    if (!row) {
      row = {
        windowStart: Number(start),
        windowEnd: Number(start) + WINDOW_MS,
        activeSignalSeen: false,
        baselineSignalSeen: false,
        finalized: false,
        entries: 0,
        priceGateBlocked: false,
        status: 'WAITING',
      };
      this.state.windows.push(row);
    }
    return row;
  }

  finalizeWindows(now) {
    let changed = false;
    for (const row of this.state.windows) {
      if (row.finalized || row.windowEnd > now) continue;
      row.finalized = true;
      this.state.counters.comparedWindows += 1;
      if (row.activeSignalSeen) this.state.counters.activeSignalWindows += 1;
      if (row.baselineSignalSeen) this.state.counters.baselineSignalWindows += 1;
      if (row.activeSignalSeen && !row.baselineSignalSeen) {
        this.state.counters.activeOnlySignalWindows += 1;
      }
      changed = true;
    }
    if (this.state.windows.length > 1000) {
      this.state.windows.splice(0, this.state.windows.length - 1000);
    }
    return changed;
  }

  freshQuote(record, market, side, now) {
    const quote = record?.quotes?.[side];
    const updatedAt = Number(quote?.updatedAt);
    return !!quote
      && (!quote.tokenId || String(quote.tokenId) === String(market.tokens?.[side]))
      && (!quote.marketId || String(quote.marketId) === String(market.id || market.slug))
      && (quote.windowStart == null || Number(quote.windowStart) === Number(market.start))
      && Number.isFinite(Number(quote.bestAsk))
      && Number.isFinite(updatedAt) && updatedAt <= now && now - updatedAt <= 2000;
  }

  consider({ spot, market, record, activeSignal, activeCash, now }) {
    let changed = this.ensureState(activeCash, now);
    changed = this.finalizeWindows(now) || changed;
    const state = this.state;
    if (!market || now < Number(market.start) || now >= Number(market.end)) {
      if (state.pendingEntry) {
        state.pendingEntry = null;
        changed = true;
      }
      return changed;
    }

    const signal = evaluate({
      spot, windowStart: Number(market.start), now, thresholds: PROFILE.thresholds,
    });
    const row = this.windowState(market.start);
    if (activeSignal?.ready && !row.activeSignalSeen) {
      row.activeSignalSeen = true;
      changed = true;
    }
    if (signal.ready && !row.baselineSignalSeen) {
      row.baselineSignalSeen = true;
      changed = true;
    }

    let status = 'WAITING_FOR_BASELINE_SIGNAL';
    let reason = signal.reason || 'Waiting for the baseline 0.25R/0.30R wick gates.';
    if (state.pendingEntry && Number(state.pendingEntry.windowStart) !== Number(market.start)) {
      state.pendingEntry = null;
      changed = true;
    }

    const pending = state.pendingEntry;
    if (pending && Number(pending.windowStart) === Number(market.start)) {
      const quote = record?.quotes?.[pending.side];
      if (!signal.ready || signal.side !== pending.side) {
        state.pendingEntry = null;
        status = 'PENDING_CANCELLED';
        reason = 'Baseline wick setup faded during latency; active strategy was not affected.';
        row.status = status;
        changed = true;
      } else if (!this.freshQuote(record, market, pending.side, now)
        || !quote || Number(quote.updatedAt) < pending.dueAt
        || Number(quote.updatedAt) <= pending.bookAt) {
        if (now - pending.requestedAt <= 5000) {
          status = 'PENDING_BOOK';
          reason = 'Waiting for a fresh matching book received after the 500 ms delay.';
        } else {
          state.pendingEntry = null;
          status = 'NO_FRESH_BOOK';
          reason = 'No fresh post-latency book; baseline shadow assumes no fill.';
          row.status = status;
          changed = true;
        }
      } else if (now < pending.dueAt) {
        status = 'PENDING_LATENCY';
        reason = 'Baseline candidate is valid; waiting for the 500 ms submission latency.';
      } else if (Number(quote.bestAsk) >= PROFILE.maxEntryAsk) {
        state.pendingEntry = null;
        row.priceGateBlocked = true;
        row.status = 'PRICE_GATE_BLOCKED';
        status = row.status;
        reason = 'Baseline ask reached $0.40; the strict below-$0.40 gate blocks the fill.';
        changed = true;
      } else {
        changed = this.executeEntry(row, pending, record, market, signal, now) || changed;
        status = row.status;
        reason = row.reason || 'Baseline-only virtual fill recorded.';
      }
    } else if (row.entries >= PROFILE.maxEntriesPerWindow) {
      status = 'WINDOW_USED';
      reason = 'The baseline shadow already used its one entry for this window.';
    } else if (!signal.ready) {
      status = 'WAITING_FOR_BASELINE_SIGNAL';
      reason = signal.reason || reason;
    } else if (!this.freshQuote(record, market, signal.side, now)) {
      status = 'WAITING_FOR_BOOK';
      reason = `Baseline ${signal.side} signal is valid; waiting for a fresh matching Polymarket book.`;
    } else {
      const quote = record.quotes[signal.side];
      if (Number(quote.bestAsk) >= PROFILE.maxEntryAsk) {
        row.priceGateBlocked = true;
        row.status = 'PRICE_GATE_BLOCKED';
        status = row.status;
        reason = `Baseline ${signal.side} ask is not strictly below $0.40.`;
        changed = true;
      } else {
        state.pendingEntry = {
          windowStart: Number(market.start),
          side: signal.side,
          requestedAt: now,
          dueAt: now + PROFILE.submissionLatencyMs,
          bookAt: Number(quote.updatedAt),
          signalId: signal.signalId,
        };
        row.status = 'ENTRY_PENDING';
        status = row.status;
        reason = 'Baseline-only candidate; awaiting the same post-latency book and fill rules.';
        changed = true;
      }
    }

    row.status = row.status === 'ENTRY_PENDING' && status.startsWith('PENDING')
      ? row.status : status;
    state.currentWindow = {
      windowStart: Number(market.start),
      activeSignal: compactSignal(activeSignal),
      baselineSignal: compactSignal(signal),
      status,
      reason,
      baselineOnlySignalNow: !!signal.ready && !activeSignal?.ready,
      priceGateBlocked: row.priceGateBlocked,
    };
    return changed;
  }

  executeEntry(row, pending, record, market, signal, now) {
    const plan = planVisibleBuy({
      record, side: pending.side, now,
      cash: this.state.account.cash,
      requestedShares: PROFILE.baseShares,
      maxAsk: PROFILE.maxEntryAsk,
    });
    this.state.pendingEntry = null;
    if (!plan) {
      row.status = 'NO_VISIBLE_FILL';
      row.reason = 'No affordable visible shares strictly below $0.40; no fill was assumed.';
      return true;
    }
    const position = {
      id: `baseline-shadow-${market.start}-${pending.side}-${row.entries + 1}`,
      strategyId: PROFILE.id,
      timeframe: '5m',
      marketId: String(market.id || market.slug),
      marketSlug: market.slug || null,
      title: market.title || null,
      tokenId: String(market.tokens?.[pending.side] || ''),
      side: pending.side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      ...plan,
      initialShares: plan.shares,
      initialCost: plan.totalCost,
      entryFees: plan.fees,
      openedAt: now,
      status: 'OPEN',
      entrySignalId: signal.signalId,
      entryReason: signal.reason,
      fillModel: 'POST_LATENCY_TAKER_IOC_VISIBLE_DEPTH_SHADOW',
      exitPrice: null,
      resolvedAt: null,
      realizedPnl: null,
    };
    this.state.account.cash -= plan.totalCost + plan.fees;
    this.state.account.positions.unshift(position);
    row.entries += 1;
    row.status = 'FILLED';
    row.reason = `${plan.shares.toFixed(2)} virtual shares at $${plan.entryPrice.toFixed(4)} plus $${plan.fees.toFixed(4)} fees.`;
    return true;
  }

  settleMarket(marketId, winner, now) {
    if (!this.state || !['UP', 'DOWN'].includes(winner)) return false;
    let changed = false;
    for (const position of [...this.state.account.positions]) {
      if (String(position.marketId) !== String(marketId)) continue;
      const payout = position.side === winner ? position.shares : 0;
      position.status = position.side === winner ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
      position.resolutionWinner = winner;
      position.exitPrice = position.side === winner ? 1 : 0;
      position.exitPayout = position.exitPrice;
      position.exitReason = 'OFFICIAL_RESOLUTION';
      position.resolvedAt = now;
      position.closedAt = now;
      position.realizedPnl = payout - position.totalCost - position.fees;
      position.markStatus = 'CLOSED';
      this.state.account.cash += payout;
      this.state.account.positions = this.state.account.positions
        .filter(item => item.id !== position.id);
      this.state.account.history.unshift(position);
      const row = this.state.windows.find(item =>
        Number(item.windowStart) === Number(position.windowStart));
      if (row) row.status = 'RESOLVED';
      changed = true;
    }
    return changed;
  }

  snapshot(activeEntries = [], now = this.now()) {
    const state = this.state;
    if (!state) {
      return {
        mode: 'SHADOW ONLY',
        startedAt: null,
        profile: PROFILE,
        status: 'Comparison begins on the first live evaluation.',
        currentWindow: null,
      };
    }
    const activeTrades = activeEntries.filter(entry =>
      Number(entry.entryAt) >= state.startedAt
      && ['RESOLVED_WIN', 'RESOLVED_LOSS'].includes(entry.status));
    const activeOpen = activeEntries.filter(entry =>
      Number(entry.entryAt) >= state.startedAt
      && ['OPEN', 'PENDING_RESOLUTION'].includes(entry.status));
    const baselineTrades = state.account.history;
    const activePnl = pnlOf(activeTrades);
    const baselinePnl = pnlOf(baselineTrades);
    const activeDd = closedDrawdown(activeTrades, state.startingCash);
    const baselineDd = closedDrawdown(baselineTrades, state.account.initialCapital);
    const winRate = trades => trades.length
      ? trades.filter(trade => Number(trade.realizedPnl) > 0).length / trades.length
      : null;
    return {
      mode: 'SHADOW ONLY',
      startedAt: state.startedAt,
      profile: PROFILE,
      status: 'Independent paper comparison; baseline trades never affect the active ledger.',
      counters: { ...state.counters },
      currentWindow: state.currentWindow,
      active: {
        label: 'Active · 0.20R / 0.25R',
        startingCash: state.startingCash,
        closedTrades: activeTrades.length,
        openTrades: activeOpen.length,
        realizedPnl: activePnl,
        closedEquity: state.startingCash + activePnl,
        fees: feesOf(activeTrades),
        winRate: winRate(activeTrades),
        maxClosedDrawdown: activeDd.maxDrawdown,
      },
      baseline: {
        label: 'Shadow · 0.25R / 0.30R',
        startingCash: state.account.initialCapital,
        closedTrades: baselineTrades.length,
        openTrades: state.account.positions.length,
        realizedPnl: baselinePnl,
        closedEquity: baselineDd.endingEquity,
        cash: state.account.cash,
        fees: feesOf(baselineTrades),
        winRate: winRate(baselineTrades),
        maxClosedDrawdown: baselineDd.maxDrawdown,
        positions: state.account.positions.slice(0, 25),
        history: baselineTrades.slice(0, 100),
      },
      windows: state.windows.slice(-40).reverse(),
      evaluatedAt: now,
    };
  }
}

module.exports = { PROFILE, WickThresholdShadow };
