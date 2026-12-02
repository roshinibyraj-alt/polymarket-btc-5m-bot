'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PerpsTrendBot, STRATEGY } = require('../trend-bot');
const { PerpsPaperStore } = require('../perps-paper-store');

function buildCandles({ now, interval, count, startClose, step, spread = 0.05, finalClose = null }) {
  const boundary = Math.floor(now / interval) * interval;
  const lastStart = boundary - interval;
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

function makeFixture() {
  let now = 2_000_000_000_000;
  let sequence = 0;
  const specs = [
    {
      id: 1, symbol: 'AAA', direction: 'LONG',
      five: buildCandles({ now, interval: 300_000, count: 30, startClose: 100, step: 0.1 }),
      fifteen: buildCandles({ now, interval: 900_000, count: 55, startClose: 90, step: 0.2 }),
    },
    {
      id: 2, symbol: 'BBB', direction: 'SHORT',
      five: buildCandles({ now, interval: 300_000, count: 30, startClose: 110, step: -0.1 }),
      fifteen: buildCandles({ now, interval: 900_000, count: 55, startClose: 110, step: -0.2 }),
    },
  ];
  const references = Object.fromEntries(specs.map((item) =>
    [item.symbol, Number(item.five.at(-1).c)]));
  const prices = { ...references };
  const instruments = specs.map((item) => ({
    instrument_id: item.id,
    symbol: `${item.symbol}-USD`,
    base_asset: item.symbol,
    instrument_type: 'perpetual',
    category: 'crypto',
    close_only: false,
    post_only: false,
    max_leverage: 20,
    quantity_decimals: 4,
    price_decimals: 3,
    min_notional: '10',
    fee_override: null,
    funding_interval: '1h',
  }));
  const api = {
    instruments: async () => instruments,
    fees: async () => ({ fee_schedule: [{
      category: 'crypto',
      instrument_type: 'perpetual',
      maker_fee_rate: '0.0002',
      taker_fee_rate: '0.0005',
      tiers: [{ min_volume_30d: '0', maker_fee_rate: '0.0002', taker_fee_rate: '0.0005' }],
    }] }),
    tickers: async () => instruments.map((item) => ({
      instrument_id: item.instrument_id,
      symbol: item.symbol,
      mark_price: String(prices[item.base_asset]),
      timestamp: now,
      funding_rate: '0',
      next_funding: now + 60 * 60 * 1000,
    })),
    book: async (instrumentId) => {
      sequence += 1;
      const instrument = instruments.find((row) => row.instrument_id === instrumentId);
      const price = prices[instrument.base_asset];
      return {
        instrument_id: instrumentId,
        timestamp: now,
        sequence,
        bids: [[price - 0.02, 1000], [price - 0.05, 1000]],
        asks: [[price + 0.02, 1000], [price + 0.05, 1000]],
      };
    },
  };
  const referenceApi = {
    marketSnapshot: async () => [
      { universe: specs.map((item) => ({ name: item.symbol })) },
      specs.map((item) => ({
        markPx: String(references[item.symbol]),
        prevDayPx: '100',
      })),
    ],
    candles: async (coin, interval) => {
      const item = specs.find((row) => row.symbol === coin);
      return interval === '5m' ? item.five : item.fifteen;
    },
  };
  const bot = new PerpsTrendBot({ api, referenceApi, clock: () => now });
  return {
    bot,
    api,
    referenceApi,
    specs,
    clock: {
      now: () => now,
      advance: (ms = 5000) => { now += ms; },
      prices,
    },
  };
}

test('closed 15m trend and 5m breakout open one correctly sized long and short', async () => {
  const { bot } = makeFixture();
  await bot.initialize();
  await bot.tick();

  assert.equal(bot.state.positions.length, 2);
  const long = bot.state.positions.find((position) => position.symbol === 'AAA-USD');
  const short = bot.state.positions.find((position) => position.symbol === 'BBB-USD');
  assert.equal(STRATEGY.marginMode, 'CROSS');
  assert.equal(long.direction, 'LONG');
  assert.equal(short.direction, 'SHORT');
  assert.equal(long.ema20_15m > long.ema50_15m, true);
  assert.equal(short.ema20_15m < short.ema50_15m, true);
  assert.ok(long.atr5m > 0);
  assert.ok(short.atr5m > 0);
  assert.ok(long.stopPrice < long.entryPrice);
  assert.ok(short.stopPrice > short.entryPrice);
  assert.ok(long.initialRiskUsd <= STRATEGY.maxRiskPerPositionUsd);
  assert.ok(short.initialRiskUsd <= STRATEGY.maxRiskPerPositionUsd);
  assert.equal(bot.snapshot().account.openStopRiskUsd <= STRATEGY.maxOpenRiskUsd, true);
  assert.equal(bot.snapshot().account.marginMode, 'CROSS');
  assert.ok(Math.abs(long.entryNotional - 625) < 1);
  assert.ok(Math.abs(short.margin - 125) < 1);
  assert.equal(bot.state.trend.longSignalCount, 1);
  assert.equal(bot.state.trend.shortSignalCount, 1);
});

test('compounding scales notional, margin and risk directly from closed net equity without bounds', async () => {
  const { bot } = makeFixture();
  await bot.initialize();
  const cases = [
    { equity: 5500, multiplier: 1.1, notional: 687.5, margin: 137.5, perPositionRisk: 27.5, totalRisk: 275 },
    { equity: 4500, multiplier: 0.9, notional: 562.5, margin: 112.5, perPositionRisk: 22.5, totalRisk: 225 },
    { equity: 30000, multiplier: 6, notional: 3750, margin: 750, perPositionRisk: 150, totalRisk: 1500 },
    { equity: 1000, multiplier: 0.2, notional: 125, margin: 25, perPositionRisk: 5, totalRisk: 50 },
  ];
  for (const item of cases) {
    bot.state.account.closedNetEquity = item.equity;
    const sizing = bot.sizingTerms();
    assert.equal(sizing.sizeMultiplier, item.multiplier);
    assert.ok(Math.abs(sizing.notionalPerUnit - item.notional) < 1e-9);
    assert.ok(Math.abs(sizing.marginPerUnit - item.margin) < 1e-9);
    assert.ok(Math.abs(sizing.maxRiskPerPositionUsd - item.perPositionRisk) < 1e-9);
    assert.ok(Math.abs(sizing.maxOpenStopRiskUsd - item.totalRisk) < 1e-9);
  }
  bot.state.account.closedNetEquity = 0;
  assert.equal(bot.sizingTerms().sizeMultiplier, 0);
  assert.equal(bot.sizingTerms().notionalPerUnit, 0);
});

test('new entries use the updated closed-equity unit while positions remain shared cross-margin', async () => {
  const { bot } = makeFixture();
  await bot.initialize();
  bot.state.account.closedNetPnl = 500;
  bot.state.account.closedNetEquity = 5500;
  bot.state.account.cash = 5500;
  await bot.tick();

  assert.equal(bot.state.positions.length, 2);
  for (const position of bot.state.positions) {
    assert.ok(Math.abs(position.entryNotional - 687.5) < 1);
    assert.ok(Math.abs(position.margin - 137.5) < 0.2);
  }
  const account = bot.snapshot().account;
  assert.equal(account.sizeMultiplier, 1.1);
  assert.equal(account.marginMode, 'CROSS');
  assert.ok(Math.abs(account.maxOpenStopRiskUsd - 275) < 1e-9);
});

test('the 5m trend bot does not rank entries by 24-hour gainers or losers', async () => {
  const { bot } = makeFixture();
  await bot.initialize();
  await bot.tick();
  assert.equal('rankings' in bot.state, false);
  assert.equal(bot.state.strategyId, STRATEGY.id);
  assert.match(bot.state.positions.find((position) => position.direction === 'LONG').lastDecision,
    /15m trend and closed 5m breakout/);
});

test('stop moves through fee-adjusted breakeven and trailing exit closes on fresh book', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  const position = bot.state.positions.find((item) => item.direction === 'LONG');
  const initialEntry = position.entryPrice;
  clock.prices.AAA = initialEntry + (position.atr5mPercent * initialEntry * 5);
  clock.advance();
  await bot.tick();
  assert.equal(position.breakevenActivated, true);
  assert.ok(position.stopPrice > initialEntry);
  assert.equal(bot.state.account.closedNetEquity, STRATEGY.startingCapital,
    'unrealized gains must not change the compounding base');
  position.fundingPnl = 1.23;
  bot.state.account.fundingPnl = 1.23;
  bot.state.account.cash += 1.23;

  clock.prices.AAA = position.stopPrice - 0.05;
  clock.advance();
  await bot.tick();
  assert.equal(bot.state.positions.some((item) => item.id === position.id), false);
  assert.ok(bot.state.trades.some((trade) => trade.id === `${position.id}-closed`
    && trade.exitReason === 'TRAILING_STOP'));
  const closed = bot.state.trades.find((trade) => trade.id === `${position.id}-closed`);
  assert.ok(Math.abs(closed.netPnl - (closed.grossPnl - closed.fees + closed.fundingPnl)) < 1e-9);
  assert.equal(closed.fundingPnl, 1.23);
  assert.equal(bot.state.account.closedNetPnl, closed.netPnl);
  assert.equal(bot.state.account.closedNetEquity, STRATEGY.startingCapital + closed.netPnl);
  assert.equal(bot.sizingTerms().sizeMultiplier,
    bot.state.account.closedNetEquity / STRATEGY.startingCapital);
});

test('fresh paper store restores the trend strategy ledger without changing its schema', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'trend-ledger-'));
  try {
    const store = new PerpsPaperStore(path.join(directory, 'trend.json'));
    const first = new PerpsTrendBot({ api: {}, referenceApi: {}, store, clock: () => 123 });
    await first.initialize();
    await store.save(first.state);
    const loaded = await store.load();
    const second = new PerpsTrendBot({ api: {}, referenceApi: {}, store, clock: () => 124 });
    await second.initialize();
    assert.equal(loaded.strategyId, STRATEGY.id);
    assert.equal(second.state.account.cash, STRATEGY.startingCapital);
    assert.equal(second.state.positions.length, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
