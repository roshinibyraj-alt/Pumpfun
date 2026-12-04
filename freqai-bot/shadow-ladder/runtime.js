'use strict';
const path = require('node:path');
const fs = require('node:fs');
const Engine = require('./engine');
const { calculateChartSignal } = require('./chart-signal');
const LedgerStore = require('../paper-ledger-store');
// Keep this reset marker stable for the threshold-only migration; the existing ledger must restore.
const HISTORY_RESET_REQUEST_ID = 'shadow-btc-human-exhaustion-live5m-cap045-v17-reset-v1';

class ShadowLadderRuntime {
  constructor(main, { directory = path.join(process.env.PAPER_LEDGER_PATH
    ? path.dirname(process.env.PAPER_LEDGER_PATH) : require('node:os').tmpdir(), 'shadow-ai-directional-profit-v1'),
    now = Date.now,
    historyResetRequestId = HISTORY_RESET_REQUEST_ID,
    binanceFeed = null } = {}) {
    this.main = main; this.directory = directory; this.now = now;
    this.historyResetRequestId = historyResetRequestId;
    this.binanceFeed = binanceFeed;
    this.store = new LedgerStore(path.join(directory, 'ledger.json'));
    this.engine = new Engine({ now, changed: () => { this.dirty = true; } });
    this.persistence = { configured: true, lastSavedAt: null, lastError: null };
    this.dataFeed = { status: 'WAITING', source: 'Polymarket outcome order books', lastError: null };
    this.chartFeed = {
      status: 'WARMING',
      source: Engine.STRATEGY.signalSource,
      lastError: null,
    };
    this.stopped = true; this.dirty = false; this.lastSaveAt = 0;
    this.lastResolutionAt = 0; this.resolutionCursor = 0; this.inFlight = false;
  }

  currentChartSignal() {
    const feed = this.binanceFeed;
    const now = this.now();
    const signal = calculateChartSignal({
      feedStatus: feed?.fractalHistoryStatus,
      streamStatus: feed?.status,
      tickAt: feed?.tickAt,
      price: feed?.price,
      minuteCandles: feed?.fractalCandles,
      currentCandle: feed?.currentCandle,
      priceHistory: feed?.directionalHistory,
      tradeFlow: typeof feed?.tradeFlow === 'function' ? feed.tradeFlow(now) : feed?.tradeFlow,
    }, now);
    this.chartFeed = {
      status: signal.status === 'WARMING' ? 'WARMING' : 'READY',
      source: signal.source,
      lastError: feed?.fractalHistoryStatus === 'ERROR'
        ? feed?.fractalHistoryError || feed?.error || null : null,
      signalStatus: signal.status,
      updatedAt: signal.asOf,
    };
    return signal;
  }

