'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BtcHedgeBot,
  STRATEGY,
  calculateGapFromCandles,
  migratePreviousStrategyState,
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
  let range = 1000;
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
  return { bot, api, referenceApi, clock };
}

test('strategy is BTC-only, paper-only, cross-margin at 50x with one-sided 1% margin', () => {
  assert.equal(STRATEGY.asset, 'BTC');
  assert.equal(STRATEGY.mode, 'PAPER ONLY');
  assert.equal(STRATEGY.leverage, 50);
  assert.equal(STRATEGY.marginMode, 'CROSS');
  assert.equal(STRATEGY.roundMarginFraction, 0.01);
  assert.equal(STRATEGY.gapFraction, 0.5);
  assert.equal(STRATEGY.gapRefreshIntervalMs, 5 * 60_000);
  assert.equal(STRATEGY.costCoverageMultiple, 2);
  assert.equal(STRATEGY.netProfitTargetPercent, 0.25);
  assert.equal(STRATEGY.stuckExitDelayMs, 2 * 60 * 60_000);
  assert.equal(STRATEGY.stuckExitNetTargetUsd, 200);
});

test('trailing candle range is absolute, recent, and rounded up to market tick size', () => {
  const now = 1_800_000_000_000;
  const candles = [0, 1, 2].map((index) => {
    const start = now - 15 * 60_000 + index * 5 * 60_000;
    return { t: start, T: start + 5 * 60_000 - 1, h: '50100.04', l: '50000', c: '50050' };
  });
  const result = calculateGapFromCandles(candles, now, 1);
  assert.equal(result.gapUsd, 50.1);
  assert.ok(Math.abs(result.rawRangeUsd - 100.04) < 1e-6);
  assert.equal(result.candleCount, 3);
  assert.equal(result.source, STRATEGY.gapSource);
  assert.throws(() => calculateGapFromCandles([], now, 1), /Need at least 3/);
});

test('BTC risk tier blocks 50x once notional reaches the 250k lower bound', () => {
  assert.equal(maxLeverageForNotional(INSTRUMENT, 249_999), 50);
  assert.equal(maxLeverageForNotional(INSTRUMENT, 250_000), 25);
});

test('waits for the first one-gap move and opens one full-size side only', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  const state = bot.snapshot();
  assert.equal(state.status, 'running');
  assert.equal(state.strategy.id, STRATEGY.id);
  assert.equal(state.positions.length, 0);
  assert.equal(state.round.phase, 'WAITING_ENTRY');
  assert.equal(state.round.gapUsd, 500);
  assert.equal(state.round.baseMarginTotal, 50);
  assert.equal(state.round.baseMarginPerSide, 50);
  assert.equal(state.round.baseUnitNotional, 2500);
  assert.equal(state.trades.length, 0);

  clock.setMark(50_500);
  await bot.tick();
  assert.equal(bot.state.round.phase, 'DIRECTIONAL');
  assert.equal(bot.state.round.activeDirection, 'LONG');
  assert.equal(bot.state.round.activeUnits, 1);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].direction, 'LONG');
  const account = bot.snapshot().account;
  assert.ok(account.initialMargin > 49 && account.initialMargin < 51);
  assert.equal(bot.state.trades.length, 1);

  clock.setMark(49_500);
  await bot.tick();
  assert.equal(bot.state.round.activeDirection, 'SHORT');
  assert.equal(bot.state.round.activeUnits, 2);
  assert.equal(bot.state.positions.length, 2);
  assert.deepEqual(bot.state.positions.map((position) => position.direction), ['LONG', 'SHORT']);
});

