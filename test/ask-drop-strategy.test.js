'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');

const { STRATEGY, RESET_REQUEST_ID, quote, signalsFor } = ClobDipStrategyBot;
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

test('strategy is paper-only and publishes the two candle, same-color, no-price-filter rules', () => {
  assert.equal(STRATEGY.id, 'invented-btc5m-binance-1m-samecolor-first-second-200-allin-v2');
  assert.equal(STRATEGY.version, 10);
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.entryBudgetAllIn, 200);
  assert.equal(STRATEGY.executionOrderType, 'PAPER_RESTING_LIMIT');
  assert.equal(STRATEGY.restingLimitOffset, 0.05);
  assert.equal(STRATEGY.fillConfirmationOffset, 0.01);
  assert.equal(STRATEGY.cancelRestingAtWindowClose, true);
  assert.deepEqual(STRATEGY.triggerCandles, [1, 2]);
  assert.deepEqual(STRATEGY.sideByCandleColor, { GREEN: 'UP', RED: 'DOWN' });
  assert.equal(STRATEGY.maxSignalCandleAgeMs, 90_000);
  assert.match(STRATEGY.candleSource, /Binance BTCUSDT.*WebSocket/);
  assert.match(STRATEGY.entryRule, /no Polymarket entry-price filter/i);
  assert.match(STRATEGY.exitRule, /No intrawindow stop or take-profit/);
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

test('a red second candle posts a limit five cents below the trigger ask', () => {
  const f = fixture();
  f.tick('DOWN', 0.20);
  assert.equal(f.positions().length, 0);
  const signal = f.schedule().signals[0];
  assert.equal(signal.status, 'RESTING_LIMIT');
  assert.equal(signal.triggerPrice, 0.20);
  assert.equal(signal.restingLimitPrice, 0.15);
  assert.equal(signal.fillConfirmationAsk, 0.14);
  assert.equal(signal.expiresAt, f.market.end);
});

test('the ask must cross one cent below the resting limit before a full paper fill', () => {
  const f = fixture();
  f.tick('DOWN', 0.20);
  f.tick('DOWN', 0.15, { now: START + 123_000, asks: [[0.15, 0.001]] });
  assert.equal(f.positions().length, 0);
  f.tick('DOWN', 0.14, { now: START + 124_000, asks: [[0.14, 0.001]] });
  assert.equal(f.positions().length, 1);
  const [position] = f.positions();
  assert.equal(position.side, 'DOWN');
  assert.ok(Math.abs(position.entryPrice - 0.15) < 0.000001);
  assert.ok(Math.abs(position.shares - 1333.3332) < 0.001);
  assert.ok(position.totalSpend <= 200);
  assert.ok(position.totalSpend > 199.99);
  assert.equal(position.entryFees, 0);
  assert.equal(position.signal.candleNumber, 2);
  assert.equal(position.signal.candleColor, 'RED');
  assert.equal(position.entryTick.fillConfirmationAsk, 0.14);
});

test('a green second candle buys UP and fee-inclusive spend stays under $200', () => {
  const f = fixture({ feesEnabled: true, candles: [
    candle(START + 60_000, 'DOJI'),
    candle(START + 120_000, 'GREEN'),
  ] });
  f.tick('UP', 0.20);
  assert.equal(f.positions().length, 0);
  f.tick('UP', 0.14, { now: START + 123_000 });
  const [position] = f.positions();
  assert.equal(position.side, 'UP');
  assert.equal(position.entryPrice, 0.15);
  assert.ok(position.totalSpend <= 200);
  assert.ok(position.totalSpend > 199.98);
  assert.ok(position.entryFees > 0);
  assert.equal(position.orderBudget, 200);
});

test('no price filter applies; the full $200 can fill above the former $0.30 ceiling', () => {
  const f = fixture();
  f.tick('DOWN', 0.85);
  assert.equal(f.positions().length, 0);
  f.tick('DOWN', 0.79, { now: START + 123_000 });
  assert.equal(f.positions().length, 1);
  assert.equal(f.positions()[0].entryPrice, 0.80);
  assert.ok(f.positions()[0].totalSpend <= 200);
  assert.ok(f.positions()[0].totalSpend > 199.99);
});

test('crossing the price threshold fills under the documented paper-only price-cross assumption', () => {
  const f = fixture();
  f.tick('DOWN', 0.95, { asks: [[0.95, 10]] });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals[0].status, 'RESTING_LIMIT');
  assert.equal(f.schedule().signals[0].restingLimitPrice, 0.90);
  f.tick('DOWN', 0.89, {
    now: START + 123_000,
    asks: [[0.89, 0.01]],
  });
  assert.equal(f.positions().length, 1);
  assert.equal(f.positions()[0].entryPrice, 0.90);
  assert.ok(f.positions()[0].totalSpend <= 200);
});

