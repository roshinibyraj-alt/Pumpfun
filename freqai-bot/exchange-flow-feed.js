'use strict';

const BUCKET_MS = 5 * 60 * 1000;
const DISPLAY_MIN_USD = 50_000;
const SIGNAL_MIN_USD = 500_000;
const RECENT_WINDOW_MS = 10_000;
const SIGNAL_BUCKET_MS = 10_000;
const STALE_AFTER_MS = 30_000;
const MAX_EVENTS_PER_VENUE = 20_000;
const MAX_LATENCY_SAMPLES = 2_000;
const HEARTBEAT_MS = 20_000;

const SOURCES = [
  {
    id: 'binance',
    label: 'Binance USD-M raw trades',
    symbol: 'BTCUSDT',
    url: 'wss://fstream.binance.com/ws/btcusdt@trade',
  },
  {
    id: 'bybit',
    label: 'Bybit Linear',
    symbol: 'BTCUSDT',
    url: 'wss://stream.bybit.com/v5/public/linear',
  },
  {
    id: 'okx',
    label: 'OKX BTC-USDT Swap',
    symbol: 'BTC-USDT-SWAP',
    url: 'wss://ws.okx.com:8443/ws/v5/public',
  },
];

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function parsePayload(payload) {
  if (typeof payload !== 'string') return payload;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function normalizeTrade({ venue, id, symbol, side, price: priceValue, size: sizeValue, time, receivedAt, baseUnitsPerContract = 1 }) {
  const price = positiveNumber(priceValue);
  const size = positiveNumber(sizeValue);
  const eventAt = positiveNumber(time);
  if (!venue || !['buy', 'sell'].includes(side) || !price || !size || !eventAt
    || eventAt > receivedAt + 5_000 || !Number.isFinite(baseUnitsPerContract) || baseUnitsPerContract <= 0) {
    return null;
  }
  const notionalUsd = price * size * baseUnitsPerContract;
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) return null;
  return {
    id: `${venue.id}:${String(id || `${eventAt}:${price}:${size}:${side}`)}`,
    source: venue.id,
    venue: venue.label,
    symbol,
    side,
    price,
    notionalUsd,
    eventAt,
    receivedAt,
  };
}

function parseBybitTrades(payload, receivedAt = Date.now()) {
  const message = asRecord(parsePayload(payload));
  if (!String(message?.topic || '').startsWith('publicTrade.BTCUSDT') || !Array.isArray(message.data)) return [];
  const venue = SOURCES.find((source) => source.id === 'bybit');
  return message.data.flatMap((item) => {
    const trade = asRecord(item);
    if (!trade || String(trade.s || '') !== venue.symbol) return [];
    const normalized = normalizeTrade({
      venue,
      id: trade.i,
      symbol: venue.symbol,
      side: String(trade.S || '').toLowerCase(),
      price: trade.p,
      size: trade.v,
      time: trade.T,
      receivedAt,
    });
    return normalized ? [normalized] : [];
  });
}

function parseBinanceTrade(payload, receivedAt = Date.now()) {
  const parsed = asRecord(parsePayload(payload));
  const message = asRecord(parsed?.data) || parsed;
  if (!message || !['trade', 'aggTrade'].includes(message.e)
    || String(message.s || '') !== 'BTCUSDT') return [];
  const venue = SOURCES.find((source) => source.id === 'binance');
  const normalized = normalizeTrade({
    venue,
    id: message.t ?? message.a,
    symbol: venue.symbol,
    side: message.m === true ? 'sell' : 'buy',
    price: message.p,
    size: message.q,
    time: message.T ?? message.E,
    receivedAt,
  });
  return normalized ? [normalized] : [];
}

function parseOkxTrades(payload, receivedAt = Date.now(), spec = null) {
  if (!spec || spec.instrumentId !== 'BTC-USDT-SWAP'
    || spec.contractType !== 'linear'
    || String(spec.contractValueCurrency).toUpperCase() !== 'BTC'
    || !positiveNumber(spec.baseUnitsPerContract)) return [];
  const message = asRecord(parsePayload(payload));
  const args = asRecord(message?.arg);
  if (args?.channel !== 'trades' || args?.instId !== spec.instrumentId || !Array.isArray(message.data)) return [];
  const venue = SOURCES.find((source) => source.id === 'okx');
  return message.data.flatMap((item) => {
    const trade = asRecord(item);
    if (!trade || String(trade.instId || '') !== spec.instrumentId) return [];
    const normalized = normalizeTrade({
      venue,
      id: trade.tradeId,
      symbol: spec.instrumentId,
      side: String(trade.side || '').toLowerCase(),
      price: trade.px,
      size: trade.sz,
      time: trade.ts,
      receivedAt,
      baseUnitsPerContract: Number(spec.baseUnitsPerContract),
    });
    return normalized ? [normalized] : [];
  });
}