test('adverse reversals retain prior legs and TP closes the whole round only after its net target', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  const firstRoundId = bot.state.round.id;

  clock.setMark(50_500);
  await bot.tick();
  assert.equal(bot.state.round.phase, 'DIRECTIONAL');
  assert.equal(bot.state.round.activeDirection, 'LONG');
  assert.equal(bot.state.round.activeUnits, 1);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].direction, 'LONG');
  assert.equal(bot.state.round.activeEntryMark, 50_500);
  assert.equal(bot.state.round.targetPrice, 51_000);
  assert.equal(bot.state.round.reversalPrice, 50_000);

  clock.setMark(50_000);
  await bot.tick();
  assert.equal(bot.state.round.activeDirection, 'SHORT');
  assert.equal(bot.state.round.activeUnits, 2);
  assert.equal(bot.state.round.reversalCount, 1);
  assert.equal(bot.state.round.targetPrice, 49_500);
  assert.equal(bot.state.round.reversalPrice, 50_500);
  assert.equal(bot.state.positions.length, 2);
  assert.deepEqual(bot.state.positions.map((position) => [position.direction, position.units]), [
    ['LONG', 1],
    ['SHORT', 2],
  ]);
  assert.equal(bot.state.round.activePositionId, bot.state.positions[1].id);
  assert.equal(bot.state.round.realizedGross, 0);
  assert.equal(bot.state.trades.filter((trade) => trade.action === 'CLOSE').length, 0);

  clock.setMark(49_500);
  await bot.tick();
  assert.equal(bot.state.round.id, firstRoundId);
  assert.equal(bot.state.positions.length, 2);
  assert.equal(bot.state.round.takeProfitProfitCheck.passed, false);
  assert.equal(bot.state.trades.filter((trade) => trade.action === 'CLOSE').length, 0);

  clock.setMark(48_900);
  await bot.tick();
  assert.equal(bot.state.completedRounds.length, 1);
  assert.equal(bot.state.completedRounds[0].id, firstRoundId);
  assert.equal(bot.state.completedRounds[0].status, 'TAKE_PROFIT_COMPLETE');
  assert.equal(bot.state.completedRounds[0].takeProfitProfitCheck.passed, true);
  assert.ok(
    bot.state.completedRounds[0].netPnl
      >= bot.state.completedRounds[0].takeProfitProfitCheck.requiredNetProfit,
  );
  assert.equal(bot.state.round.id, 'btc-round-2');
  assert.equal(bot.state.round.gapUsd, 500);
  assert.equal(bot.state.round.phase, 'DIRECTIONAL');
  assert.equal(bot.state.round.activeDirection, 'LONG');
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].direction, 'LONG');
  assert.equal(bot.state.account.closedNetEquity > 5000, true);
  assert.equal(bot.state.round.baseEquity, bot.state.account.closedNetEquity);
});

test('a gap touch cannot close or restart until whole-round net clears 0.25% of current notional', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();

  const firstRoundId = bot.state.round.id;
  const previousLoss = 100;
  bot.state.round.realizedGross -= previousLoss;
  bot.state.account.realizedPnl -= previousLoss;
  bot.state.account.cash -= previousLoss;

  clock.setMark(51_000);
  await bot.tick();
  assert.equal(bot.state.round.id, firstRoundId);
  assert.equal(bot.state.round.phase, 'DIRECTIONAL');
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.round.takeProfitProfitCheck.passed, false);
  assert.ok(
    bot.state.round.takeProfitProfitCheck.projectedRoundNetPnl
      < bot.state.round.takeProfitProfitCheck.requiredNetProfit,
  );
  assert.match(bot.state.round.lastDecision, /projected round net/);

  bot.state.round.realizedGross += previousLoss;
  bot.state.account.realizedPnl += previousLoss;
  bot.state.account.cash += previousLoss;
  clock.advance();
  await bot.tick();
  assert.equal(bot.state.completedRounds[0].id, firstRoundId);
  assert.equal(bot.state.completedRounds[0].takeProfitProfitCheck.passed, true);
  assert.ok(
    bot.state.completedRounds[0].netPnl
      >= bot.state.completedRounds[0].takeProfitProfitCheck.requiredNetProfit,
  );
  assert.equal(bot.state.round.id, 'btc-round-2');
  assert.equal(bot.state.round.activeDirection, 'SHORT');
});

test('each new reversal doubles the latest leg while preserving every earlier leg', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();

  clock.setMark(50_500);
  await bot.tick();
  clock.setMark(50_000);
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  clock.setMark(50_000);
  await bot.tick();

  assert.equal(bot.state.round.activeDirection, 'SHORT');
  assert.equal(bot.state.round.activeUnits, 8);
  assert.equal(bot.state.positions.length, 4);
  assert.deepEqual(bot.state.positions.map((position) => [position.direction, position.units]), [
    ['LONG', 1],
    ['SHORT', 2],
    ['LONG', 4],
    ['SHORT', 8],
  ]);
  assert.equal(bot.state.round.reversalCount, 3);
  assert.equal(bot.state.round.realizedGross, 0);
  assert.equal(bot.state.trades.filter((trade) => trade.action === 'CLOSE').length, 0);
});

