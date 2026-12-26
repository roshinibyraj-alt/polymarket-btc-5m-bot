'use strict';

const DEFAULT_ATR_LENGTH = 10;
const DEFAULT_FACTOR = 3;
const ONE_SECOND_MS = 1_000;
const THIRTY_SECOND_MS = 30 * ONE_SECOND_MS;
const ONE_MINUTE_MS = 60_000;
const THREE_MINUTE_MS = 3 * ONE_MINUTE_MS;

function normalizeCandles(candles) {
  return (Array.isArray(candles) ? candles : [])
    .map((candle) => ({
      startAt: Number(candle.startAt ?? candle.start),
      endAt: Number(candle.endAt ?? (Number(candle.closeAt) + 1)),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number(candle.volume) || 0,
      source: String(candle.source || 'UNKNOWN'),
      sourceBars: Array.isArray(candle.sourceBars)
        ? candle.sourceBars.map((bar) => ({
          startAt: Number(bar.startAt),
          endAt: Number(bar.endAt),
          open: Number(bar.open),
          high: Number(bar.high),
          low: Number(bar.low),
          close: Number(bar.close),
          volume: Number(bar.volume) || 0,
          source: String(bar.source || 'UNKNOWN'),
        }))
        : undefined,
    }))
    .filter((candle) => Number.isFinite(candle.startAt)
      && Number.isFinite(candle.endAt)
      && candle.endAt > candle.startAt
      && Number.isFinite(candle.open) && candle.open > 0
      && Number.isFinite(candle.high) && candle.high > 0
      && Number.isFinite(candle.low) && candle.low > 0
      && Number.isFinite(candle.close) && candle.close > 0
      && candle.high >= candle.low
      && candle.high >= Math.max(candle.open, candle.close)
      && candle.low <= Math.min(candle.open, candle.close))
    .sort((a, b) => a.startAt - b.startAt)
    .filter((candle, index, rows) => index === 0 || candle.startAt !== rows[index - 1].startAt);
}

function aggregateMinuteCandlesTo3m(candles) {
  const groups = new Map();
  for (const candle of normalizeCandles(candles)) {
    if (candle.endAt !== candle.startAt + ONE_MINUTE_MS) continue;
    const startAt = Math.floor(candle.startAt / THREE_MINUTE_MS) * THREE_MINUTE_MS;
    const expectedStartAt = startAt + Math.floor((candle.startAt - startAt) / ONE_MINUTE_MS) * ONE_MINUTE_MS;
    if (candle.startAt !== expectedStartAt) continue;
    const group = groups.get(startAt) || [];
    group.push(candle);
    groups.set(startAt, group);
  }

  const aggregated = [];
  for (const [startAt, group] of [...groups.entries()].sort(([a], [b]) => a - b)) {
    group.sort((a, b) => a.startAt - b.startAt);
    if (group.length !== 3
      || group.some((candle, index) => candle.startAt !== startAt + index * ONE_MINUTE_MS
        || candle.endAt !== startAt + (index + 1) * ONE_MINUTE_MS)) continue;
    const sourceBars = group.map((candle) => ({
      startAt: candle.startAt,
      endAt: candle.endAt,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
      source: candle.source,
    }));
    aggregated.push({
      startAt,
      endAt: startAt + THREE_MINUTE_MS,
      open: group[0].open,
      high: Math.max(...group.map((candle) => candle.high)),
      low: Math.min(...group.map((candle) => candle.low)),
      close: group[2].close,
      volume: group.reduce((sum, candle) => sum + candle.volume, 0),
      source: 'BINANCE_BTCUSDT_1M_AGGREGATED_TO_3M',
      sourceBars,
    });
  }
  return aggregated;
}

