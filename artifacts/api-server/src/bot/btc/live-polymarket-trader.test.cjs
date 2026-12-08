'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const LivePolymarketTrader = require('./live-polymarket-trader.cjs');

test('account snapshot exposes collateral, marked positions, and recent real trade activity', async () => {
  const trader = new LivePolymarketTrader('test-private-key', {
    sdk: { AssetType: { COLLATERAL: 'COLLATERAL' } },
    actions: {
      async fetchBalanceAllowance() {
        return { balance: '123450000' };
      },
    },
    clock: () => 1_800_000_000_000,
  });
  trader.client = {};
  trader.depositWallet = '0xpublic-wallet';
  trader.getAllPositions = async () => [{
    title: 'BTC Up or Down',
    slug: 'btc-updown-5m-123',
    outcome: 'Up',
    current_size: '10',
    avg_price: '0.42',
    current_price: '0.51',
    current_value: '5.10',
    unrealized_pnl: '0.90',
    token_id: 'public-token-id',
  }];
  trader.listOpenOrders = async () => [{ id: 'public-order-id' }];
  trader.getRecentActivity = async () => [{
    timestamp: 1_799_999_900,
    type: 'TRADE',
    side: 'BUY',
    outcome: 'Up',
    price: '0.42',
    size: '10',
    usdcSize: '4.20',
    title: 'BTC Up or Down',
    slug: 'btc-updown-5m-123',
    transactionHash: '0xpublic-transaction-hash',
    proxyWallet: 'must-not-be-returned',
  }];

  const snapshot = await trader.getEquitySnapshot();
  assert.equal(snapshot.collateral, 123.45);
  assert.equal(snapshot.positionValue, 5.1);
  assert.equal(snapshot.equity, 128.55);
  assert.equal(snapshot.positions[0].shares, 10);
  assert.equal(snapshot.transactions[0].amount, 4.2);
  assert.equal(snapshot.transactions[0].transactionHash, '0xpublic-transaction-hash');
  assert.equal(Object.hasOwn(snapshot.transactions[0], 'proxyWallet'), false);
});

test('sellable token balance is refreshed by conditional asset ID and capped by allowance', async () => {
  let request;
  const trader = new LivePolymarketTrader('test-private-key', {
    sdk: { AssetType: { CONDITIONAL: 'CONDITIONAL' } },
    actions: {
      async updateBalanceAllowance(_client, params) {
        request = params;
        return {
          balance: 12_500_000n,
          allowances: {
            '0xspender-a': 8_750_000n,
            '0xspender-b': 15_000_000n,
          },
        };
      },
    },
    clock: () => 1_800_000_000_000,
  });
  trader.client = {};

  const result = await trader.getSellableShares('current-up-token');

  assert.deepEqual(request, {
    assetType: 'CONDITIONAL',
    assetId: 'current-up-token',
  });
  assert.equal(result.tokenId, 'current-up-token');
  assert.equal(result.balance, 12.5);
  assert.equal(result.allowance, 15);
  assert.equal(result.shares, 12.5);
});

test('fresh CLOB order snapshots remain available while dashboard positions are rate-limited', async () => {
  const trader = new LivePolymarketTrader('test-private-key', {
    sdk: { AssetType: { COLLATERAL: 'COLLATERAL' } },
    actions: {
      async fetchBalanceAllowance() {
        return { balance: '123450000' };
      },
    },
    clock: () => 1_800_000_000_000,
  });
  trader.client = {};
  trader.depositWallet = '0xpublic-wallet';
  let positionReads = 0;
  trader.listOpenOrders = async () => [];
  trader.getAllPositions = async () => {
    positionReads += 1;
    const error = new Error('Positions API rate-limited; retry in 30s.');
    error.rateLimited = true;
    error.httpStatus = 429;
    error.retryAfterMs = 30_000;
    throw error;
  };
  trader.getRecentActivity = async () => [];

  const trading = await trader.getTradingSnapshot();
  assert.equal(positionReads, 0);
  assert.equal(trading.accountReady, true);
  assert.equal(trading.orderSnapshotStatus, 'READY');
  assert.deepEqual(trading.orders, []);

  const display = await trader.refreshDisplaySnapshot();
  assert.equal(display.positionsStatus, 'RATE_LIMITED');
  assert.equal(display.positionsHttpStatus, 429);
  assert.equal(display.positionsRetryAfterMs, 30_000);
  assert.equal(trading.orderSnapshotStatus, 'READY');
});

