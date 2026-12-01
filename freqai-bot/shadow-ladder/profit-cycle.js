'use strict';

const CONFIG = Object.freeze({
  version: 2, baseShares: 50, recoveryShares: 150,
  lossTrigger: 100, profitTarget: 200,
  basis: 'REALIZED_NET_PNL_AFTER_FEES',
  triggerBasis: 'PEAK_DRAWDOWN_AND_PRIOR_PEAK_PLUS_200',
});

function initialize(balance, now) {
  return {
    version: 2, targetShares: CONFIG.baseShares, cycleNumber: 1,
    anchorBalance: balance, cycleStartedAt: now, initializedAt: now,
    peakBalance: balance, peakAt: now, bottomBalance: null, bottomAt: null,
    phaseStartedAt: now, lastBalance: balance,
    lastReason: 'START_BASE_50', completedCycles: [],
    switches: [{ at: now, balance, fromShares: null, toShares: 50, reason: 'START_BASE_50' }],
  };
}

function advance(state, balance, now) {
  if (!Number.isFinite(balance) || balance < 0 || !Number.isFinite(now)) {
    throw new Error('Invalid profit-cycle balance or timestamp.');
  }
  state.lastBalance = balance;
  const pnl = balance - state.anchorBalance;
  if (state.targetShares === CONFIG.baseShares) {
    if (balance > state.peakBalance) {
      state.peakBalance = balance; state.peakAt = now;
    }
    if (state.peakBalance - balance < CONFIG.lossTrigger - 1e-6) return state;
    state.bottomBalance = balance; state.bottomAt = now; state.phaseStartedAt = now;
    state.switches.push({ at: now, balance, fromShares: 50, toShares: 150,
      reason: 'PEAK_DRAWDOWN_TRIGGER', cycleNumber: state.cycleNumber,
      peakBalance: state.peakBalance, drawdown: state.peakBalance - balance });
    state.targetShares = CONFIG.recoveryShares;
    state.lastReason = 'PEAK_DRAWDOWN_TRIGGER';
  } else {
    if (balance < state.bottomBalance) {
      state.bottomBalance = balance; state.bottomAt = now;
    }
    const recovery = balance - state.bottomBalance;
    const targetBalance = state.peakBalance + CONFIG.profitTarget;
    if (balance < targetBalance - 1e-6) return state;
    state.completedCycles.push({
      number: state.cycleNumber, startedAt: state.cycleStartedAt, endedAt: now,
      startBalance: state.anchorBalance, endBalance: balance, netPnl: pnl,
      peakBalance: state.peakBalance, bottomBalance: state.bottomBalance,
      recoveryProfit: recovery, targetBalance,
      profitAbovePriorPeak: balance - state.peakBalance,
    });
    state.switches.push({ at: now, balance, fromShares: state.targetShares, toShares: 50,
      reason: 'PRIOR_PEAK_PLUS_200_TARGET', cycleNumber: state.cycleNumber,
      peakBalance: state.peakBalance, bottomBalance: state.bottomBalance,
      targetBalance, recoveryProfit: recovery, profitAbovePriorPeak: balance - state.peakBalance });
    state.targetShares = CONFIG.baseShares;
    state.anchorBalance = balance;
    state.peakBalance = balance; state.peakAt = now;
    state.bottomBalance = null; state.bottomAt = null; state.phaseStartedAt = now;
    state.cycleNumber += 1; state.cycleStartedAt = now;
    state.lastReason = 'PRIOR_PEAK_PLUS_200_TARGET';
  }
  return state;
}

function validateCommon(state, version) {
  if (state?.version !== version || ![50, 150].includes(state.targetShares)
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

function validate(state) {
  validateCommon(state, 2);
  if (!Number.isFinite(state.peakBalance) || state.peakBalance < state.anchorBalance
    || !Number.isFinite(state.peakAt) || !Number.isFinite(state.phaseStartedAt)
    || !Number.isFinite(state.lastBalance) || state.lastBalance < 0
    || (state.targetShares === 50 && (state.bottomBalance !== null || state.bottomAt !== null
      || state.peakBalance < state.lastBalance))
    || (state.targetShares === 150 && (!Number.isFinite(state.bottomBalance)
      || state.bottomBalance < 0 || !Number.isFinite(state.bottomAt)
      || state.bottomBalance > state.lastBalance
      || state.peakBalance - state.bottomBalance < CONFIG.lossTrigger - 1e-6))) {
    throw new Error('Invalid profit-cycle peak/bottom state; refusing a silent sizing reset.');
  }
}

function restore(state, positions, initialCapital, now) {
  if (state?.version === 2) { validate(state); return structuredClone(state); }
  validateCommon(state, 1);
  // Reconstruct extrema from actual closed results, never from open marks or a
  // truncated equity chart. All other ledger contents and reset metadata stay intact.
  const closed = positions.filter(p => !['OPEN', 'PENDING_RESOLUTION'].includes(p.status));
  if (closed.some(p => !Number.isFinite(p.realizedPnl) || !Number.isFinite(p.closedAt))) {
    throw new Error('Invalid profit-cycle migration: closed trade results are incomplete.');
  }
  closed.sort((a, b) => a.closedAt - b.closedAt
    || (a.settlementSequence || 0) - (b.settlementSequence || 0));
  const migrated = initialize(initialCapital, state.initializedAt);
  let balance = initialCapital;
  for (const p of closed) {
    balance += p.realizedPnl;
    advance(migrated, balance, p.closedAt);
  }
  migrated.migration = { fromVersion: 1, toVersion: 2, at: now,
    closedTradesReplayed: closed.length, previousSizing: structuredClone(state) };
  validate(migrated);
  return migrated;
}

module.exports = { CONFIG, initialize, advance, validate, restore };