  async start() {
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      const saved = this.store.load();
      const canRestore = saved
        && saved.historyResetRequestId === this.historyResetRequestId
        && (saved.strategyId === Engine.STRATEGY.id
          || Engine.MIGRATABLE_STRATEGY_IDS.includes(saved.strategyId));
      if (canRestore) {
        this.engine.restore(saved);
      } else {
        let archivePath = null;
        if (saved) archivePath = await this.store.archive(saved);
        this.engine.historyResetRequestId = this.historyResetRequestId;
        const start = Math.floor(this.now() / 300000) * 300000;
        const priorEntry = saved?.positions?.some(p => p.windowStart === start)
          || saved?.orders?.some(o => o.windowStart === start && o.type === 'TAKER_ENTRY');
        if (priorEntry) this.engine.entryBlockedThroughWindowStart = start;
        this.engine.historyReset = {
          requestId: this.historyResetRequestId, at: this.now(),
          archived: !!archivePath, archiveFile: archivePath ? path.basename(archivePath) : null,
          archiveBytes: archivePath ? fs.statSync(archivePath).size : 0,
          previousStrategyId: saved?.strategyId || null,
          previousPositions: saved?.positions?.length || 0,
          previousCash: saved?.cash ?? null,
          blockedWindowStart: priorEntry ? start : null,
          initialCapital: Engine.STRATEGY.initialCapital,
        };
        this.engine.log(saved ? 'HISTORY_RESET' : 'START', saved
          ? 'Archived prior shadow history and reset the BTC chart-exhaustion paper strategy; the main bot ledger is unchanged.'
          : 'Started the BTC chart-exhaustion strategy using 15m levels, 5m extension and a live 1m turn, with the existing paper exits.');
      }
      await this.flush();
      this.stopped = false;
      const original = this.main.applyBook.bind(this.main);
      this.originalApplyBook = this.main.applyBook;
      this.main.applyBook = (...args) => {
        original(...args);
        try {
          const record = args[0];
          const signal = this.currentChartSignal();
          this.engine.observe(record, args[1], signal);
          const w = this.engine.current && this.engine.windows[String(this.engine.current.windowStart)];
          const fresh = Object.values(w?.quotes || {}).some(q => q
            && this.now() >= q.updatedAt && this.now() - q.updatedAt <= 2000);
          this.dataFeed = {
            status: fresh ? 'READY' : 'WAITING',
            source: 'Polymarket outcome order books',
            lastError: null,
          };
        } catch (error) {
          this.engine.lastError = `Shadow observer: ${error.message}`;
          this.chartFeed = {
            status: 'ERROR', lastError: error.message,
            source: Engine.STRATEGY.signalSource,
          };
          this.dataFeed = {
            status: 'ERROR', lastError: error.message,
            source: 'Polymarket outcome order books',
          };
        }
      };
      this.timer = setInterval(() => { void this.tick(); }, 1000);
      this.timer.unref?.();
    } catch (error) {
      this.failedStartup = true;
      this.engine.lastError = `Shadow startup failed: ${error.message}`;
      this.persistence.lastError = error.message;
      console.error('[shadow-ladder]', this.engine.lastError);
    }
  }
  async flush() {
    await this.store.save(this.engine.export());
    this.persistence.lastSavedAt = this.now(); this.persistence.lastError = null;
    this.lastSaveAt = this.now(); this.dirty = false;
  }
  async tick() {
    if (this.stopped || this.inFlight) return;
    this.inFlight = true;
    try {
      this.engine.tick();
      if (this.now() - this.lastResolutionAt >= 10000) {
        this.lastResolutionAt = this.now();
        const pending = [...new Map(this.engine.positions.filter(p => p.status === 'PENDING_RESOLUTION')
          .map(p => [p.marketId, p])).entries()];
        if (pending.length) {
          const batch = Array.from({ length: Math.min(4, pending.length) }, (_, i) =>
            pending[(this.resolutionCursor + i) % pending.length]);
          this.resolutionCursor = (this.resolutionCursor + batch.length) % pending.length;
          for (const [marketId, sample] of batch) {
            try {
              const market = await this.main.marketData.getMarket(marketId);
              const winner = this.main.marketData.resolvedWinner(market);
              if (winner) this.engine.settle(marketId, winner);
              sample.resolutionError = null;
            } catch (error) { sample.resolutionError = String(error.message).slice(0, 200); }
          }
        }
      }
      if (this.dirty && this.now() - this.lastSaveAt >= 2000) await this.flush();
    } catch (error) {
      this.persistence.lastError = error.message;
      this.engine.lastError = `Shadow update failed: ${error.message}`;
      console.error('[shadow-ladder]', error.message);
    } finally { this.inFlight = false; }
  }
  snapshot() {
    const state = this.engine.snapshot();
    const quotes = state.market?.quotes || {};
    return { ...state, persistence: this.persistence,
      chartFeed: { ...this.chartFeed },
      candleFeed: { ...this.chartFeed },
      dataFeed: { ...this.dataFeed, status: Object.values(quotes).some(Boolean) ? this.dataFeed.status : 'WAITING',
        source: 'Polymarket outcome order books' } };
  }
  async stop() {
    this.stopped = true; clearInterval(this.timer);
    if (this.originalApplyBook) this.main.applyBook = this.originalApplyBook;
    while (this.inFlight) await new Promise(resolve => setTimeout(resolve, 20));
    if (!this.failedStartup) await this.flush();
  }
}
ShadowLadderRuntime.HISTORY_RESET_REQUEST_ID = HISTORY_RESET_REQUEST_ID;
module.exports = ShadowLadderRuntime;