test('a local positions cooldown is not reported as an upstream rate limit', async () => {
  let fetches = 0;
  const trader = new LivePolymarketTrader('test-private-key', {
    fetcher: async () => {
      fetches += 1;
      throw new Error('Fetch should not run during local cooldown.');
    },
    clock: () => 20_000,
  });
  trader.positionsNextAllowedAt = 50_000;

  await assert.rejects(
    trader.getAllPositions('0xpublic-wallet'),
    error => {
      assert.equal(error.cooldown, true);
      assert.equal(error.rateLimited, undefined);
      assert.equal(error.retryAfterMs, 30_000);
      return true;
    },
  );
  assert.equal(fetches, 0);
});

test('upstream positions 429 exposes its HTTP status and retry delay', async () => {
  const trader = new LivePolymarketTrader('test-private-key', {
    fetcher: async () => ({
      ok: false,
      status: 429,
      headers: { get: name => name.toLowerCase() === 'retry-after' ? '2' : null },
    }),
    clock: () => 20_000,
  });

  await assert.rejects(
    trader.getAllPositions('0xpublic-wallet'),
    error => {
      assert.equal(error.rateLimited, true);
      assert.equal(error.cooldown, undefined);
      assert.equal(error.httpStatus, 429);
      assert.equal(error.retryAfterMs, 15_000);
      return true;
    },
  );
});

test('taker buys use USD market amounts and sells use shares with FAK limits', async () => {
  const requests = [];
  const trader = new LivePolymarketTrader('test-private-key', {
    sdk: {
      OrderSide: { BUY: 'BUY_SIDE', SELL: 'SELL_SIDE' },
      OrderType: { FAK: 'FAK_TYPE' },
    },
  });
  trader.client = {
    async placeMarketOrder(request) {
      requests.push(request);
      return { ok: true, orderId: `taker-order-${requests.length}`, status: 'MATCHED' };
    },
  };

  const buy = await trader.placeTakerOrder('token-1', 'BUY', 0.99, 3);
  const sell = await trader.placeTakerOrder('token-2', 'SELL', 0.01, 6.25);

  assert.deepEqual(requests, [
    {
      assetId: 'token-1',
      side: 'BUY_SIDE',
      amount: '3',
      maxPrice: '0.99',
      orderType: 'FAK_TYPE',
    },
    {
      assetId: 'token-2',
      side: 'SELL_SIDE',
      shares: '6.25',
      minPrice: '0.01',
      orderType: 'FAK_TYPE',
    },
  ]);
  assert.equal(buy.id, 'taker-order-1');
  assert.equal(sell.id, 'taker-order-2');
  assert.equal(buy.status, 'MATCHED');
});

test('FOK market buy sends a USD amount with maxPrice and orderType FOK, never FAK', async () => {
  let request;
  const OrderType = { FOK: 'FOK', FAK: 'FAK' };
  const trader = new LivePolymarketTrader('test-private-key', {
    sdk: { OrderType, OrderSide: { BUY: 'BUY', SELL: 'SELL' } },
  });
  trader.client = {
    async placeMarketOrder(params) {
      request = params;
      return {
        ok: true, orderId: 'order-1', status: 'matched',
        makingAmount: '5', takingAmount: '9.8', tradeIds: ['t1'], transactionsHashes: [],
      };
    },
  };
  const result = await trader.placeFokMarketBuy('token-1', 5, 0.99);
  assert.deepEqual(request, {
    assetId: 'token-1', side: 'BUY', amount: '5', maxPrice: '0.99', orderType: 'FOK',
  });
  assert.equal(result.id, 'order-1');
  assert.equal(result.makingAmount, '5');
  assert.equal(result.takingAmount, '9.8');
});

