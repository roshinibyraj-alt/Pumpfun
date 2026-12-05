'use strict';

const WINDOW_MS = 5 * 60 * 1000;

const ACTIVE_THRESHOLDS = Object.freeze({
  alignedWickR: 0.20,
  countertrendWickR: 0.25,
});
const BASELINE_THRESHOLDS = Object.freeze({
  alignedWickR: 0.25,
  countertrendWickR: 0.30,
});

const STRATEGY = Object.freeze({
  id: 'pumpfun-btc5m-wick-reclaim-loose-v1',
  version: 1,
  name: 'BTC 5m · Live wick reclaim',
  mode: 'PAPER ONLY',
  source: 'Binance BTCUSDT live trades and completed 5m candles',
  activeThresholds: ACTIVE_THRESHOLDS,
  baselineThresholds: BASELINE_THRESHOLDS,
  baseShares: 100,
  maxEntryAsk: 0.40,
  maxEntriesPerWindow: 1,
  maxReversalsPerWindow: 0,
  submissionLatencyMs: 500,
  entry: 'Measure the live candle lower wick from min(open, close) to low for UP and upper wick from high to max(open, close) for DOWN. Compare with median true range of the prior three completed 5m candles; require a live snapback. With-bias wick gate is 0.20R, countertrend/range gate is 0.25R and also requires a recent swing sweep. No candle-color gate or entry cutoff.',
  execution: 'One 100-share paper taker request per 5m window. Require a matching fresh Polymarket book and a best ask strictly below $0.40; wait 500 ms and require a newer book, then fill only visible asks strictly below $0.40 using the market fee schedule. Partial visible-depth fills are recorded; no assumed fills.',
  exits: 'Hold filled shares to official market resolution. Opposite wick signals do not sell or reverse. No TP or SL.',
  warning: 'Unproven paper-only strategy. It can lose the full cost of any losing position; modeled fills are limited to visible book depth and current fee data.',
});

function median(values) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function validCandle(candle) {
  return !!candle
    && Number.isFinite(Number(candle.start))
    && [candle.open, candle.high, candle.low, candle.close].every(value => Number.isFinite(Number(value)))
    && Number(candle.open) > 0
    && Number(candle.low) > 0
    && Number(candle.low) <= Math.min(Number(candle.open), Number(candle.close))
    && Number(candle.high) >= Math.max(Number(candle.open), Number(candle.close));
}