test('candle one and candle two are independent; each can trigger once', () => {
  const f = fixture({ candles: [candle(START + 60_000, 'GREEN')] });
  f.tick('UP', 0.20, {
    now: START + 62_000,
    feedLastSuccessAt: START + 62_000,
  });
  assert.equal(f.positions().length, 0);
  const secondCandle = [candle(START + 60_000, 'GREEN'), candle(START + 120_000, 'RED')];
  f.tick('DOWN', 0.20, {
    now: START + 122_000,
    feedCandles: secondCandle,
    feedLastSuccessAt: START + 122_000,
  });
  assert.equal(f.positions().length, 0);
  f.tick('UP', 0.14, { now: START + 123_000, feedLastSuccessAt: START + 123_000 });
  f.tick('DOWN', 0.14, { now: START + 123_001, feedLastSuccessAt: START + 123_001 });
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

test('a stale Binance feed does not invalidate an already-posted resting limit', () => {
  const f = fixture();
  f.tick('DOWN', 0.95, { asks: [[0.95, 10]] });
  f.tick('DOWN', 0.95, {
    now: START + 123_000,
    feedStatus: 'STALE',
    feedLastSuccessAt: START + 90_000,
    asks: [[0.95, 10_000]],
  });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals[0].status, 'RESTING_LIMIT');
  assert.equal(f.schedule().signals[0].waitReason, 'WAITING_FOR_ASK_TO_CROSS_LIMIT');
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

test('a candle at the 90-second boundary may post a resting limit through window close', () => {
  const f = fixture();
  const now = START + 210_000;
  f.tick('DOWN', 0.20, { now, feedLastSuccessAt: now });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().candleChecks.at(-1).status, 'CHECKED_MATCH');
  assert.equal(f.schedule().signals[0].status, 'RESTING_LIMIT');
  assert.equal(f.schedule().signals[0].expiresAt, f.market.end);
  assert.equal(f.bot.snapshot().btcCandleFeed.triggerCandleFresh, true);
});

test('an unfilled resting limit cancels at window close and cannot fill afterward', () => {
  const f = fixture();
  f.tick('DOWN', 0.20);
  assert.equal(f.schedule().signals[0].status, 'RESTING_LIMIT');
  f.tick('DOWN', 0.14, { now: f.market.end });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals[0].status, 'CANCELLED_WINDOW_END');
  assert.equal(f.schedule().audit.at(-1).type, 'LIMIT_CANCELLED');
});

test('positions hold through the window and settle at official resolution', async () => {
  const f = fixture();
  f.tick('DOWN', 0.20, { bids: [[0.10, 10_000]] });
  assert.equal(f.positions().length, 0);
  f.tick('DOWN', 0.14, { now: START + 127_000, bids: [[0.13, 10_000]] });
  assert.equal(f.positions().length, 1);
  f.tick('DOWN', 0.20, { now: START + 128_000, bids: [[0.01, 10_000]] });
  assert.equal(f.positions().length, 1);
  f.bot.data = {
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => 'DOWN',
  };
  await f.bot.settle(f.market.end + 10_000);
  assert.equal(f.positions().length, 0);
  assert.equal(f.bot.accounts['5m'].history[0].exitReason, 'MARKET_RESOLUTION');
  assert.ok(Math.abs(f.bot.accounts['5m'].history[0].pnl - 1133.33322) < 0.001);
});

test('ledger snapshot exposes Binance feed and exact source candle inputs', () => {
  const f = fixture();
  f.tick('DOWN', 0.20);
  const state = f.bot.snapshot();
  assert.equal(state.btcCandleFeed.source, 'Binance BTCUSDT 1-minute kline WebSocket');
  assert.equal(state.currentWindow.signals[0].pattern, 'WINDOW_CANDLE_2_RED');
  assert.equal(state.currentWindow.signals[0].sourceCandle.source, 'BINANCE_BTCUSDT_1M_WEBSOCKET');
  assert.equal(state.currentWindow.signals[0].status, 'RESTING_LIMIT');
  assert.equal(state.currentWindow.signals[0].restingLimitPrice, 0.15);
  assert.equal(state.currentWindow.signals[0].fillConfirmationAsk, 0.14);
  assert.equal(state.currentWindow.signals[0].expiresAt, f.market.end);
  assert.equal('coinbaseFeed' in state, false);
  assert.equal('shadowComparison' in state, false);
  assert.equal(typeof state.currentWindow.signals[0].candleEndAt, 'number');
});

test('restored version-nine pending signals are canceled without touching existing trades', () => {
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
    strategyVersion: 9,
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
          id: 'old-waiting-signal',
          side: 'DOWN',
          status: 'WAITING_FOR_BOOK',
          executionVersion: 9,
        }],
      },
    },
  };
  f.bot.restoreLedger(saved);
  assert.equal(f.positions().length, 1);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.schedule().signals[0].status, 'CANCELLED_STRATEGY_UPDATE');
  assert.equal(f.bot.dirty, true);
});