test('combined take-profit checks shared book depth before closing any retained leg', async () => {
  const { bot, api, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  clock.setMark(50_000);
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  const firstRoundId = bot.state.round.id;

  let sequence = 0;
  let shallow = true;
  api.book = async (instrumentId) => {
    sequence += 1;
    return {
      instrument_id: instrumentId,
      timestamp: clock.now(),
      sequence,
      bids: shallow ? [[51_399.9, 0.1], [51_399.8, 0.1]] : [[51_399.9, 100]],
      asks: [[51_400.1, 100]],
    };
  };
  clock.setMark(51_400);
  await bot.tick();
  assert.equal(bot.state.round.id, firstRoundId);
  assert.equal(bot.state.positions.length, 3);
  assert.equal(bot.state.trades.filter((trade) =>
    trade.roundId === firstRoundId && trade.action === 'CLOSE').length, 0);
  assert.match(bot.state.round.lastDecision, /waiting for sufficient fresh depth/);

  shallow = false;
  clock.advance();
  await bot.tick();
  assert.equal(bot.state.completedRounds[0].id, firstRoundId);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.round.activeDirection, 'SHORT');
  assert.equal(bot.state.trades.filter((trade) =>
    trade.roundId === firstRoundId && trade.action === 'CLOSE').length, 3);
});

test('the round snapshot reports aggregate net and the target across retained legs', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  clock.setMark(50_000);
  await bot.tick();

  const state = bot.snapshot();
  const roundNotional = state.positions.reduce((sum, position) => sum + position.notional, 0);
  assert.equal(state.positions.length, 2);
  assert.ok(Math.abs(state.round.openNotional - roundNotional) < 1e-9);
  assert.ok(Math.abs(state.round.requiredNetProfit - roundNotional * 0.0025) < 1e-9);
  assert.ok(Number.isFinite(state.round.liveNetPnl));
});

test('restart restores multiple legs and keeps the active doubled leg without resetting history', async () => {
  const { bot, api, referenceApi, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  clock.setMark(50_000);
  await bot.tick();
  const saved = structuredClone(bot.state);
  const activeId = saved.round.activePositionId;
  saved.round.activePositionId = null;
  const store = {
    async load() { return structuredClone(saved); },
    async save() {},
  };
  const restored = new BtcHedgeBot({ api, referenceApi, store, clock: clock.now });
  await restored.initialize();

  assert.equal(restored.state.positions.length, 2);
  assert.equal(restored.state.round.activeDirection, 'SHORT');
  assert.equal(restored.state.round.activePositionId, activeId);
  assert.equal(restored.state.round.activeUnits, 2);
  assert.equal(restored.state.historyReset.requestId, saved.historyReset.requestId);
  assert.equal(restored.state.trades.length, saved.trades.length);
  assert.equal(restored.state.account.cash, saved.account.cash);
});

test('an unaffordable double reversal leaves the current side open', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  const longBefore = bot.state.positions.find((p) => p.direction === 'LONG');
  assert.equal(longBefore.units, 1);

  bot.state.account.cash = 1;
  clock.setMark(50_000);
  await bot.tick();
  assert.equal(bot.state.round.reversalBlocked, true);
  assert.equal(bot.state.round.blockedReason, 'insufficient shared cross margin');
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].direction, 'LONG');
  assert.equal(bot.state.positions[0].units, 1);
  assert.match(bot.state.round.lastDecision, /all existing positions and targets remain unchanged/);
  assert.equal(bot.state.round.stuckExit.maxSizeReachedAt, clock.now());
  assert.equal(bot.state.round.stuckExit.status, 'WAITING_TWO_HOURS');
});

