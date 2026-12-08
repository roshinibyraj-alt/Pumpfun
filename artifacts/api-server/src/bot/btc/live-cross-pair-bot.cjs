'use strict';

const marketDataDefault = require('./wick-market-data.js');
const { feeParameters, takerFeeAt } = require('./paper-trading.js');
const { BinanceClosedCandleFeed } = require('./binance-closed-candle-feed.cjs');

const WINDOW_MS = 5 * 60 * 1000;
const BUY_PRICE_CAP = 0.99;
const BASE_BUY_NOTIONAL_USD = 1;
const MAX_ENTRIES_PER_WINDOW = 3;
const ORDER_TYPE = 'FOK';
const MAX_QUOTE_AGE_MS = 2_000;
const RESOLUTION_POLL_MS = 5_000;
const LOOP_MS = 500;
const COLLATERAL_BUFFER_USD = 0.05;
const EPSILON = 1e-8;
const STRATEGY_ID = 'btc-5m-recovery-rungs-live';
const STRATEGY_VERSION = 'recovery-rungs-btc-candle-gated-1usd-minimum-fok-v4';
// The previous BTC/ETH mixed-pair strategy lives under this key. It is
// loaded read-only for history and is never written, reset or deleted.
const LEGACY_BOT_KEY = 'btc-eth-live-cross-pair';
const LIVE_BOT_KEY = 'btc-5m-recovery-rungs-live-v1';

// Prices are compared as integer tenths of a cent so that "strictly below"
// and "at least" never depend on floating-point representation.
const RUNGS = Object.freeze([
  Object.freeze({ id: 'A', armBelow: 0.4, triggerAtLeast: 0.48 }),
  Object.freeze({ id: 'B', armBelow: 0.3, triggerAtLeast: 0.4 }),
  Object.freeze({ id: 'C', armBelow: 0.2, triggerAtLeast: 0.35 }),
]);
const SIDES = Object.freeze(['UP', 'DOWN']);
// A rung that filled, or whose order outcome is uncertain, can never trigger
// again (uncertain ones until reconciled). Definitive no-fills and rejected
// pre-order checks leave the rung ARMED for a fresh down-then-up crossing.
const FINAL_RUNG_STATUSES = new Set(['FILLED', 'UNCERTAIN']);
const MAX_ATTEMPT_RECORDS = 25;
const RECONCILE_INTERVAL_MS = 5_000;

function mills(price) {
  const value = Number(price);
  return Number.isFinite(value) ? Math.round(value * 1000) : null;
}

function round(value, digits = 6) {
  if (!Number.isFinite(Number(value))) return null;
  const scale = 10 ** digits;
  return Math.round((Number(value) + Number.EPSILON) * scale) / scale;
}

function finite(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function ceilCents(value) {
  return Math.ceil((Number(value) - EPSILON) * 100) / 100;
}

function marketMinimumShares(market, side) {
  const candidates = [
    market?.minimumOrderSizeBySide?.[side],
    market?.raw?.orderMinSize,
    market?.raw?.order_min_size,
    market?.raw?.min_order_size,
  ];
  for (const candidate of candidates) {
    const shares = Number(candidate);
    if (Number.isFinite(shares) && shares > 0) return shares;
  }
  return null;
}

function orderSizing(market, side) {
  const minimumOrderShares = marketMinimumShares(market, side);
  if (!Number.isFinite(minimumOrderShares) || minimumOrderShares <= 0) {
    return {
      ok: false,
      reason: 'MINIMUM_ORDER_SIZE_UNAVAILABLE',
      baseNotionalUsd: BASE_BUY_NOTIONAL_USD,
      minimumOrderShares: null,
      minimumNotionalUsd: null,
      requestedUsd: null,
    };
  }
  const minimumNotionalUsd = ceilCents(minimumOrderShares * BUY_PRICE_CAP);
  return {
    ok: true,
    reason: null,
    baseNotionalUsd: BASE_BUY_NOTIONAL_USD,
    minimumOrderShares,
    minimumNotionalUsd,
    requestedUsd: ceilCents(Math.max(BASE_BUY_NOTIONAL_USD, minimumNotionalUsd)),
  };
}

function maximumTakerFeeForNotional(amountUsd, market) {
  const parameters = feeParameters(market);
  const rate = Number(parameters.rate);
  const exponent = Number(parameters.exponent);
  if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(exponent) || exponent <= 0) return 0;
  const raw = market?.raw ?? market ?? {};
  const minimumTick = finite(
    raw.orderPriceMinTickSize ?? raw.order_price_min_tick_size ?? raw.tickSize ?? raw.tick_size,
    0.01,
  );
  const lowerPrice = Math.max(0.0001, Math.min(BUY_PRICE_CAP, minimumTick));
  const criticalPrice = exponent > 1 ? (exponent - 1) / (2 * exponent - 1) : lowerPrice;
  const candidates = [
    lowerPrice,
    BUY_PRICE_CAP,
    Math.max(lowerPrice, Math.min(BUY_PRICE_CAP, criticalPrice)),
  ];
  return Math.max(...candidates.map(price =>
    takerFeeAt(price, Number(amountUsd) / price, parameters)));
}

function normalizeSide(value) {
  const side = String(value || '').trim().toUpperCase();
  return side === 'UP' || side === 'DOWN' ? side : null;
}

function normalizeLevels(levels, descending = false) {
  return (Array.isArray(levels) ? levels : [])
    .map(level => ({ price: Number(level.price), size: Number(level.size) }))
    .filter(level => Number.isFinite(level.price) && level.price > 0 && level.price < 1
      && Number.isFinite(level.size) && level.size > 0)
    .sort((left, right) => descending
      ? right.price - left.price
      : left.price - right.price);
}

function matchedShares(order) {
  const shares = Number(order?.sizeMatched
    ?? order?.size_matched
    ?? order?.matchedSize
    ?? order?.matched_size
    ?? order?.matchedShares
    ?? order?.matched_shares);
  return Number.isFinite(shares) && shares > 0 ? shares : 0;
}

function orderStatus(order) {
  const status = String(order?.status || order?.state || 'UNKNOWN').toUpperCase();
  return status === 'CANCELED' ? 'CANCELLED' : status;
}

