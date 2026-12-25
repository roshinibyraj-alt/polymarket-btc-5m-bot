'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');

const {
  STRATEGY, RESET_REQUEST_ID, RECOVERY_PLAN_ID, quote, signalsFor, calculateRecoveryState,
} = ClobDipStrategyBot;
const START = Math.floor(1_750_000_000_000 / 300_000) * 300_000;

function candle(endAt, tone) {
  const open = 100;
  const close = tone === 'GREEN' ? 101 : tone === 'RED' ? 99 : 100;
  return {
    startAt: endAt - 60_000,
    endAt,
    open,
    close,
    high: 102,
    low: 98,
    volume: 10,
    color: tone,
    source: 'BINANCE_BTCUSDT_1M_WEBSOCKET',
  };
}

function fixture({
  candles = [candle(START + 60_000, 'DOJI'), candle(START + 120_000, 'RED')],
  feesEnabled = false,
} = {}) {
  let now = START + 122_000;
  const market = {
    id: 'btc-market',
    slug: 'btc-updown-5m-test',
    title: 'Bitcoin Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled,
    feeSchedule: feesEnabled ? { rate: 0.05, exponent: 1 } : null,
    raw: {},
  };
  const feed = {
    candles: structuredClone(candles),
    status: 'READY',
    lastSuccessAt: now,
    isFresh: (at) => at - feed.lastSuccessAt <= 20_000 && feed.status === 'READY',
    snapshot: () => ({
      status: feed.isFresh(now) ? 'READY' : 'STALE',
      dataFresh: feed.isFresh(now),
      candleCount: feed.candles.length,
      lastSuccessAt: feed.lastSuccessAt,
      latestClosedCandle: feed.candles.at(-1),
      latestCandles: feed.candles.slice(-6),
    }),
    stop() {},
  };
  const bot = new ClobDipStrategyBot({ now: () => now, marketData: {}, candleFeed: feed });
  bot.records['5m'].market = market;
  const rows = (levels) => levels.map(([price, size]) => ({ price: String(price), size: String(size) }));
  function tick(side, ask, options = {}) {
    now = options.now ?? now;
    if (options.feedCandles) feed.candles = structuredClone(options.feedCandles);
    if (options.feedStatus) feed.status = options.feedStatus;
    if (options.feedLastSuccessAt != null) feed.lastSuccessAt = options.feedLastSuccessAt;
    const bids = options.bids || [[Number((ask - 0.01).toFixed(3)), 10_000]];
    const asks = options.asks || [[ask, 10_000]];
    bot.records['5m'].quotes[side] = quote({
      asset_id: market.tokens[side],
      timestamp: options.exchangeAt ?? now,
      asks: rows(asks),
      bids: rows(bids),
    }, market, side, now);
    bot.consider('5m', now);
  }
  const positions = () => bot.accounts['5m'].positions;
  const schedule = () => bot.snapshot().currentWindow;
  return { bot, market, feed, tick, positions, schedule, now: () => now };
}

test('strategy publishes paper-only FOK sizing, TP, recovery, and candle rules', () => {
  assert.equal(STRATEGY.id, 'invented-btc5m-binance-1m-samecolor-first-second-200-allin-v2');
  assert.equal(STRATEGY.version, 11);
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.entryBudgetAllIn, 100);
  assert.equal(STRATEGY.baseStakeAllIn, 100);
  assert.equal(STRATEGY.recoveryStakeAllIn, 200);
  assert.equal(STRATEGY.highLossStakeAllIn, 500);
  assert.equal(STRATEGY.highLossThreshold, 700);
  assert.equal(STRATEGY.recoveryProfitTarget, 100);
  assert.equal(STRATEGY.highLossProfitTarget, 200);
  assert.equal(STRATEGY.takeProfitPrice, 0.99);
  assert.equal(STRATEGY.takeProfitCreditPerShare, 1);
  assert.equal(STRATEGY.executionOrderType, 'PAPER_MARKET_FOK');
  assert.deepEqual(STRATEGY.triggerCandles, [1, 2]);
  assert.deepEqual(STRATEGY.sideByCandleColor, { GREEN: 'UP', RED: 'DOWN' });
  assert.equal(STRATEGY.maxSignalCandleAgeMs, 90_000);
  assert.match(STRATEGY.candleSource, /Binance BTCUSDT.*WebSocket/);
  assert.match(STRATEGY.entryRule, /no Polymarket entry-price filter/i);
  assert.match(STRATEGY.exitRule, /provisional/i);
});

