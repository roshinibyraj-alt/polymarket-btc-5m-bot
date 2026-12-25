'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_ATR_LENGTH,
  DEFAULT_FACTOR,
  calculateSupertrend,
} = require('../supertrend-indicator');

const START = 1_800_000_000_000;

function trendCandles() {
  const candles = [];
  let price = 100;
  for (let index = 0; index < 28; index += 1) {
    const open = price;
    const close = index < 14 ? price - 0.1
      : index < 17 ? price + 0.1
        : price + 2.4;
    candles.push({
      startAt: START + index * 60_000,
      endAt: START + (index + 1) * 60_000,
      open,
      high: Math.max(open, close) + 0.4,
      low: Math.min(open, close) - 0.4,
      close,
      volume: 10,
      source: 'BINANCE_BTCUSDT_1M_WEBSOCKET',
    });
    price = close;
  }
  return candles;
}

test('defaults match the selected TradingView-style Supertrend inputs', () => {
  assert.equal(DEFAULT_ATR_LENGTH, 10);
  assert.equal(DEFAULT_FACTOR, 3);
});

test('uses completed OHLC bars, Wilder ATR, trailing bands, and prints BUY on an up flip', () => {
  const rows = calculateSupertrend(trendCandles());
  const valid = rows.filter((row) => row.atr != null);
  assert.equal(valid[0].startAt, START + 9 * 60_000);
  assert.equal(valid[0].trend, 'DOWN');
  assert.ok(valid[0].supertrend > valid[0].close);
  const buy = valid.find((row) => row.marker === 'BUY');
  assert.ok(buy);
  assert.equal(buy.trend, 'UP');
  assert.ok(buy.supertrend < buy.close);
  assert.ok(buy.atr > 0);
  assert.equal(buy.source, 'BINANCE_BTCUSDT_1M_WEBSOCKET');
});

test('prints SELL when a previously rising trend breaks its lower trailing band', () => {
  const candles = trendCandles();
  const last = candles.at(-1);
  const open = last.close;
  const close = 70;
  candles.push({
    startAt: last.endAt,
    endAt: last.endAt + 60_000,
    open,
    high: open + 0.4,
    low: close - 0.4,
    close,
    source: 'BINANCE_BTCUSDT_1M_WEBSOCKET',
  });
  const rows = calculateSupertrend(candles);
  const sell = rows.find((row) => row.marker === 'SELL');
  assert.ok(sell);
  assert.equal(sell.trend, 'DOWN');
  assert.ok(sell.supertrend > sell.close);
});

test('sorts candles and ignores malformed bars without inventing signal markers', () => {
  const candles = trendCandles();
  const expected = calculateSupertrend(candles);
  const actual = calculateSupertrend([
    ...candles.slice().reverse(),
    { startAt: START + 2_000_000, endAt: START + 2_060_000, open: 0, high: 1, low: 0, close: 1 },
  ]);
  assert.deepEqual(actual.map((row) => row.marker), expected.map((row) => row.marker));
  assert.throws(() => calculateSupertrend(candles, 0, 3), /positive integer/);
  assert.throws(() => calculateSupertrend(candles, 10, 0), /greater than zero/);
});
