'use strict';

const { createHash } = require('node:crypto');

const PAIRS_URL = 'https://open-api-v4.coinglass.com/api/futures/supported-exchange-pairs';
const WEBSOCKET_URL = 'wss://open-ws.coinglass.com/ws-api';
const BUCKET_MS = 5 * 60 * 1000;
const DISPLAY_MIN_USD = 50_000;
const SIGNAL_MIN_USD = 500_000;
const MAX_EVENTS = 100;
const MAX_BUCKETS = 288;
const DEDUPE_TTL_MS = 30 * 60 * 1000;

function isPerpetualPair(exchange, pair) {
  const name = String(exchange || '').trim();
  const instrument = String(pair?.instrument_id || '').trim();
  if (!name || !instrument || /^CME$/i.test(name)) return false;
  const expiry = Number(pair?.expiry_time);
  if (Number.isFinite(expiry) && expiry > 0) return false;
  const hasFundingInterval = Number.isFinite(Number(pair?.funding_interval))
    && Number(pair.funding_interval) > 0;
  const perpetualMarker = /PERP|SWAP|_UMCBL|_CMCBL|(?:USDT|USDC)$/i.test(instrument);
  return hasFundingInterval || perpetualMarker;
}

function median(values) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function tradeFingerprint(channel, trade) {
  // CoinGlass does not publish a unique trade ID in this stream. This stable
  // tuple prevents retransmitted messages from being counted twice.
  return createHash('sha256')
    .update([
      channel,
      trade.exchange,
      trade.symbol,
      trade.time,
      trade.side,
      trade.price,
      trade.volume_usd,
    ].join('|'))
    .digest('hex');
}

class CoinGlassFuturesFeed {
  constructor({
    apiKey = process.env.COINGLASS_API_KEY || '',
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    now = Date.now,
    displayMinUsd = DISPLAY_MIN_USD,
    signalMinUsd = SIGNAL_MIN_USD,
    staleAfterMs = 90_000,
  } = {}) {
    this.apiKey = String(apiKey || '').trim();
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.displayMinUsd = displayMinUsd;
    this.signalMinUsd = signalMinUsd;
    this.staleAfterMs = staleAfterMs;
    this.status = this.apiKey ? 'WAITING' : 'MISSING_API_KEY';
    this.reason = this.apiKey
      ? 'Waiting to discover CoinGlass BTC perpetual channels.'
      : 'COINGLASS_API_KEY is not configured in Railway variables.';
    this.channels = [];
    this.deniedChannels = [];
    this.socket = null;
    this.connected = false;
    this.stopped = true;
    this.retryTimer = null;
    this.discoveryRetryTimer = null;
    this.discoveryRetryCount = 0;
    this.heartbeatTimer = null;
    this.refreshTimer = null;
    this.reconnectCount = 0;
    this.buckets = new Map();
    this.recentEvents = [];
    this.seen = new Map();
    this.latencies = [];
    this.lastEventAt = null;
    this.lastReceiveAt = null;
    this.lastErrorAt = null;
    this.duplicateCount = 0;
    this.invalidEventCount = 0;
    this.subscriptionError = false;
  }

  async start() {
    if (!this.apiKey) {
      this.status = 'MISSING_API_KEY';
      this.reason = 'COINGLASS_API_KEY is not configured in Railway variables.';
      return;
    }
    if (typeof this.fetchImpl !== 'function' || typeof this.WebSocketImpl !== 'function') {
      this.status = 'RUNTIME_UNAVAILABLE';
      this.reason = 'This Node runtime does not provide fetch or WebSocket.';
      return;
    }
    if (!this.stopped) return;
    this.stopped = false;
    try {
      await this.discoverChannels();
      if (!this.channels.length) {
        this.status = 'NO_BTC_PERPETUAL_CHANNELS';
        this.reason = 'CoinGlass did not return eligible BTC perpetual channels; no fallback feed is used.';
        return;
      }
      this.connect();
      this.refreshTimer = setInterval(() => {
        void this.refreshChannels();
      }, 60 * 60 * 1000);
      this.refreshTimer.unref?.();
    } catch (error) {
      this.status = error?.code === 'AUTH' ? 'AUTH_ERROR' : 'DISCOVERY_ERROR';
      this.reason = error?.code === 'AUTH'
        ? 'CoinGlass rejected the API key.'
        : 'Could not discover CoinGlass BTC perpetual channels.';
      this.lastErrorAt = this.now();
      if (error?.code !== 'AUTH') this.scheduleDiscoveryRetry();
    }
  }