test('only window candles one and two trigger, following the closed candle color', () => {
  const candles = [
    candle(START + 60_000, 'GREEN'),
    candle(START + 120_000, 'RED'),
    candle(START + 180_000, 'GREEN'),
    candle(START + 240_000, 'RED'),
  ];
  assert.deepEqual(signalsFor(candles, 0, START).map(({ side, candleNumber, candleColor }) =>
    [side, candleNumber, candleColor]), [['UP', 1, 'GREEN']]);
  assert.deepEqual(signalsFor(candles, 1, START).map(({ side, candleNumber, candleColor }) =>
    [side, candleNumber, candleColor]), [['DOWN', 2, 'RED']]);
  assert.deepEqual(signalsFor(candles, 2, START).map(({ side, candleNumber, candleColor }) =>
    [side, candleNumber, candleColor]), []);
  assert.deepEqual(signalsFor(candles, 3, START), []);
});

test('a doji at candle one or two never creates a signal', () => {
  for (const candleNumber of [1, 2]) {
    const candles = [candle(START + candleNumber * 60_000, 'DOJI')];
    assert.deepEqual(signalsFor(candles, 0, START), []);
  }
});

test('a red second candle fills a full $100 all-in FOK budget', () => {
  const f = fixture();
  f.tick('DOWN', 0.20);
  assert.equal(f.positions().length, 1);
  const [position] = f.positions();
  assert.equal(position.side, 'DOWN');
  assert.equal(position.entryPrice, 0.20);
  assert.ok(Math.abs(position.shares - 500) < 0.001);
  assert.equal(position.orderBudget, 100);
  assert.ok(position.totalSpend <= 100 && position.totalSpend > 99.99);
  assert.equal(position.entryTick.orderType, 'PAPER_MARKET_FOK');
  assert.equal(position.recoveryPlanId, RECOVERY_PLAN_ID);
  assert.equal(f.schedule().signals[0].status, 'FILLED');
});

test('an FOK trigger waits instead of partially filling when full stake depth is unavailable', () => {
  const f = fixture();
  f.tick('DOWN', 0.20, { asks: [[0.20, 10]] });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals[0].status, 'WAITING_FOR_BOOK');
  assert.equal(f.schedule().signals[0].waitReason, 'INSUFFICIENT_ASK_DEPTH_FOR_FULL_BUDGET');
  f.tick('DOWN', 0.20, { now: START + 123_000, asks: [[0.20, 10_000]] });
  assert.equal(f.positions().length, 1);
  const [position] = f.positions();
  assert.equal(position.side, 'DOWN');
  assert.equal(position.entryPrice, 0.20);
  assert.ok(Math.abs(position.shares - 500) < 0.001);
  assert.ok(position.totalSpend <= 100 && position.totalSpend > 99.99);
  assert.equal(position.entryFees, 0);
  assert.equal(position.signal.candleNumber, 2);
  assert.equal(position.signal.candleColor, 'RED');
});

test('a green second candle uses the $100 all-in budget with modeled fees', () => {
  const f = fixture({ feesEnabled: true, candles: [
    candle(START + 60_000, 'DOJI'),
    candle(START + 120_000, 'GREEN'),
  ] });
  f.tick('UP', 0.20);
  const [position] = f.positions();
  assert.equal(position.side, 'UP');
  assert.equal(position.entryPrice, 0.20);
  assert.ok(position.totalSpend <= 100);
  assert.ok(position.totalSpend > 99.98);
  assert.ok(position.entryFees > 0);
  assert.equal(position.orderBudget, 100);
});

