'use strict';

const ROOT_HISTORY_RESET_REQUEST_ID = 'pumpfun-btc5m-wick-reclaim-loose-reset-v1';

async function restoreOrResetLedger(bot, savedLedger, strategyId) {
  const savedStrategyId = savedLedger?.snapshot?.strategy?.id || savedLedger?.strategyId;
  if (savedLedger && savedStrategyId === strategyId) {
    bot.restoreLedger(savedLedger);
    await bot.flushLedger();
    return 'restored';
  }
  if (savedLedger && typeof bot.canMigrateLedger === 'function'
    && bot.canMigrateLedger(savedLedger, strategyId)) {
    bot.restoreLedger(savedLedger);
    await bot.flushLedger();
    return 'migrated';
  }
  if (savedLedger) {
    if (!bot.ledgerStore?.archive) throw new Error('Cannot replace the strategy without archiving the prior paper ledger.');
    const archivePath = await bot.ledgerStore.archive(savedLedger);
    const priorEntries = savedLedger.snapshot?.shadowEntries || [];
    bot.fractalHistoryReset = {
      requestId: ROOT_HISTORY_RESET_REQUEST_ID,
      at: bot.now?.() ?? Date.now(),
      fromStrategyId: savedStrategyId || null,
      toStrategyId: strategyId,
      archived: true,
      archiveFile: typeof archivePath === 'string' ? require('node:path').basename(archivePath) : null,
      previousClosed: priorEntries.filter(e => ['RESOLVED_WIN', 'RESOLVED_LOSS'].includes(e.status)).length,
      previousOpen: priorEntries.filter(e => ['OPEN', 'PENDING_RESOLUTION'].includes(e.status)).length,
      initialCapital: bot.initialCapital,
    };
    bot.log('Previous paper ledger archived; started a fresh ledger for the new strategy.', {
      type: 'LEDGER_RESET',
      now: bot.fractalHistoryReset.at,
    });
    await bot.flushLedger();
    return 'reset';
  }
  return 'fresh';
}

async function main() {
  if (process.env.LIVE_TRADING === 'true') {
    console.error('Live execution was removed. Unset LIVE_TRADING; this bot runs in demo mode only.');
    process.exitCode = 1;
    return;
  }

  const Bot = require('./wick-reclaim-btc-bot');
  const startServer = require('./server');
  const fs = require('node:fs');
  const path = require('node:path');
  const BinanceTickFeed = require('./binance-tick-feed');
  const PaperLedgerStore = require('./paper-ledger-store');
  const ledgerPath = process.env.PAPER_LEDGER_PATH || null;
  const ledgerStore = ledgerPath ? new PaperLedgerStore(ledgerPath) : null;
  if (ledgerPath && !fs.existsSync(path.dirname(ledgerStore.filePath))) {
    throw new Error(`Paper-history storage is not mounted at ${path.dirname(ledgerStore.filePath)}.`);
  }
  const bot = new Bot({ ledgerStore });
  // Railway limits each variable to 32 KiB. Split a larger, non-secret
  // one-time paper-history import without discarding any available records.
  const bootstrap = process.env.PAPER_LEDGER_BOOTSTRAP
    || [1, 2, 3, 4].map((part) => process.env[`PAPER_LEDGER_BOOTSTRAP_${part}`] || '').join('');
  const savedLedger = ledgerStore?.load() || PaperLedgerStore.decodeBootstrap(bootstrap);
  await restoreOrResetLedger(bot, savedLedger, Bot.STRATEGY.id);
  const binanceFeed = new BinanceTickFeed();
  bot.setMarketDataHelpers({ binanceFeed });
  const ShadowLadderRuntime = require('./shadow-ladder/runtime');
  const rebound = new ShadowLadderRuntime(bot, { binanceFeed });
  await rebound.start();
  void binanceFeed.start().catch((error) => {
    console.error('[binance-feed] Could not start spot feed:', error?.message || error);
  });
  bot.start();
  const server = startServer(bot, process.env.PORT || 3000, rebound);

  console.log('MODE: DEMO -- root BTC bot measures live Binance 5m lower/upper wicks against the prior three completed candles, requires a snapback, and buys at most 100 shares only when the fresh post-latency ask is strictly below $0.40. Active wick gates are 0.20R/0.25R; a separate 0.25R/0.30R baseline runs in shadow. One entry per window; hold to official resolution; no TP, SL, sell or reversal. The old root ledger is archived automatically on strategy change. /shadow remains independently managed. No live orders.');

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    bot.stop();
    binanceFeed.stop();
    const forcedExit = setTimeout(() => process.exit(1), 10_000);
    forcedExit.unref?.();
    await rebound.stop();
    await bot.flushLedger();
    server.close(() => {
      clearTimeout(forcedExit);
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Fatal startup error:', e);
    process.exit(1);
  });
}

module.exports = { restoreOrResetLedger };