test('two-hour maximum-size exit harvests net-green legs and records their realized P&L', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  clock.setMark(50_000);
  await bot.tick();

  const roundId = bot.state.round.id;
  bot.state.round.reversalBlocked = true;
  bot.state.round.blockedReason = 'BTC risk tier no longer supports 50×';
  bot.state.round.stuckExit.maxSizeReachedAt = clock.now();
  bot.state.round.stuckExit.maxSizeReachedReason = bot.state.round.blockedReason;
  clock.setMark(50_600);
  await bot.tick();

  assert.equal(bot.state.round.id, roundId);
  assert.equal(bot.state.round.stuckExit.startedAt, null);
  assert.equal(bot.state.positions.length, 2);

  clock.advance(STRATEGY.stuckExitDelayMs);
  await bot.tick();
  assert.equal(bot.state.round.id, roundId);
  assert.equal(bot.state.round.stuckExit.status, 'HARVESTING_GREEN_LEGS');
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].direction, 'SHORT');
  assert.equal(bot.state.round.stuckExit.harvestedCount, 1);
  assert.ok(bot.state.round.stuckExit.harvestedNetPnl > 0);
  assert.equal(bot.snapshot().round.netProfitTargetType, 'STUCK_EXIT_NET_USD');
  assert.equal(bot.snapshot().round.requiredNetProfit, STRATEGY.stuckExitNetTargetUsd);
  const harvest = bot.state.trades.find((trade) => trade.exitReason === 'STUCK_GREEN_HARVEST');
  assert.ok(harvest);
  assert.ok(harvest.netPnl > 0);
  assert.equal(harvest.fillStatus, 'FULL_FILL');
});

test('two-hour exit closes all and restarts only when executable whole-round net reaches $200', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  const originalRoundId = bot.state.round.id;
  const position = bot.state.positions[0];
  position.quantity = 1;
  position.initialQuantity = 1;
  position.entryNotional = 49_700;
  position.entryPrice = 49_700;
  position.entryFee = 24.85;
  bot.state.round.fees = 24.85;
  bot.state.account.fees = 24.85;
  bot.state.account.cash = 5000 - 24.85;
  bot.state.round.activeEntryMark = 50_000;
  bot.state.round.targetPrice = 50_500;
  bot.state.round.reversalPrice = 49_500;
  bot.state.round.reversalBlocked = true;
  bot.state.round.blockedReason = 'BTC risk tier no longer supports 50×';
  bot.state.round.stuckExit.maxSizeReachedAt = clock.now() - STRATEGY.stuckExitDelayMs - 1;
  clock.setMark(50_000);
  await bot.tick();

  assert.equal(bot.state.completedRounds.length, 1);
  assert.equal(bot.state.completedRounds[0].id, originalRoundId);
  assert.equal(bot.state.completedRounds[0].status, 'STUCK_EXIT_COMPLETE');
  assert.ok(bot.state.completedRounds[0].netPnl >= STRATEGY.stuckExitNetTargetUsd);
  assert.equal(bot.state.round.id, 'btc-round-2');
  assert.equal(bot.state.round.phase, 'DIRECTIONAL');
  assert.equal(bot.state.round.activeDirection, 'SHORT');
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].direction, 'SHORT');
  assert.equal(bot.state.historyReset.requestId, 'polymarket-btc-rolling-range-double-reversal-reset-20261205-v1');
  assert.ok(bot.state.trades.some((trade) => trade.exitReason === 'STUCK_ROUND_NET_200'));
});

