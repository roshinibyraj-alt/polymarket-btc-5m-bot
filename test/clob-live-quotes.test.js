'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');
const { STRATEGY } = require('../index');

const START = Math.floor(1_750_000_000_000 / 300_000) * 300_000;

function makeMarket() {
  return {
    id: 'btc-live-quotes-test',
    slug: 'btc-updown-5m-live-quotes-test',
    title: 'BTC Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    feeSchedule: null,
    raw: {},
  };
}

test('UP/DOWN live quote state is driven by CLOB WebSocket books, not REST polling', async () => {
  let now = START + 5_000;
  const market = makeMarket();
  let handlers;
  let subscribedTokens;
  let restBookCalls = 0;
  let streamClosed = false;
  const marketData = {
    getBtcMarket: async () => market,
    getBtcPriceToBeat: async (_market, at) => ({
      price: 100_000,
      at,
      referenceTimestamp: START,
      source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    }),
    getBook: async () => {
      restBookCalls += 1;
      throw new Error('REST book polling must not be used');
    },
    getMarket: async () => null,
    resolvedWinner: () => null,
    connectMarketStream: (tokens, options) => {
      subscribedTokens = tokens;
      handlers = options;
      return { close: () => { streamClosed = true; } };
    },
  };
  const indicator = {
    start: async () => {},
    stop: () => {},
    snapshot: () => ({ status: 'CONNECTED', tickAgeMs: 0 }),
    evaluate: (_market, at) => ({
      status: 'SIGNAL',
      at,
      side: 'UP',
      candidateSide: 'UP',
      confidence: 90,
      sideProbability: 0.95,
      upProbability: 0.95,
      downProbability: 0.05,
      upScore: 90,
      downScore: 10,
      reason: 'test signal',
    }),
    feed: { onTick: () => () => {} },
  };
  const bot = new ClobDipStrategyBot({
    marketData,
    indicator,
    now: () => now,
    ledgerStore: { save: async () => {} },
  });
  bot.strategyActivatedAt = START;
  bot.running = true;

  try {
    await bot.refresh('5m', now);
    assert.deepEqual(subscribedTokens, ['token-up', 'token-down']);
    handlers.onStatus({ status: 'CONNECTED', reconnectCount: 0 });

    handlers.onMessage({
      event_type: 'book',
      asset_id: 'token-up',
      timestamp: String(now),
      bids: [{ price: '0.37', size: '1000' }],
      asks: [{ price: '0.40', size: '1000' }, { price: '0.41', size: '200' }],
    });

    assert.equal(restBookCalls, 0);
    assert.equal(bot.records['5m'].quotes.UP.bestAsk, 0.4);
    assert.equal(bot.records['5m'].quotes.UP.exchangeAt, now);
    assert.equal(bot.accounts['5m'].positions.length, 1);
    assert.equal(bot.accounts['5m'].positions[0].riskBudget, 50);
    assert.equal(bot.accounts['5m'].positions[0].side, 'UP');
    assert.equal(STRATEGY.fixedStakeUsd, 50);
    assert.equal(STRATEGY.maxEntriesPerSide, 5);

    handlers.onMessage({
      event_type: 'book',
      asset_id: 'token-down',
      timestamp: String(now),
      bids: [{ price: '0.39', size: '500' }],
      asks: [{ price: '0.60', size: '500' }],
    });

    now += 500;
    handlers.onMessage({
      event_type: 'price_change',
      timestamp: String(now),
      price_changes: [
        { asset_id: 'token-up', side: 'SELL', price: '0.40', size: '0' },
        { asset_id: 'token-up', side: 'SELL', price: '0.38', size: '750' },
        { asset_id: 'token-down', side: 'SELL', price: '0.60', size: '0' },
        { asset_id: 'token-down', side: 'SELL', price: '0.61', size: '300' },
      ],
    });

    const live = bot.liveQuotesSnapshot();
    assert.equal(live.websocket.status, 'CONNECTED');
    assert.equal(live.quotes.UP.bestAsk, 0.38);
    assert.equal(live.quotes.DOWN.bestAsk, 0.61);
    assert.equal(bot.accounts['5m'].positions.length, 1);
    assert.equal(restBookCalls, 0);
  } finally {
    bot.stop();
  }

  assert.equal(streamClosed, true);
});

test('live quote endpoint omits books older than the existing freshness limit', () => {
  let now = START + 10_000;
  const bot = new ClobDipStrategyBot({ now: () => now });
  const market = makeMarket();
  bot.records['5m'].market = market;
  bot.records['5m'].quotes.UP = {
    tokenId: market.tokens.UP,
    bestBid: 0.39,
    bestAsk: 0.4,
    updatedAt: now - 3_001,
    exchangeAt: now - 3_001,
  };

  assert.equal(bot.liveQuotesSnapshot().quotes.UP, null);
  now += 1;
  assert.equal(bot.liveQuotesSnapshot().quotes.UP, null);
});
