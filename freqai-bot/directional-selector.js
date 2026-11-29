'use strict';

const FEATURE_NAMES = Object.freeze([
  'remainingFraction', 'gapBps', 'gapInVols', 'return1mBps',
  'return3mBps', 'return5mBps', 'return10mBps', 'volatility5mBps',
]);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const sigmoid = x => x >= 0 ? 1 / (1 + Math.exp(-Math.min(x, 40)))
  : Math.exp(Math.max(x, -40)) / (1 + Math.exp(Math.max(x, -40)));
const logit = p => Math.log(clamp(p, 1e-6, 1 - 1e-6) / (1 - clamp(p, 1e-6, 1 - 1e-6)));

function pointAt(points, at, maxAgeMs = 3000) {
  let lo = 0, hi = (points || []).length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].at <= at) { found = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (found < 0 || at - points[found].at > maxAgeMs) return null;
  return points[found];
}

function extractFeatures({ now, end, beatPrice, binance, maxAgeMs = 3000 }) {
  if (!Number.isFinite(now) || !Number.isFinite(end) || end <= now
    || !Number.isFinite(beatPrice) || beatPrice <= 0 || !Array.isArray(binance)) return null;
  const spot = pointAt(binance, now, maxAgeMs);
  if (!spot || !(spot.price > 0)) return null;
  const atMinutes = minutes => pointAt(binance, now - minutes * 60000, maxAgeMs);
  const returns = {};
  for (const minutes of [1, 3, 5, 10]) {
    const old = atMinutes(minutes);
    if (!old || !(old.price > 0)) return null;
    returns[minutes] = Math.log(spot.price / old.price) * 10000;
  }
  const minuteMoves = [];
  for (let i = 0; i < 5; i++) {
    const recent = atMinutes(i), older = atMinutes(i + 1);
    if (!recent || !older || !(recent.price > 0) || !(older.price > 0)) return null;
    minuteMoves.push(Math.log(recent.price / older.price));
  }
  const volatility5mBps = Math.sqrt(minuteMoves.reduce((sum, x) => sum + x * x, 0)
    / minuteMoves.length) * 10000;
  const gapBps = Math.log(spot.price / beatPrice) * 10000;
  const values = {
    remainingFraction: clamp((end - now) / 300000, 0, 1),
    gapBps,
    gapInVols: gapBps / Math.max(volatility5mBps * Math.sqrt(2), 1),
    return1mBps: returns[1],
    return3mBps: returns[3],
    return5mBps: returns[5],
    return10mBps: returns[10],
    volatility5mBps,
  };
  return Object.values(values).every(Number.isFinite) ? values : null;
}

function rawProbability(model, features) {
  if (!model || model.schema !== 'btc5m-direction-v1'
    || !Array.isArray(model.featureNames) || !Array.isArray(model.weights)
    || model.featureNames.length !== FEATURE_NAMES.length
    || model.weights.length !== FEATURE_NAMES.length
    || FEATURE_NAMES.some((name, index) => model.featureNames[index] !== name)) return null;
  let z = Number(model.bias);
  if (!Number.isFinite(z)) return null;
  for (let i = 0; i < model.featureNames.length; i++) {
    const name = model.featureNames[i], value = features?.[name];
    const mean = model.means?.[name], scale = model.scales?.[name], weight = model.weights[i];
    if (!Number.isFinite(value) || !Number.isFinite(mean) || !(scale > 0) || !Number.isFinite(weight)) return null;
    z += ((value - mean) / scale) * weight;
  }
  return Number.isFinite(z) ? sigmoid(z) : null;
}

function predictUp(model, features) {
  const p = rawProbability(model, features);
  if (p == null) return null;
  const c = model.calibrator;
  if (!c || !Number.isFinite(c.slope) || !Number.isFinite(c.bias)) return null;
  return sigmoid(c.slope * logit(p) + c.bias);
}

function chooseSide({ probabilityUp, asks, feeRate, feeExponent = 1, minEdge = .03 }) {
  if (!Number.isFinite(probabilityUp) || probabilityUp < 0 || probabilityUp > 1
    || !Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 1
    || !Number.isFinite(feeExponent) || feeExponent < 0) {
    return { action: 'WAIT', reason: 'Waiting for a calibrated probability, fresh asks, and valid fees.' };
  }
  const candidates = [];
  for (const side of ['UP', 'DOWN']) {
    const q = asks?.[side], ask = Number(q?.bestAsk), size = Number(q?.asks?.[0]?.size || 0);
    if (!Number.isFinite(ask) || ask <= 0 || ask >= 1 || size < 5) continue;
    const probability = side === 'UP' ? probabilityUp : 1 - probabilityUp;
    const fee = feeRate * (ask * (1 - ask)) ** feeExponent;
    const edge = probability - ask - fee;
    if (edge >= minEdge - 1e-6) candidates.push({ side, probability, ask, fee, edge });
  }
  candidates.sort((a, b) => b.edge - a.edge);
  return candidates.length
    ? { action: 'BUY', ...candidates[0], reason: 'Highest fee-adjusted edge clears the minimum.' }
    : { action: 'WAIT', reason: 'Neither side clears the fee-adjusted minimum edge.' };
}

module.exports = { FEATURE_NAMES, extractFeatures, predictUp, chooseSide };