async function fetchOkxContractSpec(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw new Error('Fetch is unavailable for OKX contract metadata.');
  const url = new URL('https://www.okx.com/api/v5/public/instruments');
  url.searchParams.set('instType', 'SWAP');
  url.searchParams.set('instId', 'BTC-USDT-SWAP');
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`OKX instrument lookup returned HTTP ${response.status}.`);
  const body = asRecord(await response.json());
  const instrument = Array.isArray(body?.data) ? asRecord(body.data[0]) : null;
  const baseUnitsPerContract = positiveNumber(instrument?.ctVal);
  if (String(body?.code || '') !== '0'
    || String(instrument?.instId || '') !== 'BTC-USDT-SWAP'
    || String(instrument?.ctType || '') !== 'linear'
    || String(instrument?.ctValCcy || '').toUpperCase() !== 'BTC'
    || !baseUnitsPerContract) {
    throw new Error('OKX did not provide a supported linear BTC contract unit.');
  }
  return {
    instrumentId: 'BTC-USDT-SWAP',
    contractType: 'linear',
    contractValueCurrency: 'BTC',
    baseUnitsPerContract,
  };
}

function percentile(values, ratio) {
  const sorted = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(ratio * sorted.length) - 1));
  return sorted[index];
}

function currentBucketStart(now) {
  return Math.floor(now / BUCKET_MS) * BUCKET_MS;
}

function rate(times, now) {
  return times.filter((timestamp) => now - timestamp <= RECENT_WINDOW_MS).length / (RECENT_WINDOW_MS / 1000);
}

function makeVenueState(source) {
  return {
    ...source,
    status: 'CONNECTING',
    reason: 'Waiting to open the public trade stream.',
    socket: null,
    connectedAt: null,
    lastMessageAt: null,
    lastTradeAt: null,
    reconnectTimer: null,
    reconnectCount: 0,
    messageTimes: [],
    eventTimes: [],
    latencySamples: [],
    events: [],
    seen: new Set(),
  };
}

class ExchangeFlowFeed {
  constructor({
    WebSocketImpl = globalThis.WebSocket,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    staleAfterMs = STALE_AFTER_MS,
  } = {}) {
    this.WebSocketImpl = WebSocketImpl;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.staleAfterMs = staleAfterMs;
    this.venues = new Map(SOURCES.map((source) => [source.id, makeVenueState(source)]));
    this.okxSpec = null;
    this.started = false;
    this.heartbeatTimer = null;
  }