test('restart infers a missing maximum-size timer without resetting the active ledger', async () => {
  const { bot, api, referenceApi, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  const saved = bot.snapshot();
  saved.round.reversalBlocked = true;
  saved.round.blockedReason = 'BTC risk tier no longer supports 50×';
  saved.round.stuckExit.maxSizeReachedAt = null;
  saved.positions[0].lastAddAt = clock.now() - 3 * 60 * 60_000;
  const blockedAt = saved.positions[0].lastAddAt + 5_000;
  saved.events.unshift({
    timestamp: blockedAt,
    type: 'REVERSAL_BLOCKED',
    roundId: saved.round.id,
  });
  const savedTradeCount = saved.trades.length;
  const resetMarker = structuredClone(saved.historyReset);
  const restored = new BtcHedgeBot({
    api,
    referenceApi,
    clock: clock.now,
    store: { load: async () => saved, save: async () => {} },
  });
  await restored.initialize();

  assert.equal(restored.state.positions.length, 1);
  assert.equal(restored.state.trades.length, savedTradeCount);
  assert.deepEqual(restored.state.historyReset, resetMarker);
  assert.equal(restored.state.round.stuckExit.maxSizeReachedAt, blockedAt);
  assert.equal(restored.state.round.stuckExit.maxSizeReachedInferred, true);
  assert.equal(restored.state.round.stuckExit.maxSizeReachedSource, 'SAVED_BLOCK_EVENT');
  assert.ok(restored.state.events.some((event) => event.type === 'MAX_SIZE_TIME_INFERRED'));
});

test('funding settlements are counted once and included in the open round', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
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

test('legacy v1 migration updates the gap and preserves history without opening a hedge', async () => {
  const { bot } = makeFixture();
  await bot.initialize();
  await bot.tick();
  const previous = structuredClone(bot.state);
  previous.strategyId = 'polymarket-btc-rolling-range-double-reversal-v1';
  previous.round.gapUsd = 1000;
  previous.round.gapRawRangeUsd = 1000;
  previous.round.upperTrigger = previous.round.anchorPrice + 1000;
  previous.round.lowerTrigger = previous.round.anchorPrice - 1000;
  const migrated = migratePreviousStrategyState(previous);
  assert.equal(migrated.strategyId, STRATEGY.id);
  assert.equal(migrated.round.gapUsd, 500);
  assert.equal(migrated.round.upperTrigger, migrated.round.anchorPrice + 500);
  assert.equal(migrated.round.lowerTrigger, migrated.round.anchorPrice - 500);
  assert.equal(migrated.round.phase, 'WAITING_ENTRY');
  assert.equal(migrated.positions.length, 0);
  assert.equal(migrated.strategyMigration.historyPreserved, true);
  assert.equal(migrated.strategyMigration.positionsPreserved, true);
  assert.equal(migrated.trades.length, previous.trades.length);
  assert.equal(migrated.account.cash, previous.account.cash);
  assert.equal(migrated.historyReset.requestId, previous.historyReset.requestId);
  assert.equal(migrated.events[0].type, 'SINGLE_SIDE_STRATEGY_MIGRATION');
});

test('v2 migration preserves an active position, quantity, trade history, and reset marker', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  const previous = structuredClone(bot.state);
  previous.strategyId = 'polymarket-btc-half-range-double-reversal-v2';
  const beforePosition = previous.positions.map((p) => [p.id, p.direction, p.quantity, p.entryPrice]);
  const beforeTrades = structuredClone(previous.trades);
  const migrated = migratePreviousStrategyState(previous);
  assert.equal(migrated.strategyId, STRATEGY.id);
  assert.equal(migrated.positions.length, 1);
  assert.deepEqual(
    migrated.positions.map((p) => [p.id, p.direction, p.quantity, p.entryPrice]),
    beforePosition,
  );
  assert.equal(migrated.positions[0].units, 1);
  assert.equal(migrated.round.activeDirection, 'LONG');
  assert.equal(migrated.round.targetPrice, migrated.round.activeEntryMark + migrated.round.gapUsd);
  assert.deepEqual(migrated.trades, beforeTrades);
  assert.equal(migrated.account.cash, previous.account.cash);
  assert.equal(migrated.historyReset.requestId, previous.historyReset.requestId);
  assert.equal(migrated.events[0].type, 'SINGLE_SIDE_STRATEGY_MIGRATION');
});

test('every 5-minute refresh updates the active gap and target even below the cost benchmark', async () => {
  const { bot, api, referenceApi, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  assert.equal(bot.state.round.targetPrice, 51_000);
  clock.advance(5 * 60_000);
  clock.setRange(10);
  await bot.tick();
  assert.equal(bot.state.round.gapUsd, 5);
  assert.equal(bot.state.round.targetPrice, 50_505);
  assert.equal(bot.state.round.reversalPrice, 50_495);
  assert.equal(bot.state.round.tradingPaused, false);
  assert.equal(bot.state.round.costCheck.viable, false);
  assert.match(bot.state.round.lastDecision, /advisory only; strategy actions continue/);
});

test('below-benchmark cost estimates do not block the first entry or a double-size reversal', async () => {
  const { bot, clock } = makeFixture();
  clock.setRange(10);
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_005);
  await bot.tick();
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.round.activeDirection, 'LONG');
  assert.equal(bot.state.round.costCheck.viable, false);
  assert.equal(bot.state.round.tradingPaused, false);

  clock.setMark(50_000);
  await bot.tick();
  assert.equal(bot.state.positions.length, 2);
  assert.equal(bot.state.round.activeDirection, 'SHORT');
  assert.equal(bot.state.round.activeUnits, 2);
  assert.equal(bot.state.round.reversalCount, 1);
  assert.equal(bot.state.round.costCheck.viable, false);
  assert.equal(bot.state.round.tradingPaused, false);
  assert.ok(bot.state.trades.some((trade) => trade.action === 'REVERSE_OPEN'));
});

