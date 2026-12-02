'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateTrendSignal,
  normalizeClosedCandles,
  emaSeries,
} = require('../trend-signals');

function candles({ now, interval, count, startClose, step, spread = 0.05, finalClose = null }) {
  const currentBoundary = Math.floor(now / interval) * interval;
  const lastStart = currentBoundary - interval;
  return Array.from({ length: count }, (_, index) => {
    const start = lastStart - (count - index - 1) * interval;
    const close = index === count - 1 && finalClose != null
      ? finalClose : startClose + step * index;
    return {
      t: start,
      T: start + interval - 1,
      o: String(close),
      h: String(close + spread),
      l: String(close - spread),
      c: String(close),
    };
  });
}

test('15m rising trend plus a closed 5m breakout creates a long signal', () => {
  const now = 2_000_000_000_000;
  const five = candles({ now, interval: 300_000, count: 30, startClose: 100, step: 0.1 });
  const fifteen = candles({ now, interval: 900_000, count: 55, startClose: 90, step: 0.2 });
  const signal = calculateTrendSignal(five, fifteen, now);
  assert.equal(signal.ready, true);
  assert.equal(signal.trend, 'UP');
  assert.equal(signal.direction, 'LONG');
  assert.equal(signal.status, 'LONG_BREAKOUT');
  assert.ok(signal.fiveMinute.close > signal.fiveMinute.breakoutHigh);
  assert.ok(signal.fiveMinute.atr > 0);
  assert.ok(signal.fifteenMinute.ema20 > signal.fifteenMinute.ema50);
});

test('15m falling trend plus a closed 5m breakdown creates a short signal', () => {
  const now = 2_000_000_000_000;
  const five = candles({ now, interval: 300_000, count: 30, startClose: 110, step: -0.1 });
  const fifteen = candles({ now, interval: 900_000, count: 55, startClose: 110, step: -0.2 });
  const signal = calculateTrendSignal(five, fifteen, now);
  assert.equal(signal.trend, 'DOWN');
  assert.equal(signal.direction, 'SHORT');
  assert.equal(signal.status, 'SHORT_BREAKOUT');
  assert.ok(signal.fiveMinute.close < signal.fiveMinute.breakoutLow);
  assert.ok(signal.fifteenMinute.ema20 < signal.fifteenMinute.ema50);
});

test('a breakout against the 15m filter is ignored', () => {
  const now = 2_000_000_000_000;
  const five = candles({ now, interval: 300_000, count: 30, startClose: 110, step: -0.1 });
  const fifteen = candles({ now, interval: 900_000, count: 55, startClose: 90, step: 0.2 });
  const signal = calculateTrendSignal(five, fifteen, now);
  assert.equal(signal.trend, 'UP');
  assert.equal(signal.direction, null);
  assert.equal(signal.status, 'UPTREND_WAITING');
});

test('unfinished candles and discontinuous history are not counted as valid bars', () => {
  const now = 2_000_000_000_000;
  const rows = candles({ now, interval: 300_000, count: 6, startClose: 100, step: 0.1 });
  rows.push({
    t: Math.floor(now / 300_000) * 300_000,
    T: Math.floor(now / 300_000) * 300_000 + 299_999,
    o: '100', h: '500', l: '1', c: '100',
  });
  const closed = normalizeClosedCandles(rows, '5m', now);
  assert.equal(closed.length, 6);

  const withGap = rows.filter((row, index) => index !== 2);
  const contiguousTail = normalizeClosedCandles(withGap, '5m', now);
  assert.equal(contiguousTail.length, 3);
});

test('closed-candle warmup requires enough data for EMA50 and breakout/ATR', () => {
  const now = 2_000_000_000_000;
  const five = candles({ now, interval: 300_000, count: 20, startClose: 100, step: 0.1 });
  const fifteen = candles({ now, interval: 900_000, count: 52, startClose: 90, step: 0.2 });
  const signal = calculateTrendSignal(five, fifteen, now);
  assert.equal(signal.ready, false);
  assert.equal(signal.status, 'WARMING_UP');
  assert.match(signal.reason, /53 closed 15m candles/);
});

test('EMA uses an SMA seed followed by standard exponential updates', () => {
  const values = [1, 2, 3, 4, 5];
  const ema = emaSeries(values, 3);
  assert.equal(ema[0], null);
  assert.equal(ema[1], null);
  assert.equal(ema[2], 2);
  assert.equal(ema[3], 3);
  assert.equal(ema[4], 4);
});
