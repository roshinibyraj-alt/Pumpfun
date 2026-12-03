'use strict';

const MINUTE_MS = 60_000;
const FIVE_MINUTES_MS = 5 * MINUTE_MS;
const FIFTEEN_MINUTES_MS = 15 * MINUTE_MS;

const RULES = Object.freeze({
  context15mBars: 8,
  supportResistanceDistancePct: 0.004,
  extendedMovePct: 0.0035,
  reboundFromExtremePct: 0.00035,
  flowImbalance: 0.12,
  minimumFlowTrades: 3,
  maximumTickAgeMs: 2_000,
  recentExtremeMs: 60_000,
});

const finite = Number.isFinite;

function normalizedMinuteCandles(rows, now) {
  return (Array.isArray(rows) ? rows : [])
    .map(candle => ({
      start: Number(candle.openTime ?? candle.start),
      closeAt: Number(candle.closeTime ?? candle.closeAt),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number(candle.volume ?? 0),
      closed: candle.closed === true
        || (finite(Number(candle.closeTime ?? candle.closeAt))
          && Number(candle.closeTime ?? candle.closeAt) < now),
    }))
    .filter(c => finite(c.start) && finite(c.closeAt)
      && [c.open, c.high, c.low, c.close].every(finite)
      && c.open > 0 && c.high >= c.low && c.low > 0
      && c.closed && c.closeAt < now)
    .sort((a, b) => a.start - b.start);
}

function aggregateCandles(minuteCandles, intervalMs, now) {
  const count = intervalMs / MINUTE_MS;
  const groups = new Map();
  for (const candle of minuteCandles) {
    const start = Math.floor(candle.start / intervalMs) * intervalMs;
    const group = groups.get(start) || [];
    group.push(candle);
    groups.set(start, group);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([start, group]) => {
      const ordered = group.sort((a, b) => a.start - b.start);
      if (ordered.length !== count || ordered.some((c, i) => c.start !== start + i * MINUTE_MS)
        || start + intervalMs > now) return [];
      return [{
        start,
        end: start + intervalMs,
        open: ordered[0].open,
        high: Math.max(...ordered.map(c => c.high)),
        low: Math.min(...ordered.map(c => c.low)),
        close: ordered.at(-1).close,
        volume: ordered.reduce((sum, c) => sum + (finite(c.volume) ? c.volume : 0), 0),
      }];
    });
}

function trueRange(candle, priorClose) {
  return Math.max(candle.high - candle.low,
    Math.abs(candle.high - priorClose),
    Math.abs(candle.low - priorClose));
}

function averageRange(candles) {
  if (!candles.length) return null;
  return candles.reduce((sum, candle) => sum + candle.high - candle.low, 0) / candles.length;
}

function rangeLevels(candles, lookback) {
  const recent = candles.slice(-lookback);
  if (!recent.length) return { support: null, resistance: null };
  return {
    support: Math.min(...recent.map(c => c.low)),
    resistance: Math.max(...recent.map(c => c.high)),
  };
}

function structureBias(candles) {
  if (candles.length < 4) return 'MIXED';
  const recent = candles.slice(-4);
  const higherHighs = recent[3].high > recent[1].high;
  const higherLows = recent[3].low > recent[1].low;
  const lowerHighs = recent[3].high < recent[1].high;
  const lowerLows = recent[3].low < recent[1].low;
  if (higherHighs && higherLows) return 'UP';
  if (lowerHighs && lowerLows) return 'DOWN';
  return 'MIXED';
}

function percentDistance(price, level) {
  return finite(price) && finite(level) && level > 0
    ? Math.abs(price - level) / level : null;
}

function recentExtreme(prices, now, lookbackMs, direction) {
  const recent = (Array.isArray(prices) ? prices : [])
    .map(point => ({ at: Number(point.at), price: Number(point.price) }))
    .filter(point => finite(point.at) && finite(point.price) && point.price > 0
      && point.at <= now && now - point.at <= lookbackMs)
    .map(point => point.price);
  if (!recent.length) return null;
  return direction === 'LOW' ? Math.min(...recent) : Math.max(...recent);
}