  async discoverChannels() {
    const response = await this.fetchImpl(PAIRS_URL, {
      headers: { 'CG-API-KEY': this.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    if (response.status === 401 || response.status === 403) {
      const error = new Error('CoinGlass authentication rejected.');
      error.code = 'AUTH';
      throw error;
    }
    if (!response.ok) throw new Error(`CoinGlass pair lookup returned ${response.status}.`);
    const body = await response.json();
    if (String(body?.code) !== '0' || !body?.data || typeof body.data !== 'object') {
      throw new Error('CoinGlass returned an invalid supported-pairs response.');
    }
    const channels = [];
    for (const [exchange, pairs] of Object.entries(body.data)) {
      if (!Array.isArray(pairs)) continue;
      for (const pair of pairs) {
        if (String(pair?.base_asset || '').toUpperCase() !== 'BTC'
          || !isPerpetualPair(exchange, pair)) continue;
        const instrument = String(pair.instrument_id).trim();
        channels.push({
          exchange,
          symbol: instrument,
          channel: `futures_trades@${exchange}_${instrument}@${this.displayMinUsd}`,
        });
      }
    }
    this.channels = [...new Map(channels.map((item) => [item.channel, item])).values()];
    if (!this.channels.length) throw new Error('No eligible BTC perpetual pairs were returned.');
    const valid = new Set(this.channels.map((item) => item.channel));
    this.deniedChannels = this.deniedChannels.filter((channel) => valid.has(channel));
    this.discoveryRetryCount = 0;
    this.subscriptionError = false;
    this.status = 'CONNECTING';
    this.reason = `Discovered ${this.channels.length} BTC perpetual trade channels.`;
  }

  async refreshChannels() {
    if (this.stopped) return;
    try {
      await this.discoverChannels();
      if (this.connected && this.socket?.readyState === 1) {
        this.socket.send(JSON.stringify({
          method: 'subscribe',
          channels: this.subscriptionNames(),
        }));
      }
    } catch {
      this.status = 'DISCOVERY_ERROR';
      this.reason = 'Could not refresh the supported CoinGlass channel list.';
      this.lastErrorAt = this.now();
      this.scheduleDiscoveryRetry();
    }
  }

  subscriptionNames() {
    const denied = new Set(this.deniedChannels);
    return this.channels
      .filter((item) => !denied.has(item.channel))
      .map((item) => item.channel);
  }

  scheduleDiscoveryRetry() {
    if (this.stopped || this.discoveryRetryTimer) return;
    const delay = Math.min(30_000 * (2 ** Math.min(this.discoveryRetryCount, 5)), 15 * 60_000);
    this.discoveryRetryCount += 1;
    this.discoveryRetryTimer = setTimeout(async () => {
      this.discoveryRetryTimer = null;
      if (this.stopped) return;
      try {
        await this.discoverChannels();
        this.connect();
        if (!this.refreshTimer) {
          this.refreshTimer = setInterval(() => { void this.refreshChannels(); }, 60 * 60 * 1000);
          this.refreshTimer.unref?.();
        }
      } catch (error) {
        this.status = error?.code === 'AUTH' ? 'AUTH_ERROR' : 'DISCOVERY_ERROR';
        this.reason = error?.code === 'AUTH'
          ? 'CoinGlass rejected the API key.'
          : 'Could not discover CoinGlass BTC perpetual channels.';
        this.lastErrorAt = this.now();
        if (error?.code !== 'AUTH') this.scheduleDiscoveryRetry();
      }
    }, delay);
    this.discoveryRetryTimer.unref?.();
  }

  connect() {
    if (this.stopped) return;
    this.status = 'CONNECTING';
    this.reason = 'Connecting to the CoinGlass futures trade stream.';
    let socket;
    try {
      socket = new this.WebSocketImpl(`${WEBSOCKET_URL}?cg-api-key=${encodeURIComponent(this.apiKey)}`);
    } catch {
      this.status = 'CONNECTION_ERROR';
      this.reason = 'Could not open the CoinGlass futures WebSocket.';
      this.lastErrorAt = this.now();
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.addEventListener('open', () => {
      if (this.stopped || this.socket !== socket) return;
      this.connected = true;
      this.reconnectCount = 0;
      this.status = 'CONNECTED';
      this.reason = `Connected to ${this.channels.length} CoinGlass BTC perpetual channels.`;
      try {
        socket.send(JSON.stringify({
          method: 'subscribe',
          channels: this.subscriptionNames(),
        }));
      } catch {
        this.reason = 'Connected, but channel subscription could not be sent.';
      }
      this.startHeartbeat(socket);
    });
    socket.addEventListener('message', (event) => {
      if (this.stopped || this.socket !== socket) return;
      void this.handleMessage(event?.data);
    });
    socket.addEventListener('error', () => {
      if (this.stopped || this.socket !== socket) return;
      this.lastErrorAt = this.now();
      if (!this.deniedChannels.length) {
        this.status = 'CONNECTION_ERROR';
        this.reason = 'CoinGlass WebSocket reported a connection error.';
      }
    });
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.connected = false;
      this.stopHeartbeat();
      this.socket = null;
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  startHeartbeat(socket) {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (socket !== this.socket || socket.readyState !== 1) return;
      try {
        socket.send('ping');
      } catch {
        this.lastErrorAt = this.now();
      }
    }, 20_000);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  scheduleReconnect() {
    if (this.stopped || this.retryTimer) return;
    if (this.deniedChannels.length && this.deniedChannels.length >= this.channels.length) {
      this.status = 'PLAN_REQUIRED';
      this.reason = 'CoinGlass rejected all BTC perpetual channels; WebSocket access requires Standard or higher.';
      return;
    }
    const delay = Math.min(1000 * (2 ** Math.min(this.reconnectCount, 6)), 60_000);
    this.reconnectCount += 1;
    this.status = 'DISCONNECTED';
    this.reason = `CoinGlass disconnected; retrying in ${Math.ceil(delay / 1000)} seconds.`;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
    this.retryTimer.unref?.();
  }

  async handleMessage(data) {
    let text;
    try {
      if (typeof data === 'string') text = data;
      else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) text = data.toString('utf8');
      else if (data && typeof data.text === 'function') text = await data.text();
      else text = String(data ?? '');
    } catch {
      this.invalidEventCount += 1;
      return;
    }
    if (!text || /^pong$/i.test(text.trim()) || /^ping$/i.test(text.trim())) return;
    if (/need upgrade plan/i.test(text)) {
      const channel = text.split(' need upgrade plan')[0]?.trim();
      if (channel) this.deniedChannels = [...new Set([...this.deniedChannels, channel])];
      if (this.deniedChannels.length >= this.channels.length) {
        this.status = 'PLAN_REQUIRED';
        this.reason = 'CoinGlass rejected all BTC perpetual channels; WebSocket access requires Standard or higher.';
      } else {
        this.status = 'PARTIAL_PLAN_ACCESS';
        this.reason = `${this.deniedChannels.length} CoinGlass channels were rejected by the current plan; authorized channels remain active.`;
      }
      return;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      this.invalidEventCount += 1;
      return;
    }
    const messages = Array.isArray(message) ? message : [message];
    for (const item of messages) {
      if (!item || typeof item !== 'object') continue;
      if ((Number(item.code) !== 0 && item.code != null)
        || item.error || /invalid channel|unknown channel|not supported/i.test(String(item.msg || item.message || ''))) {
        this.subscriptionError = true;
        this.status = 'CHANNEL_ERROR';
        this.reason = 'CoinGlass rejected one or more subscriptions; complete exchange coverage is required before signals are enabled.';
        this.lastErrorAt = this.now();
        const rejected = String(item.channel || '');
        if (rejected) this.deniedChannels = [...new Set([...this.deniedChannels, rejected])];
        continue;
      }
      if (!Array.isArray(item.data)) continue;
      const channel = String(item.channel || '');
      for (const trade of item.data) this.ingestTrade(channel, trade);
    }
  }

  ingestTrade(channel, trade) {
    const eventAt = Number(trade?.time);
    const receivedAt = this.now();
    const notionalUsd = Number(trade?.volume_usd);
    const price = Number(trade?.price);
    const sideCode = Number(trade?.side);
    const exchange = String(trade?.exchange || '');
    const symbol = String(trade?.symbol || '');
    if (!Number.isFinite(eventAt) || eventAt <= 0
      || !Number.isFinite(notionalUsd) || notionalUsd < this.displayMinUsd
      || !Number.isFinite(price) || price <= 0
      || ![1, 2].includes(sideCode) || !exchange || !symbol
      || eventAt > receivedAt + 5_000) {
      this.invalidEventCount += 1;
      return false;
    }
    const id = tradeFingerprint(channel, trade);
    this.pruneSeen(receivedAt);
    if (this.seen.has(id)) {
      this.duplicateCount += 1;
      return false;
    }
    this.seen.set(id, receivedAt);
    const event = {
      id,
      source: 'coinglass_futures_trades',
      channel,
      exchange,
      symbol,
      side: sideCode === 2 ? 'BUY' : 'SELL',
      price,
      notionalUsd,
      eventAt,
      receivedAt,
      latencyMs: receivedAt - eventAt,
    };
    this.lastEventAt = Math.max(this.lastEventAt || 0, eventAt);
    this.lastReceiveAt = receivedAt;
    this.latencies.push(event.latencyMs);
    this.latencies = this.latencies.slice(-200);
    this.recentEvents.unshift(event);
    this.recentEvents = this.recentEvents.slice(0, MAX_EVENTS);
    this.addToBucket(event);
    if (this.connected && !['PARTIAL_PLAN_ACCESS', 'CHANNEL_ERROR'].includes(this.status)) {
      this.status = 'CONNECTED';
      this.reason = `Receiving CoinGlass trades from ${this.channels.length - this.deniedChannels.length} authorized channels.`;
    }
    return true;
  }

  addToBucket(event) {
    const start = Math.floor(event.eventAt / BUCKET_MS) * BUCKET_MS;
    let row = this.buckets.get(start);
    if (!row) {
      row = {
        start,
        end: start + BUCKET_MS,
        display: { buysUsd: 0, sellsUsd: 0, buyCount: 0, sellCount: 0 },
        signal: { buysUsd: 0, sellsUsd: 0, buyCount: 0, sellCount: 0 },
        exchanges: {},
      };
      this.buckets.set(start, row);
    }
    const side = event.side === 'BUY' ? 'buys' : 'sells';
    const countSide = event.side === 'BUY' ? 'buyCount' : 'sellCount';
    row.display[`${side}Usd`] += event.notionalUsd;
    row.display[countSide] += 1;
    if (event.notionalUsd >= this.signalMinUsd) {
      row.signal[`${side}Usd`] += event.notionalUsd;
      row.signal[countSide] += 1;
    }
    row.exchanges[event.exchange] = (row.exchanges[event.exchange] || 0) + 1;
    const oldest = Math.floor(this.now() / BUCKET_MS) * BUCKET_MS - (MAX_BUCKETS - 1) * BUCKET_MS;
    for (const key of this.buckets.keys()) if (key < oldest) this.buckets.delete(key);
  }

  pruneSeen(now) {
    for (const [id, receivedAt] of this.seen) {
      if (now - receivedAt > DEDUPE_TTL_MS) this.seen.delete(id);
    }
  }

  snapshot() {
    const now = this.now();
    const receiveAgeMs = this.lastReceiveAt == null ? null : Math.max(0, now - this.lastReceiveAt);
    const eventAgeMs = this.lastEventAt == null ? null : Math.max(0, now - this.lastEventAt);
    return {
      provider: 'CoinGlass',
      mode: 'LOCAL_CROSS_EXCHANGE_AGGREGATION',
      status: this.status,
      connected: this.connected,
      reason: this.reason,
      displayMinUsd: this.displayMinUsd,
      signalMinUsd: this.signalMinUsd,
      staleAfterMs: this.staleAfterMs,
      dataComplete: this.connected && !this.subscriptionError && this.deniedChannels.length === 0
        && this.channels.length > 0,
      dataFresh: this.connected && !this.subscriptionError && this.deniedChannels.length === 0
        && receiveAgeMs != null && receiveAgeMs <= this.staleAfterMs,
      receiveAgeMs,
      eventAgeMs,
      lastEventAt: this.lastEventAt,
      lastReceiveAt: this.lastReceiveAt,
      latencyMedianMs: median(this.latencies),
      channelCount: this.channels.length,
      activeChannelCount: Math.max(0, this.channels.length - this.deniedChannels.length),
      exchangeCount: new Set(this.channels.map((entry) => entry.exchange)).size,
      exchanges: [...new Set(this.channels.map((entry) => entry.exchange))].sort(),
      deniedChannelCount: this.subscriptionError
        ? Math.max(1, this.deniedChannels.length) : this.deniedChannels.length,
      duplicateCount: this.duplicateCount,
      invalidEventCount: this.invalidEventCount,
      buckets: [...this.buckets.values()].sort((a, b) => a.start - b.start).map((row) => ({
        ...row,
        display: { ...row.display },
        signal: { ...row.signal },
        exchanges: { ...row.exchanges },
      })),
      recentEvents: this.recentEvents.slice(0, 30).map((event) => ({ ...event })),
    };
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.discoveryRetryTimer) clearTimeout(this.discoveryRetryTimer);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.retryTimer = null;
    this.discoveryRetryTimer = null;
    this.refreshTimer = null;
    this.stopHeartbeat();
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    try {
      socket?.close();
    } catch {}
    if (this.apiKey) this.status = 'STOPPED';
  }
}

CoinGlassFuturesFeed.isPerpetualPair = isPerpetualPair;
CoinGlassFuturesFeed.tradeFingerprint = tradeFingerprint;
CoinGlassFuturesFeed.median = median;
CoinGlassFuturesFeed.BUCKET_MS = BUCKET_MS;
CoinGlassFuturesFeed.DISPLAY_MIN_USD = DISPLAY_MIN_USD;
CoinGlassFuturesFeed.SIGNAL_MIN_USD = SIGNAL_MIN_USD;
module.exports = CoinGlassFuturesFeed;
