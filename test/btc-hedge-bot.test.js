'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BtcHedgeBot,
  STRATEGY,
  calculateGapFromCandles,
  maxLeverageForNotional,
} = require('../btc-hedge-bot');

const INSTRUMENT = {
  instrument_id: 6,
  symbol: 'BTC-USD',
  base_asset: 'BTC',
  instrument_type: 'perpetual',
  category: 'crypto',
  close_only: false,
  post_only: false,
  max_leverage: 50,
  quantity_decimals: 5,
  price_decimals: 1,
  min_notional: '10',
  funding_interval: '1h',
  risk_tiers: [
    { lower_bound: '0', max_leverage: 50 },
    { lower_bound: '250000', max_leverage: 25 },
    { lower_bound: '1000000', max_leverage: 20 },
  ],
};

function makeFixture() {
  let now = 1_800_000_000_000;
  let mark = 50_000;
  let range = 100;
  let sequence = 0;
  const clock = {
    now: () => now,
    advance(ms = 5_000) { now += ms; },
    setMark(value) { mark = value; now += 5_000; },
    setRange(value) { range = value; },
  };
  const api = {
    instruments: async () => [INSTRUMENT],
    fees: async () => ({
      fee_schedule: [{
        instrument_type: 'perpetual',
        category: 'crypto',
        tiers: [{
          min_volume_30d: '0',
          maker_fee_rate: '0.0002',
          taker_fee_rate: '0.0005',
        }],
      }],
    }),
    tickers: async () => [{
      instrument_id: 6,
      symbol: 'BTC-USD',
      mark_price: String(mark),
      index_price: String(mark),
      timestamp: now,
      funding_rate: '0.0001',
      next_funding: now + 3_600_000,
    }],
    book: async (id) => ({
      instrument_id: id,
      timestamp: now,
      sequence: ++sequence,
      bids: [[mark - 0.1, 100], [mark - 0.2, 100]],
      asks: [[mark + 0.1, 100], [mark + 0.2, 100]],
    }),
  };
  const referenceApi = {
    candles: async (_coin, interval, at, count) => {
      assert.equal(interval, '5m');
      assert.equal(count, 4);
      return [0, 1, 2].map((index) => {
        const start = at - 15 * 60_000 + index * 5 * 60_000;
        return {
          t: start,
          T: start + 5 * 60_000 - 1,
          h: String(50_000 + range),
          l: '50000',
          c: '50050',
        };
      });
    },
  };
  const bot = new BtcHedgeBot({ api, referenceApi, clock: clock.now });
  return { bot, api, clock };
}

test('strategy is BTC-only, paper-only, cross-margin at 50x with 1% paired margin', () => {
  assert.equal(STRATEGY.asset, 'BTC');
  assert.equal(STRATEGY.mode, 'PAPER ONLY');
  assert.equal(STRATEGY.leverage, 50);
  assert.equal(STRATEGY.marginMode, 'CROSS');
  assert.equal(STRATEGY.roundMarginFraction, 0.01);
  assert.equal(STRATEGY.pairedSideFraction, 0.5);
});

test('trailing candle range is absolute, recent, and rounded up to market tick size', () => {
  const now = 1_800_000_000_000;
  const candles = [0, 1, 2].map((index) => {
    const start = now - 15 * 60_000 + index * 5 * 60_000;
    return { t: start, T: start + 5 * 60_000 - 1, h: '50100.04', l: '50000', c: '50050' };
  });
  const result = calculateGapFromCandles(candles, now, 1);
  assert.equal(result.gapUsd, 100.1);
  assert.equal(result.candleCount, 3);
  assert.equal(result.source, STRATEGY.gapSource);
  assert.throws(() => calculateGapFromCandles([], now, 1), /Need at least 3/);
});

test('BTC risk tier blocks 50x once notional reaches the 250k lower bound', () => {
  assert.equal(maxLeverageForNotional(INSTRUMENT, 249_999), 50);
  assert.equal(maxLeverageForNotional(INSTRUMENT, 250_000), 25);
});