test('the next candle trigger uses $200 all-in while recovering a loss', () => {
  const f = fixture();
  f.bot.accounts['5m'].history = [{
    id: 'first-window-loss',
    strategyId: STRATEGY.id,
    recoveryPlanId: RECOVERY_PLAN_ID,
    recoveryOutcomeAt: START,
    recoveryOutcomePnl: -100,
  }];
  f.tick('DOWN', 0.20);
  assert.equal(f.bot.recoveryState().mode, 'RECOVERY');
  assert.equal(f.positions()[0].orderBudget, 200);
  assert.ok(f.positions()[0].totalSpend <= 200);
});

test('the next candle trigger uses $500 all-in after cumulative recovery loss reaches $700', () => {
  const f = fixture();
  f.bot.accounts['5m'].history = Array.from({ length: 7 }, (_, index) => ({
    id: `window-loss-${index}`,
    strategyId: STRATEGY.id,
    recoveryPlanId: RECOVERY_PLAN_ID,
    recoveryOutcomeAt: START - 7 + index,
    recoveryOutcomePnl: -100,
  }));
  f.tick('DOWN', 0.20);
  assert.equal(f.bot.recoveryState().mode, 'HIGH_LOSS_RECOVERY');
  assert.equal(f.positions()[0].orderBudget, 500);
  assert.ok(f.positions()[0].totalSpend <= 500);
});

test('no price filter applies; a full $100 FOK can fill at a high ask', () => {
  const f = fixture();
  f.tick('DOWN', 0.85);
  assert.equal(f.positions().length, 1);
  assert.equal(f.positions()[0].entryPrice, 0.85);
  assert.ok(f.positions()[0].totalSpend <= 100);
  assert.ok(f.positions()[0].totalSpend > 99.99);
});

test('candle one and candle two are independent; each can trigger once', () => {
  const f = fixture({ candles: [candle(START + 60_000, 'GREEN')] });
  f.tick('UP', 0.20, {
    now: START + 62_000,
    feedLastSuccessAt: START + 62_000,
  });
  assert.equal(f.positions().length, 1);
  const secondCandle = [candle(START + 60_000, 'GREEN'), candle(START + 120_000, 'RED')];
  f.tick('DOWN', 0.20, {
    now: START + 122_000,
    feedCandles: secondCandle,
    feedLastSuccessAt: START + 122_000,
  });
  assert.equal(f.positions().length, 2);
  assert.deepEqual(f.positions().map((position) => position.side).sort(), ['DOWN', 'UP']);
  assert.deepEqual(f.positions().map((position) => position.signal.candleNumber).sort(), [1, 2]);
  assert.deepEqual(f.schedule().entriesBySide, { UP: 1, DOWN: 1 });
});

test('two green closes independently create two UP signals', () => {
  const candles = [candle(START + 60_000, 'GREEN'), candle(START + 120_000, 'GREEN')];
  assert.deepEqual(candles.flatMap((_, index) =>
    signalsFor(candles, index, START).map(({ side, candleNumber }) => [side, candleNumber])),
  [['UP', 1], ['UP', 2]]);
});

test('a stale Binance feed keeps an unfilled FOK signal from entering', () => {
  const f = fixture();
  f.tick('DOWN', 0.20, { asks: [[0.20, 10]] });
  f.tick('DOWN', 0.20, {
    now: START + 123_000,
    feedStatus: 'STALE',
    feedLastSuccessAt: START + 90_000,
    asks: [[0.20, 10_000]],
  });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals[0].status, 'WAITING_FOR_BOOK');
  assert.equal(f.schedule().signals[0].waitReason, 'WAITING_FOR_FRESH_CANDLE_FEED');
});

test('a candle older than 90 seconds is audited and cannot create a trigger', () => {
  const f = fixture();
  const now = START + 210_001;
  f.tick('DOWN', 0.20, { now, feedLastSuccessAt: now });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals.length, 0);
  assert.equal(f.schedule().candleChecks[0].status, 'BLOCKED_STALE_CANDLE');
  assert.equal(f.schedule().candleChecks[0].reason, 'CANDLE_OLDER_THAN_90_SECONDS');
  assert.equal(f.schedule().audit[0].type, 'CANDLE_BLOCKED_STALE');
  assert.equal(f.bot.snapshot().btcCandleFeed.triggerCandleFresh, false);
  assert.equal(f.bot.snapshot().btcCandleFeed.latestClosedCandleAgeMs, 90_001);
});

