'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateDirectionalIndicator,
  adaptiveComponentWeights,
  COMPONENT_WEIGHTS,
  MINIMUM_SIDE_PROBABILITY,
} = require('../clob-btc-directional-indicator');

const START = 1_800_000_000_000;
const NOW = START + 120_000;
const MARKET = { start: START, end: START + 300_000 };

function inputs({ spot = 100_100, openingReference = null } = {}) {
  const minuteCandles = Array.from({ length: 30 }, (_, index) => {
    const start = NOW - (30 - index) * 60_000;
    const close = 99_700 + index * 10;
    return {
      start,
      open: close - 3,
      high: close + 8,
      low: close - 8,
      close,
      volume: 100 + index,
      closeAt: start + 59_999,
    };
  });
  const feed = {
    status: 'CONNECTED',
    tickAt: NOW - 200,
    price: spot,
    currentCandle: {
      start: START,
      open: 100_000,
      openSource: 'BINANCE_KLINE',
    },
    currentMinuteCandle: { updatedAt: NOW - 500 },
    priceHistory: [20, 10, 5].map(seconds => ({
      at: NOW - seconds * 1000,
      price: spot - seconds,
    })),
    tradeFlow: () => ({ imbalance: 0.5 }),
  };
  return {
    market: MARKET,
    feed,
    minuteCandles,
    now: NOW,
    openingReference,
  };
}

test('indicator fails closed until Polymarket gives the exact-window reference', () => {
  const result = evaluateDirectionalIndicator(inputs());
  assert.equal(result.status, 'WAITING_FOR_REFERENCE');
  assert.equal(result.side, undefined);
});

test('indicator uses the exact Polymarket reference and enforces the 55% raw floor', () => {
  const reference = {
    start: START,
    price: 101_000,
    at: NOW,
    source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
  };
  const result = evaluateDirectionalIndicator(inputs({ openingReference: reference }));

  assert.equal(result.windowOpen, 101_000);
  assert.equal(result.referenceAdjustedSpot, 101_100);
  assert.equal(result.openingReferenceSource, 'POLYMARKET_CHAINLINK_OPEN_REFERENCE');
  assert.equal(result.status, 'SIGNAL');
  assert.equal(MINIMUM_SIDE_PROBABILITY, 0.55);
  assert.ok(result.sideProbability > 0.55);
  assert.equal(result.weightRegime, 'TRENDING');
  assert.ok(Math.abs(Object.values(result.adaptiveWeights).reduce((sum, weight) => sum + weight, 0) - 100) < 1e-8);
  assert.equal(Object.values(result.components).reduce((sum, component) => sum + component.weight, 0), 100);

  const mismatch = evaluateDirectionalIndicator(inputs({
    openingReference: { ...reference, start: START - 300_000 },
  }));
  assert.equal(mismatch.status, 'WAITING_FOR_REFERENCE');
});

test('adaptive weights follow regimes, stay bounded, and smooth transitions', () => {
  const base = { ...COMPONENT_WEIGHTS };
  const trending = adaptiveComponentWeights({
    trendZ: 1.1,
    volatilityRatio: 1.2,
    breakout: 'UP',
    momentumUp: 0.85,
    probabilityAccelerationUp: 0.8,
  }, base);
  assert.equal(trending.regime, 'TRENDING');
  assert.ok(trending.weights.trendAlignment > base.trendAlignment);
  assert.ok(trending.weights.rsiMomentum < base.rsiMomentum);

  const reversal = adaptiveComponentWeights({
    trendZ: 1.1,
    volatilityRatio: 1.2,
    breakout: 'UP',
    momentumUp: 0.15,
    probabilityAccelerationUp: 0.2,
  }, trending.weights);
  assert.equal(reversal.regime, 'REVERSAL');
  assert.ok(reversal.weights.intrabarMomentum > trending.weights.intrabarMomentum);
  assert.ok(reversal.weights.trendAlignment < trending.weights.trendAlignment);

  const ranging = adaptiveComponentWeights({
    trendZ: 0.1,
    volatilityRatio: 0.6,
    breakout: 'NONE',
    momentumUp: 0.51,
    probabilityAccelerationUp: 0.5,
  }, reversal.weights);
  assert.equal(ranging.regime, 'RANGING');

  for (const result of [trending, reversal, ranging]) {
    const total = Object.values(result.weights).reduce((sum, weight) => sum + weight, 0);
    assert.ok(Math.abs(total - 100) < 1e-8);
    for (const [key, weight] of Object.entries(result.weights)) {
      assert.ok(weight >= COMPONENT_WEIGHTS[key] - 7);
      assert.ok(weight <= COMPONENT_WEIGHTS[key] + 7);
    }
  }

  // A profile change moves partway toward the new regime, rather than jumping.
  assert.ok(reversal.weights.trendAlignment > 8);
  assert.ok(reversal.weights.trendAlignment < trending.weights.trendAlignment);
});