  async start() {
    if (this.started) return;
    this.started = true;
    if (typeof this.WebSocketImpl !== 'function') {
      for (const venue of this.venues.values()) {
        venue.status = 'RUNTIME_UNAVAILABLE';
        venue.reason = 'This Node runtime does not provide WebSocket.';
      }
      return;
    }
    await Promise.all([...this.venues.values()].map((venue) => this.connect(venue)));
    this.heartbeatTimer = setInterval(() => this.heartbeat(), HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  async connect(venue) {
    if (!this.started) return;
    venue.status = 'CONNECTING';
    venue.reason = venue.id === 'okx'
      ? 'Checking the OKX contract unit before subscribing.'
      : 'Opening the public market-data stream.';
    if (venue.id === 'okx' && !this.okxSpec) {
      try {
        this.okxSpec = await fetchOkxContractSpec(this.fetchImpl);
      } catch {
        venue.status = 'ERROR';
        venue.reason = 'Could not confirm OKX contract size; refusing to guess trade notional.';
        this.scheduleReconnect(venue);
        return;
      }
    }
    if (!this.started) return;

    let socket;
    try {
      socket = new this.WebSocketImpl(venue.url);
    } catch {
      venue.status = 'ERROR';
      venue.reason = 'Could not open the public exchange WebSocket.';
      this.scheduleReconnect(venue);
      return;
    }
    venue.socket = socket;
    socket.addEventListener('open', () => {
      if (!this.started || venue.socket !== socket) return;
      venue.connectedAt = this.now();
      venue.status = 'CONNECTING';
      venue.reason = 'Socket open; waiting for the first trade message.';
      venue.reconnectCount = 0;
      try {
        if (venue.id === 'bybit') {
          socket.send(JSON.stringify({ op: 'subscribe', args: ['publicTrade.BTCUSDT'] }));
        } else if (venue.id === 'okx') {
          socket.send(JSON.stringify({
            op: 'subscribe',
            args: [{ channel: 'trades', instId: 'BTC-USDT-SWAP' }],
          }));
        }
      } catch {
        venue.reason = 'Socket open, but the public subscription could not be sent.';
      }
    });
    socket.addEventListener('message', (event) => this.handleMessage(venue, socket, event?.data));
    socket.addEventListener('error', () => {
      if (venue.socket === socket) venue.reason = 'WebSocket error; waiting for close or recovery.';
    });
    socket.addEventListener('close', () => {
      if (venue.socket !== socket) return;
      venue.socket = null;
      if (this.started) this.scheduleReconnect(venue);
    });
  }

  handleMessage(venue, socket, data) {
    if (!this.started || venue.socket !== socket) return;
    let text;
    if (typeof data === 'string') text = data;
    else if (Buffer.isBuffer(data)) text = data.toString('utf8');
    else if (data && typeof data.toString === 'function') text = data.toString();
    else return;
    text = String(text || '').trim();
    if (!text) return;
    if (text.toLowerCase() === 'ping') {
      try { socket.send('pong'); } catch {}
      return;
    }

    const now = this.now();
    let envelope = null;
    const parsed = asRecord(parsePayload(text));
    if (parsed) envelope = parsed;
    venue.lastMessageAt = now;
    venue.messageTimes.push(now);
    venue.messageTimes = venue.messageTimes.filter((timestamp) => now - timestamp <= RECENT_WINDOW_MS);

    if (envelope?.op === 'ping') {
      try { socket.send(JSON.stringify({ op: 'pong' })); } catch {}
      return;
    }
    if (envelope?.event === 'subscribe' || (envelope?.op === 'subscribe' && envelope.success === true)) {
      venue.status = 'CONNECTED';
      venue.reason = 'Public trade subscription accepted.';
      return;
    }
    if (envelope?.event === 'error' || envelope?.success === false || envelope?.e === 'error') {
      venue.status = 'ERROR';
      venue.reason = 'The exchange rejected the public trade subscription.';
      try { socket.close(); } catch {}
      return;
    }
    if (text.toLowerCase() === 'pong' || envelope?.op === 'pong') return;

    const trades = venue.id === 'binance'
      ? parseBinanceTrade(envelope || text, now)
      : venue.id === 'bybit'
        ? parseBybitTrades(envelope || text, now)
        : parseOkxTrades(envelope || text, now, this.okxSpec);
    for (const trade of trades) {
      if (trade.notionalUsd < DISPLAY_MIN_USD || venue.seen.has(trade.id)) continue;
      venue.seen.add(trade.id);
      venue.events.push(trade);
      venue.lastTradeAt = Math.max(venue.lastTradeAt || 0, trade.eventAt);
      venue.eventTimes.push(now);
      const eventLatency = trade.receivedAt - trade.eventAt;
      if (eventLatency >= 0) {
        venue.latencySamples.push(eventLatency);
        venue.latencySamples = venue.latencySamples.slice(-MAX_LATENCY_SAMPLES);
      }
    }
    venue.eventTimes = venue.eventTimes.filter((timestamp) => now - timestamp <= RECENT_WINDOW_MS);
    if (venue.events.length > MAX_EVENTS_PER_VENUE) {
      const removed = venue.events.splice(0, venue.events.length - MAX_EVENTS_PER_VENUE);
      for (const trade of removed) venue.seen.delete(trade.id);
    }
    const cutoff = now - 24 * 60 * 60 * 1000;
    if (venue.events.some((trade) => trade.eventAt < cutoff)) {
      venue.events = venue.events.filter((trade) => trade.eventAt >= cutoff);
      venue.seen = new Set(venue.events.map((trade) => trade.id));
    }
    if (trades.length > 0) {
      venue.status = 'CONNECTED';
      venue.reason = 'Receiving public BTC trade events.';
    }
  }

  scheduleReconnect(venue) {
    if (!this.started || venue.reconnectTimer) return;
    const delay = Math.min(30_000, 1_000 * (2 ** Math.min(venue.reconnectCount, 5)));
    venue.reconnectCount += 1;
    venue.status = 'RECONNECTING';
    venue.reason = `Connection ended; retrying in ${Math.ceil(delay / 1000)} seconds.`;
    venue.reconnectTimer = setTimeout(() => {
      venue.reconnectTimer = null;
      void this.connect(venue);
    }, delay);
    venue.reconnectTimer.unref?.();
  }

  heartbeat() {
    const now = this.now();
    const venue = this.venues.get('okx');
    const ready = this.WebSocketImpl?.OPEN ?? 1;
    const quietFor = venue?.lastMessageAt == null
      ? now - (venue?.connectedAt || now)
      : now - venue.lastMessageAt;
    if (venue?.socket?.readyState === ready && quietFor >= HEARTBEAT_MS) {
      try { venue.socket.send('ping'); } catch {}
    }
  }

  snapshot() {
    const now = this.now();
    const bucketStart = currentBucketStart(now);
    const bucketEnd = bucketStart + BUCKET_MS;
    const venueRows = [...this.venues.values()].map((venue) => {
      const activityAt = venue.lastMessageAt ?? venue.connectedAt;
      const messageAgeMs = activityAt == null ? null : Math.max(0, now - activityAt);
      let status = venue.status;
      if (['CONNECTED', 'CONNECTING'].includes(status) && messageAgeMs != null && messageAgeMs > this.staleAfterMs) {
        status = 'STALE';
      }
      const events = venue.events.filter((trade) => trade.eventAt >= bucketStart && trade.eventAt < bucketEnd);
      const display = { buysUsd: 0, sellsUsd: 0, buyCount: 0, sellCount: 0 };
      const signal = { buysUsd: 0, sellsUsd: 0, buyCount: 0, sellCount: 0 };
      for (const trade of events) {
        const side = trade.side === 'buy' ? 'buys' : 'sells';
        const count = trade.side === 'buy' ? 'buyCount' : 'sellCount';
        display[`${side}Usd`] += trade.notionalUsd;
        display[count] += 1;
        if (trade.notionalUsd >= SIGNAL_MIN_USD) {
          signal[`${side}Usd`] += trade.notionalUsd;
          signal[count] += 1;
        }
      }
      return {
        id: venue.id,
        name: venue.label,
        symbol: venue.symbol,
        status,
        connected: status === 'CONNECTED',
        reason: status === 'STALE' ? 'No public stream messages have arrived recently.' : venue.reason,
        display,
        signal,
        eventCount: events.length,
        messagesPerSecond: rate(venue.messageTimes, now),
        qualifyingEventsPerSecond: rate(venue.eventTimes, now),
        latencyP50Ms: percentile(venue.latencySamples, 0.50),
        latencyP95Ms: percentile(venue.latencySamples, 0.95),
        latencyP99Ms: percentile(venue.latencySamples, 0.99),
        latencySampleCount: venue.latencySamples.length,
        messageAgeMs,
        lastMessageAt: venue.lastMessageAt,
        lastTradeAt: venue.lastTradeAt,
        reconnectCount: venue.reconnectCount,
      };
    });
    const connectedCount = venueRows.filter((venue) => venue.connected).length;
    const completeSelectedCoverage = connectedCount === venueRows.length && venueRows.length > 0;
    const freshVenueIds = new Set(venueRows.filter((venue) => venue.connected).map((venue) => venue.id));
    const latestCompletedFlowStart = Math.floor(now / SIGNAL_BUCKET_MS) * SIGNAL_BUCKET_MS - SIGNAL_BUCKET_MS;
    const signalBuckets = Array.from({ length: 3 }, (_, index) => {
      const start = latestCompletedFlowStart - (2 - index) * SIGNAL_BUCKET_MS;
      const end = start + SIGNAL_BUCKET_MS;
      const totals = { buysUsd: 0, sellsUsd: 0, buyCount: 0, sellCount: 0 };
      const participatingVenues = new Set();
      for (const venue of this.venues.values()) {
        if (!freshVenueIds.has(venue.id)) continue;
        for (const trade of venue.events) {
          if (trade.eventAt < start || trade.eventAt >= end) continue;
          const buy = trade.side === 'buy';
          totals[buy ? 'buysUsd' : 'sellsUsd'] += trade.notionalUsd;
          totals[buy ? 'buyCount' : 'sellCount'] += 1;
          participatingVenues.add(venue.id);
        }
      }
      const totalUsd = totals.buysUsd + totals.sellsUsd;
      return {
        start,
        end,
        complete: end <= now,
        ...totals,
        totalUsd,
        imbalance: totalUsd > 0 ? (totals.buysUsd - totals.sellsUsd) / totalUsd : null,
        venueCount: participatingVenues.size,
        venues: [...participatingVenues],
      };
    });
    const combined = venueRows.reduce((result, venue) => {
      for (const side of ['buysUsd', 'sellsUsd', 'buyCount', 'sellCount']) {
        result.display[side] += venue.display[side];
      }
      for (const side of ['buysUsd', 'sellsUsd', 'buyCount', 'sellCount']) {
        result.signal[side] += venue.signal[side];
      }
      result.eventCount += venue.eventCount;
      return result;
    }, {
      display: { buysUsd: 0, sellsUsd: 0, buyCount: 0, sellCount: 0 },
      signal: { buysUsd: 0, sellsUsd: 0, buyCount: 0, sellCount: 0 },
      eventCount: 0,
    });
    const totalSignalUsd = combined.signal.buysUsd + combined.signal.sellsUsd;
    const imbalance = totalSignalUsd > 0
      ? (combined.signal.buysUsd - combined.signal.sellsUsd) / totalSignalUsd
      : null;
    const status = completeSelectedCoverage
      ? 'CONNECTED'
      : connectedCount > 0
        ? 'PARTIAL'
        : venueRows.some((venue) => venue.status === 'ERROR' || venue.status === 'STALE')
          ? 'UNAVAILABLE'
          : 'CONNECTING';
    return {
      provider: 'Direct public exchange feeds',
      mode: 'LOCAL_CROSS_EXCHANGE_COMPARISON',
      paperOnly: true,
      ordersEnabled: false,
      signalInput: true,
      status,
      reason: completeSelectedCoverage
        ? 'All selected venue streams are connected; totals include only these three exchanges.'
        : `${connectedCount}/${venueRows.length} selected venue streams are connected; totals may be partial.`,
      selectedVenueCount: venueRows.length,
      connectedVenueCount: connectedCount,
      completeSelectedCoverage,
      displayMinUsd: DISPLAY_MIN_USD,
      signalMinUsd: SIGNAL_MIN_USD,
      rateWindowMs: RECENT_WINDOW_MS,
      signalBucketMs: SIGNAL_BUCKET_MS,
      signalBuckets,
      latencyNote: 'Receipt latency uses exchange event time and Railway server time; clock skew can distort it.',
      currentBucket: {
        start: bucketStart,
        end: bucketEnd,
        complete: false,
        ...combined,
        imbalance,
      },
      venues: venueRows,
      updatedAt: now,
    };
  }

  stop() {
    this.started = false;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const venue of this.venues.values()) {
      if (venue.reconnectTimer) clearTimeout(venue.reconnectTimer);
      venue.reconnectTimer = null;
      const socket = venue.socket;
      venue.socket = null;
      try { socket?.close(); } catch {}
      venue.status = 'STOPPED';
      venue.reason = 'Feed stopped during service shutdown.';
    }
  }
}

ExchangeFlowFeed.parseBybitTrades = parseBybitTrades;
ExchangeFlowFeed.parseBinanceTrade = parseBinanceTrade;
ExchangeFlowFeed.parseOkxTrades = parseOkxTrades;
ExchangeFlowFeed.fetchOkxContractSpec = fetchOkxContractSpec;
ExchangeFlowFeed.percentile = percentile;
ExchangeFlowFeed.SOURCES = SOURCES;
ExchangeFlowFeed.DISPLAY_MIN_USD = DISPLAY_MIN_USD;
ExchangeFlowFeed.SIGNAL_MIN_USD = SIGNAL_MIN_USD;
ExchangeFlowFeed.BUCKET_MS = BUCKET_MS;
ExchangeFlowFeed.SIGNAL_BUCKET_MS = SIGNAL_BUCKET_MS;
module.exports = ExchangeFlowFeed;
