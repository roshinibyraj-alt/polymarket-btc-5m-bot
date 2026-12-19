'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const marketData = require('../wick-market-data');

test('Binance candle loader requests the five-minute window and filters unfinished candles', async () => {
  const start = 1_800_000_000_000;
  const rows = Array.from({ length: 6 }, (_, index) => {
    const openTime = start - (6 - index) * 300000;
    return [openTime, '100', '102', '99', '101', '250', openTime + 299999];
  });
  rows[5] = [start, '101', '103', '100', '102', '300', start + 299999];
  const originalFetch = global.fetch;
  let requestedUrl;
  global.fetch = async url => {
    requestedUrl = new URL(url);
    return { ok: true, json: async () => rows };
  };
  try {
    const candles = await marketData.getBinanceCandles('BTC', start, 5);
    assert.equal(requestedUrl.hostname, 'data-api.binance.vision');
    assert.equal(requestedUrl.searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(requestedUrl.searchParams.get('interval'), '5m');
    assert.equal(requestedUrl.searchParams.get('endTime'), String(start - 1));
    assert.equal(candles.length, 5);
    assert.ok(candles.every(candle => candle.closeTime < start));
  } finally {
    global.fetch = originalFetch;
  }
});

test('Binance candle loader rejects unsupported assets', async () => {
  await assert.rejects(marketData.getBinanceCandles('SOL', 1_800_000_000_000, 5), /Unsupported candle asset/);
});

test('Gamma market loader supports all four requested assets and maps UP/DOWN tokens', async () => {
  const start = 1_800_000_000_000;
  const originalFetch = global.fetch;
  let requestedSlug = null;
  global.fetch = async url => {
    requestedSlug = new URL(url).searchParams.get('slug');
    return {
      ok: true,
      json: async () => [{
        id: 'market-id',
        question: 'Asset Up or Down',
        outcomes: '["Up","Down"]',
        clobTokenIds: '["up-token","down-token"]',
      }],
    };
  };
  try {
    for (const asset of ['BTC', 'ETH', 'SOL', 'DOGE']) {
      const market = await marketData.getAssetMarket(asset, start, 300_000);
      assert.equal(requestedSlug, `${asset.toLowerCase()}-updown-5m-${Math.floor(start / 1000)}`);
      assert.equal(market.asset, asset);
      assert.deepEqual(market.tokens, { UP: 'up-token', DOWN: 'down-token' });
    }
  } finally {
    global.fetch = originalFetch;
  }
});

test('Polymarket price-to-beat lookup requires BTC Chainlink TWAP rules and the exact window', async () => {
  const start = 1_800_000_000_000;
  const now = start + 20_000;
  const originalFetch = global.fetch;
  let requestedUrl;
  global.fetch = async url => {
    requestedUrl = new URL(url);
    return {
      ok: true,
      json: async () => ({ openPrice: '101234.56', timestamp: now }),
    };
  };
  try {
    const reference = await marketData.getBtcPriceToBeat({
      start,
      end: start + 300_000,
      raw: {
        description: 'Bitcoin price is resolved from Chainlink using a 60 second TWAP.',
        resolutionSource: 'Chainlink 60-second TWAP',
      },
    }, now);
    assert.equal(requestedUrl.origin, 'https://polymarket.com');
    assert.equal(requestedUrl.pathname, '/api/crypto/crypto-price');
    assert.equal(requestedUrl.searchParams.get('symbol'), 'BTC');
    assert.equal(requestedUrl.searchParams.get('eventStartTime'), new Date(start).toISOString());
    assert.equal(requestedUrl.searchParams.get('variant'), 'fiveminute');
    assert.equal(reference.price, 101234.56);
    assert.equal(reference.referenceTimestamp, start);
    assert.equal(reference.source, 'POLYMARKET_CHAINLINK_OPEN_REFERENCE');
  } finally {
    global.fetch = originalFetch;
  }
});

test('price-to-beat lookup fails closed for unsupported resolution rules or stale references', async () => {
  const start = 1_800_000_000_000;
  const market = {
    start,
    end: start + 300_000,
    raw: { description: 'Bitcoin price from Chainlink TWAP', resolutionSource: '60-second TWAP' },
  };
  await assert.rejects(
    marketData.getBtcPriceToBeat({
      ...market,
      raw: { description: 'Bitcoin price from an unsupported oracle', resolutionSource: '60-second TWAP' },
    }, start + 10_000),
    /Unsupported BTC market resolution rules/,
  );

  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ openPrice: '101234.56', timestamp: start - 100_000 }),
  });
  try {
    await assert.rejects(
      marketData.getBtcPriceToBeat(market, start + 10_000),
      /Missing or stale official BTC opening reference/,
    );
  } finally {
    global.fetch = originalFetch;
  }
});
