'use strict';

const CONFIRM_BUCKETS = 3;
const MIN_IMBALANCE = 0.25;
const MIN_FRESH_VENUES = 2;

const STRATEGY = Object.freeze({
  id: 'pumpfun-btc5m-free-exchange-flow-demo-v1',
  name: 'BTC 5m · free-exchange flow demo',
  version: 1,
  mode: 'PAPER TRADING ONLY',
  source: 'Locally aggregated public Binance USD-M, Bybit Linear, and OKX BTC-USDT Swap trades',
  displayMinUsd: 50_000,
  confirmation: 'At least two fresh venues; three consecutive completed 10-second buckets with at least 25% same-direction buy/sell notional imbalance.',
  direction: 'UP when aggressive buys dominate; DOWN when aggressive sells dominate.',
  spotConfirmation: false,
  entry: 'At the first eligible fresh Polymarket book after flow confirmation, sweep up to 100 visible shares on the selected side with market fees; no extra spot-confirmation delay.',
  cadence: 'At most one paper entry per 5-minute window.',
  exit: 'Hold the filled paper position to official 5-minute market resolution.',
  execution: 'Paper-visible-book simulation only; no live or manual order submission path.',
  warning: 'A short-term flow signal is experimental and does not guarantee the 5-minute outcome.',
});

function publicBucket(bucket) {
  return {
    start: Number(bucket.start),
    end: Number(bucket.end),
    buysUsd: Number(bucket.buysUsd) || 0,
    sellsUsd: Number(bucket.sellsUsd) || 0,
    buyCount: Number(bucket.buyCount) || 0,
    sellCount: Number(bucket.sellCount) || 0,
    totalUsd: Number(bucket.totalUsd) || 0,
    imbalance: Number.isFinite(Number(bucket.imbalance)) ? Number(bucket.imbalance) : null,
    venueCount: Number(bucket.venueCount) || 0,
    venues: Array.isArray(bucket.venues) ? bucket.venues.slice() : [],
  };
}

function evaluateBuckets({ feed, now, requiredBuckets }) {
  const result = {
    at: now,
    ready: false,
    side: null,
    reason: 'Waiting for aggregated public trade flow.',
    rejectedReason: null,
    requiredBuckets,
    requiredImbalance: MIN_IMBALANCE,
    minimumFreshVenues: MIN_FRESH_VENUES,
    freshVenueCount: Number(feed?.connectedVenueCount) || 0,
    usedBuckets: [],
  };
  if (!feed || feed.mode !== 'LOCAL_CROSS_EXCHANGE_COMPARISON') {
    result.reason = 'Public exchange comparison feed is unavailable.';
    result.rejectedReason = 'No local exchange aggregation snapshot.';
    return result;
  }
  if (result.freshVenueCount < MIN_FRESH_VENUES) {
    result.reason = `Flow entry paused: only ${result.freshVenueCount}/${MIN_FRESH_VENUES} required venues are fresh.`;
    result.rejectedReason = 'Insufficient fresh exchange coverage.';
    return result;
  }
  const buckets = (Array.isArray(feed.signalBuckets) ? feed.signalBuckets : [])
    .map(publicBucket)
    .filter((bucket) => Number.isFinite(bucket.start) && Number.isFinite(bucket.end) && bucket.end <= now)
    .sort((a, b) => a.start - b.start)
    .slice(-requiredBuckets);
  if (buckets.length < requiredBuckets) {
    result.reason = `Waiting for ${requiredBuckets} completed 10-second flow buckets.`;
    result.rejectedReason = 'Insufficient completed flow history.';
    result.usedBuckets = buckets;
    return result;
  }
  if (buckets.some((bucket, index) =>
    index > 0 && bucket.start - buckets[index - 1].start !== 10_000)) {
    result.reason = 'A 10-second flow bucket is missing; consecutive confirmation is required.';
    result.rejectedReason = 'Flow buckets are not consecutive.';
    result.usedBuckets = buckets;
    return result;
  }
  if (buckets.some((bucket) => bucket.totalUsd <= 0 || bucket.imbalance == null)) {
    result.reason = 'At least one confirming 10-second bucket has no qualifying $50k+ trades.';
    result.rejectedReason = 'A confirming flow bucket is empty.';
    result.usedBuckets = buckets;
    return result;
  }
  const direction = buckets[0].imbalance >= MIN_IMBALANCE
    ? 'UP'
    : buckets[0].imbalance <= -MIN_IMBALANCE
      ? 'DOWN'
      : null;
  if (!direction || buckets.some((bucket) =>
    direction === 'UP'
      ? bucket.imbalance < MIN_IMBALANCE
      : bucket.imbalance > -MIN_IMBALANCE)) {
    result.reason = `No entry: ${requiredBuckets} consecutive buckets do not show ≥25% same-direction flow imbalance.`;
    result.rejectedReason = 'Flow imbalance threshold or direction confirmation failed.';
    result.usedBuckets = buckets;
    return result;
  }
  result.ready = true;
  result.side = direction;
  result.reason = `${direction} paper entry: ≥25% ${direction === 'UP' ? 'buy' : 'sell'} imbalance in ${requiredBuckets} consecutive completed 10-second buckets across fresh public feeds; BTC spot direction is not used.`;
  result.usedBuckets = buckets;
  return result;
}

function evaluate({ feed, now = Date.now() } = {}) {
  return evaluateBuckets({ feed, now, requiredBuckets: CONFIRM_BUCKETS });
}

function evaluateTwoBucket({ feed, now = Date.now() } = {}) {
  return evaluateBuckets({ feed, now, requiredBuckets: 2 });
}

module.exports = {
  STRATEGY,
  CONFIRM_BUCKETS,
  MIN_IMBALANCE,
  MIN_FRESH_VENUES,
  evaluate,
  evaluateTwoBucket,
};
