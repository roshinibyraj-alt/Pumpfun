'use strict';

const EPS = 1e-8;

function validFeeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = market?.feeSchedule?.exponent == null
    ? 1 : Number(market.feeSchedule.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate < 1
    && Number.isFinite(exponent) && exponent >= 0
    ? { rate, exponent }
    : null;
}

function planVisibleBuy({ record, side, now, cash, requestedShares = 100, maxAsk = 0.40 } = {}) {
  const market = record?.market;
  const quote = record?.quotes?.[side];
  const feeConfig = validFeeSchedule(market);
  if (!market || !quote || !feeConfig || !Number.isFinite(cash) || cash <= 0
    || !Array.isArray(quote.asks) || !Number.isSafeInteger(requestedShares)
    || requestedShares <= 0 || !(maxAsk > 0 && maxAsk <= 1)) return null;

  let remaining = requestedShares;
  let totalCost = 0;
  let fees = 0;
  const fills = [];
  for (const level of [...quote.asks].sort((a, b) => Number(a.price) - Number(b.price))) {
    const price = Number(level.price);
    const available = Number(level.size);
    if (!(price > 0 && price < maxAsk)
      || !Number.isFinite(available) || available <= 0) continue;
    const feePerShare = feeConfig.rate * (price * (1 - price)) ** feeConfig.exponent;
    const affordable = Math.max(0, cash - totalCost - fees - 0.00001) / (price + feePerShare);
    const shares = Math.floor(Math.min(remaining, available, affordable) * 1e6) / 1e6;
    if (shares <= EPS) continue;
    const fee = Number((shares * feePerShare).toFixed(5));
    fills.push({ price, shares, fee, liquidity: 'TAKER', at: now });
    totalCost += shares * price;
    fees += fee;
    remaining -= shares;
    if (remaining <= EPS) break;
  }
  const shares = requestedShares - remaining;
  if (shares <= EPS || totalCost + fees > cash + EPS) return null;
  return {
    requestedShares,
    shares,
    unfilledShares: Math.max(0, remaining),
    totalCost,
    fees,
    entryPrice: totalCost / shares,
    feeRate: feeConfig.rate,
    feeExponent: feeConfig.exponent,
    fills,
    status: remaining > EPS ? 'PARTIALLY_FILLED' : 'FILLED',
  };
}

module.exports = { validFeeSchedule, planVisibleBuy };
