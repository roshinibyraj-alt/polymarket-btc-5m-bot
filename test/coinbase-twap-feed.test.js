'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const CoinbaseTwapFeed = require('../coinbase-twap-feed');

test('computes a trailing time-weighted average from trade updates', () => {
  const feed = new CoinbaseTwapFeed({ now: () => 100_000 });
  feed.recordTrade(10, 40_000, 'a');
  feed.recordTrade(20, 70_000, 'b');
  feed.recordTrade(30, 100_000, 'c');
  const result = feed.twapAt(100_000, 60_000);
  assert.equal(result.price, 15);
  assert.equal(result.windowStart, 40_000);
  assert.equal(result.lastTradeAgeMs, 0);
  assert.equal(result.source, 'COINBASE_BTC_USD_60S_TWAP_PROXY');
});

test('requires a trade before the start and a fresh latest trade', () => {
  const feed = new CoinbaseTwapFeed({ now: () => 100_000, maxTickAgeMs: 5000 });
  feed.recordTrade(10, 40_000, 'a');
  feed.recordTrade(20, 90_000, 'b');
  assert.equal(feed.twapAt(100_000, 60_000), null);

  feed.recordTrade(30, 98_000, 'c');
  assert.equal(feed.twapAt(100_000, 60_000).price, 12);
});

test('rejects invalid, duplicate, and out-of-order exchange trades', () => {
  const feed = new CoinbaseTwapFeed({ now: () => 100_000 });
  assert.equal(feed.recordTrade(0, 1), false);
  assert.equal(feed.recordTrade(10, 50_000, 'first'), true);
  assert.equal(feed.recordTrade(11, 49_000, 'older'), false);
  assert.equal(feed.recordTrade(10, 50_000, 'first'), false);
  assert.equal(feed.points.length, 1);
});
