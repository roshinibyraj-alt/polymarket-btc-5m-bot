'use strict';

const TIMEFRAMES = Object.freeze({
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
});

const FAST_EMA = 20;
const SLOW_EMA = 50;
const TREND_SLOPE_BARS = 3;
const BREAKOUT_LOOKBACK = 5;
const ATR_PERIOD = 14;

function normalizeClosedCandles(rawCandles, timeframe, now = Date.now()) {
  const intervalMs = TIMEFRAMES[timeframe];
  if (!intervalMs || !Array.isArray(rawCandles)) return [];
  const byStart = new Map();
  for (const raw of rawCandles) {
    const candle = {
      start: Number(raw?.t),
      end: Number(raw?.T),
      open: Number(raw?.o),
      high: Number(raw?.h),
      low: Number(raw?.l),
      close: Number(raw?.c),
    };
    if (!Number.isFinite(candle.start) || !Number.isFinite(candle.end)
      || candle.end > now || candle.open <= 0 || candle.high <= 0
      || candle.low <= 0 || candle.close <= 0
      || candle.high < candle.low
      || candle.close < candle.low || candle.close > candle.high) continue;
    byStart.set(candle.start, candle);
  }
  const rows = [...byStart.values()].sort((a, b) => a.start - b.start);
  if (rows.length < 2) return rows;

  // Keep only the newest contiguous segment. A gap must not be treated as a
  // normal candle-to-candle trend or ATR observation.
  let segmentStart = 0;
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index].start - rows[index - 1].start !== intervalMs) segmentStart = index;
  }
  return rows.slice(segmentStart);
}

function emaSeries(values, period) {
  const result = Array(values.length).fill(null);
  if (!Number.isInteger(period) || period < 1 || values.length < period) return result;
  let value = values.slice(0, period).reduce((sum, item) => sum + item, 0) / period;
  result[period - 1] = value;
  const alpha = 2 / (period + 1);
  for (let index = period; index < values.length; index += 1) {
    value = values[index] * alpha + value * (1 - alpha);
    result[index] = value;
  }
  return result;
}

function calculateAtr(rows, period = ATR_PERIOD) {
  if (!Array.isArray(rows) || rows.length < period + 1) return null;
  const sample = rows.slice(-(period + 1));
  const ranges = [];
  for (let index = 1; index < sample.length; index += 1) {
    const candle = sample[index];
    const previousClose = sample[index - 1].close;
    ranges.push(Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previousClose),
      Math.abs(candle.low - previousClose),
    ));
  }
  const value = ranges.reduce((sum, range) => sum + range, 0) / period;
  return value > 0 ? value : null;
}

function calculateTrendSignal(fiveMinuteRaw, fifteenMinuteRaw, now = Date.now()) {
  const five = normalizeClosedCandles(fiveMinuteRaw, '5m', now);
  const fifteen = normalizeClosedCandles(fifteenMinuteRaw, '15m', now);
  const requiredFive = Math.max(FAST_EMA, ATR_PERIOD + 1, BREAKOUT_LOOKBACK + 1);
  const requiredFifteen = SLOW_EMA + TREND_SLOPE_BARS;
  if (five.length < requiredFive || fifteen.length < requiredFifteen) {
    return {
      ready: false,
      status: 'WARMING_UP',
      direction: null,
      reason: `Need ${requiredFive} closed 5m candles and ${requiredFifteen} closed 15m candles.`,
      fiveMinuteCount: five.length,
      fifteenMinuteCount: fifteen.length,
    };
  }

  const closes5 = five.map((candle) => candle.close);
  const ema5 = emaSeries(closes5, FAST_EMA);
  const last5 = five.at(-1);
  const priorBreakoutBars = five.slice(-(BREAKOUT_LOOKBACK + 1), -1);
  const breakoutHigh = Math.max(...priorBreakoutBars.map((candle) => candle.high));
  const breakoutLow = Math.min(...priorBreakoutBars.map((candle) => candle.low));
  const atr5m = calculateAtr(five);
  const ema20_5m = ema5.at(-1);

  const ema20_15m = emaSeries(fifteen.map((candle) => candle.close), FAST_EMA);
  const ema50_15m = emaSeries(fifteen.map((candle) => candle.close), SLOW_EMA);
  const fastNow = ema20_15m.at(-1);
  const fastThen = ema20_15m.at(-1 - TREND_SLOPE_BARS);
  const slowNow = ema50_15m.at(-1);
  const trend = fastNow > slowNow && fastNow > fastThen
    ? 'UP'
    : fastNow < slowNow && fastNow < fastThen ? 'DOWN' : 'NEUTRAL';

  let direction = null;
  let status;
  let reason;
  if (trend === 'UP' && last5.close > breakoutHigh) {
    direction = 'LONG';
    status = 'LONG_BREAKOUT';
    reason = `15m uptrend confirmed; 5m close broke above the prior ${BREAKOUT_LOOKBACK}-bar high.`;
  } else if (trend === 'DOWN' && last5.close < breakoutLow) {
    direction = 'SHORT';
    status = 'SHORT_BREAKOUT';
    reason = `15m downtrend confirmed; 5m close broke below the prior ${BREAKOUT_LOOKBACK}-bar low.`;
  } else if (trend === 'UP') {
    status = 'UPTREND_WAITING';
    reason = `15m trend is up; waiting for a 5m close above ${BREAKOUT_LOOKBACK}-bar resistance.`;
  } else if (trend === 'DOWN') {
    status = 'DOWNTREND_WAITING';
    reason = `15m trend is down; waiting for a 5m close below ${BREAKOUT_LOOKBACK}-bar support.`;
  } else {
    status = 'NO_TREND';
    reason = '15m EMA20/EMA50 direction or EMA20 slope is not aligned.';
  }

  return {
    ready: true,
    status,
    direction,
    reason,
    trend,
    fiveMinuteCount: five.length,
    fifteenMinuteCount: fifteen.length,
    signalAt: last5.end,
    fiveMinute: {
      close: last5.close,
      ema20: ema20_5m,
      atr: atr5m,
      atrPercent: atr5m / last5.close,
      breakoutHigh,
      breakoutLow,
      breakoutLookback: BREAKOUT_LOOKBACK,
      exitBelowEma20: last5.close < ema20_5m,
      exitAboveEma20: last5.close > ema20_5m,
    },
    fifteenMinute: {
      ema20: fastNow,
      ema50: slowNow,
      ema20SlopeBars: TREND_SLOPE_BARS,
      ema20SlopePercent: (fastNow / fastThen - 1) * 100,
      candleEnd: fifteen.at(-1).end,
    },
  };
}

module.exports = {
  TIMEFRAMES,
  FAST_EMA,
  SLOW_EMA,
  TREND_SLOPE_BARS,
  BREAKOUT_LOOKBACK,
  ATR_PERIOD,
  normalizeClosedCandles,
  emaSeries,
  calculateAtr,
  calculateTrendSignal,
};
