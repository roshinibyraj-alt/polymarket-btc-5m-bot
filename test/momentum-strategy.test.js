'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const MomentumStrategyBot = require('../momentum-strategy-bot');

const {
  STRATEGY,
  MOMENTUM_PLAN_ID,
  OBSERVATION_MS,
  evaluateMomentum,
  quote,
} = MomentumStrategyBot;
const START = Math.floor(1_750_000_000_000 / 300_000) * 300_000;

function momentumSamples({
  side = 'UP',
  startMid = 0.10,
  endMid = 0.38,
  btcStart = 50_000,
  btcEnd = 50_100,
} = {}) {
  return Array.from({ length: 121 }, (_, index) => {
    const laggingMid = startMid + ((endMid - startMid) * index) / 120;
    const upMid = side === 'UP' ? laggingMid : 1 - laggingMid;
    const downMid = 1 - upMid;
    const btcPrice = btcStart + ((btcEnd - btcStart) * index) / 120;
    return {
      at: START + index * 1000,
      upMid,
      downMid,
      upBid: upMid - 0.005,
      upAsk: upMid + 0.005,
      downBid: downMid - 0.005,
      downAsk: downMid + 0.005,
      upExchangeAt: START + index * 1000,
      downExchangeAt: START + index * 1000,
      btcPrice,
      btcAt: START + index * 1000,
      btcSource: 'BINANCE_BTCUSDT_1M_WEBSOCKET',
    };
  });
}

function makeQuote(market, side, mid, now, size = 10_000) {
  return quote({
    asset_id: market.tokens[side],
    timestamp: now,
    asks: [{ price: Number((mid + 0.005).toFixed(3)), size }],
    bids: [{ price: Number((mid - 0.005).toFixed(3)), size }],
  }, market, side, now);
}

function fixture({ now = START + 130_000 } = {}) {
  const market = {
    id: 'btc-momentum-market',
    slug: 'btc-updown-5m-momentum-test',
    title: 'Bitcoin Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    raw: {},
  };
  const feed = {
    lastSuccessAt: now,
    tickAt: now,
    currentPrice: 50_100,
    currentCandle: { close: 50_100, closed: false },
    isFresh: (at) => at - feed.lastSuccessAt <= 5000,
    snapshot: () => ({
      status: 'READY',
      source: 'Binance BTCUSDT 1-minute kline WebSocket',
      dataFresh: now - feed.lastSuccessAt <= 5000,
      lastSuccessAt: feed.lastSuccessAt,
      currentPrice: feed.currentPrice,
      currentCandle: feed.currentCandle,
      latestCandles: [],
    }),
    stop() {},
  };
  const bot = new MomentumStrategyBot({ now: () => now, marketData: {}, candleFeed: feed });
  bot.records['5m'].market = market;
  bot.scheduleFor(START).momentumSamples = momentumSamples();
  function tick(side, mid, { at = now, size = 10_000, oppositeMid = 1 - mid } = {}) {
    now = at;
    feed.lastSuccessAt = at;
    feed.tickAt = at;
    const sampleSide = side;
    const other = sampleSide === 'UP' ? 'DOWN' : 'UP';
    bot.records['5m'].quotes[sampleSide] = makeQuote(market, sampleSide, mid, at, size);
    bot.records['5m'].quotes[other] = makeQuote(market, other, oppositeMid, at, 10_000);
    bot.consider('5m', at);
  }
  return { bot, market, feed, tick, now: () => now };
}

test('strategy is paper-only and follows Binance five-tick mean direction', () => {
  assert.equal(STRATEGY.id, MOMENTUM_PLAN_ID);
  assert.equal(STRATEGY.version, 5);
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.observationMs, 30_000);
  assert.equal(STRATEGY.signalAverageTicks, 5);
  assert.equal(STRATEGY.entryAskMax, 0.50);
  assert.equal(STRATEGY.entryBudgetAllIn, 100);
  assert.equal(STRATEGY.maxEntriesPerWindow, null);
  assert.equal(STRATEGY.allowMultipleEntriesPerWindow, true);
  assert.match(STRATEGY.entryRearmRule, /becomes false and then qualifies again/);
  assert.equal(STRATEGY.executionOrderType, 'PAPER_MARKET_FOK');
  assert.match(STRATEGY.entryRule, /latest five distinct Binance BTCUSDT spot updates/);
  assert.match(STRATEGY.entryRule, /Do not use Polymarket midpoint movement/);
  assert.match(STRATEGY.exitRule, /official market resolution/);
  assert.match(STRATEGY.exitRule, /No recovery ladder/);
});

