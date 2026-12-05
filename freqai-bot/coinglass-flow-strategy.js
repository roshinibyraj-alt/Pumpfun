'use strict';

const BUCKET_MS = 5 * 60 * 1000;
const DEFAULT_CONFIRM_BUCKETS = 2;
const DEFAULT_REBALANCE_BAND = 0.10;

const STRATEGY = Object.freeze({
  id: 'pumpfun-btc5m-coinglass-flow-paper-v1',
  version: 1,
  name: 'BTC 5m · CoinGlass flow divergence',
  mode: 'PAPER SIGNALS ONLY',
  source: 'CoinGlass BTC futures trades locally aggregated across eligible perpetual exchanges',
  displayMinUsd: 50_000,
  signalMinUsd: 500_000,
  confirmBuckets: DEFAULT_CONFIRM_BUCKETS,
  rebalanceBand: DEFAULT_REBALANCE_BAND,
  execution: 'Signal and forward-response tracking only. No automatic or manual order submission path is used.',
  hypothesis: 'A paper DOWN bias requires recent green BTC 5-minute candles, declining buy notional and rising sell notional across completed CoinGlass buckets. The bias stays active until completed flow rebalances.',
  warning: 'Unproven signal hypothesis. A DOWN bias is not a prediction that BTC must fall; forward response must be measured out of sample.',
});

function imbalance(bucket) {
  const buys = Number(bucket?.signal?.buysUsd) || 0;
  const sells = Number(bucket?.signal?.sellsUsd) || 0;
  const total = buys + sells;
  return total > 0 ? (buys - sells) / total : null;
}

