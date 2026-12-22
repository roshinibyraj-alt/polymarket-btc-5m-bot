'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const CoinbaseFiveMinuteCandleFeed = require('../coinbase-5m-candle-feed');

test('refresh keeps only closed Coinbase 5-minute candles and selects the candle before the market', async () => {
  const previousStart = 1_750_000_000_000;
  const marketStart = previousStart + 300_000;
  const feed = new CoinbaseFiveMinuteCandleFeed({
    now: () => marketStart + 10_000,
    fetchImpl: async () => ({
      ok: true,
      json: async () => [
        [marketStart / 1000, 99, 111, 110, 101, 12],
        [previousStart / 1000, 90, 112, 100, 110, 20],
      ],
    }),
  });

  await feed.refresh();

  assert.equal(feed.snapshot().status, 'READY');
  assert.equal(feed.snapshot().candleCount, 1);
  assert.deepEqual(feed.previousClosedCandleBefore(marketStart), {
    startAt: previousStart,
    endAt: marketStart,
    open: 100,
    high: 112,
    low: 90,
    close: 110,
    volume: 20,
    color: 'GREEN',
    source: 'COINBASE_BTC_USD_5M_CLOSED_CANDLE',
  });
});

test('candle lookup rejects a stale or misaligned close', async () => {
  const start = 1_750_000_000_000;
  const feed = new CoinbaseFiveMinuteCandleFeed({
    now: () => start + 300_000 + 10_000,
    fetchImpl: async () => ({
      ok: true,
      json: async () => [[start / 1000, 90, 112, 100, 90, 20]],
    }),
  });
  await feed.refresh();

  assert.equal(feed.previousClosedCandleBefore(start + 300_000 + 20_000), null);
});

test('failed Coinbase reads are observable and do not invent candle data', async () => {
  const feed = new CoinbaseFiveMinuteCandleFeed({
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  await feed.refresh();

  assert.equal(feed.snapshot().status, 'UNAVAILABLE');
  assert.match(feed.snapshot().error, /503/);
  assert.equal(feed.previousClosedCandleBefore(1_750_000_300_000), null);
});

test('Coinbase candle parser distinguishes a doji', () => {
  const candle = CoinbaseFiveMinuteCandleFeed.parseCandle([
    1_750_000_000, 99, 101, 100, 100, 1,
  ]);
  assert.equal(candle.color, 'DOJI');
});
