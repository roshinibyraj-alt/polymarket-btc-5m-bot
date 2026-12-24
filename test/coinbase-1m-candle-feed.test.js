'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const CoinbaseOneMinuteCandleFeed = require('../coinbase-1m-candle-feed');

test('refresh keeps only completed Coinbase 1-minute BTC-USD candles', async () => {
  const start = 1_750_000_000_000;
  let now = start + 122_500;
  const feed = new CoinbaseOneMinuteCandleFeed({
    now: () => now,
    fetchImpl: async (url) => {
      assert.match(url, /BTC-USD\/candles\?granularity=60/);
      return {
        ok: true,
        json: async () => [
          [start / 1000 + 120, 99, 102, 100, 101, 5],
          [start / 1000 + 60, 98, 101, 100, 99, 4],
          [start / 1000, 99, 102, 100, 100, 3],
        ],
      };
    },
  });
  await feed.refresh();
  assert.equal(feed.candles.length, 2);
  assert.deepEqual(feed.candles.map((candle) => candle.color), ['DOJI', 'RED']);
  assert.equal(feed.snapshot().status, 'READY');
  assert.equal(feed.snapshot().granularitySeconds, 60);
  assert.equal(feed.isFresh(now), true);
  now += 21_000;
  assert.equal(feed.isFresh(now), false);
  assert.equal(feed.snapshot().status, 'STALE');
});

test('feed reports request failures and does not fabricate candle data', async () => {
  const feed = new CoinbaseOneMinuteCandleFeed({
    fetchImpl: async () => ({ ok: false, status: 429 }),
  });
  await feed.refresh();
  assert.equal(feed.snapshot().status, 'UNAVAILABLE');
  assert.match(feed.snapshot().error, /429/);
  assert.deepEqual(feed.candles, []);
});

test('candle parser validates OHLC values and labels dojis', () => {
  assert.equal(CoinbaseOneMinuteCandleFeed.parseCandle([
    1_750_000_000, 99, 101, 100, 100, 1,
  ]).color, 'DOJI');
  assert.equal(CoinbaseOneMinuteCandleFeed.parseCandle([
    1_750_000_000, 99, 101, 100, 101, 1,
  ]).color, 'GREEN');
  assert.equal(CoinbaseOneMinuteCandleFeed.parseCandle([
    1_750_000_000, 100, 101, 100, 99, 1,
  ]), null);
});