function evaluate({ spot, windowStart, now, thresholds = ACTIVE_THRESHOLDS } = {}) {
  const skip = (reason, details = {}) => ({
    ready: false, side: null, reason, at: now, ...details,
  });
  if (!spot || spot.status !== 'CONNECTED' || !Number.isFinite(Number(spot.price))
    || !Number.isFinite(Number(spot.tickAt)) || Number(spot.tickAt) > now + 1000
    || now - Number(spot.tickAt) > 5000) {
    return skip('Waiting for a fresh Binance BTC tick (maximum age 5 seconds).');
  }
  if (spot.historyStatus !== 'READY') {
    return skip('Waiting for three completed Binance 5-minute candles.');
  }

  const current = spot.currentCandle;
  if (!validCandle(current) || Number(current.start) !== Number(windowStart)) {
    return skip('Waiting for the Binance candle aligned to this Polymarket 5-minute window.');
  }
  const candles = Array.isArray(spot.candles) ? spot.candles.slice(-3) : [];
  if (candles.length !== 3 || candles.some(candle => !validCandle(candle))) {
    return skip('Three valid completed candles are required for context.');
  }
  if (candles.some((candle, index) => index > 0
    && Number(candle.start) - Number(candles[index - 1].start) !== WINDOW_MS)
    || Number(candles[2].start) + WINDOW_MS !== Number(current.start)
    || candles.some(candle => Number(candle.start) + WINDOW_MS > now)) {
    return skip('The completed-candle history is incomplete or not aligned; no signal is inferred.');
  }

  const trueRanges = candles.map((candle, index) => {
    const previousClose = index > 0 ? Number(candles[index - 1].close) : Number(candle.open);
    const high = Number(candle.high);
    const low = Number(candle.low);
    return Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose));
  });
  const referenceRange = median(trueRanges);
  if (!(referenceRange > 0)) return skip('The recent BTC range is not usable.');

  const trendMove = Number(candles[2].close) - Number(candles[0].close);
  const trendThreshold = referenceRange * 0.25;
  const bias = trendMove > trendThreshold ? 'UP'
    : trendMove < -trendThreshold ? 'DOWN' : 'RANGE';
  const swingLow = Math.min(...candles.map(candle => Number(candle.low)));
  const swingHigh = Math.max(...candles.map(candle => Number(candle.high)));
  const price = Number(spot.price);
  const bodyHigh = Math.max(Number(current.open), Number(current.close));
  const bodyLow = Math.min(Number(current.open), Number(current.close));
  const upWick = Math.max(0, bodyLow - Number(current.low));
  const downWick = Math.max(0, Number(current.high) - bodyHigh);
  const upReclaim = Math.max(0, price - Number(current.low));
  const downReclaim = Math.max(0, Number(current.high) - price);
  const upSweep = Number(current.low) < swingLow;
  const downSweep = Number(current.high) > swingHigh;

  function candidate(side) {
    const wick = side === 'UP' ? upWick : downWick;
    const reclaim = side === 'UP' ? upReclaim : downReclaim;
    const swept = side === 'UP' ? upSweep : downSweep;
    const aligned = bias === side;
    const minWick = referenceRange * (aligned
      ? Number(thresholds?.alignedWickR ?? ACTIVE_THRESHOLDS.alignedWickR)
      : Number(thresholds?.countertrendWickR ?? ACTIVE_THRESHOLDS.countertrendWickR));
    const minReclaim = aligned
      ? Math.max(referenceRange * 0.10, wick * 0.20)
      : Math.max(referenceRange * 0.20, wick * 0.35);
    // Keep side ranking fixed so loosening entry gates does not change which
    // qualifying side wins a two-sided candle.
    const scoreWickMinimum = referenceRange * (aligned
      ? BASELINE_THRESHOLDS.alignedWickR
      : BASELINE_THRESHOLDS.countertrendWickR);
    const wickPass = wick >= minWick;
    const reclaimPass = reclaim >= minReclaim;
    const sweepPass = aligned || swept;
    return {
      side, aligned, swept, wick, reclaim, minWick, minReclaim,
      wickPass, reclaimPass, sweepPass,
      score: wick / scoreWickMinimum + reclaim / minReclaim,
      qualifies: wickPass && reclaimPass && sweepPass,
    };
  }

  const candidateChecks = [candidate('UP'), candidate('DOWN')];
  const candidates = candidateChecks.filter(item => item.qualifies);
  const metrics = {
    source: 'BINANCE_BTCUSDT',
    spotPrice: price,
    tickAt: Number(spot.tickAt),
    currentCandle: {
      start: Number(current.start),
      open: Number(current.open),
      high: Number(current.high),
      low: Number(current.low),
      close: Number(current.close),
      color: Number(current.close) >= Number(current.open) ? 'GREEN' : 'RED',
    },
    priorCandles: candles.map(candle => ({
      start: Number(candle.start),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
    })),
    bias, trendMove, trendThreshold, referenceRange, swingLow, swingHigh,
    up: { wick: upWick, reclaim: upReclaim, swept: upSweep },
    down: { wick: downWick, reclaim: downReclaim, swept: downSweep },
    thresholds: { ...thresholds },
    candidateChecks: Object.fromEntries(candidateChecks.map(item => [item.side, item])),
  };

  if (!candidates.length) {
    return skip('No measured wick has reached its snapback threshold yet.', metrics);
  }
  if (candidates.length > 1 && Math.abs(candidates[0].score - candidates[1].score) < 1e-9) {
    return skip('Both sides produced equally strong wick setups; waiting for an unambiguous signal.', metrics);
  }
  const selected = candidates.sort((a, b) => b.score - a.score)[0];
  const context = selected.aligned
    ? 'with the recent 5m bias'
    : 'countertrend after sweeping the recent swing';
  return {
    ready: true,
    side: selected.side,
    at: now,
    signalId: `${windowStart}-${selected.side}-${current.low}-${current.high}`,
    reason: `${selected.side} wick reclaim ${context}: wick $${selected.wick.toFixed(2)}, snapback $${selected.reclaim.toFixed(2)}.`,
    setup: {
      aligned: selected.aligned,
      swept: selected.swept,
      wick: selected.wick,
      reclaim: selected.reclaim,
      minWick: selected.minWick,
      minReclaim: selected.minReclaim,
      referenceRange,
      bias,
    },
    ...metrics,
  };
}

module.exports = {
  STRATEGY,
  WINDOW_MS,
  ACTIVE_THRESHOLDS,
  BASELINE_THRESHOLDS,
  median,
  validCandle,
  evaluate,
};
