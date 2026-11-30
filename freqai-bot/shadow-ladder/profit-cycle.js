'use strict';

const CONFIG = Object.freeze({
  version: 1, baseShares: 50, recoveryShares: 150,
  lossTrigger: 100, profitTarget: 200,
  basis: 'REALIZED_NET_PNL_AFTER_FEES',
});

function initialize(balance, now) {
  return {
    version: 1, targetShares: CONFIG.baseShares, cycleNumber: 1,
    anchorBalance: balance, cycleStartedAt: now, initializedAt: now,
    lastReason: 'START_BASE_50', completedCycles: [],
    switches: [{ at: now, balance, fromShares: null, toShares: 50, reason: 'START_BASE_50' }],
  };
}

function advance(state, balance, now) {
  const pnl = balance - state.anchorBalance;
  if (pnl >= CONFIG.profitTarget - 1e-6) {
    state.completedCycles.push({
      number: state.cycleNumber, startedAt: state.cycleStartedAt, endedAt: now,
      startBalance: state.anchorBalance, endBalance: balance, netPnl: pnl,
    });
    state.switches.push({ at: now, balance, fromShares: state.targetShares, toShares: 50,
      reason: 'CYCLE_PROFIT_TARGET', cycleNumber: state.cycleNumber, cyclePnl: pnl });
    state.targetShares = CONFIG.baseShares;
    state.anchorBalance = balance; // Keep overshoot; restart from the actual balance.
    state.cycleNumber += 1; state.cycleStartedAt = now;
    state.lastReason = 'CYCLE_PROFIT_TARGET';
  } else if (state.targetShares === CONFIG.baseShares && pnl <= -CONFIG.lossTrigger + 1e-6) {
    state.switches.push({ at: now, balance, fromShares: 50, toShares: 150,
      reason: 'CYCLE_LOSS_TRIGGER', cycleNumber: state.cycleNumber, cyclePnl: pnl });
    state.targetShares = CONFIG.recoveryShares;
    state.lastReason = 'CYCLE_LOSS_TRIGGER';
  }
  return state;
}

function validate(state) {
  if (state?.version !== 1 || ![50, 150].includes(state.targetShares)
    || !Number.isFinite(state.anchorBalance) || state.anchorBalance < 0
    || !Number.isFinite(state.cycleStartedAt) || !Number.isFinite(state.initializedAt)
    || !Number.isInteger(state.cycleNumber) || state.cycleNumber < 1
    || !Array.isArray(state.completedCycles) || state.completedCycles.length !== state.cycleNumber - 1
    || !Array.isArray(state.switches)
    || state.switches.some(s => !Number.isFinite(s.at) || !Number.isFinite(s.balance)
      || ![50, 150].includes(s.toShares))) {
    throw new Error('Invalid profit-cycle sizing state; refusing a silent sizing reset.');
  }
}

module.exports = { CONFIG, initialize, advance, validate };
