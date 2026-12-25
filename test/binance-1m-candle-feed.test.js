'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BinanceOneMinuteCandleFeed = require('../binance-1m-candle-feed');

test('adapter keeps enough 1-minute history to warm the 3-minute indicator', () => {
  const feed = new BinanceOneMinuteCandleFeed({ WebSocketImpl: null, fetchImpl: null });
  assert.equal(feed.feed.historyLimit, 120);
  assert.equal(BinanceOneMinuteCandleFeed.HISTORY_LIMIT, 120);
});

test('adapter maps Binance WebSocket closed klines into strategy candles', () => {
  const start = 1_800_000_000_000;
  let now = start + 62_000;
  const feed = new BinanceOneMinuteCandleFeed({
    minuteFeed: {
      now: () => now,
      status: 'CONNECTED',
      historyStatus: 'READY',
      lastMessageAt: now,
      reconnectCount: 0,
      closedCandles: [
        {
          start,
          closeAt: start + 59_999,
          open: 100,
          high: 102,
          low: 99,
          close: 101,
          volume: 12,
          source: 'BINANCE_1M_WEBSOCKET',
        },
        {
          start: start + 60_000,
          closeAt: start + 119_999,
          open: 101,
          high: 103,
          low: 100,
          close: 100,
          volume: 14,
          source: 'BINANCE_1M_WEBSOCKET',
        },
      ],
      currentCandle: null,
      snapshot() {
        return {
          status: this.status,
          historyStatus: this.historyStatus,
          lastMessageAt: this.lastMessageAt,
          messageAgeMs: Math.max(0, now - this.lastMessageAt),
          reconnectCount: this.reconnectCount,
          error: null,
        };
      },
      start() {},
      stop() {},
    },
  });
  const snapshot = feed.snapshot();
  assert.equal(snapshot.status, 'READY');
  assert.equal(snapshot.source, 'Binance BTCUSDT 1-minute kline WebSocket');
  assert.equal(snapshot.product, 'BTCUSDT');
  assert.equal(snapshot.candleCount, 2);
  assert.equal(feed.candles[0].endAt, start + 60_000);
  assert.equal(feed.candles[0].color, 'GREEN');
  assert.equal(feed.candles[0].source, 'BINANCE_BTCUSDT_1M_WEBSOCKET');
  assert.equal(feed.candles[1].color, 'RED');
  assert.equal(snapshot.dataFresh, true);
  now += BinanceOneMinuteCandleFeed.MAX_MESSAGE_AGE_MS + 1;
  assert.equal(feed.snapshot().status, 'STALE');
  assert.equal(feed.isFresh(), false);
});

test('adapter does not call REST-seeded history live until a WebSocket message arrives', () => {
  const start = 1_800_000_000_000;
  const feed = new BinanceOneMinuteCandleFeed({
    minuteFeed: {
      now: () => start + 120_000,
      status: 'CONNECTED',
      historyStatus: 'READY',
      lastMessageAt: null,
      reconnectCount: 0,
      closedCandles: [60_000, 120_000].map((offset) => ({
        start: start + offset,
        closeAt: start + offset + 59_999,
        open: 100,
        high: 102,
        low: 99,
        close: 101,
        volume: 5,
        source: 'BINANCE_1M_KLINE',
      })),
      snapshot() {
        return {
          status: this.status,
          historyStatus: this.historyStatus,
          lastMessageAt: this.lastMessageAt,
          messageAgeMs: null,
          reconnectCount: 0,
          error: null,
        };
      },
      start() {},
      stop() {},
    },
  });
  assert.equal(feed.candles.length, 2);
  assert.equal(feed.candles[0].source, 'BINANCE_BTCUSDT_1M_HISTORY');
  assert.equal(feed.isFresh(), false);
  assert.equal(feed.snapshot().dataFresh, false);
});