test('the first 30 seconds are observation only', () => {
  const f = fixture({ now: START + OBSERVATION_MS - 1 });
  f.tick('UP', 0.38, { at: START + OBSERVATION_MS - 1, oppositeMid: 0.62 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.snapshot().currentWindow.momentum.status, 'OBSERVING');
  assert.equal(f.bot.snapshot().currentWindow.momentum.reason, 'FIRST_30_SECONDS');
});

test('Binance spot samples are collected without paired Polymarket quotes', () => {
  const f = fixture({ now: START + 31_000 });
  const schedule = f.bot.scheduleFor(START);
  schedule.momentumSamples = [];
  f.bot.consider('5m', START + 31_000);
  assert.equal(schedule.momentumSamples.length, 1);
  assert.equal(schedule.momentumSamples[0].btcPrice, 50_100);
  assert.equal(schedule.momentumState.reason, 'INSUFFICIENT_TEN_BINANCE_TICKS');
});

test('rising Binance five-tick mean selects UP and ignores token-price movement', () => {
  const samples = momentumSamples({
    side: 'DOWN',
    startMid: 0.90,
    endMid: 0.70,
    btcStart: 50_000,
    btcEnd: 50_100,
  });
  const result = evaluateMomentum({
    samples,
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.475, bestAsk: 0.485 },
    downQuote: { bestBid: 0.195, bestAsk: 0.205 },
  });
  assert.equal(result.status, 'QUALIFIED');
  assert.equal(result.btcTrend, 'UP');
  assert.equal(result.candidateSide, 'UP');
  assert.ok(result.btcMeanDelta > 0);
  assert.equal(result.laggingAsk, 0.485);
});

test('falling Binance five-tick mean selects DOWN when DOWN ask is below $0.50', () => {
  const result = evaluateMomentum({
    samples: momentumSamples({ btcStart: 50_100, btcEnd: 50_000 }),
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.795, bestAsk: 0.805 },
    downQuote: { bestBid: 0.185, bestAsk: 0.195 },
  });
  assert.equal(result.status, 'QUALIFIED');
  assert.equal(result.btcTrend, 'DOWN');
  assert.equal(result.candidateSide, 'DOWN');
});

test('Binance direction side must be below $0.50 even if the other side is cheap', () => {
  const result = evaluateMomentum({
    samples: momentumSamples({ btcStart: 50_000, btcEnd: 50_100 }),
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.505, bestAsk: 0.515 },
    downQuote: { bestBid: 0.185, bestAsk: 0.195 },
  });
  assert.equal(result.status, 'NO_TRADE');
  assert.equal(result.reason, 'BINANCE_DIRECTION_SIDE_NOT_BELOW_0_50');
  assert.equal(result.candidateSide, 'UP');
});

test('a flat Binance mean does not choose either side', () => {
  const samples = momentumSamples();
  for (const sample of samples) sample.btcPrice = 50_000;
  const result = evaluateMomentum({
    samples,
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.375, bestAsk: 0.385 },
    downQuote: { bestBid: 0.375, bestAsk: 0.385 },
  });
  assert.equal(result.status, 'NO_TRADE');
  assert.equal(result.reason, 'BINANCE_FIVE_TICK_MEAN_FLAT');
  assert.equal(result.candidateSide, null);
});

test('the trigger waits for ten distinct Binance ticks to form two five-tick means', () => {
  const result = evaluateMomentum({
    samples: momentumSamples().slice(0, 9),
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.375, bestAsk: 0.385 },
    downQuote: { bestBid: 0.615, bestAsk: 0.625 },
  });
  assert.equal(result.status, 'WAITING');
  assert.equal(result.reason, 'INSUFFICIENT_TEN_BINANCE_TICKS');
});

test('a full-$100 FOK enters on a Binance mean trigger and latches that side', () => {
  const f = fixture();
  f.tick('UP', 0.38, { oppositeMid: 0.62 });
  const account = f.bot.accounts['5m'];
  assert.equal(account.positions.length, 1);
  const [position] = account.positions;
  assert.equal(position.side, 'UP');
  assert.equal(position.orderBudget, 100);
  assert.ok(position.totalSpend <= 100 && position.totalSpend > 99.99);
  assert.equal(position.entryTick.orderType, 'PAPER_MARKET_FOK');
  assert.equal(position.momentumPlanId, MOMENTUM_PLAN_ID);
  assert.equal(position.momentum.laggingSide, 'UP');
  assert.equal(position.momentum.btcTrend, 'UP');
  assert.ok(position.momentum.btcMeanDelta > 0);
  assert.equal(f.bot.snapshot().currentWindow.momentum.status, 'ENTERED');
  assert.equal(f.bot.scheduleFor(START).entryUsed, true);
  assert.equal(f.bot.snapshot().currentWindow.entriesOpen, true);
  assert.equal(f.bot.snapshot().currentWindow.signalLatchedBySide.UP, true);

  f.tick('UP', 0.38, { at: START + 131_000, oppositeMid: 0.62 });
  assert.equal(account.positions.length, 1, 'same-side signal cannot repeat until it resets');
  assert.deepEqual(f.bot.snapshot().currentWindow.entriesBySide, { UP: 1, DOWN: 0 });
});