test('an unfilled FOK candle signal expires when the next candle closes', () => {
  const f = fixture();
  f.tick('DOWN', 0.20, { asks: [[0.20, 10]] });
  assert.equal(f.schedule().signals[0].status, 'WAITING_FOR_BOOK');
  f.tick('DOWN', 0.20, { now: START + 181_000, feedLastSuccessAt: START + 181_000 });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals[0].status, 'EXPIRED');
  assert.equal(f.schedule().audit.at(-1).type, 'SIGNAL_EXPIRED');
});

test('a bid at $0.99 triggers synthetic $1-per-share TP credit', () => {
  const f = fixture();
  f.tick('DOWN', 0.20, { bids: [[0.19, 10_000]] });
  assert.equal(f.positions().length, 1);
  f.tick('DOWN', 0.995, { now: START + 123_000, bids: [[0.989, 10_000]] });
  assert.equal(f.positions().length, 1);
  f.tick('DOWN', 0.999, { now: START + 124_000, bids: [[0.99, 10_000]] });
  assert.equal(f.positions().length, 0);
  const [closed] = f.bot.accounts['5m'].history;
  assert.equal(closed.status, 'TAKE_PROFIT');
  assert.equal(closed.exitPrice, 0.99);
  assert.equal(closed.takeProfitCreditPerShare, 1);
  assert.equal(closed.takeProfitSyntheticCredit, true);
  assert.ok(Math.abs(closed.payout - 500) < 0.001);
  assert.ok(Math.abs(closed.pnl - 400) < 0.001);
  assert.equal(f.bot.recoveryState().mode, 'BASE');
});

test('window close uses a provisional zero payout, then official resolution reconciles it', async () => {
  const f = fixture();
  f.tick('DOWN', 0.20, { bids: [[0.19, 10_000]] });
  assert.equal(f.positions().length, 1);
  f.tick('DOWN', 0.30, { now: f.market.end + 1, bids: [[0.29, 10_000]] });
  f.bot.data = {
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => null,
  };
  await f.bot.settle(f.market.end + 1);
  assert.equal(f.positions().length, 1);
  assert.equal(f.positions()[0].status, 'AWAITING_RESOLUTION');
  assert.equal(f.positions()[0].provisionalPayout, 0);
  assert.equal(f.positions()[0].recoveryProvisional, true);
  assert.equal(f.bot.recoveryState(f.market.end + 1).mode, 'RECOVERY');
  assert.ok(Math.abs(f.bot.recoveryState(f.market.end + 1).cycleNetPnl + 100) < 0.001);
  assert.equal(f.bot.recoveryState(f.market.end + 1).nextStakeAllIn, 200);

  f.bot.data.resolvedWinner = () => 'DOWN';
  await f.bot.settle(f.market.end + 11_001);
  assert.equal(f.positions().length, 0);
  const [settled] = f.bot.accounts['5m'].history;
  assert.equal(settled.status, 'RESOLVED');
  assert.equal(settled.recoveryProvisional, false);
  assert.ok(Math.abs(settled.recoveryOutcomePnl - 400) < 0.001);
  assert.ok(Math.abs(settled.pnl - 400) < 0.001);
  assert.equal(f.bot.recoveryState(f.market.end + 11_001).mode, 'BASE');
  assert.equal(f.bot.recoveryState(f.market.end + 11_001).nextStakeAllIn, 100);
});