test('gap refresh evaluates cost coverage across every retained leg, not the first same-side leg', async () => {
  const { bot, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  clock.setMark(50_000);
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();

  const active = bot.state.positions.find((position) =>
    position.id === bot.state.round.activePositionId);
  const olderLong = bot.state.positions.find((position) =>
    position.direction === 'LONG' && position.id !== active.id);
  assert.ok(active);
  assert.ok(olderLong);
  assert.equal(bot.state.round.activeDirection, 'LONG');

  olderLong.entryPrice = 50_700;
  active.entryPrice = 50_300;
  for (const position of bot.state.positions.filter((row) => row.direction === 'SHORT')) {
    position.entryPrice = 51_000;
  }
  bot.state.round.fees = 0;
  bot.state.round.realizedGross = 0;
  bot.state.round.fundingPnl = 0;

  clock.advance(5 * 60_000);
  clock.setRange(200);
  clock.setMark(50_500);
  await bot.tick();

  assert.equal(bot.state.round.tradingPaused, false);
  assert.equal(bot.state.round.gapUsd, 100);
  assert.equal(bot.state.round.targetPrice, 50_600);
  assert.equal(bot.state.round.costCheck.positionCount, 3);
  assert.ok(bot.state.round.costCheck.grossTargetPnl > 0);
  assert.equal(bot.state.round.costCheck.viable, true);
});

test('startup migrates a v2 ledger without resetting the active BTC position', async () => {
  const { bot, api, referenceApi, clock } = makeFixture();
  await bot.initialize();
  await bot.tick();
  clock.setMark(50_500);
  await bot.tick();
  const saved = structuredClone(bot.state);
  saved.strategyId = 'polymarket-btc-half-range-double-reversal-v2';
  const beforePosition = saved.positions.map((p) => [p.id, p.direction, p.quantity, p.entryPrice]);
  const beforeTrades = saved.trades.length;
  let stored = saved;
  const store = {
    load: async () => structuredClone(stored),
    save: async (state) => { stored = structuredClone(state); },
  };
  const upgraded = new BtcHedgeBot({ api, referenceApi, clock: clock.now, store });
  await upgraded.initialize();
  assert.equal(upgraded.state.strategyId, STRATEGY.id);
  assert.equal(upgraded.state.round.phase, 'DIRECTIONAL');
  assert.deepEqual(
    upgraded.state.positions.map((p) => [p.id, p.direction, p.quantity, p.entryPrice]), beforePosition,
  );
  assert.equal(upgraded.state.trades.length, beforeTrades);
  assert.equal(upgraded.state.historyReset.requestId, saved.historyReset.requestId);
  assert.equal(upgraded.state.events[0].type, 'SINGLE_SIDE_STRATEGY_MIGRATION');
});

test('legacy paired active state is rejected rather than silently flattened', async () => {
  const { bot } = makeFixture();
  await bot.initialize();
  await bot.tick();
  const previous = structuredClone(bot.state);
  previous.strategyId = 'polymarket-btc-half-range-double-reversal-v2';
  previous.positions = [
    { id: 'long', direction: 'LONG', quantity: 0.01, entryPrice: 50_000 },
    { id: 'short', direction: 'SHORT', quantity: 0.01, entryPrice: 50_000 },
  ];
  assert.throws(
    () => migratePreviousStrategyState(previous),
    /multiple legacy BTC positions/,
  );
});