function isTerminal(order) {
  return ['MATCHED', 'FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'UNFILLED', 'UNMATCHED']
    .includes(orderStatus(order));
}

function sweep(levels, shares, side) {
  const requested = Math.max(0, Number(shares) || 0);
  let remaining = requested;
  let notional = 0;
  const fills = [];
  const sorted = normalizeLevels(levels, side === 'bids');
  for (const level of sorted) {
    if (remaining <= EPSILON) break;
    const filled = Math.min(remaining, level.size);
    if (filled <= EPSILON) continue;
    fills.push({ price: level.price, shares: filled });
    notional += level.price * filled;
    remaining -= filled;
  }
  const filledShares = requested - remaining;
  return {
    requestedShares: requested,
    filledShares,
    remainingShares: remaining,
    notional,
    averagePrice: filledShares > EPSILON ? notional / filledShares : null,
    fills,
    complete: remaining <= EPSILON,
  };
}

function winningOutcome(market) {
  const outcomes = Array.isArray(market?.outcomes)
    ? market.outcomes
    : typeof market?.outcomes === 'string'
      ? safeJsonArray(market.outcomes)
      : [];
  const prices = Array.isArray(market?.outcomePrices)
    ? market.outcomePrices
    : typeof market?.outcomePrices === 'string'
      ? safeJsonArray(market.outcomePrices)
      : [];
  if (!outcomes.length || outcomes.length !== prices.length) return null;
  const candidates = outcomes.map((outcome, index) => ({
    outcome: String(typeof outcome === 'string' ? outcome : outcome?.name || outcome?.label || ''),
    price: Number(prices[index]),
  })).filter(item => Number.isFinite(item.price));
  const winner = candidates.find(item => item.price >= 0.99);
  return winner?.outcome || null;
}

function safeJsonArray(value) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function emptyBook() {
  return { bids: [], asks: [], updatedAt: null, sourceTimestamp: null };
}

function decimal(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function newRungState(rung) {
  return {
    id: rung.id,
    armBelow: rung.armBelow,
    triggerAtLeast: rung.triggerAtLeast,
    armed: false,
    armedAt: null,
    armedAsk: null,
    lastAsk: null,
    attemptCount: 0,
    attempts: [],
    lastAttempt: null,
    status: 'WAITING_DIP',
    triggeredAt: null,
    triggerAsk: null,
    orderLocalId: null,
    positionId: null,
    reason: null,
  };
}

function newWindowState(start) {
  return {
    windowStart: start,
    windowEnd: start + WINDOW_MS,
    lockedSide: null,
    lockedAt: null,
    lockedRung: null,
    lockReason: null,
    candleGate: null,
    attemptCount: 0,
    entriesFilled: 0,
    sides: Object.fromEntries(SIDES.map(side => [side, {
      lastAsk: null,
      lastAskAt: null,
      rungs: Object.fromEntries(RUNGS.map(rung => [rung.id, newRungState(rung)])),
    }])),
  };
}

class LiveCrossPairBot {
  constructor({
    stateStore,
    legacyStateStore = null,
    trader,
    tradingEnabled = false,
    marketData = marketDataDefault,
    candleFeed = null,
    auditLogger = null,
    now = Date.now,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    orderTimeoutMs = 1_500,
    orderPollMs = 250,
    accountRefreshMs = 15_000,
  } = {}) {
    if (!stateStore) throw new Error('A durable live state store is required.');
    this.stateStore = stateStore;
    this.legacyStateStore = legacyStateStore;
    this.trader = trader || null;
    this.tradingEnabled = tradingEnabled === true;
    this.marketData = marketData;
    this.candleFeed = candleFeed || new BinanceClosedCandleFeed({ now });
    this.auditLogger = typeof auditLogger === 'function' ? auditLogger : null;
    this.now = now;
    this.sleep = sleep;
    this.orderTimeoutMs = Math.max(500, Number(orderTimeoutMs) || 1_500);
    this.orderPollMs = Math.max(100, Number(orderPollMs) || 250);
    this.accountRefreshMs = Math.max(5_000, Number(accountRefreshMs) || 15_000);

    this.status = 'STARTING';
    this.statusReason = 'Starting live BTC 5-minute CLOB monitoring.';
    this.error = null;
    this.running = false;
    this.storageHealthy = false;
    this.persistence = { status: 'NOT_STARTED', lastSavedAt: null, error: null };
    this.liveAccount = {
      authenticated: false,
      accountReady: false,
      status: this.trader ? 'STARTING' : 'NOT_CONFIGURED',
      collateral: null,
      positionValue: null,
      equity: null,
      positions: [],
      orders: [],
      transactions: [],
      asOf: null,
      error: null,
    };
    this.marketContexts = new Map();
    this.books = new Map();
    this.tokenRefs = new Map();
    this.marketStream = null;
    this.streamSignature = '';
    this.streamGeneration = 0;
    this.websocket = {
      status: 'WAITING',
      connectedAt: null,
      lastMessageAt: null,
      reconnectCount: 0,
      error: null,
    };
    this.windowStart = null;
    this.windowEnd = null;
    this.earliestTradableWindowStart = null;
    this.lastMarketLookupAt = 0;
    this.lastAccountRefreshAt = 0;
    this.accountRefreshInFlight = false;
    this.accountAuthInFlight = false;
    this.nextAuthRetryAt = 0;
    this.lastResolutionPollAt = 0;
    this.timer = null;
    this.tickInProgress = false;
    this.positionSequence = 0;
    this.orderSequence = 0;
    this.positions = [];
    this.orders = [];
    this.events = [];
    this.windows = new Map();
    this.activeOrderTokens = new Set();
    this.legacy = {
      readOnly: true,
      botKey: LEGACY_BOT_KEY,
      status: legacyStateStore ? 'NOT_LOADED' : 'NOT_CONFIGURED',
      note: 'The previous BTC/ETH mixed-pair ledger is retained read-only under its own state key. It is never written, reset or auto-managed by this strategy.',
    };
  }

  async start() {
    if (this.running) return this.snapshot();
    try {
      await this.stateStore.initialize();
      const saved = await this.stateStore.loadState();
      if (saved?.strategy?.id === STRATEGY_ID) this.restoreState(saved);
      this.storageHealthy = true;
      this.persistence = { status: 'READY', lastSavedAt: null, error: null };
    } catch (error) {
      this.storageHealthy = false;
      this.persistence = {
        status: 'ERROR',
        lastSavedAt: null,
        error: String(error?.message || error).slice(0, 180),
      };
      this.status = 'ERROR';
      this.statusReason = 'The live trade ledger could not be loaded; trading is paused.';
      return this.snapshot();
    }
    await this.loadLegacyHistory();
    try {
      await this.candleFeed.start();
    } catch (error) {
      this.candleFeed.error = String(error?.message || error).slice(0, 180);
    }

    const startedAt = Number(this.now());
    const currentWindowStart = Math.floor(startedAt / WINDOW_MS) * WINDOW_MS;
    // Dip arming needs the whole window's history, so a mid-window start waits
    // for the next window instead of trading with a partial view.
    this.earliestTradableWindowStart = startedAt === currentWindowStart
      ? currentWindowStart
      : currentWindowStart + WINDOW_MS;
    this.running = true;
    this.status = 'SEARCHING_MARKETS';
    this.statusReason = 'Connecting account and loading the BTC 5-minute market.';
    this.emitAudit('BOT_STARTED', {
      strategyId: STRATEGY_ID,
      strategyVersion: STRATEGY_VERSION,
      tradingEnabled: this.tradingEnabled,
      earliestTradableWindowStart: this.earliestTradableWindowStart,
    });
    this.timer = setInterval(() => { void this.tick(); }, LOOP_MS);
    this.timer.unref?.();
    if (this.trader) void this.authenticateAccount(Number(this.now()));
    void this.tick();
    return this.snapshot();
  }

  async loadLegacyHistory() {
    if (!this.legacyStateStore) return;
    try {
      const state = await this.legacyStateStore.loadState();
      const resetMarkers = typeof this.legacyStateStore.loadResetMarkers === 'function'
        ? await this.legacyStateStore.loadResetMarkers() : [];
      const positions = Array.isArray(state?.positions) ? state.positions : [];
      const orders = Array.isArray(state?.orders) ? state.orders : [];
      const cycles = Array.isArray(state?.cycles) ? state.cycles : [];
      this.legacy = {
        ...this.legacy,
        status: state ? 'LOADED' : 'EMPTY',
        strategyId: state?.strategy?.id || null,
        strategyVersion: state?.strategy?.version || null,
        savedAt: state?.savedAt ?? null,
        historyResetRequestId: state?.historyResetRequestId ?? null,
        resetMarkers,
        counts: { positions: positions.length, orders: orders.length, cycles: cycles.length },
        unresolvedPositions: positions.filter(position =>
          ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)).length,
        realizedPnlEstimate: round(positions.reduce((sum, position) =>
          sum + (Number(position.realizedPnlEstimate) || 0), 0), 4),
        positions: positions.slice(0, 100),
        orders: orders.slice(0, 100),
        cycles: cycles.slice(0, 100),
      };
    } catch (error) {
      this.legacy = {
        ...this.legacy,
        status: 'ERROR',
        error: String(error?.message || error).slice(0, 180),
      };
    }
  }

  async authenticateAccount(now = Number(this.now())) {
    if (!this.trader || this.liveAccount.authenticated || this.accountAuthInFlight
      || now < this.nextAuthRetryAt) return;
    this.accountAuthInFlight = true;
    try {
      await this.trader.authenticate();
      this.liveAccount.authenticated = true;
      this.liveAccount.accountReady = false;
      this.liveAccount.status = 'READY';
      this.liveAccount.error = null;
      this.nextAuthRetryAt = 0;
      void this.refreshAccount(true);
    } catch (error) {
      this.liveAccount.authenticated = false;
      this.liveAccount.accountReady = false;
      this.liveAccount.status = 'AUTH_ERROR';
      this.liveAccount.error = String(error?.message || error).slice(0, 180);
      this.nextAuthRetryAt = now + 10_000;
      await this.log('ACCOUNT_AUTH_ERROR',
        'Polymarket authentication failed; live orders stay paused while the bot continues market monitoring.');
    } finally {
      this.accountAuthInFlight = false;
    }
  }

  async stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.closeMarketStream();
    this.candleFeed.stop();
    await this.persist();
    this.status = 'STOPPED';
    this.statusReason = 'The live strategy has stopped.';
  }

  restoreState(state) {
    this.positions = Array.isArray(state.positions) ? state.positions : [];
    this.orders = Array.isArray(state.orders) ? state.orders : [];
    this.events = Array.isArray(state.events) ? state.events.slice(0, 200) : [];
    this.positionSequence = Number(state.positionSequence) || this.positions.length;
    this.orderSequence = Number(state.orderSequence) || this.orders.length;
    this.windows = new Map(Object.entries(state.windows || {})
      .map(([key, value]) => [Number(key), value]));
  }

  persistentStateSnapshot() {
    const windows = [...this.windows.entries()]
      .sort((left, right) => right[0] - left[0]).slice(0, 100);
    return {
      strategy: this.strategySnapshot(),
      positions: this.positions,
      orders: this.orders,
      events: this.events.slice(0, 200),
      positionSequence: this.positionSequence,
      orderSequence: this.orderSequence,
      windows: Object.fromEntries(windows),
      savedAt: this.now(),
    };
  }

  async persist() {
    if (!this.storageHealthy) return false;
    try {
      await this.stateStore.saveState(this.persistentStateSnapshot());
      this.persistence = { status: 'READY', lastSavedAt: this.now(), error: null };
      return true;
    } catch (error) {
      this.persistence = {
        status: 'ERROR',
        lastSavedAt: this.persistence.lastSavedAt,
        error: String(error?.message || error).slice(0, 180),
      };
      this.storageHealthy = false;
      this.status = 'ERROR';
      this.statusReason = 'The live ledger could not be saved; new entries are paused.';
      return false;
    }
  }

  log(type, message, details = {}) {
    this.events.unshift({
      id: `event-${this.now()}-${this.events.length + 1}`,
      at: this.now(),
      type,
      message,
      ...details,
    });
    if (this.events.length > 200) this.events.length = 200;
    return this.persist();
  }

  async tick(now = Number(this.now())) {
    if (!this.running || this.tickInProgress) return this.snapshot();
    this.tickInProgress = true;
    try {
      const currentStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
      if (this.windowStart !== currentStart) {
        await this.advanceWindow(currentStart, now);
      }
      if (this.trader && !this.liveAccount.authenticated && now >= this.nextAuthRetryAt) {
        void this.authenticateAccount(now);
      }
      if (now - this.lastMarketLookupAt >= 5_000 || !this.marketContexts.size) {
        this.lastMarketLookupAt = now;
        await this.loadCurrentMarkets(currentStart, now);
      }
      this.syncMarketStream();
      this.updateOpenMarks(now);
      void this.refreshAccount(false);
      await this.reconcileUncertainOrders(Number(this.now()));
      await this.checkEntries(Number(this.now()));
      await this.resolveDue(Number(this.now()));

      const connected = this.websocket.status === 'CONNECTED';
      this.status = !this.storageHealthy
        ? 'ERROR'
        : this.tradingEnabled && !this.liveAccount.accountReady
          ? 'ACCOUNT_NOT_READY'
          : connected
            ? 'RUNNING'
            : this.marketContexts.size
              ? 'WAITING_FOR_FEED'
              : 'SEARCHING_MARKETS';
      this.statusReason = !this.storageHealthy
        ? 'The ledger is unavailable; new orders are paused.'
        : !this.tradingEnabled
          ? 'Read-only monitoring; live order submission is disabled.'
          : !this.liveAccount.accountReady
            ? this.liveAccount.status === 'AUTH_ERROR'
              ? 'Polymarket authentication failed; live orders are paused.'
              : 'Waiting for the Polymarket account snapshot before submitting orders.'
            : connected
              ? 'Watching Binance closed-candle direction and BTC 5-minute Polymarket asks for recovery triggers.'
              : 'Waiting for the Polymarket CLOB WebSocket to connect.';
    } catch (error) {
      this.error = String(error?.message || error).slice(0, 240);
      this.status = 'ERROR';
      this.statusReason = 'The live strategy paused after a market or exchange error.';
    } finally {
      this.tickInProgress = false;
    }
    return this.snapshot();
  }

  async advanceWindow(start, now) {
    const previousStart = this.windowStart;
    const previousOpenPositions = previousStart == null ? 0 : this.positions.filter(position =>
      position.windowStart === previousStart && position.status === 'OPEN').length;
    if (previousStart != null) {
      for (const position of this.positions) {
        if (position.windowStart === previousStart && position.status === 'OPEN') {
          position.status = 'PENDING_RESOLUTION';
          position.pendingResolutionAt = now;
          position.unrealizedPnlEstimate = null;
        }
      }
    }
    this.closeMarketStream();
    this.windowStart = start;
    this.windowEnd = start + WINDOW_MS;
    this.marketContexts.clear();
    this.tokenRefs.clear();
    this.books.clear();
    if (!this.windows.has(start)) this.windows.set(start, newWindowState(start));
    this.emitAudit('WINDOW_STARTED', {
      windowStart: start,
      windowEnd: start + WINDOW_MS,
      previousWindowStart: previousStart,
      previousOpenPositions,
    });
    await this.persist();
  }

  windowState(start = this.windowStart) {
    if (!this.windows.has(start)) this.windows.set(start, newWindowState(start));
    return this.windows.get(start);
  }

  async loadCurrentMarkets(start, now) {
    const asset = 'BTC';
    let market = null;
    try {
      market = await this.marketData.getAssetMarket(asset.toLowerCase(), start, WINDOW_MS);
    } catch {
      market = null;
    }
    if (!market || Number(market.start) !== start || Number(market.end) !== start + WINDOW_MS
      || !market.tokens?.UP || !market.tokens?.DOWN) {
      this.marketContexts.delete(asset);
      return;
    }
    const prior = this.marketContexts.get(asset);
    if (prior?.id === market.id && prior.start === start) return;
    const gammaMinimum = finite(
      market.raw?.orderMinSize ?? market.raw?.order_min_size ?? market.raw?.min_order_size,
      null,
    );
    const context = {
      ...market,
      asset,
      start,
      end: start + WINDOW_MS,
      minimumOrderSizeBySide: Object.fromEntries(SIDES.map(side => [side, gammaMinimum])),
    };
    this.marketContexts.set(asset, context);
    for (const side of SIDES) {
      const tokenId = String(context.tokens[side]);
      this.tokenRefs.set(tokenId, { asset, side, market: context });
      this.books.set(tokenId, emptyBook());
    }
    await Promise.all(SIDES.map(async side => {
      const tokenId = String(context.tokens[side]);
      try {
        const book = await this.marketData.getBook(tokenId);
        const bookMinimum = finite(
          book?.min_order_size ?? book?.minOrderSize ?? book?.minimumOrderSize,
          null,
        );
        if (Number.isFinite(bookMinimum) && bookMinimum > 0) {
          context.minimumOrderSizeBySide[side] = bookMinimum;
        }
        this.applyBookSnapshot({ asset_id: tokenId, bids: book?.bids, asks: book?.asks }, now);
      } catch (error) {
        this.log('BOOK_LOAD_ERROR', `${asset} ${side} order book could not be loaded.`, {
          asset,
          side,
          error: String(error?.message || error).slice(0, 140),
        });
      }
    }));
  }

  syncMarketStream() {
    const tokenIds = [];
    for (const market of this.marketContexts.values()) {
      if (Number(market.start) !== Number(this.windowStart)) continue;
      tokenIds.push(String(market.tokens.UP), String(market.tokens.DOWN));
    }
    const uniqueTokens = [...new Set(tokenIds)].filter(Boolean).sort();
    const signature = uniqueTokens.join('|');
    if (signature === this.streamSignature) return;
    this.closeMarketStream();
    this.streamSignature = signature;
    if (!uniqueTokens.length) {
      this.websocket = { ...this.websocket, status: 'WAITING', error: null };
      return;
    }
    if (typeof this.marketData.connectMarketStream !== 'function') {
      this.websocket = { ...this.websocket, status: 'ERROR', error: 'CLOB WebSocket is unavailable.' };
      return;
    }
    const generation = ++this.streamGeneration;
    this.websocket = { ...this.websocket, status: 'CONNECTING', error: null };
    this.marketStream = this.marketData.connectMarketStream(uniqueTokens, {
      heartbeatMs: 10_000,
      reconnectMinMs: 1_000,
      reconnectMaxMs: 15_000,
      onMessage: event => {
        if (generation !== this.streamGeneration) return;
        this.handleMarketMessage(event);
      },
      onStatus: update => {
        if (generation !== this.streamGeneration) return;
        this.websocket = {
          ...this.websocket,
          ...update,
          connectedAt: String(update?.status || '').toUpperCase() === 'CONNECTED'
            ? this.now() : this.websocket.connectedAt,
        };
      },
    });
  }

  closeMarketStream() {
    this.streamGeneration += 1;
    try { this.marketStream?.close?.(); } catch {}
    this.marketStream = null;
    this.streamSignature = '';
  }

  handleMarketMessage(event) {
    if (Array.isArray(event)) {
      for (const item of event) this.handleMarketMessage(item);
      return;
    }
    if (!event || typeof event !== 'object') return;
    const payload = event.payload && typeof event.payload === 'object'
      ? { ...event, ...event.payload }
      : event;
    const type = String(payload.event_type || payload.eventType || payload.type || '');
    if (!type || type === 'PONG' || type === 'price_change' && !Array.isArray(payload.price_changes)) return;
    this.websocket.lastMessageAt = this.now();
    if (type === 'book') this.applyBookSnapshot(payload, this.now());
    else if (type === 'price_change') this.applyPriceChanges(payload, this.now());
    else if (type === 'best_bid_ask') this.applyBestBidAsk(payload, this.now());
    void this.tick();
  }

  applyBookSnapshot(event, now) {
    const tokenId = String(event.asset_id || event.assetId || '');
    if (!this.tokenRefs.has(tokenId)) return false;
    const book = {
      bids: normalizeLevels(event.bids, true),
      asks: normalizeLevels(event.asks),
      updatedAt: now,
      sourceTimestamp: finite(event.timestamp, now),
    };
    this.books.set(tokenId, book);
    return true;
  }

  applyPriceChanges(event, now) {
    const changes = Array.isArray(event.price_changes)
      ? event.price_changes
      : Array.isArray(event.priceChanges) ? event.priceChanges : [];
    for (const change of changes) {
      const tokenId = String(change.asset_id || change.assetId || event.asset_id || '');
      const book = this.books.get(tokenId);
      if (!book) continue;
      const bookSide = String(change.side || '').toUpperCase() === 'BUY' ? 'bids' : 'asks';
      const price = Number(change.price);
      const size = Number(change.size);
      if (!Number.isFinite(price) || price <= 0 || price >= 1 || !Number.isFinite(size)) continue;
      const levels = new Map(book[bookSide].map(level => [level.price, level.size]));
      if (size <= 0) levels.delete(price);
      else levels.set(price, size);
      book[bookSide] = normalizeLevels([...levels].map(([levelPrice, levelSize]) => ({
        price: levelPrice,
        size: levelSize,
      })), bookSide === 'bids');
      book.updatedAt = now;
      book.sourceTimestamp = finite(event.timestamp, now);
    }
  }

  applyBestBidAsk(event, now) {
    const tokenId = String(event.asset_id || event.assetId || '');
    const book = this.books.get(tokenId);
    if (!book) return false;
    for (const [key, side] of [['best_bid', 'bids'], ['bestBid', 'bids'], ['best_ask', 'asks'], ['bestAsk', 'asks']]) {
      if (event[key] == null) continue;
      const price = Number(event[key]);
      if (!Number.isFinite(price) || price <= 0 || price >= 1) continue;
      const sizeKey = key === 'best_bid' || key === 'bestBid'
        ? (event.best_bid_size ?? event.bestBidSize)
        : (event.best_ask_size ?? event.bestAskSize);
      const size = Math.max(EPSILON, Number(sizeKey) || 0);
      const rest = book[side].filter(level => Math.abs(level.price - price) > EPSILON);
      book[side] = normalizeLevels([...rest, { price, size }], side === 'bids');
    }
    book.updatedAt = now;
    return true;
  }

  quote(side, asset = 'BTC') {
    const market = this.marketContexts.get(asset);
    const tokenId = String(market?.tokens?.[side] || '');
    const book = this.books.get(tokenId);
    return {
      asset,
      side,
      tokenId,
      marketId: market?.id || null,
      marketSlug: market?.slug || null,
      conditionId: market?.conditionId || market?.id || null,
      start: market?.start ?? null,
      end: market?.end ?? null,
      bestBid: book?.bids?.[0]?.price ?? null,
      bidSize: book?.bids?.[0]?.size ?? 0,
      bestAsk: book?.asks?.[0]?.price ?? null,
      askSize: book?.asks?.[0]?.size ?? 0,
      bids: book?.bids || [],
      asks: book?.asks || [],
      updatedAt: book?.updatedAt ?? null,
    };
  }

  quoteIsFresh(quote, now) {
    return quote.start === this.windowStart && quote.end === this.windowEnd
      && Boolean(quote.marketId && quote.tokenId)
      && Number.isFinite(Number(quote.updatedAt))
      && now >= Number(quote.updatedAt)
      && now - Number(quote.updatedAt) <= MAX_QUOTE_AGE_MS
      && Number.isFinite(Number(quote.bestAsk))
      && Number(quote.bestAsk) > 0 && Number(quote.bestAsk) < 1;
  }

  emitAudit(type, fields = {}) {
    if (!this.auditLogger) return;
    const record = {
      source: 'btc-5m-recovery-rungs-live',
      type,
      at: Number(this.now()),
      ...fields,
    };
    try {
      this.auditLogger(record);
    } catch {
      // Audit output must never block or alter live trading decisions.
    }
  }

  orderGate(now) {
    if (this.windowStart == null || now >= this.windowEnd) return 'WINDOW_ENDED';
    if (this.windowStart < this.earliestTradableWindowStart) return 'WINDOW_NOT_TRADABLE';
    if (!this.storageHealthy) return 'LEDGER_NOT_READY';
    if (!this.tradingEnabled) return 'LIVE_TRADING_DISABLED';
    if (!this.liveAccount.accountReady) return 'ACCOUNT_NOT_READY';
    return null;
  }

  pendingCount(state) {
    return SIDES.reduce((sum, side) => sum + RUNGS.filter(rung =>
      state.sides[side].rungs[rung.id].status === 'TRIGGERED').length, 0);
  }

  // Tracks arming and detects true recovery crossings from fresh asks. A rung
  // arms on an ask strictly below its dip level and stays armed; a trigger is
  // an actual crossing (previous ask < trigger, current ask >= trigger).
  // Arming and previous-ask tracking continue while order submission is gated.
  trackRungs(state, quotes, now) {
    const crossings = { UP: [], DOWN: [] };
    if (this.windowStart < this.earliestTradableWindowStart) return crossings;
    for (const side of SIDES) {
      const quote = quotes[side];
      const sideState = state.sides[side];
      if (!this.quoteIsFresh(quote, now)) continue;
      const ask = mills(quote.bestAsk);
      sideState.lastAsk = Number(quote.bestAsk);
      sideState.lastAskAt = quote.updatedAt;
      const gateAllowsSide = state.candleGate?.allowedSide === side
        || state.candleGate?.allowedSides?.includes?.(side);
      if (!gateAllowsSide) {
        for (const rungState of Object.values(sideState.rungs)) {
          if (FINAL_RUNG_STATUSES.has(rungState.status) || rungState.status === 'LOCKED_OUT'
            || rungState.status === 'TRIGGERED') continue;
          rungState.armed = false;
          rungState.lastAsk = Number(quote.bestAsk);
          rungState.status = 'CANDLE_FILTERED';
          rungState.reason = state.candleGate?.allowedSide
            ? `${state.candleGate.allowedSide} is the only side allowed by the previous closed BTC candle.`
            : 'No closed-candle direction is available; this side cannot arm.';
        }
        continue;
      }
      for (const rung of RUNGS) {
        const rungState = sideState.rungs[rung.id];
        const previous = rungState.lastAsk;
        rungState.lastAsk = Number(quote.bestAsk);
        if (FINAL_RUNG_STATUSES.has(rungState.status) || rungState.status === 'LOCKED_OUT'
          || rungState.status === 'TRIGGERED') continue;
        if (ask < mills(rung.armBelow) && !rungState.armed) {
          rungState.armed = true;
          rungState.armedAt = now;
          rungState.armedAsk = Number(quote.bestAsk);
          rungState.status = 'ARMED';
        }
        if (rungState.armed && previous != null
          && mills(previous) < mills(rung.triggerAtLeast) && ask >= mills(rung.triggerAtLeast)) {
          crossings[side].push(rung);
        }
      }
    }
    return crossings;
  }

  async checkEntries(now) {
    if (this.windowStart == null || this.windowEnd == null) return;
    const state = this.windowState();
    const quotes = Object.fromEntries(SIDES.map(side => [side, this.quote(side)]));
    const hadResolvedGate = state.candleGate?.resolved === true;
    let candleGate = this.resolveCandleGate(state, now);
    if (!hadResolvedGate && candleGate?.resolved) {
      state.candleGate = { ...candleGate, fixedAt: now };
      candleGate = state.candleGate;
      this.emitAudit('BTC_CANDLE_GATE_RESOLVED', {
        windowStart: this.windowStart,
        status: candleGate.status,
        allowedSide: candleGate.allowedSide || null,
        candleStart: candleGate.candleStart || null,
        candleCloseAt: candleGate.candleCloseAt || null,
        source: candleGate.source,
      });
      await this.persist();
    }
    const allowedSides = Array.isArray(candleGate?.allowedSides)
      ? candleGate.allowedSides.filter(side => SIDES.includes(side))
      : SIDES.includes(candleGate?.allowedSide) ? [candleGate.allowedSide] : [];
    if (!candleGate?.resolved || !allowedSides.length) {
      this.markCandleBlocked(state, [], candleGate?.reason
        || 'Waiting for the exact previous closed BTC 5-minute candle; neither side may arm.');
      return;
    }
    this.markCandleBlocked(state, allowedSides, allowedSides.length === 1
      ? `${allowedSides[0]} is the only side allowed by the previous closed BTC candle.`
      : 'Both sides are allowed by the test gate.');
    const crossings = this.trackRungs(state, quotes, now);
    if (this.orderGate(now)) return;

    let side = state.lockedSide;
    if (!side) {
      const candidates = SIDES.map(candidate => ({ side: candidate, rungs: crossings[candidate] }))
        .filter(candidate => candidate.rungs.length);
      if (!candidates.length) return;
      // Earliest quote timestamp wins; an exact timestamp tie goes to UP.
      candidates.sort((left, right) =>
        Number(quotes[left.side].updatedAt) - Number(quotes[right.side].updatedAt)
        || SIDES.indexOf(left.side) - SIDES.indexOf(right.side));
      const winner = candidates[0];
      side = winner.side;
      state.lockedSide = side;
      state.lockedAt = now;
      state.lockedRung = winner.rungs[0].id;
      state.lockReason = candidates.length > 1
        ? `Both sides triggered; ${side} won by ${Number(quotes.UP.updatedAt) === Number(quotes.DOWN.updatedAt) ? 'the deterministic UP tie-break' : 'the earlier quote timestamp'}.`
        : `${side} rung ${winner.rungs[0].id} was the first recovery trigger.`;
      for (const other of SIDES.filter(item => item !== side)) {
        for (const rungState of Object.values(state.sides[other].rungs)) {
          if (!FINAL_RUNG_STATUSES.has(rungState.status)) rungState.status = 'LOCKED_OUT';
        }
      }
      this.emitAudit('WINDOW_SIDE_LOCKED', {
        windowStart: this.windowStart,
        side,
        rung: state.lockedRung,
        reason: state.lockReason,
      });
      await this.log('WINDOW_SIDE_LOCKED', `${this.windowStart}: ${state.lockReason}`, {
        windowStart: this.windowStart,
        side,
      });
    }

    const due = crossings[side];
    if (!due.length) return;
    // Mark and persist the rungs before any await so a concurrent tick cannot
    // submit them twice and a restart cannot repeat them. Only confirmed fills
    // count toward the cap; queued attempts reserve slots while pending.
    const entries = [];
    for (const rung of due) {
      const rungState = state.sides[side].rungs[rung.id];
      const used = state.entriesFilled + this.pendingCount(state);
      if (used >= MAX_ENTRIES_PER_WINDOW) {
        rungState.status = 'ARMED';
        rungState.reason = `Window cap full: ${state.entriesFilled} filled + ${this.pendingCount(state)} pending of ${MAX_ENTRIES_PER_WINDOW}; the rung stays armed and nothing was queued.`;
        continue;
      }
      rungState.status = 'TRIGGERED';
      rungState.triggeredAt = now;
      rungState.triggerAsk = Number(quotes[side].bestAsk);
      rungState.triggerQuoteAt = Number(quotes[side].updatedAt);
      entries.push({ rung, rungState });
    }
    await this.persist();
    if (!entries.length) return;

    for (const entry of entries) {
      await this.enterRung(state, side, entry.rung, entry.rungState);
    }
    void this.refreshAccount(true);
  }

  // Looks up uncertain orders on the exchange. A confirmed fill becomes a
  // position; a confirmed terminal non-fill re-arms the rung (new crossing
  // required). Orders with no exchange ID or no terminal answer stay blocked.
  async reconcileUncertainOrders(now) {
    if (!this.trader || typeof this.trader.fetchOrder !== 'function'
      || now - (this.lastReconcileAt || 0) < RECONCILE_INTERVAL_MS) return;
    const pending = this.orders.filter(order => order.action === 'BUY_ENTRY' && order.id
      && ['SUBMISSION_UNCERTAIN', 'CANCEL_UNCERTAIN'].includes(order.status));
    if (!pending.length) return;
    this.lastReconcileAt = now;
    for (const order of pending) {
      const state = this.windows.get(order.windowStart);
      const rungState = state?.sides?.[order.side]?.rungs?.[order.rung];
      if (!rungState || rungState.status !== 'UNCERTAIN') continue;
      let latest;
      try { latest = await this.trader.fetchOrder(order.id); } catch { continue; }
      const matched = matchedShares(latest);
      if (!isTerminal(latest) && matched <= EPSILON) continue;
      order.exchangeStatus = orderStatus(latest);
      order.exchangeSizeMatched = matched;
      order.matchedShares = Math.max(order.matchedShares, matched);
      order.status = orderStatus(latest);
      order.reconciledAt = now;
      await this.loadFillDetails(order);
      this.applyOrderFill(order);
      rungState.positionId = order.positionId || null;
      const side = order.side;
      const rung = RUNGS.find(item => item.id === order.rung);
      if (order.positionId) state.entriesFilled += 1;
      this.recordAttempt(state, side, rung, rungState, order.positionId ? 'FILLED' : 'NO_FILL',
        order.positionId
          ? `Reconciled: filled ${round(order.matchedShares, 4)} shares.`
          : `Reconciled: exchange confirmed no fill (${order.status}); the rung is re-armed and needs a fresh crossing.`,
        { orderLocalId: order.localId, reconciled: true, orderStatus: order.status });
      await this.persist();
      await this.log('UNCERTAIN_ORDER_RECONCILED',
        `${order.side} rung ${order.rung} order reconciled as ${order.status}.`,
        { windowStart: order.windowStart, side: order.side, rung: order.rung });
    }
  }

  // Records one attempt's diagnostics and, for a definitive non-fill, leaves
  // the rung armed. Its previous ask is reset to the latest observed ask so
  // only a fresh below-trigger then upward crossing can retry it.
  recordAttempt(state, side, rung, rungState, outcome, reason, extra = {}) {
    state.attemptCount += 1;
    rungState.attemptCount += 1;
    const record = { at: Number(this.now()), outcome, reason, ...extra };
    rungState.attempts.unshift(record);
    if (rungState.attempts.length > MAX_ATTEMPT_RECORDS) rungState.attempts.length = MAX_ATTEMPT_RECORDS;
    rungState.lastAttempt = record;
    rungState.reason = reason;
    if (outcome === 'FILLED') {
      rungState.status = 'FILLED';
    } else if (outcome === 'UNCERTAIN') {
      rungState.status = 'UNCERTAIN';
    } else {
      rungState.status = 'ARMED';
      const quote = this.quote(side);
      rungState.lastAsk = Number.isFinite(Number(quote.bestAsk)) ? Number(quote.bestAsk) : null;
    }
    return record;
  }

  collateralCheck(entryPriceEstimate, market, sizing) {
    const collateral = Number(this.liveAccount.collateral);
    if (!Number.isFinite(collateral)) {
      return { ok: false, reason: 'COLLATERAL_UNKNOWN', required: null, available: null };
    }
    const price = Number(entryPriceEstimate);
    if (!Number.isFinite(price) || price <= 0 || price >= 1) {
      return { ok: false, reason: 'ENTRY_PRICE_ESTIMATE_UNAVAILABLE', required: null, available: round(collateral, 4) };
    }
    if (!sizing?.ok || !Number.isFinite(Number(sizing.requestedUsd))) {
      return {
        ok: false,
        reason: sizing?.reason || 'MINIMUM_ORDER_SIZE_UNAVAILABLE',
        required: null,
        available: round(collateral, 4),
      };
    }
    const maximumGrossCost = Number(sizing.requestedUsd);
    const feeEstimate = maximumTakerFeeForNotional(maximumGrossCost, market);
    const required = maximumGrossCost + feeEstimate + COLLATERAL_BUFFER_USD;
    return {
      ok: collateral + EPSILON >= required,
      reason: collateral + EPSILON >= required ? null : 'INSUFFICIENT_COLLATERAL_FOR_USD_NOTIONAL_PLUS_FEES',
      required: round(required, 4),
      available: round(collateral, 4),
      feeEstimate: round(feeEstimate, 6),
      maximumGrossCost: round(maximumGrossCost, 6),
      baseNotionalUsd: sizing.baseNotionalUsd,
      minimumOrderShares: sizing.minimumOrderShares,
      minimumNotionalUsd: sizing.minimumNotionalUsd,
      requestedUsd: sizing.requestedUsd,
      feeEstimateBasis: 'maximum modeled taker fee over the price range allowed by the market tick and $0.99 cap',
    };
  }

  async enterRung(state, side, rung, rungState) {
    const startedAt = Number(this.now());
    // Read token/market identifiers only; the quote is not revalidated or
    // depth-checked after the trigger.
    const quote = this.quote(side);
    const market = this.marketContexts.get('BTC');
    const triggerAsk = Number(rungState.triggerAsk);
    const quoteAgeMsAtTrigger = Number.isFinite(Number(rungState.triggerQuoteAt))
      ? Math.max(0, startedAt - Number(rungState.triggerQuoteAt)) : null;
    const sizing = orderSizing(market, side);
    if (!sizing.ok) {
      rungState.collateralCheck = {
        ok: false,
        reason: sizing.reason,
        required: null,
        available: round(Number(this.liveAccount.collateral), 4),
      };
      this.recordAttempt(state, side, rung, rungState, 'SKIPPED_MINIMUM_SIZE',
        'Market minimum size is unavailable. No order was sent; the rung stays armed.', {
          triggerAsk,
          quoteAgeMsAtTrigger,
          sizing,
        });
      await this.log('RUNG_SKIPPED', `${side} rung ${rung.id}: ${rungState.reason}`, {
        windowStart: this.windowStart, side, rung: rung.id,
      });
      return null;
    }
    const collateral = this.collateralCheck(triggerAsk, market, sizing);
    rungState.collateralCheck = collateral;
    if (!collateral.ok) {
      this.recordAttempt(state, side, rung, rungState, 'SKIPPED_COLLATERAL',
        `${collateral.reason}. No order was sent; the rung stays armed.`, {
          triggerAsk,
          quoteAgeMsAtTrigger,
          collateral,
        });
      await this.log('RUNG_SKIPPED', `${side} rung ${rung.id}: ${rungState.reason}`, {
        windowStart: this.windowStart, side, rung: rung.id,
      });
      return null;
    }
    const order = {
      localId: `rung-live-${this.now()}-${++this.orderSequence}`,
      id: null,
      action: 'BUY_ENTRY',
      strategyId: STRATEGY_ID,
      asset: 'BTC',
      side,
      rung: rung.id,
      tokenId: quote.tokenId,
      marketId: quote.marketId,
      marketSlug: quote.marketSlug,
      conditionId: quote.conditionId,
      windowStart: this.windowStart,
      windowEnd: this.windowEnd,
      orderType: ORDER_TYPE,
      orderStyle: 'USD_NOTIONAL_MARKET_BUY',
      amountUsd: sizing.requestedUsd,
      baseNotionalUsd: sizing.baseNotionalUsd,
      minimumOrderShares: sizing.minimumOrderShares,
      minimumNotionalUsd: sizing.minimumNotionalUsd,
      requestedShares: null,
      limitPrice: BUY_PRICE_CAP,
      triggerAsk,
      quoteAtTrigger: rungState.triggerQuoteAt ?? null,
      quoteAgeMsAtTrigger,
      estimatedShares: round(sizing.requestedUsd / triggerAsk, 6),
      averagePriceEstimate: triggerAsk,
      matchedShares: 0,
      status: 'SUBMITTING',
      submittedAt: null,
      processed: false,
      error: null,
    };
    this.orders.unshift(order);
    rungState.orderLocalId = order.localId;
    await this.submitOrder(order);
    this.applyOrderFill(order);
    const outcome = order.positionId ? 'FILLED'
      : order.status === 'SUBMISSION_UNCERTAIN' || order.status === 'CANCEL_UNCERTAIN' ? 'UNCERTAIN'
        : order.status === 'REJECTED' ? 'REJECTED'
          : order.status === 'NOT_SUBMITTED' || order.status === 'BLOCKED_DUPLICATE' ? 'NOT_SUBMITTED'
            : 'NO_FILL';
    rungState.positionId = order.positionId || null;
    this.recordAttempt(state, side, rung, rungState, outcome, order.positionId
      ? `Filled ${round(order.matchedShares, 4)} shares from a ${round(order.amountUsd, 4)} USD FOK buy; venue minimum was ${round(order.minimumOrderShares, 4)} shares.`
      : outcome === 'UNCERTAIN'
        ? `Order outcome uncertain (${order.status}); the rung is blocked until the exchange order is reconciled.`
        : `No fill (${order.status}${order.noFillReason ? `: ${order.noFillReason}` : ''}); the rung stays armed and retries only after a fresh dip below the trigger and a new upward crossing.`,
      {
        orderLocalId: order.localId,
        orderStatus: order.status,
        noFillDiagnostics: order.noFillDiagnostics || null,
      });
    if (order.positionId) {
      state.entriesFilled += 1;
      const spent = Number(order.costUsd) + Number(order.feesEstimate || 0);
      if (Number.isFinite(Number(this.liveAccount.collateral)) && Number.isFinite(spent)) {
        this.liveAccount.collateral = Math.max(0, Number(this.liveAccount.collateral) - spent);
      }
    }
    await this.persist();
    await this.log(order.positionId ? 'RUNG_ENTRY_FILLED' : 'RUNG_ENTRY_NOT_FILLED',
      `${side} rung ${rung.id}: ${rungState.reason}`, {
        windowStart: this.windowStart, side, rung: rung.id, orderStatus: order.status,
      });
    this.emitAudit('RUNG_ENTRY_RESULT', {
      windowStart: this.windowStart,
      side,
      rung: rung.id,
      status: rungState.status,
      baseNotionalUsd: sizing.baseNotionalUsd,
      requestedUsd: round(order.amountUsd, 6),
      minimumOrderShares: sizing.minimumOrderShares,
      minimumNotionalUsd: sizing.minimumNotionalUsd,
      matchedShares: round(order.matchedShares, 6),
      costUsd: order.costUsd == null ? null : round(order.costUsd, 6),
    });
    return order;
  }

  async submitOrder(order) {
    if (!this.trader || !this.tradingEnabled || !this.liveAccount.accountReady) {
      order.status = 'NOT_SUBMITTED';
      order.error = 'Live account is not ready.';
      this.emitAudit('ORDER_NOT_SUBMITTED', this.auditOrderFields(order));
      return order;
    }
    const lock = `${order.tokenId}:${order.action}`;
    if (this.activeOrderTokens.has(lock)) {
      order.status = 'BLOCKED_DUPLICATE';
      order.error = 'Another live order is active for this outcome token.';
      this.emitAudit('ORDER_NOT_SUBMITTED', this.auditOrderFields(order));
      return order;
    }
    this.activeOrderTokens.add(lock);
    this.emitAudit('ORDER_SUBMISSION_STARTED', this.auditOrderFields(order));
    await this.persist();
    try {
      if (typeof this.trader.placeFokMarketBuy !== 'function') {
        const error = new Error('The Polymarket trader cannot place USD-notional FOK market buys; no order was sent.');
        error.submissionUncertain = false;
        throw error;
      }
      order.submittedAt = Number(this.now());
      const response = await this.trader.placeFokMarketBuy(
        order.tokenId,
        Number(order.amountUsd),
        Number(order.limitPrice),
      );
      order.acknowledgedAt = Number(this.now());
      order.id = String(response.id);
      order.status = orderStatus(response);
      order.postStatus = response.status || null;
      order.responseMakingAmount = decimal(response.makingAmount);
      order.responseTakingAmount = decimal(response.takingAmount);
      order.tradeIds = Array.isArray(response.tradeIds) ? response.tradeIds : [];
      order.transactionsHashes = Array.isArray(response.transactionsHashes)
        ? response.transactionsHashes : [];
      order.updatedAt = this.now();
      await this.persist();
      await this.pollOrder(order);
      await this.loadFillDetails(order);
      this.emitAudit('ORDER_RESULT', this.auditOrderFields(order));
      return order;
    } catch (error) {
      order.error = String(error?.message || error).slice(0, 220);
      order.updatedAt = this.now();
      order.errorCode = error?.code ? String(error.code).slice(0, 64) : null;
      if (error?.noFill === true) {
        order.status = 'NO_FILL';
        order.noFillReason = order.error;
        order.acknowledgedAt = Number(this.now());
      } else {
        order.status = error?.submissionUncertain === false ? 'REJECTED' : 'SUBMISSION_UNCERTAIN';
        order.retryPolicy = 'DO_NOT_RETRY_THIS_RUNG_WINDOW';
      }
      this.emitAudit(order.status === 'SUBMISSION_UNCERTAIN' ? 'ORDER_UNCERTAIN' : 'ORDER_RESULT',
        this.auditOrderFields(order));
      await this.persist();
      if (order.status === 'SUBMISSION_UNCERTAIN') {
        await this.log('BUY_ORDER_UNCERTAIN',
          `BUY_ENTRY result is ${order.status}; the record is retained and no blind duplicate order will be sent.`,
          { localOrderId: order.localId, orderId: order.id, asset: order.asset, side: order.side, rung: order.rung });
      }
      return order;
    } finally {
      this.activeOrderTokens.delete(lock);
      await this.persist();
    }
  }

  auditOrderFields(order) {
    return {
      localOrderRef: order.localId,
      windowStart: order.windowStart,
      windowEnd: order.windowEnd,
      action: order.action,
      asset: order.asset,
      side: order.side,
      rung: order.rung,
      orderType: order.orderType,
      status: order.status,
      requestedUsd: order.amountUsd == null ? null : round(order.amountUsd, 4),
      baseNotionalUsd: order.baseNotionalUsd == null ? null : round(order.baseNotionalUsd, 4),
      minimumOrderShares: order.minimumOrderShares == null ? null : round(order.minimumOrderShares, 6),
      minimumNotionalUsd: order.minimumNotionalUsd == null ? null : round(order.minimumNotionalUsd, 4),
      requestedShares: order.requestedShares == null ? null : round(order.requestedShares, 6),
      matchedShares: round(order.matchedShares, 6),
      maxPrice: order.limitPrice == null ? null : round(order.limitPrice, 4),
      averagePrice: order.averagePrice == null ? null : round(order.averagePrice, 6),
      costUsd: order.costUsd == null ? null : round(order.costUsd, 6),
      feesEstimate: order.feesEstimate == null ? null : round(order.feesEstimate, 6),
      fillPriceBasis: order.fillPriceBasis || 'not_available',
      submittedAt: order.submittedAt,
      acknowledgedAt: order.acknowledgedAt || null,
      updatedAt: order.updatedAt || Number(this.now()),
    };
  }

  async pollOrder(order) {
    if (!order.id || typeof this.trader.fetchOrder !== 'function') {
      order.status = 'SUBMISSION_UNCERTAIN';
      order.error ||= 'The exchange order ID or order lookup is unavailable.';
      order.retryPolicy = 'DO_NOT_RETRY_THIS_RUNG_WINDOW';
      return;
    }
    const deadline = Number(this.now()) + this.orderTimeoutMs;
    let latest = null;
    do {
      latest = await this.trader.fetchOrder(order.id);
      order.exchangeStatus = orderStatus(latest);
      order.exchangeSizeMatched = matchedShares(latest);
      order.matchedShares = Math.max(order.matchedShares, order.exchangeSizeMatched);
      order.updatedAt = this.now();
      if (isTerminal(latest)) {
        order.status = orderStatus(latest);
        break;
      }
      if (Number(this.now()) >= deadline) break;
      await this.sleep(this.orderPollMs);
    } while (Number(this.now()) <= deadline);

    if (latest && !isTerminal(latest)) {
      // FOK orders must not rest. If the exchange still reports one as open,
      // cancel it once and keep whatever it confirms as matched.
      try {
        await this.trader.cancelOrder(order.id);
        latest = await this.trader.fetchOrder(order.id);
        order.exchangeSizeMatched = matchedShares(latest);
        order.matchedShares = Math.max(order.matchedShares, order.exchangeSizeMatched);
        order.status = isTerminal(latest) ? orderStatus(latest) : 'CANCELLED';
      } catch (error) {
        order.status = 'CANCEL_UNCERTAIN';
        order.error = String(error?.message || error).slice(0, 220);
        order.retryPolicy = 'DO_NOT_RETRY_THIS_RUNG_WINDOW';
      }
    }
  }

  // Best-effort lookup of the exchange's own trade rows for this order, used
  // for the execution timestamp, VWAP and fee-rate diagnostics.
  async loadFillDetails(order) {
    order.fillDetailsStatus = 'NOT_REQUESTED';
    if (typeof this.trader?.fetchOrderFills !== 'function') return;
    try {
      const fills = await this.trader.fetchOrderFills(order.id, order.tokenId, order.conditionId);
      if (Array.isArray(fills) && fills.length) {
        order.fills = fills.map(fill => ({
          price: decimal(fill.price),
          shares: decimal(fill.shares),
          feeRateBps: decimal(fill.feeRateBps),
          matchedAt: fill.matchedAt || null,
          transactionHash: fill.transactionHash || null,
          status: fill.status || null,
        }));
        order.fillDetailsStatus = 'EXCHANGE_TRADES';
      } else {
        order.fillDetailsStatus = 'NO_TRADES_RETURNED';
      }
    } catch (error) {
      order.fillDetailsStatus = 'UNAVAILABLE';
      order.fillDetailsError = String(error?.message || error).slice(0, 140);
    }
  }

  applyOrderFill(order) {
    const exchangeShares = Number(order.exchangeSizeMatched) || 0;
    const responseShares = Number(order.responseTakingAmount) || 0;
    const tradeShares = (order.fills || []).reduce((sum, fill) => sum + (Number(fill.shares) || 0), 0);
    // The order lookup is authoritative; the placement response and trade rows
    // are fallbacks. Disagreements are recorded rather than hidden.
    const shares = exchangeShares > EPSILON ? exchangeShares
      : responseShares > EPSILON ? responseShares : tradeShares;
    if (shares > EPSILON) {
      const sources = [exchangeShares, responseShares, tradeShares].filter(value => value > EPSILON);
      if (sources.some(value => Math.abs(value - shares) > 1e-4)) {
        order.fillDiscrepancy = { exchangeShares, responseShares, tradeShares };
      }
    }
    if (shares <= EPSILON) {
      if (!['REJECTED', 'CANCELLED', 'UNFILLED', 'UNMATCHED', 'NO_FILL', 'SUBMISSION_UNCERTAIN',
        'CANCEL_UNCERTAIN', 'NOT_SUBMITTED', 'BLOCKED_DUPLICATE'].includes(order.status)) {
        order.status = 'UNFILLED';
      }
      order.matchedShares = 0;
      order.noFillReason ||= order.error || order.exchangeStatus || order.status;
      order.noFillDiagnostics = {
        exchangeStatus: order.exchangeStatus || null,
        postStatus: order.postStatus || null,
        errorCode: order.errorCode || null,
        message: order.error || null,
        triggerAsk: order.triggerAsk,
        quoteAtTrigger: order.quoteAtTrigger ?? null,
        quoteAgeMsAtTrigger: order.quoteAgeMsAtTrigger ?? null,
        estimatedShares: order.estimatedShares,
        maxPrice: order.limitPrice,
        requestedUsd: order.amountUsd,
        baseNotionalUsd: order.baseNotionalUsd,
        minimumOrderShares: order.minimumOrderShares,
        minimumNotionalUsd: order.minimumNotionalUsd,
        requestedShares: order.requestedShares,
        responseMakingAmount: order.responseMakingAmount ?? null,
        responseTakingAmount: order.responseTakingAmount ?? null,
        note: `FOK market buy requests ${order.amountUsd} USD before fees at or below the $${BUY_PRICE_CAP} cap; the venue fills the full order or kills it. The bot does not pre-check local book depth.`,
      };
      order.processed = true;
      order.processedMatchedShares = 0;
      return;
    }
    const tradeCost = (order.fills || []).reduce((sum, fill) =>
      sum + (Number(fill.price) || 0) * (Number(fill.shares) || 0), 0);
    let costUsd;
    let basis;
    if (order.responseMakingAmount > EPSILON) {
      costUsd = order.responseMakingAmount;
      basis = 'exchange placement response (making amount / matched shares)';
    } else if (tradeCost > EPSILON && Math.abs(tradeShares - shares) <= 1e-4) {
      costUsd = tradeCost;
      basis = 'exchange trade rows (price x size)';
    } else {
      costUsd = Number(order.amountUsd);
      basis = 'requested USD notional; verify against account activity';
    }
    const price = costUsd / shares;
    const fees = takerFeeAt(price, shares, feeParameters(this.marketContexts.get(order.asset)
      || { raw: { feesEnabled: true } }));
    const matchedAt = (order.fills || []).map(fill => Date.parse(fill.matchedAt))
      .filter(Number.isFinite).sort((a, b) => a - b)[0];
    order.matchedShares = shares;
    order.costUsd = round(costUsd, 6);
    order.averagePrice = round(price, 6);
    order.feesEstimate = round(fees, 6);
    order.feeBasis = 'ESTIMATED_FROM_MARKET_FEE_SCHEDULE; exchange does not return the fee in the order response';
    order.fillPriceBasis = basis;
    order.matchedAt = Number.isFinite(matchedAt) ? matchedAt : order.acknowledgedAt || null;
    order.matchedAtSource = Number.isFinite(matchedAt) ? 'exchange trade timestamp' : 'order acknowledgement time';
    const position = {
      id: `rung-position-${++this.positionSequence}`,
      strategyId: STRATEGY_ID,
      asset: order.asset,
      side: order.side,
      rung: order.rung,
      tokenId: order.tokenId,
      marketId: order.marketId,
      marketSlug: order.marketSlug,
      conditionId: order.conditionId,
      windowStart: order.windowStart,
      windowEnd: order.windowEnd,
      submittedAt: order.submittedAt,
      entryAt: order.matchedAt,
      entryAtSource: order.matchedAtSource,
      orderId: order.id,
      orderLocalId: order.localId,
      orderType: order.orderType,
        requestedShares: order.requestedShares,
      requestedUsd: order.amountUsd,
      shares,
      initialShares: shares,
      entryPrice: round(price, 6),
      totalCostEstimate: round(costUsd, 6),
      entryFeesEstimate: round(fees, 6),
      soldShares: 0,
      exitProceedsEstimate: 0,
      exitFeesEstimate: 0,
      realizedPnlEstimate: 0,
      unrealizedPnlEstimate: null,
      markBid: null,
      markUpdatedAt: null,
      status: 'OPEN',
      exitReason: null,
    };
    this.positions.unshift(position);
    order.positionId = position.id;
    order.processed = true;
    order.processedMatchedShares = shares;
  }

  async resolveDue(now) {
    const waiting = this.positions.filter(position => position.status === 'PENDING_RESOLUTION');
    if (!waiting.length || now - this.lastResolutionPollAt < RESOLUTION_POLL_MS) return;
    this.lastResolutionPollAt = now;
    let resolutionChanged = false;
    const marketIds = [...new Set(waiting.map(position =>
      position.marketId || position.conditionId).filter(Boolean))];
    for (const marketId of marketIds) {
      const relatedPositions = waiting.filter(position =>
        (position.marketId || position.conditionId) === marketId);
      const conditionId = relatedPositions[0]?.conditionId || null;
      try {
        const result = await this.marketData.getMarket(marketId);
        const winner = winningOutcome(result);
        this.emitAudit('RESOLUTION_CHECK', {
          marketId,
          conditionId,
          windowStart: relatedPositions[0]?.windowStart ?? null,
          marketSlug: relatedPositions[0]?.marketSlug ?? null,
          status: winner ? 'RESOLVED' : 'PENDING',
          winner,
          positionsChecked: relatedPositions.length,
        });
        if (!winner) continue;
        for (const position of relatedPositions) {
          const sharesAtResolution = Number(position.shares) || 0;
          const won = winner.toUpperCase() === position.side;
          const payout = won ? sharesAtResolution : 0;
          position.status = won ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
          position.resolvedAt = now;
          position.winner = winner;
          position.resolutionPayoutEstimate = round(payout, 6);
          position.realizedPnlEstimate = round(
            (Number(position.realizedPnlEstimate) || 0)
            + payout
            - (Number(position.totalCostEstimate) || 0)
            - (Number(position.entryFeesEstimate) || 0),
            6,
          );
          this.emitAudit('RESOLUTION_POSITION_RESULT', {
            positionId: position.id,
            asset: position.asset,
            side: position.side,
            marketId: position.marketId,
            marketSlug: position.marketSlug,
            windowStart: position.windowStart,
            windowEnd: position.windowEnd,
            winner,
            result: won ? 'WIN' : 'LOSS',
            sharesAtResolution: round(sharesAtResolution, 6),
            payoutEstimate: round(payout, 6),
            realizedPnlEstimate: round(position.realizedPnlEstimate, 6),
            pnlBasis: 'book-based price estimate; not confirmed collateral redemption',
          });
          resolutionChanged = true;
        }
        await this.log('MARKET_RESOLVED', `Official market result: ${winner}. Live collateral changes only when Polymarket credits or redeems the tokens.`, {
          conditionId,
          winner,
        });
      } catch (error) {
        this.error = String(error?.message || error).slice(0, 180);
        this.emitAudit('RESOLUTION_LOOKUP_ERROR', {
          marketId,
          conditionId,
          windowStart: relatedPositions[0]?.windowStart ?? null,
          errorName: String(error?.name || 'Error').slice(0, 48),
        });
      }
    }
    if (resolutionChanged) await this.persist();
  }


  async refreshAccount(force) {
    if (!this.trader || !this.liveAccount.authenticated || this.accountRefreshInFlight) return;
    const now = Number(this.now());
    if (!force && now - this.lastAccountRefreshAt < this.accountRefreshMs) return;
    this.lastAccountRefreshAt = now;
    this.accountRefreshInFlight = true;
    try {
      const snapshot = await this.trader.getTradingSnapshot();
      this.liveAccount = {
        ...this.liveAccount,
        ...snapshot,
        authenticated: true,
        accountReady: snapshot.accountReady === true,
        status: snapshot.status || 'READY',
        error: null,
      };
      if (typeof this.trader.refreshDisplaySnapshot === 'function') {
        const display = await this.trader.refreshDisplaySnapshot();
        this.liveAccount = { ...this.liveAccount, ...display, authenticated: true };
      }
    } catch (error) {
      this.liveAccount.error = String(error?.message || error).slice(0, 180);
      this.liveAccount.accountReady = false;
      this.liveAccount.status = 'STALE';
    } finally {
      this.accountRefreshInFlight = false;
    }
  }

  updateOpenMarks(now) {
    for (const position of this.positions) {
      if (!['OPEN', 'PENDING_RESOLUTION'].includes(position.status)) continue;
      const quote = this.quote(position.side, position.asset);
      if (!quote.updatedAt || now - Number(quote.updatedAt) > MAX_QUOTE_AGE_MS) {
        position.markStatus = 'STALE';
        continue;
      }
      position.markStatus = quote.bestBid == null ? 'NO_BID' : 'LIVE';
      position.markBid = quote.bestBid;
      position.markUpdatedAt = quote.updatedAt;
      if (position.status === 'OPEN') {
        position.unrealizedPnlEstimate = quote.bestBid == null
          ? -Number(position.totalCostEstimate || 0) - Number(position.entryFeesEstimate || 0)
          : round(Number(quote.bestBid) * Number(position.shares)
            - Number(position.totalCostEstimate || 0)
            - Number(position.entryFeesEstimate || 0), 6);
      } else {
        position.unrealizedPnlEstimate = null;
      }
    }
  }

  async evaluateNow(now = Number(this.now())) {
    await this.checkEntries(now);
    return this.snapshot();
  }

  resolveCandleGate(state, now) {
    if (state.candleGate?.resolved) return state.candleGate;
    if (SIDES.includes(state.lockedSide)) {
      state.candleGate = {
        resolved: true,
        status: 'PRESERVED_EXISTING_WINDOW_LOCK',
        source: 'PERSISTED_WINDOW_STATE',
        windowStart: this.windowStart,
        allowedSide: state.lockedSide,
        fixedAt: now,
        reason: `The existing ${state.lockedSide} window lock is preserved; the candle filter will not change an active window.`,
      };
      return state.candleGate;
    }
    return this.candleFeed?.gateForWindow?.(this.windowStart) || {
      resolved: false,
      status: 'CANDLE_FEED_UNAVAILABLE',
      source: 'BINANCE_SPOT_5M',
      windowStart: this.windowStart,
      allowedSide: null,
      reason: 'Waiting for Binance BTC 5-minute candle data; no side may arm without it.',
    };
  }

  markCandleBlocked(state, allowedSides, reason) {
    for (const side of SIDES) {
      if (allowedSides.includes(side)) continue;
      for (const rungState of Object.values(state.sides[side].rungs)) {
        if (FINAL_RUNG_STATUSES.has(rungState.status) || rungState.status === 'LOCKED_OUT'
          || rungState.status === 'TRIGGERED') continue;
        rungState.armed = false;
        rungState.status = 'CANDLE_FILTERED';
        rungState.reason = reason;
      }
    }
  }

  strategySnapshot() {
    const market = this.marketContexts.get('BTC');
    const minimumShares = SIDES.map(side => marketMinimumShares(market, side))
      .filter(value => Number.isFinite(value) && value > 0);
    const minimumOrderShares = minimumShares.length ? Math.max(...minimumShares) : null;
    const minimumNotionalUsd = minimumOrderShares == null
      ? null : ceilCents(minimumOrderShares * BUY_PRICE_CAP);
    const currentRequestedUsd = minimumNotionalUsd == null
      ? null : ceilCents(Math.max(BASE_BUY_NOTIONAL_USD, minimumNotionalUsd));
    return {
      id: STRATEGY_ID,
      name: 'BTC 5m dip-recovery rungs (live)',
      version: STRATEGY_VERSION,
      assets: ['BTC'],
      timeframes: ['5m'],
      candleGate: 'Previous closed Binance BTCUSDT spot 5m candle: green allows UP only, red allows DOWN only. A doji inverts the immediately preceding candle; two consecutive dojis allow neither side.',
      candleGateSource: 'Binance BTCUSDT spot 5-minute kline WebSocket with REST history seed; the candle must exactly precede the Polymarket window.',
      rungs: RUNGS.map(rung => ({ ...rung })),
      entryShares: null,
      entryNotionalUsd: BASE_BUY_NOTIONAL_USD,
      minimumOrderSizeShares: minimumOrderShares,
      minimumEffectiveNotionalUsd: minimumNotionalUsd,
      currentEffectiveNotionalUsd: currentRequestedUsd,
      maxEntriesPerWindow: MAX_ENTRIES_PER_WINDOW,
      orderType: ORDER_TYPE,
      orderStyle: 'USD-notional FOK market buy; actual share count depends on fill price',
      buyPriceCap: BUY_PRICE_CAP,
      minimumBuyNotionalUsd: currentRequestedUsd,
      secondBookDelayMs: 0,
      entryCutoffSeconds: null,
      takeProfitBid: null,
      stopLossPrice: null,
      entry: 'The exact previous closed Binance BTCUSDT spot candle selects the only eligible side: green allows UP, red allows DOWN; a doji inverts the immediately preceding candle, while two dojis block both sides. On that side, rung A arms below $0.40 and triggers at $0.48 or more; B arms below $0.30 and triggers at $0.40 or more; C arms below $0.20 and triggers at $0.35 or more.',
      sideLock: 'The first qualifying recovery trigger locks the whole 5-minute window to that side (UP wins an exact timestamp tie). There are no opposite-side entries after the lock.',
      sizing: `Base target is $${BASE_BUY_NOTIONAL_USD} USD per triggered rung. If the market's minimum share size requires more, raise the amount to minimum shares × the $${BUY_PRICE_CAP} price cap; current minimum is ${minimumOrderShares == null ? 'not yet loaded' : `${minimumOrderShares} shares ($${minimumNotionalUsd})`}. Fees are additional, and matched shares vary with the fill price.`,
      execution: `On a quote crossing no older than 2 seconds, persist the rung intent and submit a USD-notional FOK market BUY. The amount is max($${BASE_BUY_NOTIONAL_USD}, current market minimum shares × $${BUY_PRICE_CAP}); maximum accepted price is $${BUY_PRICE_CAP}. No post-trigger wait, ask recheck, or local depth pre-check. The venue fills the full order or kills it. A no-fill leaves the rung armed and requires a new below-trigger then upward crossing. Uncertain submissions are never retried; the rung stays blocked until the exchange order is reconciled.`,
      entryWindow: 'Entries remain eligible until the 5-minute market closes; there is no 150-second cutoff.',
      fees: 'Polymarket charges its actual taker fees. The ledger records an estimate from the market fee schedule; collateral checks reserve the USD order amount, maximum modeled fees over the allowed price range, and a small buffer.',
      settlement: 'Filled positions are held to official market resolution (polled every 5 seconds). No take-profit, stop-loss or early sales. Resolution P&L is an estimate until Polymarket credits or redeems the tokens.',
      quoteRequirements: `CLOB quotes no older than ${MAX_QUOTE_AGE_MS}ms.`,
    };
  }

  snapshot() {
    const now = Number(this.now());
    const state = this.windowStart == null ? null : this.windowState();
    const sides = SIDES.map(side => {
      const quote = this.quote(side);
      const sideState = state?.sides?.[side];
      return {
        side,
        locked: state?.lockedSide === side,
        lockedOut: Boolean(state?.lockedSide) && state.lockedSide !== side,
        candleAllowed: state?.candleGate?.allowedSide === side
          || Boolean(state?.candleGate?.allowedSides?.includes?.(side)),
        candleFiltered: Boolean(state?.candleGate?.resolved)
          && state?.candleGate?.allowedSide !== side
          && !state?.candleGate?.allowedSides?.includes?.(side),
        fresh: this.windowStart != null && this.quoteIsFresh(quote, now),
        bestBid: quote.bestBid,
        bestAsk: quote.bestAsk,
        bidSize: quote.bidSize,
        askSize: quote.askSize,
        updatedAt: quote.updatedAt,
        marketId: quote.marketId,
        marketSlug: quote.marketSlug,
        rungs: sideState ? RUNGS.map(rung => sideState.rungs[rung.id]) : [],
      };
    });
    const openPositions = this.positions.filter(position => position.status === 'OPEN');
    const heldPositions = this.positions.filter(position =>
      ['OPEN', 'PENDING_RESOLUTION'].includes(position.status));
    const exposure = heldPositions.reduce((sum, position) =>
      sum + (Number(position.totalCostEstimate) || 0), 0);
    const floatingPnl = openPositions.reduce((sum, position) =>
      sum + (Number(position.unrealizedPnlEstimate) || 0), 0);
    const market = this.marketContexts.get('BTC');
    return {
      mode: 'LIVE',
      status: this.status,
      statusReason: this.statusReason,
      error: this.error,
      tradingEnabled: this.tradingEnabled,
      liveHalted: false,
      strategy: this.strategySnapshot(),
      account: this.liveAccount,
      window: {
        start: this.windowStart,
        end: this.windowEnd,
        secondsRemaining: this.windowEnd == null
          ? null : Math.max(0, Math.ceil((this.windowEnd - now) / 1000)),
        lockedSide: state?.lockedSide ?? null,
        lockedAt: state?.lockedAt ?? null,
        lockReason: state?.lockReason ?? null,
        candleGate: state?.candleGate || (this.windowStart == null
          ? null : this.candleFeed?.gateForWindow?.(this.windowStart) || null),
        entryAttempts: state?.attemptCount ?? 0,
        pendingAttempts: state ? this.pendingCount(state) : 0,
        entriesFilled: state?.entriesFilled ?? 0,
        maxEntries: MAX_ENTRIES_PER_WINDOW,
      },
      markets: [{
        asset: 'BTC',
        marketId: market?.id || null,
        marketSlug: market?.slug || null,
        title: market?.title || null,
        start: market?.start ?? null,
        end: market?.end ?? null,
      }],
      sides,
      positions: this.positions.slice(0, 100),
      openPositions,
      heldPositions,
      liveOrders: this.orders.slice(0, 100),
      events: this.events.slice(0, 100),
      totals: {
        openPositionCount: heldPositions.length,
        exposureEstimate: round(exposure, 4),
        floatingPnlEstimate: round(floatingPnl, 4),
        realizedPnlEstimate: round(this.positions.reduce((sum, position) =>
          sum + (Number(position.realizedPnlEstimate) || 0), 0), 4),
      },
      websocket: this.websocket,
      btcCandleFeed: this.candleFeed?.snapshot?.() || null,
      persistence: this.persistence,
      legacy: this.legacy,
    };
  }
}

module.exports = {
  LiveCrossPairBot,
  LIVE_BOT_KEY,
  LEGACY_BOT_KEY,
  _test: {
    RUNGS,
    STRATEGY_ID,
    LIVE_BOT_KEY,
    LEGACY_BOT_KEY,
    BUY_PRICE_CAP,
    BASE_BUY_NOTIONAL_USD,
    MAX_ENTRIES_PER_WINDOW,
    matchedShares,
    winningOutcome,
  },
};