test('cumulative loss escalates at $700 and stays at $500 until net +$200', () => {
  const outcomes = Array.from({ length: 4 }, (_, index) => ({
    id: `loss-${index}`,
    recoveryPlanId: RECOVERY_PLAN_ID,
    recoveryOutcomeAt: index + 1,
    recoveryOutcomePnl: -200,
  }));
  const escalated = calculateRecoveryState(outcomes);
  assert.equal(escalated.mode, 'HIGH_LOSS_RECOVERY');
  assert.equal(escalated.nextStakeAllIn, 500);
  assert.equal(escalated.cycleNetPnl, -800);
  assert.equal(escalated.targetNetPnl, 200);
  assert.equal(escalated.remainingToTarget, 1000);

  outcomes.push({
    id: 'partial-recovery',
    recoveryPlanId: RECOVERY_PLAN_ID,
    recoveryOutcomeAt: 5,
    recoveryOutcomePnl: 999,
  });
  assert.equal(calculateRecoveryState(outcomes).nextStakeAllIn, 500);
  outcomes.push({
    id: 'complete-recovery',
    recoveryPlanId: RECOVERY_PLAN_ID,
    recoveryOutcomeAt: 6,
    recoveryOutcomePnl: 1,
  });
  const recovered = calculateRecoveryState(outcomes);
  assert.equal(recovered.mode, 'BASE');
  assert.equal(recovered.nextStakeAllIn, 100);
  assert.equal(recovered.completedCycles, 1);
});

test('ledger snapshot exposes the active signal, recovery tier, and exact source candle', () => {
  const f = fixture();
  f.tick('DOWN', 0.20);
  const state = f.bot.snapshot();
  assert.equal(state.btcCandleFeed.source, 'Binance BTCUSDT 1-minute kline WebSocket');
  assert.equal(state.currentWindow.signals[0].pattern, 'WINDOW_CANDLE_2_RED');
  assert.equal(state.currentWindow.signals[0].sourceCandle.source, 'BINANCE_BTCUSDT_1M_WEBSOCKET');
  assert.equal(state.currentWindow.signals[0].status, 'FILLED');
  assert.equal(state.recovery.mode, 'BASE');
  assert.equal(state.recovery.nextStakeAllIn, 100);
  assert.equal('coinbaseFeed' in state, false);
  assert.equal('shadowComparison' in state, false);
  assert.equal(typeof state.currentWindow.signals[0].candleEndAt, 'number');
});

test('migration cancels old resting orders but preserves positions, history, and reset marker', () => {
  const f = fixture();
  const position = {
    id: 'existing-position',
    strategyId: STRATEGY.id,
    side: 'UP',
    initialShares: 10,
    shares: 10,
    cost: 4,
    entryFees: 0,
  };
  const saved = {
    strategyId: STRATEGY.id,
    strategyVersion: 10,
    historyResetRequestId: RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 10_000,
        cash: 9_996,
        positions: [position],
        history: [{ ...position, id: 'existing-history', status: 'RESOLVED' }],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 8,
    windowSchedules: {
      [START]: {
        windowStart: START,
        signals: [{
          id: 'old-resting-signal',
          side: 'DOWN',
          status: 'RESTING_LIMIT',
          executionVersion: 10,
        }],
      },
    },
  };
  f.bot.restoreLedger(saved);
  assert.equal(f.positions().length, 1);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.historyResetRequestId, RESET_REQUEST_ID);
  assert.equal(f.schedule().signals[0].status, 'CANCELLED_STRATEGY_UPDATE');
  assert.equal(f.schedule().audit.at(-1).type, 'SIGNAL_CANCELLED');
  assert.equal(f.bot.dirty, true);
});

test('a resolved loss that reaches the high-loss threshold changes recovery tier', async () => {
  const f = fixture();
  const history = Array.from({ length: 7 }, (_, index) => ({
    id: `recovery-loss-${index}`,
    strategyId: STRATEGY.id,
    recoveryPlanId: RECOVERY_PLAN_ID,
    recoveryOutcomePnl: -100,
    recoveryOutcomeAt: index + 1,
  }));
  f.bot.accounts['5m'].history = history;
  const state = f.bot.recoveryState();
  assert.equal(state.mode, 'HIGH_LOSS_RECOVERY');
  assert.equal(state.nextStakeAllIn, 500);
  assert.equal(state.cycleNetPnl, -700);
});

test('legacy positions without this recovery plan remain excluded from new recovery sizing', () => {
  const f = fixture();
  f.bot.accounts['5m'].history = [{
    id: 'legacy-loss',
    strategyId: STRATEGY.id,
    pnl: -5000,
  }];
  assert.equal(f.bot.recoveryState().mode, 'BASE');
  assert.equal(f.bot.recoveryState().nextStakeAllIn, 100);
});
