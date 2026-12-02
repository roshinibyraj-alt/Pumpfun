'use strict';

const STREAM_URL = 'wss://ws-live-v2.polymarket.com/ws';
const CHANNEL = 'price.crypto';
const SYMBOL = 'btcusd';
const SOURCE = 'Polymarket PolyBolt Chainlink BTC/USD';
const CANDLE_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 15_000;
const COVERAGE_TOLERANCE_MS = 15_000;
const RETAIN_MS = 20 * 60 * 1000;

function normalizeTimestamp(value) {
  let timestamp = Number(value);
  if (timestamp > 0 && timestamp < 1e12) timestamp *= 1000;
  return Number.isFinite(timestamp) ? timestamp : null;
}

function candleColor(open, close) {
  if (close > open) return 'GREEN';
  if (close < open) return 'RED';
  return 'DOJI';
}

class ChainlinkFeed {
  constructor({
    env = process.env,
    WebSocketImpl = globalThis.WebSocket,
    now = Date.now,
    maxAgeMs = MAX_AGE_MS,
    coverageToleranceMs = COVERAGE_TOLERANCE_MS,
  } = {}) {
    this.env = env;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.maxAgeMs = maxAgeMs;
    this.coverageToleranceMs = coverageToleranceMs;
    this.status = 'STOPPED';
    this.error = null;
    this.started = false;
    this.socket = null;
    this.reconnectTimer = null;
    this.retryMs = 1_000;
    this.lastUpdateAt = null;
    this.latestPrice = null;
    this.ticks = 0;
    this.candles = new Map();
    this.authenticated = false;
    this.subscribed = false;
  }

  credentials() {
    const keys = {
      apiKey: this.env.POLYMARKET_CLOB_API_KEY,
      secret: this.env.POLYMARKET_CLOB_API_SECRET,
      passphrase: this.env.POLYMARKET_CLOB_API_PASSPHRASE,
      chainlinkApiKey: this.env.CHAINLINK_API_KEY,
    };
    return Object.values(keys).every(value => typeof value === 'string' && value.trim())
      ? keys : null;
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (!this.credentials()) {
      this.status = 'MISSING_CREDENTIALS';
      this.error = 'Configure Polymarket CLOB and Chainlink Data Streams credentials.';
      return;
    }
    if (typeof this.WebSocketImpl !== 'function') {
      this.status = 'ERROR';
      this.error = 'This Node runtime does not provide WebSocket support.';
      return;
    }
    this.connect();
  }

