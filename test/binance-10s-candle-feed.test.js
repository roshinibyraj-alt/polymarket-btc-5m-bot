'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BinanceSecondCandleFeed = require('../binance-1s-candle-feed');
const BinanceTenSecondCandleFeed = require('../binance-10s-candle-feed');

const START = 1_800_000_000_000;

function oneSecondRows(count, startAt = START) {
  return Array.from({ length: count }, (_, index) => {
    const candleStart = startAt + index * 1_000;
    return [
      candleStart,
      String(100 + index),
      String(101 + index),
      String(99 + index),
      String(100.5 + index),
      '2',
      candleStart + 999,
    ];
  });
}

test('one-second Binance history requests the 1s interval and excludes the live candle', async () => {
  const now = START + 360_000;
  let requestedUrl;
  const feed = new BinanceSecondCandleFeed({
    now: () => now,
    WebSocketImpl: null,
    fetchImpl: async (url) => {
      requestedUrl = new URL(url);
      return { ok: true, json: async () => oneSecondRows(360) };
    },
  });
  await feed.refreshHistory();
  assert.equal(requestedUrl.searchParams.get('interval'), '1s');
  assert.equal(requestedUrl.searchParams.get('limit'), '1000');
  assert.equal(feed.closedCandles.length, 360);
  assert.equal(feed.closedCandles.at(-1).endAt, now);
  assert.equal(feed.closedCandles.at(-1).source, 'BINANCE_BTCUSDT_1S_HISTORY');
  assert.equal(feed.historyStatus, 'READY');
});

test('one-second stream accepts completed BTCUSDT klines and rejects other intervals', () => {
  let now = START + 1_000;
  const feed = new BinanceSecondCandleFeed({
    now: () => now,
    WebSocketImpl: null,
    fetchImpl: null,
  });
  feed.status = 'CONNECTED';
  feed.handleMessage(JSON.stringify({
    E: now,
    k: {
      s: 'BTCUSDT', i: '1s', t: START, T: START + 999,
      o: '100', h: '102', l: '99', c: '101', v: '4', x: true,
    },
  }));
  feed.handleMessage(JSON.stringify({
    E: now,
    k: {
      s: 'BTCUSDT', i: '1m', t: START, T: START + 59_999,
      o: '100', h: '102', l: '99', c: '101', v: '4', x: true,
    },
  }));
  assert.equal(feed.closedCandles.length, 1);
  assert.equal(feed.closedCandles[0].source, 'BINANCE_BTCUSDT_1S_WEBSOCKET');
  assert.equal(feed.closedCandles[0].endAt, START + 1_000);
  assert.equal(feed.price, 101);
  now += 1;
  assert.equal(feed.snapshot().status, 'CONNECTED');
});

test('10-second adapter warms from complete bars and fails stale feeds closed', () => {
  let now = START + 330_000;
  const secondFeed = new BinanceSecondCandleFeed({
    now: () => now,
    WebSocketImpl: null,
    fetchImpl: null,
  });
  secondFeed.status = 'CONNECTED';
  secondFeed.historyStatus = 'READY';
  secondFeed.lastMessageAt = now - 1_000;
  secondFeed.price = 429;
  secondFeed.closedCandles = oneSecondRows(330).map((row) =>
    BinanceSecondCandleFeed.normalizeRow(row, 'BINANCE_BTCUSDT_1S_HISTORY'));
  const feed = new BinanceTenSecondCandleFeed({ secondFeed });
  const snapshot = feed.snapshot();
  assert.equal(snapshot.status, 'READY');
  assert.equal(snapshot.dataFresh, true);
  assert.equal(snapshot.granularitySeconds, 10);
  assert.equal(snapshot.candleCount, 33);
  assert.equal(snapshot.latestClosedCandle.sourceBars.length, 10);
  assert.equal(snapshot.latestClosedCandle.source, 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_10S');
  assert.equal(feed.isFresh(now), true);
  now += BinanceSecondCandleFeed.MAX_MESSAGE_AGE_MS + 1;
  assert.equal(feed.isFresh(now), false);
  assert.equal(feed.snapshot().status, 'STALE');
});

test('forming 10-second bar requires all ten contiguous one-second source bars', () => {
  const source = oneSecondRows(10).map((row) =>
    BinanceSecondCandleFeed.normalizeRow(row, 'BINANCE_BTCUSDT_1S_WEBSOCKET'));
  const forming = BinanceTenSecondCandleFeed.aggregateCurrentBar(source.slice(0, 9), source[9]);
  assert.ok(forming);
  assert.equal(forming.startAt, START);
  assert.equal(forming.endAt, START + 10_000);
  assert.equal(forming.sourceBars.length, 10);
  assert.equal(forming.source, 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_10S');
  assert.equal(BinanceTenSecondCandleFeed.aggregateCurrentBar(source.slice(1, 9), source[9]), null);
});