function aggregateSecondCandlesTo30s(candles) {
  const groups = new Map();
  for (const candle of normalizeCandles(candles)) {
    if (candle.endAt !== candle.startAt + ONE_SECOND_MS) continue;
    const startAt = Math.floor(candle.startAt / THIRTY_SECOND_MS) * THIRTY_SECOND_MS;
    const group = groups.get(startAt) || [];
    group.push(candle);
    groups.set(startAt, group);
  }

  const aggregated = [];
  for (const [startAt, group] of [...groups.entries()].sort(([a], [b]) => a - b)) {
    group.sort((a, b) => a.startAt - b.startAt);
    if (group.length !== THIRTY_SECOND_MS / ONE_SECOND_MS
      || group.some((candle, index) => candle.startAt !== startAt + index * ONE_SECOND_MS
        || candle.endAt !== startAt + (index + 1) * ONE_SECOND_MS)) continue;
    const sourceBars = group.map((candle) => ({
      startAt: candle.startAt,
      endAt: candle.endAt,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
      source: candle.source,
    }));
    aggregated.push({
      startAt,
      endAt: startAt + THIRTY_SECOND_MS,
      open: group[0].open,
      high: Math.max(...group.map((candle) => candle.high)),
      low: Math.min(...group.map((candle) => candle.low)),
      close: group.at(-1).close,
      volume: group.reduce((sum, candle) => sum + candle.volume, 0),
      source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_30S',
      sourceBars,
    });
  }

  const trailing = [];
  for (let index = aggregated.length - 1; index >= 0; index -= 1) {
    const candle = aggregated[index];
    if (trailing.length && candle.endAt !== trailing.at(-1).startAt) break;
    trailing.push(candle);
  }
  return trailing.reverse();
}

function calculateSupertrend(candles, atrLength = DEFAULT_ATR_LENGTH, factor = DEFAULT_FACTOR) {
  if (!Number.isInteger(atrLength) || atrLength < 1) {
    throw new RangeError('Supertrend ATR length must be a positive integer.');
  }
  if (!Number.isFinite(factor) || factor <= 0) {
    throw new RangeError('Supertrend factor must be greater than zero.');
  }
  const rows = normalizeCandles(candles);
  const trueRanges = [];
  const result = [];
  let atr = null;
  let previousUpper = null;
  let previousLower = null;
  let previousSupertrend = null;
  let previousTrend = null;

  for (let index = 0; index < rows.length; index += 1) {
    const candle = rows[index];
    const previousClose = index ? rows[index - 1].close : null;
    const trueRange = previousClose == null
      ? candle.high - candle.low
      : Math.max(
        candle.high - candle.low,
        Math.abs(candle.high - previousClose),
        Math.abs(candle.low - previousClose),
      );
    trueRanges.push(trueRange);

    if (index === atrLength - 1) {
      atr = trueRanges.slice(0, atrLength).reduce((sum, value) => sum + value, 0) / atrLength;
    } else if (index >= atrLength) {
      atr = ((atr * (atrLength - 1)) + trueRange) / atrLength;
    }

    if (atr == null || !Number.isFinite(atr)) {
      result.push({ ...candle, atr: null, upperBand: null, lowerBand: null,
        supertrend: null, trend: null, marker: null });
      continue;
    }

    const midpoint = (candle.high + candle.low) / 2;
    const basicUpper = midpoint + (factor * atr);
    const basicLower = midpoint - (factor * atr);
    let upperBand = basicUpper;
    let lowerBand = basicLower;
    let trend;

    if (previousUpper == null || previousLower == null || previousSupertrend == null) {
      trend = 'DOWN';
    } else {
      upperBand = basicUpper < previousUpper || previousClose > previousUpper
        ? basicUpper : previousUpper;
      lowerBand = basicLower > previousLower || previousClose < previousLower
        ? basicLower : previousLower;
      const wasDown = Math.abs(previousSupertrend - previousUpper) < 1e-8;
      if (wasDown) trend = candle.close > upperBand ? 'UP' : 'DOWN';
      else trend = candle.close < lowerBand ? 'DOWN' : 'UP';
    }

    const supertrend = trend === 'UP' ? lowerBand : upperBand;
    const marker = previousTrend && previousTrend !== trend
      ? (trend === 'UP' ? 'BUY' : 'SELL')
      : null;
    const computed = {
      ...candle,
      atr,
      upperBand,
      lowerBand,
      supertrend,
      trend,
      marker,
    };
    result.push(computed);
    previousUpper = upperBand;
    previousLower = lowerBand;
    previousSupertrend = supertrend;
    previousTrend = trend;
  }
  return result;
}

module.exports = {
  DEFAULT_ATR_LENGTH,
  DEFAULT_FACTOR,
  normalizeCandles,
  aggregateSecondCandlesTo30s,
  aggregateMinuteCandlesTo3m,
  calculateSupertrend,
};