test('exact-share FOK buy posts a marketable limit order without USD-size conversion', async () => {
  const calls = [];
  const sdk = {
    OrderType: { FOK: 'FOK', GTC: 'GTC' },
    OrderSide: { BUY: 'BUY', SELL: 'SELL' },
  };
  const trader = new LivePolymarketTrader('test-private-key', { sdk });
  trader.client = {
    async createLimitOrder(request) {
      calls.push(['create', request]);
      return { assetId: request.assetId, price: request.price, size: request.size, side: request.side, orderType: 'GTC', signature: 'signed' };
    },
    async postOrder(request) {
      calls.push(['post', request]);
      return {
        ok: true,
        orderId: 'exact-six-share-fok',
        status: 'MATCHED',
        makingAmount: '3',
        takingAmount: '6',
        tradeIds: ['trade-6'],
      };
    },
  };

  const result = await trader.placeFokLimitBuy('token-1', 6, 0.99);
  assert.deepEqual(calls[0], ['create', {
    assetId: 'token-1',
    side: 'BUY',
    price: '0.99',
    size: '6',
    postOnly: false,
  }]);
  assert.equal(calls[1][0], 'post');
  assert.equal(calls[1][1].orderType, 'FOK');
  assert.equal(calls[1][1].size, '6');
  assert.equal(calls[1][1].price, '0.99');
  assert.equal(result.id, 'exact-six-share-fok');
  assert.equal(result.makingAmount, '3');
  assert.equal(result.takingAmount, '6');
});

test('exact-share order refuses to send when FOK signed-order posting is unsupported', async () => {
  let called = false;
  const trader = new LivePolymarketTrader('test-private-key', {
    sdk: { OrderType: { GTC: 'GTC' }, OrderSide: { BUY: 'BUY' } },
  });
  trader.client = {
    async createLimitOrder() { called = true; return {}; },
    async postOrder() { called = true; return { ok: true, orderId: 'unsafe' }; },
  };
  await assert.rejects(
    () => trader.placeFokLimitBuy('token-1', 6, 0.99),
    error => error.submissionUncertain === false && /exact-share FOK/.test(error.message),
  );
  assert.equal(called, false);
});

test('FOK buy refuses to run (no FAK fallback) when the SDK lacks FOK', async () => {
  let called = false;
  const trader = new LivePolymarketTrader('test-private-key', {
    sdk: { OrderType: { FAK: 'FAK' }, OrderSide: { BUY: 'BUY' } },
  });
  trader.client = { async placeMarketOrder() { called = true; return { ok: true, orderId: 'x' }; } };
  await assert.rejects(() => trader.placeFokMarketBuy('token-1', 5, 0.99), error =>
    error.submissionUncertain === false && /FOK/.test(error.message));
  assert.equal(called, false);
});

test('a killed FOK is a definitive no-fill, other rejections are not, and odd errors stay uncertain', async () => {
  const sdk = { OrderType: { FOK: 'FOK' }, OrderSide: { BUY: 'BUY' } };
  const make = behavior => {
    const trader = new LivePolymarketTrader('test-private-key', { sdk });
    trader.client = { placeMarketOrder: behavior };
    return trader;
  };
  await assert.rejects(
    () => make(async () => ({ ok: false, code: 'fok_not_filled', message: 'killed' }))
      .placeFokMarketBuy('t', 5, 0.99),
    error => error.noFill === true && error.submissionUncertain === false && error.code === 'fok_not_filled');
  await assert.rejects(
    () => make(async () => ({ ok: false, code: 'insufficient_balance_or_allowance', message: 'no funds' }))
      .placeFokMarketBuy('t', 5, 0.99),
    error => !error.noFill && error.submissionUncertain === false);
  await assert.rejects(
    () => make(async () => { throw new Error('network reset'); }).placeFokMarketBuy('t', 5, 0.99),
    error => error.submissionUncertain === true);
  await assert.rejects(
    () => make(async () => ({ ok: true, status: 'matched' })).placeFokMarketBuy('t', 5, 0.99),
    error => error.submissionUncertain === true);
});

test('order fills are the taker trade rows for that order', async () => {
  const trader = new LivePolymarketTrader('test-private-key', { sdk: {} });
  trader.client = {
    listAccountTrades() {
      return (async function* pages() {
        yield { items: [
          { takerOrderId: 'o1', price: '0.5', size: '4', feeRateBps: '720', matchedAt: 'ts', transactionHash: '0x1', status: 'MATCHED' },
          { takerOrderId: 'other', price: '0.6', size: '1' },
        ] };
      }());
    },
  };
  const fills = await trader.fetchOrderFills('o1', 'token-1', 'cond');
  assert.deepEqual(fills, [{
    price: 0.5, shares: 4, feeRateBps: 720, matchedAt: 'ts', transactionHash: '0x1', status: 'MATCHED',
  }]);
});
