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
    const sampleSide = side;
    const other = sampleSide === 'UP' ? 'DOWN' : 'UP';
    bot.records['5m'].quotes[sampleSide] = makeQuote(market, sampleSide, mid, at, size);
    bot.records['5m'].quotes[other] = makeQuote(market, other, oppositeMid, at, 10_000);
    bot.consider('5m', at);
  }
  return { bot, market, feed, tick, now: () => now };
}

test('strategy is a paper-only, fixed-$100 momentum overtake plan', () => {
  assert.equal(STRATEGY.id, MOMENTUM_PLAN_ID);
  assert.equal(STRATEGY.version, 3);
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.observationMs, 30_000);
  assert.equal(STRATEGY.signalAverageTicks, 5);
  assert.equal(STRATEGY.laggingMidPriceMax, 0.40);
  assert.equal(STRATEGY.leadingMidPriceMin, 0.60);
  assert.equal(STRATEGY.momentumHalfLifeMs, 60_000);
  assert.equal(STRATEGY.entryBudgetAllIn, 100);
  assert.equal(STRATEGY.maxEntriesPerWindow, 1);
  assert.equal(STRATEGY.executionOrderType, 'PAPER_MARKET_FOK');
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

test('a persistent lagging-side slope projects an overtake after the 30-second warm-up', () => {
  const samples = momentumSamples();
  const now = START + 130_000;
  const result = evaluateMomentum({
    samples,
    windowStart: START,
    windowEnd: START + 300_000,
    now,
    upQuote: { bestBid: 0.375, bestAsk: 0.385 },
    downQuote: { bestBid: 0.615, bestAsk: 0.625 },
  });
  assert.equal(result.status, 'QUALIFIED');
  assert.equal(result.laggingSide, 'UP');
  assert.equal(result.leadingSide, 'DOWN');
  assert.ok(result.fullSlopePerSecond > 0);
  assert.ok(result.recent30sSlopePerSecond > 0);
  assert.ok(result.projectedGap > 0);
  assert.ok(result.crossoverSeconds > 0 && result.crossoverSeconds < 170);
  assert.ok(result.projectedLaggingMid > result.projectedLeadingMid);
  assert.ok(result.momentumPersistence > 0 && result.momentumPersistence <= 1);
  assert.equal(result.signalAverageTicks, 5);
  assert.equal(result.smoothingSampleCount, 5);
  const latestFive = samples.slice(-5);
  const expectedUpMean = latestFive.reduce((sum, row) => sum + row.upMid, 0) / 5;
  const expectedDownMean = latestFive.reduce((sum, row) => sum + row.downMid, 0) / 5;
  assert.ok(Math.abs(result.smoothedUpMid - expectedUpMean) < 1e-12);
  assert.ok(Math.abs(result.smoothedDownMid - expectedDownMean) < 1e-12);
});

test('30 seconds of paired samples are enough to calculate smoothed momentum and later samples extend it', () => {
  const samples = momentumSamples().filter((row) => row.at <= START + 30_000);
  const result = evaluateMomentum({
    samples,
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 30_000,
    upQuote: { bestBid: 0.165, bestAsk: 0.175 },
    downQuote: { bestBid: 0.825, bestAsk: 0.835 },
  });
  assert.equal(result.sampleCount, 31);
  assert.equal(result.sampleSpanMs, 30_000);
  assert.equal(result.smoothingSampleCount, 5);
  assert.ok(result.fullSlopePerSecond > 0);
  assert.equal(result.reason, 'NO_OVERTAKE_BEFORE_WINDOW_CLOSE');

  const later = evaluateMomentum({
    samples: momentumSamples(),
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.375, bestAsk: 0.385 },
    downQuote: { bestBid: 0.615, bestAsk: 0.625 },
  });
  assert.equal(later.sampleCount, 121);
  assert.equal(later.sampleSpanMs, 120_000);
});

test('the five-tick average must identify the lagger and leader price bands', () => {
  const samples = momentumSamples();
  for (const sample of samples.slice(-5)) {
    sample.upMid = 0.45;
    sample.downMid = 0.55;
  }
  const result = evaluateMomentum({
    samples,
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.445, bestAsk: 0.455 },
    downQuote: { bestBid: 0.545, bestAsk: 0.555 },
  });
  assert.equal(result.status, 'NO_TRADE');
  assert.equal(result.reason, 'NO_SIDE_BELOW_0_40_WITH_OPPOSITE_ABOVE_0_60');
});