  connect() {
    if (!this.started) return;
    this.status = 'CONNECTING';
    this.error = null;
    this.authenticated = false;
    this.subscribed = false;
    let socket;
    try {
      socket = new this.WebSocketImpl(STREAM_URL);
      this.socket = socket;
    } catch (_) {
      this.scheduleReconnect('Could not open the Polymarket Chainlink stream.');
      return;
    }
    socket.addEventListener('open', () => {
      if (this.socket !== socket || !this.started) return;
      const credentials = this.credentials();
      if (!credentials) {
        this.status = 'MISSING_CREDENTIALS';
        this.error = 'Configure Polymarket CLOB and Chainlink Data Streams credentials.';
        socket.close();
        return;
      }
      this.status = 'AUTHENTICATING';
      socket.send(JSON.stringify({
        op: 'auth',
        rid: 'chainlink-auth',
        auth: {
          apiKey: credentials.apiKey,
          secret: credentials.secret,
          passphrase: credentials.passphrase,
        },
        chainlink_api_key: credentials.chainlinkApiKey,
      }));
    });
    socket.addEventListener('message', event => {
      if (this.socket === socket) this.onMessage(event?.data, socket);
    });
    socket.addEventListener('error', () => {
      if (this.socket === socket) {
        this.status = 'ERROR';
        this.error = 'Polymarket Chainlink stream reported a connection error.';
      }
    });
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.authenticated = false;
      this.subscribed = false;
      if (!this.started) this.status = 'STOPPED';
      else if (this.status !== 'MISSING_CREDENTIALS')
        this.scheduleReconnect('Polymarket Chainlink stream disconnected.');
    });
  }

  onMessage(raw, socket = this.socket) {
    let message;
    try {
      const text = typeof raw === 'string' ? raw : String(raw ?? '');
      message = JSON.parse(text);
    } catch (_) {
      return;
    }

    if (message?.statusCode >= 400 || message?.op === 'error' || message?.error) {
      this.status = 'ERROR';
      this.error = 'Polymarket rejected the Chainlink stream request; check configured credentials.';
      return;
    }

    if (message?.op === 'authed' || message?.event === 'authed'
      || message?.type === 'authed' || message?.status === 'authed') {
      if (message?.success === false || message?.status === 'error') {
        this.status = 'ERROR';
        this.error = 'Polymarket authentication failed; check configured credentials.';
        return;
      }
      this.authenticated = true;
      this.status = 'SUBSCRIBING';
      try {
        socket?.send(JSON.stringify({
          op: 'subscribe',
          rid: 'chainlink-btcusd',
          subscriptions: [{
            channel: CHANNEL,
            filter: { symbol: SYMBOL, provider: 'chainlink' },
          }],
        }));
      } catch (_) {
        this.status = 'ERROR';
        this.error = 'Could not subscribe to the Chainlink BTC/USD stream.';
      }
      return;
    }

    if (message?.op === 'subscribed' || message?.event === 'subscribed'
      || message?.type === 'subscribed') {
      this.subscribed = true;
      this.status = this.lastUpdateAt == null ? 'WARMING' : 'LIVE';
      this.retryMs = 1_000;
      return;
    }

    if (message?.channel !== CHANNEL) return;
    const payload = message.payload || {};
    if (String(payload.symbol || '').toLowerCase() !== SYMBOL
      || String(payload.source || '').toLowerCase() !== 'chainlink') return;
    const updates = Array.isArray(payload.data) ? payload.data : [];
    let accepted = 0;
    for (const update of updates) {
      if (this.addPrice(update)) accepted += 1;
    }
    if (accepted) {
      this.subscribed = true;
      this.status = 'LIVE';
      this.error = null;
      this.retryMs = 1_000;
      this.prune();
    }
  }

  addPrice(update) {
    const timestamp = normalizeTimestamp(update?.timestamp);
    const price = Number(update?.full_accuracy_value ?? update?.value);
    const now = this.now();
    if (timestamp == null || timestamp > now + 1_000 || timestamp < now - RETAIN_MS
      || !Number.isFinite(price) || price <= 0) return false;

    const start = Math.floor(timestamp / CANDLE_MS) * CANDLE_MS;
    let candle = this.candles.get(start);
    if (!candle) {
      candle = { start, end: start + CANDLE_MS, open: price, high: price, low: price,
        close: price, firstAt: timestamp, lastAt: timestamp, ticks: 0 };
      this.candles.set(start, candle);
    }
    if (timestamp < candle.firstAt) {
      candle.firstAt = timestamp;
      candle.open = price;
    }
    if (timestamp > candle.lastAt) {
      candle.lastAt = timestamp;
      candle.close = price;
    }
    candle.high = Math.max(candle.high, price);
    candle.low = Math.min(candle.low, price);
    candle.ticks += 1;
    this.lastUpdateAt = Math.max(this.lastUpdateAt || 0, timestamp);
    if (timestamp >= this.lastUpdateAt) this.latestPrice = price;
    this.ticks += 1;
    return true;
  }

  prune() {
    const cutoff = this.now() - RETAIN_MS;
    for (const start of this.candles.keys()) {
      if (start + CANDLE_MS < cutoff) this.candles.delete(start);
    }
  }

  previousClosedCandle(windowStart) {
    const start = Number(windowStart) - CANDLE_MS;
    const now = this.now();
    const age = this.lastUpdateAt == null ? null : now - this.lastUpdateAt;
    if (!this.subscribed || this.lastUpdateAt == null || age < 0 || age > this.maxAgeMs
      || !Number.isFinite(start) || now < Number(windowStart)) return null;
    const candle = this.candles.get(start);
    if (!candle || candle.end !== Number(windowStart) || candle.ticks < 2
      || candle.firstAt > candle.start + this.coverageToleranceMs
      || candle.lastAt < candle.end - this.coverageToleranceMs) return null;
    return {
      start: candle.start,
      end: candle.end,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      color: candleColor(candle.open, candle.close),
      source: SOURCE,
      complete: true,
      ticks: candle.ticks,
    };
  }

  snapshot(windowStart = null) {
    const ageMs = this.lastUpdateAt == null ? null : Math.max(0, this.now() - this.lastUpdateAt);
    const currentStatus = this.status === 'LIVE'
      && ageMs != null && ageMs > this.maxAgeMs && this.subscribed
      ? 'STALE' : this.status;
    return {
      source: SOURCE,
      symbol: SYMBOL,
      status: currentStatus,
      authenticated: this.authenticated,
      subscribed: this.subscribed,
      lastUpdateAt: this.lastUpdateAt,
      ageMs,
      latestPrice: this.latestPrice,
      tickCount: this.ticks,
      previousClosedCandle: windowStart == null ? null : this.previousClosedCandle(windowStart),
      error: this.error,
    };
  }

  scheduleReconnect(error) {
    this.status = 'RECONNECTING';
    this.error = error;
    if (!this.started || this.reconnectTimer) return;
    const delay = Math.min(this.retryMs, 30_000);
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  stop() {
    this.started = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    this.authenticated = false;
    this.subscribed = false;
    try { socket?.close(); } catch {}
    this.status = 'STOPPED';
  }
}

module.exports = {
  ChainlinkFeed,
  STREAM_URL,
  CHANNEL,
  SYMBOL,
  SOURCE,
  CANDLE_MS,
  MAX_AGE_MS,
  COVERAGE_TOLERANCE_MS,
  normalizeTimestamp,
  candleColor,
};