test('a side can re-enter after its price gate breaks and qualifies again', () => {
  const f = fixture();
  f.tick('UP', 0.38, { oppositeMid: 0.62 });
  f.tick('UP', 0.495, { at: START + 131_000, oppositeMid: 0.505 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.snapshot().currentWindow.signalLatchedBySide.UP, false);
  f.tick('UP', 0.38, { at: START + 132_000, oppositeMid: 0.62 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.deepEqual(f.bot.snapshot().currentWindow.entriesBySide, { UP: 2, DOWN: 0 });
});

test('a direction change resets the prior side and allows both sides in one window', () => {
  const f = fixture();
  f.tick('UP', 0.38, { oppositeMid: 0.62 });
  const schedule = f.bot.scheduleFor(START);
  for (let index = 1; index <= 10; index += 1) {
    const at = START + 131_000 + index * 1000;
    const btcPrice = 50_100 - index;
    schedule.momentumSamples.push({ at, btcAt: at, btcPrice });
  }
  f.feed.currentPrice = 50_089;
  f.tick('DOWN', 0.38, { at: START + 142_000, oppositeMid: 0.62 });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.deepEqual(f.bot.snapshot().currentWindow.entriesBySide, { UP: 1, DOWN: 1 });
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
});

test('a restored old one-entry window stays latched until its signal resets', () => {
  const f = fixture();
  f.tick('UP', 0.38, { oppositeMid: 0.62 });
  const oldSchedule = JSON.parse(JSON.stringify(f.bot.scheduleFor(START)));
  delete oldSchedule.signalLatchedBySide;
  f.bot.windowSchedules[String(START)] = oldSchedule;
  const migrated = f.bot.scheduleFor(START);
  assert.equal(migrated.signalLatchedBySide.UP, true);
  f.tick('UP', 0.38, { at: START + 131_000, oppositeMid: 0.62 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
});

test('a fresh quote with no ask cannot qualify as a zero-priced entry', () => {
  const result = evaluateMomentum({
    samples: momentumSamples({ btcStart: 50_000, btcEnd: 50_100 }),
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.4, bestAsk: null },
    downQuote: { bestBid: 0.59, bestAsk: 0.61 },
  });
  assert.equal(result.status, 'WAITING');
  assert.equal(result.reason, 'FRESH_CANDIDATE_SIDE_BOOK_REQUIRED');
});

test('an ask at $0.50 or higher is not bought', () => {
  const f = fixture();
  f.tick('UP', 0.495, { oppositeMid: 0.505 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.snapshot().currentWindow.momentum.reason, 'BINANCE_DIRECTION_SIDE_NOT_BELOW_0_50');
});

test('insufficient ask depth waits without a partial paper fill', () => {
  const f = fixture();
  f.tick('UP', 0.38, { oppositeMid: 0.62, size: 10 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.snapshot().currentWindow.momentum.status, 'WAITING');
  assert.equal(f.bot.snapshot().currentWindow.momentum.reason, 'INSUFFICIENT_ASK_DEPTH_FOR_FULL_100');
});

test('window-close positions wait for official resolution without a TP or recovery loss', async () => {
  const f = fixture();
  f.tick('UP', 0.38, { oppositeMid: 0.62 });
  const position = f.bot.accounts['5m'].positions[0];
  f.bot.data = {
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => null,
  };
  await f.bot.settle(f.market.end + 1000);
  assert.equal(position.status, 'AWAITING_RESOLUTION');
  assert.equal(position.exitReason, undefined);
  assert.equal(position.recoveryOutcomePnl, undefined);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
});

test('snapshot and audit preserve spot ticks, means, and decision evidence', () => {
  const f = fixture();
  f.tick('UP', 0.38, { oppositeMid: 0.62 });
  const state = f.bot.snapshot();
  assert.equal(state.mode, 'PAPER');
  assert.equal(state.strategy.id, STRATEGY.id);
  assert.equal(state.currentWindow.momentum.laggingSide, 'UP');
  assert.equal(state.currentWindow.momentum.status, 'ENTERED');
  assert.ok(state.currentWindow.momentumSampleCount >= 122);
  const audit = f.bot.auditSnapshot();
  assert.equal(audit.strategyId, STRATEGY.id);
  assert.equal(audit.windows[0].momentumSamples.length, 122);
  assert.equal(audit.windows[0].audit.at(-1).type, 'MOMENTUM_ENTRY');
  assert.ok(audit.windows[0].audit.at(-1).momentum.btcMeanDelta > 0);
});

test('ledger snapshot has no recovery fields', () => {
  const f = fixture();
  const state = f.bot.snapshot();
  assert.equal('recovery' in state, false);
  assert.equal('shadowComparison' in state, false);
  assert.equal('recoveryPlanId' in (state.accounts['5m'].positions[0] || {}), false);
});