test('a single current-price spike does not override the latest five-tick average', () => {
  const samples = momentumSamples();
  samples.at(-1).upMid = 0.48;
  samples.at(-1).downMid = 0.52;
  const result = evaluateMomentum({
    samples,
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.445, bestAsk: 0.455 },
    downQuote: { bestBid: 0.545, bestAsk: 0.555 },
  });
  assert.equal(result.upMid, 0.45);
  assert.equal(result.laggingSide, 'UP');
  assert.ok(result.smoothedUpMid < 0.40);
  assert.equal(result.smoothingSampleCount, 5);
});

test('latest 30-second slope must still point toward the crossover', () => {
  const samples = momentumSamples();
  for (const sample of samples.filter((row) => row.at >= START + 90_000)) {
    const retreat = ((sample.at - (START + 90_000)) / 30_000) * 0.12;
    sample.upMid -= retreat;
    sample.downMid = 1 - sample.upMid;
  }
  const result = evaluateMomentum({
    samples,
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.325, bestAsk: 0.335 },
    downQuote: { bestBid: 0.665, bestAsk: 0.675 },
  });
  assert.equal(result.status, 'NO_TRADE');
  assert.equal(result.reason, 'LATEST_30_SECOND_TREND_NOT_PERSISTING');
});

test('a meaningful Binance move against the lagging side blocks the entry', () => {
  const samples = momentumSamples({ btcStart: 50_100, btcEnd: 50_000 });
  const result = evaluateMomentum({
    samples,
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 130_000,
    upQuote: { bestBid: 0.375, bestAsk: 0.385 },
    downQuote: { bestBid: 0.615, bestAsk: 0.625 },
  });
  assert.equal(result.status, 'NO_TRADE');
  assert.equal(result.reason, 'BINANCE_BTC_TREND_OPPOSES_LAGGING_SIDE');
});

test('the projection must cross before the actual window close', () => {
  const samples = momentumSamples();
  samples.push(
    {
      ...samples.at(-1),
      at: START + 269_000,
      upMid: 0.38,
      downMid: 0.62,
    },
    {
      ...samples.at(-1),
      at: START + 299_000,
      upMid: 0.381,
      downMid: 0.619,
    },
  );
  const result = evaluateMomentum({
    samples,
    windowStart: START,
    windowEnd: START + 300_000,
    now: START + 299_000,
    upQuote: { bestBid: 0.375, bestAsk: 0.385 },
    downQuote: { bestBid: 0.615, bestAsk: 0.625 },
  });
  assert.equal(result.status, 'NO_TRADE');
  assert.equal(result.reason, 'NO_OVERTAKE_BEFORE_WINDOW_CLOSE');
});

test('a full-$100 FOK enters once on a qualifying lagging-side forecast', () => {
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
  assert.equal(f.bot.snapshot().currentWindow.momentum.status, 'ENTERED');
  assert.equal(f.bot.scheduleFor(START).entryUsed, true);

  f.tick('DOWN', 0.38, { at: START + 131_000, oppositeMid: 0.62 });
  assert.equal(account.positions.length, 1);
  assert.deepEqual(f.bot.snapshot().currentWindow.entriesBySide, { UP: 1, DOWN: 0 });
});

test('an ask at or above $0.40 is not bought even if the projection qualifies', () => {
  const f = fixture();
  f.tick('UP', 0.395, { oppositeMid: 0.605 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.snapshot().currentWindow.momentum.reason, 'LAGGING_SIDE_ASK_NOT_BELOW_0_40');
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

test('snapshot and audit preserve quote samples and projection evidence', () => {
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
  assert.ok(audit.windows[0].audit.at(-1).momentum.projectedGap > 0);
});

test('ledger snapshot has no recovery fields', () => {
  const f = fixture();
  const state = f.bot.snapshot();
  assert.equal('recovery' in state, false);
  assert.equal('shadowComparison' in state, false);
  assert.equal('recoveryPlanId' in (state.accounts['5m'].positions[0] || {}), false);
});
