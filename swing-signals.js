'use strict';

const TIMEFRAMES = Object.freeze({
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
});

const SWING_CONFIRM_BARS = 2;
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

  let segmentStart = 0;
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index].start - rows[index - 1].start !== intervalMs) segmentStart = index;
  }
  return rows.slice(segmentStart);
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

function confirmedSwings(rows, confirmBars = SWING_CONFIRM_BARS) {
  const highs = [];
  const lows = [];
  if (!Array.isArray(rows) || rows.length < confirmBars * 2 + 1) return { highs, lows };

  for (let index = confirmBars; index < rows.length - confirmBars; index += 1) {
    const candle = rows[index];
    const neighbors = [
      ...rows.slice(index - confirmBars, index),
      ...rows.slice(index + 1, index + confirmBars + 1),
    ];
    if (neighbors.every((row) => candle.high > row.high)) {
      highs.push({ index, at: candle.end, price: candle.high });
    }
    if (neighbors.every((row) => candle.low < row.low)) {
      lows.push({ index, at: candle.end, price: candle.low });
    }
  }
  return { highs, lows };
}

function classifyStructure(swings) {
  if (swings.highs.length < 2 || swings.lows.length < 2) return 'NEUTRAL';
  const [previousHigh, latestHigh] = swings.highs.slice(-2);
  const [previousLow, latestLow] = swings.lows.slice(-2);
  if (latestHigh.price > previousHigh.price && latestLow.price > previousLow.price) return 'UP';
  if (latestHigh.price < previousHigh.price && latestLow.price < previousLow.price) return 'DOWN';
  return 'NEUTRAL';
}

function calculateTrendSignal(fiveMinuteRaw, fifteenMinuteRaw, now = Date.now()) {
  const five = normalizeClosedCandles(fiveMinuteRaw, '5m', now);
  const fifteen = normalizeClosedCandles(fifteenMinuteRaw, '15m', now);
  const fiveSwings = confirmedSwings(five);
  const fifteenSwings = confirmedSwings(fifteen);
  const atr5m = calculateAtr(five);
  const last5 = five.at(-1) || null;
  const trend = classifyStructure(fifteenSwings);
  const requiredFive = ATR_PERIOD + 1;
  const hasRange = fiveSwings.highs.length > 0 && fiveSwings.lows.length > 0;
  const hasTrendStructure = fifteenSwings.highs.length >= 2
    && fifteenSwings.lows.length >= 2;
  const ready = five.length >= requiredFive && Boolean(atr5m)
    && hasRange && hasTrendStructure;
  const resistance = fiveSwings.highs.at(-1) || null;
  const support = fiveSwings.lows.at(-1) || null;

  if (!ready) {
    return {
      ready: false,
      status: 'WARMING_UP',
      direction: null,
      trend,
      reason: `Waiting for 5m ATR and confirmed swing levels (${fiveSwings.highs.length} highs, ${fiveSwings.lows.length} lows); 15m structure has ${fifteenSwings.highs.length} highs and ${fifteenSwings.lows.length} lows.`,
      fiveMinuteCount: five.length,
      fifteenMinuteCount: fifteen.length,
      fiveMinute: last5 ? {
        close: last5.close,
        high: last5.high,
        low: last5.low,
        atr: atr5m,
        atrPercent: atr5m ? atr5m / last5.close : null,
        swingHigh: resistance,
        swingLow: support,
      } : null,
    };
  }

  const longRejection = last5.low < support.price && last5.close > support.price;
  const shortRejection = last5.high > resistance.price && last5.close < resistance.price;
  let direction = null;
  let status;
  let reason;

  if (trend === 'UP' && longRejection) {
    direction = 'LONG';
    status = 'LONG_REJECTION';
    reason = '15m structure is higher-high/higher-low; closed 5m candle swept support and closed back above it.';
  } else if (trend === 'DOWN' && shortRejection) {
    direction = 'SHORT';
    status = 'SHORT_REJECTION';
    reason = '15m structure is lower-high/lower-low; closed 5m candle swept resistance and closed back below it.';
  } else if (trend === 'UP') {
    status = 'UPTREND_WAITING';
    reason = '15m structure is up; waiting for a closed 5m rejection at the latest swing low.';
  } else if (trend === 'DOWN') {
    status = 'DOWNTREND_WAITING';
    reason = '15m structure is down; waiting for a closed 5m rejection at the latest swing high.';
  } else {
    status = 'NO_TREND';
    reason = '15m swing structure is mixed; waiting for higher highs/higher lows or lower highs/lower lows.';
  }

  const lastTwoHighs = fifteenSwings.highs.slice(-2);
  const lastTwoLows = fifteenSwings.lows.slice(-2);
  return {
    ready: true,
    status,
    direction,
    trend,
    reason,
    signalAt: last5.end,
    longRejection,
    shortRejection,
    fiveMinuteCount: five.length,
    fifteenMinuteCount: fifteen.length,
    fiveMinute: {
      close: last5.close,
      high: last5.high,
      low: last5.low,
      atr: atr5m,
      atrPercent: atr5m / last5.close,
      swingHigh: resistance,
      swingLow: support,
      rejectionWickLow: last5.low,
      rejectionWickHigh: last5.high,
      swingConfirmBars: SWING_CONFIRM_BARS,
    },
    fifteenMinute: {
      trend,
      swingHighs: lastTwoHighs.map((pivot) => pivot.price),
      swingLows: lastTwoLows.map((pivot) => pivot.price),
      swingConfirmBars: SWING_CONFIRM_BARS,
      candleEnd: fifteen.at(-1).end,
    },
  };
}

module.exports = {
  TIMEFRAMES,
  SWING_CONFIRM_BARS,
  ATR_PERIOD,
  normalizeClosedCandles,
  calculateAtr,
  confirmedSwings,
  classifyStructure,
  calculateTrendSignal,
};
