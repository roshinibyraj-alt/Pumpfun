'use strict';

const BINANCE_STREAM_URL = 'wss://data-stream.binance.vision/ws/btcusdt@aggTrade';
const BINANCE_KLINES_URL = 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&limit=8';
const DIRECTIONAL_KLINES_URL = 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=15';
const FRACTAL_KLINES_URL = 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=120';
const WINDOW_MS = 5 * 60 * 1000;
const SHADOW_CANDLE_SOURCE = 'Binance BTCUSDT 5-minute candle';

class BinanceTickFeed {
  constructor({ fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, now = Date.now } = {}) {
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.status = 'WAITING';
    this.historyStatus = 'WAITING';
    this.error = null;
    this.price = null;
    this.tickAt = null;
    this.currentCandle = null;
    this.candles = [];
    this.directionalHistory = [];
    this.directionalHistoryStatus = 'WAITING';
    this.directionalHistoryError = null;
    this.fractalCandles = [];
    this.fractalHistoryStatus = 'WAITING';
    this.fractalHistoryError = null;
    this.fractalHistoryInFlight = false;
    this.directionalReference = null;
    this.directionalReferenceError = null;
    this.nextReferenceAt = 0;
    this.recentTrades = [];
    this.socket = null;
    this.retryTimer = null;
    this.historyTimer = null;
    this.stopped = true;
    this.reconnectCount = 0;
  }

