'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateDirectionalIndicator,
} = require('../clob-btc-directional-indicator');

const START = 1_800_000_000_000;
const NOW = START + 120_000;
const MARKET = { start: START, end: START + 300_000 };

function inputs({ spot = 100_100, openingReference = null } = {}) {
  const minuteCandles = Array.from({ length: 30 }, (_, index) => {
    const start = NOW - (30 - index) * 60_000;
    const close = 99_700 + index * 10;
    return {
      start,
      open: close - 3,
      high: close + 8,
      low: close - 8,
      close,
      volume: 100 + index,
      closeAt: start + 59_999,
    };
  });
  const feed = {
    status: 'CONNECTED',
    tickAt: NOW - 200,
    price: spot,
    currentCandle: {
      start: START,
      open: 100_000,
      openSource: 'BINANCE_KLINE',
    },
    currentMinuteCandle: { updatedAt: NOW - 500 },
    priceHistory: [20, 10, 5].map(seconds => ({
      at: NOW - seconds * 1000,
      price: spot - seconds,
    })),
    tradeFlow: () => ({ imbalance: 0.5 }),
  };
  return {
    market: MARKET,
    feed,
    minuteCandles,
    now: NOW,
    openingReference,
  };
}

test('indicator fails closed until Polymarket gives the exact-window reference', () => {
  const result = evaluateDirectionalIndicator(inputs());
  assert.equal(result.status, 'WAITING_FOR_REFERENCE');
  assert.equal(result.side, undefined);
});

test('indicator uses the exact Polymarket reference and blocks directions at or below 50%', () => {
  const reference = {
    start: START,
    price: 101_000,
    at: NOW,
    source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
  };
  const result = evaluateDirectionalIndicator(inputs({ openingReference: reference }));

  assert.equal(result.windowOpen, 101_000);
  assert.equal(result.referenceAdjustedSpot, 101_100);
  assert.equal(result.openingReferenceSource, 'POLYMARKET_CHAINLINK_OPEN_REFERENCE');
  assert.equal(result.status, 'SIGNAL');
  assert.ok(result.sideProbability > 0.5);

  const mismatch = evaluateDirectionalIndicator(inputs({
    openingReference: { ...reference, start: START - 300_000 },
  }));
  assert.equal(mismatch.status, 'WAITING_FOR_REFERENCE');
});