test('starts immediately with a fresh paired hedge and locks the gap for the round', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  const state = bot.snapshot();
  assert.equal(state.status, 'running');
  assert.equal(state.strategy.id, STRATEGY.id);
  assert.equal(state.positions.length, 2);
  assert.deepEqual(state.positions.map((p) => p.direction).sort(), ['LONG', 'SHORT']);
  assert.equal(state.round.phase, 'HEDGED');
  assert.equal(state.round.gapUsd, 100);
  assert.equal(state.round.baseMarginTotal, 50);
  assert.equal(state.round.baseMarginPerSide, 25);
  assert.equal(state.account.initialMargin > 49 && state.account.initialMargin < 51, true);
  assert.equal(state.trades.length, 2);

  clock.setRange(250);
  clock.setMark(50_050);
  await bot.tick();
  assert.equal(bot.state.round.gapUsd, 100);
});

test('first break adds one unit, reversal doubles the side, and TP starts a new round', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  const firstRoundId = bot.state.round.id;

  clock.setMark(50_125);
  await bot.tick();
  assert.equal(bot.state.round.phase, 'DIRECTIONAL');
  assert.equal(bot.state.round.activeDirection, 'LONG');
  assert.equal(bot.state.round.activeUnits, 2);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].direction, 'LONG');
  assert.equal(bot.state.round.targetPrice, 50_200);
  assert.equal(bot.state.round.reversalPrice, 50_000);

  clock.setMark(49_950);
  await bot.tick();
  assert.equal(bot.state.round.activeDirection, 'SHORT');
  assert.equal(bot.state.round.activeUnits, 4);
  assert.equal(bot.state.round.reversalCount, 1);
  assert.equal(bot.state.round.targetPrice, 49_900);
  assert.equal(bot.state.round.reversalPrice, 50_100);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].direction, 'SHORT');

  clock.setRange(200);
  clock.setMark(49_900);
  await bot.tick();
  assert.equal(bot.state.completedRounds.length, 1);
  assert.equal(bot.state.completedRounds[0].id, firstRoundId);
  assert.equal(bot.state.completedRounds[0].status, 'TAKE_PROFIT_COMPLETE');
  assert.equal(bot.state.round.id, 'btc-round-2');
  assert.equal(bot.state.round.gapUsd, 200);
  assert.equal(bot.state.round.phase, 'HEDGED');
  assert.equal(bot.state.positions.length, 2);
  assert.equal(bot.state.account.closedNetEquity < 5000, true);
  assert.equal(bot.state.round.baseEquity, bot.state.account.closedNetEquity);
});

test('an unaffordable double reversal leaves the current side open and blocks further doubling', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_100);
  await bot.tick();
  const longBefore = bot.state.positions.find((p) => p.direction === 'LONG');
  assert.equal(longBefore.units, 2);

  bot.state.account.cash = 50;
  clock.setMark(50_000);
  await bot.tick();
  assert.equal(bot.state.round.reversalBlocked, true);
  assert.equal(bot.state.round.blockedReason, 'insufficient shared cross margin');
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].direction, 'LONG');
  assert.equal(bot.state.positions[0].units, 2);
  assert.match(bot.state.round.lastDecision, /keeping the current LONG position/);
});

test('funding settlements are counted once and included in the open round', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  const before = bot.state.account.fundingPnl;
  const deadline = bot.state.positions[0].fundingQuote.deadline;
  const advance = deadline - clock.now() + 1;
  clock.advance(advance);
  await bot.tick();
  const afterFirst = bot.state.account.fundingPnl;
  await bot.tick();
  assert.notEqual(afterFirst, before);
  assert.equal(bot.state.account.fundingPnl, afterFirst);
  assert.equal(bot.state.round.fundingPnl, afterFirst);
});