  async start() {
    if (!this.stopped) return;
    this.stopped = false;
    await Promise.all([this.refreshHistory(), this.refreshDirectionalHistory(), this.refreshFractalHistory()]);
    this.connect();
    this.historyTimer = setInterval(() => {
      void Promise.all([this.refreshHistory(), this.refreshDirectionalHistory()])
        .catch((error) => this.setError(error));
    }, 60 * 1000);
    this.fractalHistoryTimer = setInterval(() => {
      void this.refreshFractalHistory();
    }, 15 * 1000);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.historyTimer);
    clearInterval(this.fractalHistoryTimer);
    clearTimeout(this.retryTimer);
    this.historyTimer = null;
    this.fractalHistoryTimer = null;
    this.retryTimer = null;
    if (this.socket) {
      try { this.socket.close(); } catch {}
    }
    this.socket = null;
    this.status = 'STOPPED';
  }

  async refreshHistory() {
    if (typeof this.fetchImpl !== 'function') {
      this.historyStatus = 'ERROR';
      this.error = 'Fetch is unavailable for Binance candle history.';
      return;
    }
    try {
      const response = await this.fetchImpl(BINANCE_KLINES_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Binance candle request failed (${response.status}).`);
      const rows = await response.json();
      const now = this.now();
      const parsed = rows.map((row) => ({
        start: Number(row[0]),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        closeAt: Number(row[6]),
      })).filter((candle) => Number.isFinite(candle.start) && candle.open > 0 && candle.close > 0);
      const currentStart = Math.floor(now / WINDOW_MS) * WINDOW_MS;
      this.candles = parsed.filter((candle) => candle.closeAt < now).slice(-3);
      const live = parsed.find((candle) => candle.start === currentStart);
      if (live && (!this.currentCandle
        || this.currentCandle.start !== currentStart
        || this.currentCandle.openSource !== 'BINANCE_KLINE')) {
        this.currentCandle = {
          start: live.start,
          open: live.open,
          high: Math.max(live.high, this.currentCandle?.start === currentStart ? this.currentCandle.high : live.high),
          low: Math.min(live.low, this.currentCandle?.start === currentStart ? this.currentCandle.low : live.low),
          close: this.currentCandle?.start === currentStart ? this.currentCandle.close : live.close,
          openSource: 'BINANCE_KLINE',
        };
        if (this.price == null) this.price = live.close;
      }
      this.historyStatus = this.candles.length === 3 ? 'READY' : 'WAITING';
      if (this.historyStatus === 'READY') this.error = null;
    } catch (error) {
      this.historyStatus = this.candles.length === 3 ? 'READY' : 'ERROR';
      this.setError(error);
    }
  }

  async refreshDirectionalHistory() {
    if (typeof this.fetchImpl !== 'function') {
      this.directionalHistoryStatus = 'ERROR';
      this.directionalHistoryError = 'Fetch is unavailable for direction-model history.';
      return;
    }
    try {
      const response = await this.fetchImpl(DIRECTIONAL_KLINES_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Binance one-minute history request failed (${response.status}).`);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error('Binance returned invalid one-minute history.');
      const now = this.now(), minimumAt = now - 15 * 60 * 1000;
      const historical = rows.map(row => ({ at: Number(row[6]), price: Number(row[4]) }))
        .filter(point => Number.isFinite(point.at) && point.at < now
          && point.at >= minimumAt && Number.isFinite(point.price) && point.price > 0);
      const points = new Map(this.directionalHistory.map(point => [point.at, point]));
      for (const point of historical) if (!points.has(point.at)) points.set(point.at, point);
      this.directionalHistory = [...points.values()].sort((a, b) => a.at - b.at)
        .filter(point => point.at >= minimumAt).slice(-1000);
      this.directionalHistoryStatus = this.directionalHistory.length >= 11 ? 'READY' : 'WAITING';
      this.directionalHistoryError = null;
    } catch (error) {
      this.directionalHistoryStatus = this.directionalHistory.length >= 11 ? 'READY' : 'ERROR';
      this.directionalHistoryError = error?.message || 'Direction-model history refresh failed.';
    }
  }

  async refreshFractalHistory() {
    if (this.fractalHistoryInFlight || typeof this.fetchImpl !== 'function') return;
    this.fractalHistoryInFlight = true;
    try {
      const response = await this.fetchImpl(FRACTAL_KLINES_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Binance fractal-candle request failed (${response.status}).`);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error('Binance returned invalid fractal-candle history.');
      const now = this.now();
      const candles = rows.map((row) => ({
        openTime: Number(row[0]),
        closeTime: Number(row[6]),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
        closed: Number(row[6]) < now,
      })).filter((c) => Number.isFinite(c.openTime) && Number.isFinite(c.closeTime)
        && Number.isFinite(c.open) && Number.isFinite(c.high)
        && Number.isFinite(c.low) && Number.isFinite(c.close));
      this.fractalCandles = candles.slice(-120);
      this.fractalHistoryStatus = this.fractalCandles.filter(c => c.closed).length >= 35 ? 'READY' : 'WARMING';
      this.fractalHistoryError = null;
    } catch (error) {
      this.fractalHistoryStatus = this.fractalCandles.filter(c => c.closed).length >= 35 ? 'READY' : 'ERROR';
      this.fractalHistoryError = error?.message || 'Binance fractal-candle history refresh failed.';
    } finally {
      this.fractalHistoryInFlight = false;
    }
  }

  async refreshDirectionalReference(market) {
    if (!market || this.directionalReference?.start === market.start || this.now() < this.nextReferenceAt) return;
    this.nextReferenceAt = this.now() + 10000;
    try {
      const description = String(market.raw?.description || '');
      const resolutionSource = String(market.raw?.resolutionSource || '');
      if (!/chainlink/i.test(description) || !/TWAP|time.weighted/i.test(description)
        || !/60s/i.test(resolutionSource)) {
        throw new Error('Unsupported settlement rules: expected Chainlink 60-second TWAP.');
      }
      const query = new URLSearchParams({
        symbol: 'BTC',
        eventStartTime: new Date(market.start).toISOString(),
        variant: 'fiveminute',
        endDate: new Date(market.end).toISOString(),
      });
      const response = await this.fetchImpl(`https://polymarket.com/api/crypto/crypto-price?${query}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Polymarket opening-reference request failed (${response.status}).`);
      const result = await response.json();
      if (!Number.isFinite(result?.openPrice) || result.openPrice <= 0
        || !Number.isFinite(result?.timestamp) || result.timestamp < market.start
        || result.timestamp > this.now() + 1000) {
        throw new Error('Missing or mismatched official opening reference.');
      }
      this.directionalReference = { start: market.start, price: result.openPrice,
        at: this.now(), source: 'Polymarket crypto-price opening reference / Chainlink TWAP rules' };
      this.directionalReferenceError = null;
    } catch (error) {
      this.directionalReferenceError = error?.message || 'Opening-reference refresh failed.';
    }
  }

  recordDirectionalPrice(at, price) {
    if (!Number.isFinite(at) || !Number.isFinite(price) || price <= 0) return;
    const bucket = Math.floor(at / 1000) * 1000;
    const last = this.directionalHistory.at(-1);
    if (last?.at === bucket) last.price = price;
    else if (!last || bucket > last.at) this.directionalHistory.push({ at: bucket, price });
    const minimumAt = this.now() - 15 * 60 * 1000;
    this.directionalHistory = this.directionalHistory
      .filter(point => point.at >= minimumAt).slice(-1000);
    if (this.directionalHistory.length >= 11) this.directionalHistoryStatus = 'READY';
  }

  connect() {
    if (this.stopped) return;
    if (typeof this.WebSocketImpl !== 'function') {
      this.status = 'ERROR';
      this.error = 'WebSocket is unavailable in this Node runtime.';
      return;
    }
    this.status = 'CONNECTING';
    try {
      const socket = new this.WebSocketImpl(BINANCE_STREAM_URL);
      this.socket = socket;
      socket.addEventListener('open', () => {
        this.status = 'CONNECTED';
        this.error = null;
      });
      socket.addEventListener('message', (event) => this.handleMessage(event.data));
      socket.addEventListener('error', () => {
        this.error = 'Binance tick stream reported a WebSocket error.';
      });
      socket.addEventListener('close', () => {
        if (this.socket === socket) this.socket = null;
        if (this.stopped) return;
        this.status = 'RECONNECTING';
        this.reconnectCount += 1;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.connect(), 1000);
      });
    } catch (error) {
      this.setError(error);
      this.status = 'RECONNECTING';
      this.reconnectCount += 1;
      this.retryTimer = setTimeout(() => this.connect(), 1000);
    }
  }

  handleMessage(raw) {
    try {
      const message = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(String(raw));
      const price = Number(message.p);
      const tickAt = Number(message.T || message.E || this.now());
      if (!(price > 0) || !Number.isFinite(tickAt)) return;
      this.price = price;
      this.tickAt = tickAt;
      this.recordDirectionalPrice(tickAt, price);
      const quantity = Number(message.q);
      if (quantity > 0 && typeof message.m === 'boolean') {
        this.recentTrades.push({
          price,
          quantity,
          notional: price * quantity,
          aggressor: message.m ? 'SELL' : 'BUY',
          timestamp: tickAt,
        });
        this.pruneRecentTrades(tickAt);
      }
      const start = Math.floor(tickAt / WINDOW_MS) * WINDOW_MS;
      if (!this.currentCandle || this.currentCandle.start !== start) {
        const previousStart = this.currentCandle?.start;
        this.currentCandle = {
          start,
          open: price,
          high: price,
          low: price,
          close: price,
          openSource: 'FIRST_TICK',
        };
        if (previousStart !== start) {
          void this.refreshHistory();
        }
      }
      this.currentCandle.high = Math.max(this.currentCandle.high, price);
      this.currentCandle.low = Math.min(this.currentCandle.low, price);
      this.currentCandle.close = price;
    } catch (error) {
      this.setError(error);
    }
  }

  setError(error) {
    this.error = error instanceof Error ? error.message : String(error);
  }

  pruneRecentTrades(now = this.now()) {
    this.recentTrades = this.recentTrades
      .filter((trade) => now - trade.timestamp <= 10_000)
      .slice(-5000);
  }

  tradeFlow(now = this.now()) {
    this.pruneRecentTrades(now);
    const start = now - 5000;
    const trades = this.recentTrades.filter((trade) => trade.timestamp >= start);
    const buyNotional = trades
      .filter((trade) => trade.aggressor === 'BUY')
      .reduce((sum, trade) => sum + trade.notional, 0);
    const sellNotional = trades
      .filter((trade) => trade.aggressor === 'SELL')
      .reduce((sum, trade) => sum + trade.notional, 0);
    const totalNotional = buyNotional + sellNotional;
    const first = trades[0];
    const last = trades.at(-1);
    return {
      windowMs: 5000,
      tradeCount: trades.length,
      buyCount: trades.filter((trade) => trade.aggressor === 'BUY').length,
      sellCount: trades.filter((trade) => trade.aggressor === 'SELL').length,
      buyNotional,
      sellNotional,
      signedNotional: buyNotional - sellNotional,
      totalNotional,
      imbalance: totalNotional > 0 ? (buyNotional - sellNotional) / totalNotional : null,
      priceChangePct: first && last && first.price > 0
        ? (last.price - first.price) / first.price
        : null,
      firstTradeAt: first?.timestamp ?? null,
      lastTradeAt: last?.timestamp ?? null,
    };
  }

  previousClosedCandle(windowStart) {
    const end = Number(windowStart);
    const start = end - WINDOW_MS;
    const age = this.tickAt == null ? null : this.now() - this.tickAt;
    if (this.status !== 'CONNECTED' || this.historyStatus !== 'READY'
      || !Number.isFinite(end) || this.now() < end
      || age == null || age < 0 || age > 15_000) return null;
    const candle = this.candles.find((item) => item.start === start && item.closeAt === end - 1);
    if (!candle || ![candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)
      || candle.open <= 0 || candle.high <= 0 || candle.low <= 0 || candle.close <= 0) return null;
    return {
      start,
      end,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      color: candle.close > candle.open ? 'GREEN' : candle.close < candle.open ? 'RED' : 'DOJI',
      source: SHADOW_CANDLE_SOURCE,
      complete: true,
    };
  }

  snapshot() {
    const tickAgeMs = this.tickAt == null ? null : Math.max(0, this.now() - this.tickAt);
    return {
      status: this.status,
      historyStatus: this.historyStatus,
      error: this.error,
      price: this.price,
      tickAt: this.tickAt,
      tickAgeMs,
      currentCandle: this.currentCandle ? { ...this.currentCandle } : null,
      candles: this.candles.map((candle) => ({ ...candle })),
      directionalHistoryStatus: this.directionalHistoryStatus,
      directionalHistoryError: this.directionalHistoryError,
      directionalHistoryCount: this.directionalHistory.length,
      fractalHistoryStatus: this.fractalHistoryStatus,
      fractalHistoryError: this.fractalHistoryError,
      fractalCandles: this.fractalCandles.map((candle) => ({ ...candle })),
      directionalReference: this.directionalReference,
      directionalReferenceError: this.directionalReferenceError,
      tradeFlow: this.tradeFlow(),
      reconnectCount: this.reconnectCount,
    };
  }
}

module.exports = BinanceTickFeed;
module.exports.BINANCE_STREAM_URL = BINANCE_STREAM_URL;
module.exports.BINANCE_KLINES_URL = BINANCE_KLINES_URL;
module.exports.SHADOW_CANDLE_SOURCE = SHADOW_CANDLE_SOURCE;