function evaluate({
  feed,
  spot,
  now = Date.now(),
  previousBias = null,
  confirmBuckets = DEFAULT_CONFIRM_BUCKETS,
  rebalanceBand = DEFAULT_REBALANCE_BAND,
} = {}) {
  const result = {
    at: now,
    bias: previousBias,
    effectiveBias: 'NEUTRAL',
    ready: false,
    reason: 'Waiting for CoinGlass flow data.',
    confirmBuckets,
    rebalanceBand,
    usedBuckets: [],
    latestImbalance: null,
    rejectedReason: null,
  };
  if (!feed || feed.status === 'MISSING_API_KEY') {
    result.bias = previousBias;
    result.reason = 'Setup required: add COINGLASS_API_KEY to the Railway service variables.';
    result.rejectedReason = 'CoinGlass API key is missing.';
    return result;
  }
  if (!feed.connected || !feed.dataFresh) {
    result.bias = previousBias;
    result.effectiveBias = 'NEUTRAL';
    result.reason = feed.deniedChannelCount > 0
      ? 'CoinGlass exchange coverage is incomplete; no partial aggregate signal is allowed.'
      : feed.connected
        ? 'CoinGlass is connected but no recent qualifying trade has arrived; signal is paused as stale.'
      : (feed.reason || 'CoinGlass trade data is disconnected; no active signal is used.');
    result.rejectedReason = feed.deniedChannelCount > 0
      ? 'Some exchange channels were rejected; full cross-exchange coverage is required.'
      : 'CoinGlass feed is not connected and fresh.';
    return result;
  }
  const spotFresh = spot?.status === 'CONNECTED'
    && Number.isFinite(Number(spot.price))
    && Number.isFinite(Number(spot.tickAt))
    && Number(spot.tickAt) <= now + 1000
    && now - Number(spot.tickAt) <= 5_000;
  if (!spotFresh) {
    result.bias = previousBias;
    result.effectiveBias = 'NEUTRAL';
    result.reason = 'BTC spot reference is stale; flow signals are paused until a fresh price tick arrives.';
    result.rejectedReason = 'BTC spot price is stale.';
    return result;
  }
  const completed = (Array.isArray(feed.buckets) ? feed.buckets : [])
    .filter((bucket) => Number(bucket.end) <= now)
    .sort((a, b) => Number(a.start) - Number(b.start));
  if (!completed.length) {
    result.reason = 'Waiting for the first completed 5-minute CoinGlass bucket.';
    result.rejectedReason = 'No completed flow bucket is available.';
    return result;
  }
  const latest = completed.at(-1);
  result.latestImbalance = imbalance(latest);

  if (previousBias === 'DOWN') {
    const latestImbalance = result.latestImbalance;
    const activity = (Number(latest?.signal?.buysUsd) || 0) + (Number(latest?.signal?.sellsUsd) || 0);
    if (activity > 0 && latestImbalance != null && Math.abs(latestImbalance) <= rebalanceBand) {
      result.bias = null;
      result.reason = `Flow rebalanced inside the ±${(rebalanceBand * 100).toFixed(0)}% neutral band; DOWN bias cleared.`;
      result.rejectedReason = null;
      return result;
    }
    result.bias = 'DOWN';
    result.effectiveBias = 'DOWN';
    result.ready = true;
    result.reason = 'DOWN bias remains active until a completed bucket returns inside the rebalance band.';
    result.usedBuckets = [latest];
    return result;
  }

  const required = Math.max(1, Math.min(6, Math.floor(Number(confirmBuckets) || DEFAULT_CONFIRM_BUCKETS)));
  const flowWindow = completed.slice(-(required + 1));
  if (flowWindow.length < required + 1) {
    result.reason = `Waiting for ${required + 1} completed buckets to confirm the flow slope.`;
    result.rejectedReason = 'Not enough completed flow buckets.';
    return result;
  }
  if (flowWindow.some((bucket, index) => index > 0
    && Number(bucket.start) - Number(flowWindow[index - 1].start) !== BUCKET_MS)) {
    result.reason = 'A completed 5-minute flow bucket is missing; confirmation must be consecutive.';
    result.rejectedReason = 'Flow buckets are not consecutive.';
    return result;
  }
  if (flowWindow.some((bucket) =>
    (Number(bucket?.signal?.buyCount) || 0) + (Number(bucket?.signal?.sellCount) || 0) === 0)) {
    result.reason = 'A confirming bucket has no trades at or above the signal threshold.';
    result.rejectedReason = 'Insufficient qualifying trade sample.';
    return result;
  }
  const decliningBuys = flowWindow.slice(1).every((bucket, i) =>
    Number(bucket.signal.buysUsd) < Number(flowWindow[i].signal.buysUsd));
  const risingSells = flowWindow.slice(1).every((bucket, i) =>
    Number(bucket.signal.sellsUsd) > Number(flowWindow[i].signal.sellsUsd));
  if (!decliningBuys || !risingSells) {
    result.reason = 'No DOWN bias: qualifying buy notional is not falling while sell notional rises.';
    result.rejectedReason = 'Required opposing flow slope is absent.';
    return result;
  }
  if (result.latestImbalance == null || result.latestImbalance >= -rebalanceBand) {
    result.reason = `No DOWN bias: the latest flow is still inside the ±${(rebalanceBand * 100).toFixed(0)}% neutral band.`;
    result.rejectedReason = 'Sell pressure has not moved beyond the rebalance band.';
    return result;
  }
  const recentBuckets = flowWindow.slice(-required);
  const candleByStart = new Map((Array.isArray(spot?.candles) ? spot.candles : [])
    .filter((candle) => Number(candle.closeAt) < now)
    .map((candle) => [Number(candle.start), candle]));
  const recentCandles = recentBuckets.map((bucket) => candleByStart.get(Number(bucket.start)));
  if (recentCandles.some((candle) => !candle)) {
    result.reason = 'Waiting for Binance BTC 5-minute candles aligned to the completed flow buckets.';
    result.rejectedReason = 'Aligned closed-candle context is missing.';
    return result;
  }
  if (!recentCandles.every((candle) => Number(candle.close) > Number(candle.open))) {
    result.reason = 'No DOWN bias: the confirming BTC 5-minute candles are not all green.';
    result.rejectedReason = 'Recent green-candle context is absent.';
    return result;
  }
  result.bias = 'DOWN';
  result.effectiveBias = 'DOWN';
  result.ready = true;
  result.usedBuckets = flowWindow;
  result.reason = `DOWN bias: ${required} green BTC candles plus falling qualifying buys and rising qualifying sells.`;
  result.rejectedReason = null;
  return result;
}

module.exports = {
  STRATEGY,
  BUCKET_MS,
  DEFAULT_CONFIRM_BUCKETS,
  DEFAULT_REBALANCE_BAND,
  imbalance,
  evaluate,
};