function baseSignal(status, reason, details = {}) {
  return {
    status,
    side: null,
    source: 'Binance BTCUSDT live aggTrade + 1m candles, aggregated to 5m/15m',
    reason,
    ...details,
  };
}

function calculateChartSignal(input = {}, now = Date.now()) {
  const tickAt = Number(input.tickAt);
  const price = Number(input.price);
  const tickAgeMs = finite(tickAt) ? now - tickAt : null;
  const minuteCandles = normalizedMinuteCandles(input.minuteCandles, now);
  const fiveMinuteCandles = aggregateCandles(minuteCandles, FIVE_MINUTES_MS, now);
  const fifteenMinuteCandles = aggregateCandles(minuteCandles, FIFTEEN_MINUTES_MS, now);
  const current = input.currentCandle;
  const currentStart = finite(Number(current?.start)) ? Number(current.start) : null;
  const liveFiveMinute = current && currentStart === Math.floor(now / FIVE_MINUTES_MS) * FIVE_MINUTES_MS
    && [Number(current.open), Number(current.high), Number(current.low), price].every(finite)
    && Number(current.open) > 0
    ? {
      start: currentStart,
      end: currentStart + FIVE_MINUTES_MS,
      open: Number(current.open),
      high: Math.max(Number(current.high), price),
      low: Math.min(Number(current.low), price),
      close: price,
      volume: 0,
    } : null;
  const fiveWithLive = liveFiveMinute
    ? [...fiveMinuteCandles.filter(c => c.start !== liveFiveMinute.start), liveFiveMinute]
      .sort((a, b) => a.start - b.start)
    : fiveMinuteCandles;
  const levels = rangeLevels(fifteenMinuteCandles, RULES.context15mBars);
  const readyHistory = minuteCandles.length >= 60
    && fiveMinuteCandles.length >= 8 && fifteenMinuteCandles.length >= 4;
  const fresh = input.feedStatus === 'READY' && input.streamStatus === 'CONNECTED'
    && finite(price) && price > 0 && tickAgeMs !== null
    && tickAgeMs >= 0 && tickAgeMs <= RULES.maximumTickAgeMs;
  const shared = {
    asOf: now,
    btcPrice: finite(price) && price > 0 ? price : null,
    tickAgeMs,
    bias15m: structureBias(fifteenMinuteCandles),
    support15m: levels.support,
    resistance15m: levels.resistance,
    fiveMinuteBars: fiveMinuteCandles.length,
    fifteenMinuteBars: fifteenMinuteCandles.length,
  };
  if (!fresh || !readyHistory || !levels.support || !levels.resistance) {
    const missing = !fresh ? 'Waiting for a fresh Binance BTC price and 1-minute history.'
      : 'Warming up: need at least one hour of complete 1-minute candles to map 5m/15m levels.';
    return baseSignal('WARMING', missing, shared);
  }

  const recentFive = fiveWithLive.slice(-3);
  const movePct = recentFive.length === 3 && recentFive[0].open > 0
    ? recentFive.at(-1).close / recentFive[0].open - 1 : null;
  const atSupport = percentDistance(price, levels.support) <= RULES.supportResistanceDistancePct;
  const atResistance = percentDistance(price, levels.resistance) <= RULES.supportResistanceDistancePct;
  const extendedDown = finite(movePct) && movePct <= -RULES.extendedMovePct;
  const extendedUp = finite(movePct) && movePct >= RULES.extendedMovePct;
  const lastFiveMinutes = minuteCandles.slice(-5);
  const previousThree = minuteCandles.slice(-8, -5);
  const recentRange = averageRange(lastFiveMinutes.slice(-2));
  const priorRange = averageRange(previousThree);
  const rangeRatio = finite(recentRange) && finite(priorRange) && priorRange > 0
    ? recentRange / priorRange : null;
  const decelerating = finite(rangeRatio) && rangeRatio <= 0.8;
  const low60 = recentExtreme(input.priceHistory, now, RULES.recentExtremeMs, 'LOW');
  const high60 = recentExtreme(input.priceHistory, now, RULES.recentExtremeMs, 'HIGH');
  const reboundPct = low60 && price >= low60 ? price / low60 - 1 : null;
  const pullbackPct = high60 && price <= high60 ? 1 - price / high60 : null;
  const flow = input.tradeFlow || {};
  const imbalance = Number(flow.imbalance);
  const tradeCount = Number(flow.tradeCount);
  const buyerTurn = finite(imbalance) && imbalance >= RULES.flowImbalance
    && finite(tradeCount) && tradeCount >= RULES.minimumFlowTrades;
  const sellerTurn = finite(imbalance) && imbalance <= -RULES.flowImbalance
    && finite(tradeCount) && tradeCount >= RULES.minimumFlowTrades;
  const microReclaimUp = finite(reboundPct)
    && reboundPct >= RULES.reboundFromExtremePct && buyerTurn;
  const microReclaimDown = finite(pullbackPct)
    && pullbackPct >= RULES.reboundFromExtremePct && sellerTurn;
  const metrics = {
    ...shared,
    move5mPct: movePct,
    nearSupport: atSupport,
    nearResistance: atResistance,
    decelerating1m: decelerating,
    oneMinuteRangeRatio: rangeRatio,
    reboundFrom60sLowPct: reboundPct,
    pullbackFrom60sHighPct: pullbackPct,
    tradeFlowImbalance5s: finite(imbalance) ? imbalance : null,
    tradeCount5s: finite(tradeCount) ? tradeCount : null,
    rules: RULES,
  };
  const upWatch = atSupport && extendedDown;
  const downWatch = atResistance && extendedUp;
  if (upWatch && microReclaimUp && !(downWatch && microReclaimDown)) {
    return {
      ...baseSignal('READY',
        `BTC fell ${Math.abs(movePct * 100).toFixed(2)}% into 15m support, then rebounded ${(reboundPct * 100).toFixed(3)}% from its last-minute low with buyer flow. UP setup is active; the contract still needs an acceptable ask.`,
        metrics),
      side: 'UP',
      setup: 'SELL_OFF_EXHAUSTION',
    };
  }
  if (downWatch && microReclaimDown && !(upWatch && microReclaimUp)) {
    return {
      ...baseSignal('READY',
        `BTC rose ${(movePct * 100).toFixed(2)}% into 15m resistance, then pulled back ${(pullbackPct * 100).toFixed(3)}% from its last-minute high with seller flow. DOWN setup is active; the contract still needs an acceptable ask.`,
        metrics),
      side: 'DOWN',
      setup: 'RALLY_EXHAUSTION',
    };
  }
  if (upWatch && downWatch) {
    return baseSignal('NEUTRAL',
      'BTC is close to both recent 15m range edges; the chart context is ambiguous, so skip this window.', metrics);
  }
  if (upWatch) {
    return {
      ...baseSignal('WATCH',
        `Selloff is extended near 15m support. Waiting for a live rebound of ${(RULES.reboundFromExtremePct * 100).toFixed(3)}% and buyer flow before selecting UP.`,
        metrics),
      side: 'UP',
      setup: 'SELL_OFF_EXHAUSTION',
    };
  }
  if (downWatch) {
    return {
      ...baseSignal('WATCH',
        `Rally is extended near 15m resistance. Waiting for a live pullback of ${(RULES.reboundFromExtremePct * 100).toFixed(3)}% and seller flow before selecting DOWN.`,
        metrics),
      side: 'DOWN',
      setup: 'RALLY_EXHAUSTION',
    };
  }
  return baseSignal('NEUTRAL',
    `No stretched move at a 15m range edge. 5m change ${finite(movePct) ? (movePct * 100).toFixed(2) + '%' : 'unavailable'}; wait for a clearer location.`,
    metrics);
}

module.exports = {
  RULES,
  aggregateCandles,
  calculateChartSignal,
};
