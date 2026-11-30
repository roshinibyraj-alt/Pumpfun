'use strict';

// These are empirical support/resistance lines, NOT confidence intervals or
// predictions of a recovery. Only officially settled P&L can change sizing.
const CONFIG = Object.freeze({
  version: 1, baseShares: 50, boostedShares: 150,
  lookbackResults: 30, minimumResults: 10,
  basis: 'SETTLED_BALANCE_AFTER_FEES',
  method: 'Trailing 30 settled results: time-based linear regression with parallel minimum/maximum residual boundaries. Test each new result against the previous fit, then refit. No intrawindow mark-based switches.',
});
const finite = Number.isFinite;

function settledPoints(positions, initialCapital, now) {
  let balance = initialCapital;
  return positions.filter(p => !['OPEN', 'PENDING_RESOLUTION'].includes(p.status)
    && finite(p.realizedPnl) && finite(p.closedAt) && p.closedAt <= now)
    .slice().sort((a, b) => a.closedAt - b.closedAt
      || (a.settlementSequence ?? a.windowStart) - (b.settlementSequence ?? b.windowStart)
      || String(a.id).localeCompare(String(b.id)))
    .map(p => ({ at: p.closedAt, balance: (balance += p.realizedPnl) }));
}

function fitChannel(points) {
  const rows = points.slice(-CONFIG.lookbackResults);
  if (rows.length < CONFIG.minimumResults) return null;
  const originAt = rows[0].at;
  const xs = rows.map(p => (p.at - originAt) / 300000);
  const meanX = xs.reduce((sum, x) => sum + x, 0) / rows.length;
  const meanY = rows.reduce((sum, p) => sum + p.balance, 0) / rows.length;
  const denominator = xs.reduce((sum, x) => sum + (x - meanX) ** 2, 0);
  if (!(denominator > 0)) return null;
  const slope = rows.reduce((sum, p, i) => sum + (xs[i] - meanX)
    * (p.balance - meanY), 0) / denominator;
  const intercept = meanY - slope * meanX;
  const residuals = rows.map((p, i) => p.balance - intercept - slope * xs[i]);
  const lowerOffset = Math.min(...residuals), upperOffset = Math.max(...residuals);
  // A flat/straight curve has no meaningful upper/lower range; keep the mode.
  if (upperOffset - lowerOffset < .01) return null;
  return { originAt, lastAt: rows.at(-1).at, intercept, slope,
    lowerOffset, upperOffset, sampleCount: rows.length };
}

function boundsAt(channel, at) {
  if (!channel || !finite(at)) return null;
  const center = channel.intercept + channel.slope * (at - channel.originAt) / 300000;
  return { lower: center + channel.lowerOffset, upper: center + channel.upperOffset };
}

function initialize(points, now, balance) {
  return {
    version: CONFIG.version, targetShares: CONFIG.boostedShares,
    initializedAt: now, lastProcessedCount: points.length,
    channel: fitChannel(points), lastReason: 'USER_START_150',
    switches: [{ at: now, balance, fromShares: null, toShares: CONFIG.boostedShares,
      reason: 'USER_START_150', lower: null, upper: null }],
  };
}

function advance(state, points) {
  for (let index = state.lastProcessedCount; index < points.length; index++) {
    const point = points[index];
    // The current outcome must never be used to choose its own boundaries.
    const priorFit = fitChannel(points.slice(0, index));
    const bounds = boundsAt(priorFit, point.at);
    let target = state.targetShares, reason = null;
    if (bounds && target === CONFIG.boostedShares && point.balance >= bounds.upper - 1e-6) {
      target = CONFIG.baseShares; reason = 'UPPER_CHANNEL_TOUCH';
    } else if (bounds && target === CONFIG.baseShares && point.balance <= bounds.lower + 1e-6) {
      target = CONFIG.boostedShares; reason = 'LOWER_CHANNEL_TOUCH';
    }
    if (target !== state.targetShares) {
      state.switches.push({ at: point.at, balance: point.balance,
        fromShares: state.targetShares, toShares: target, reason, ...bounds });
      state.targetShares = target; state.lastReason = reason;
    }
    state.lastProcessedCount = index + 1;
  }
  state.channel = fitChannel(points);
  return state;
}

function validate(state, pointCount) {
  if (state?.version !== CONFIG.version
    || ![CONFIG.baseShares, CONFIG.boostedShares].includes(state.targetShares)
    || !finite(state.initializedAt)
    || !Number.isInteger(state.lastProcessedCount)
    || state.lastProcessedCount < 0 || state.lastProcessedCount > pointCount
    || !Array.isArray(state.switches)
    || state.switches.some(s => !finite(s.at) || !finite(s.balance)
      || ![CONFIG.baseShares, CONFIG.boostedShares].includes(s.toShares))) {
    throw new Error('Invalid equity-channel sizing state; refusing a silent sizing reset.');
  }
}

module.exports = { CONFIG, settledPoints, fitChannel, boundsAt, initialize, advance, validate };
