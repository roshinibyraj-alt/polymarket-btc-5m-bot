'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SupertrendStrategyBot = require('../supertrend-strategy-bot');
const { calculateSupertrend } = require('../supertrend-indicator');

const WINDOW_MS = 300_000;
const CANDLE_MS = 30_000;
const BASE = 1_800_000_000_000;
const WINDOW_START = BASE + (50 * CANDLE_MS);

function buildCandles() {
  const candles = [];
  let price = 100;
  for (let index = 0; index < 50; index += 1) {
    const open = price;
    const close = index < 30 ? price - 0.1
      : index < 34 ? price + 0.1
        : price + 2.4;
    candles.push({
      startAt: BASE + index * CANDLE_MS,
      endAt: BASE + (index + 1) * CANDLE_MS,
      open,
      high: Math.max(open, close) + 0.4,
      low: Math.min(open, close) - 0.4,
      close,
      volume: 10,
      source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_30S',
    });
    price = close;
  }
  return candles;
}

function appendThirtySecondDrop(candles) {
  const open = candles.at(-1).close;
  const startAt = candles.at(-1).endAt;
  const close = 70;
  candles.push({
    startAt,
    endAt: startAt + CANDLE_MS,
    open,
    high: Math.max(open, close) + 0.4,
    low: Math.min(open, close) - 0.4,
    close,
    volume: 10,
    source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_30S',
  });
}

function appendThirtySecondRise(candles) {
  const open = candles.at(-1).close;
  const startAt = candles.at(-1).endAt;
  const close = 200;
  candles.push({
    startAt,
    endAt: startAt + CANDLE_MS,
    open,
    high: Math.max(open, close) + 0.4,
    low: Math.min(open, close) - 0.4,
    close,
    volume: 10,
    source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_30S',
  });
}

function quoteFor(market, side, now, { bid = 0.44, ask = 0.45, size = 1_000 } = {}) {
  return {
    tokenId: market.tokens[side],
    updatedAt: now,
    exchangeAt: now,
    bestBid: bid,
    bestAsk: ask,
    bids: [{ price: bid, size }],
    asks: [{ price: ask, size }],
  };
}

function fixture({ now = WINDOW_START + 1_000, eligible = WINDOW_START } = {}) {
  const market = {
    id: 'supertrend-test-market',
    slug: 'btc-updown-5m-supertrend-test',
    title: 'Bitcoin Up or Down',
    start: WINDOW_START,
    end: WINDOW_START + WINDOW_MS,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    raw: {},
  };
  const feed = {
    candles: buildCandles(),
    lastSuccessAt: now,
    isFresh: (at) => at - feed.lastSuccessAt <= 5_000,
    snapshot: () => ({
      status: 'READY',
      dataFresh: now - feed.lastSuccessAt <= 5_000,
      lastSuccessAt: feed.lastSuccessAt,
      latestClosedCandleAgeMs: 0,
      currentPrice: feed.candles.at(-1).close,
    }),
    start() {},
    stop() {},
  };
  const bot = new SupertrendStrategyBot({
    now: () => now,
    marketData: {},
    candleFeed: feed,
    firstEligibleWindowStart: eligible,
  });
  bot.records['5m'].market = market;
  bot.records['5m'].quotes.UP = quoteFor(market, 'UP', now, { bid: 0.39, ask: 0.40 });
  bot.records['5m'].quotes.DOWN = quoteFor(market, 'DOWN', now, { bid: 0.54, ask: 0.55 });
  function tick(at, options = {}) {
    now = at;
    feed.lastSuccessAt = at;
    if (options.upQuote) bot.records['5m'].quotes.UP = quoteFor(market, 'UP', at, options.upQuote);
    if (options.downQuote) bot.records['5m'].quotes.DOWN = quoteFor(market, 'DOWN', at, options.downQuote);
    bot.consider('5m', at);
  }
  return {
    bot,
    feed,
    market,
    tick,
    setNow: (at) => {
      now = at;
      feed.lastSuccessAt = at;
    },
  };
}

test('strategy metadata is paper-only with an initial cap and calculated recovery sizing', () => {
  const { STRATEGY } = SupertrendStrategyBot;
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.version, 7);
  assert.equal(STRATEGY.chartTimeframe, '30s');
  assert.equal(STRATEGY.atrLength, 10);
  assert.equal(STRATEGY.factor, 3);
  assert.equal(STRATEGY.targetShares, 300);
  assert.equal(STRATEGY.initialEntryPriceCap, 0.40);
  assert.match(STRATEGY.entryRule, /at or below \$0\.40/);
  assert.match(STRATEGY.flipRule, /without the \$0\.40 filter/);
  assert.match(STRATEGY.exitRule, /official market resolution/);
});

test('buys exactly 300 initial shares when the signalled ask equals the $0.40 cap', () => {
  const f = fixture();
  f.bot.consider('5m', WINDOW_START + 1_000);
  const [position] = f.bot.accounts['5m'].positions;
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(position.side, 'UP');
  assert.equal(position.shares, 300);
  assert.equal(position.initialShares, 300);
  assert.equal(position.supertrend.signal, 'BUY');
  assert.equal(position.entryType, 'INITIAL');
  assert.equal(position.entryPrice, 0.40);
  assert.equal(position.entryTick.orderType, 'PAPER_MARKET_FOK');
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].initialSignal, 'UP');
  assert.equal(f.bot.snapshot().supertrend.direction, 'UP');
});

test('waits above the cap, then enters after the signalled side falls to $0.40', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000, { upQuote: { bid: 0.44, ask: 0.45, size: 1_000 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /above the \$0\.40 initial-entry cap; waiting for price to fall/);

  f.tick(WINDOW_START + 2_000, { upQuote: { bid: 0.39, ask: 0.40, size: 300 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.40);
});

test('active strategy rejects one-minute bars instead of silently using the old timeframe', () => {
  const f = fixture();
  f.feed.candles = Array.from({ length: 15 }, (_, index) => ({
    startAt: BASE + index * 60_000,
    endAt: BASE + (index + 1) * 60_000,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
  }));
  f.tick(WINDOW_START + 1_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /10 complete 30-second candles/);
});

test('requires all 300 initial shares to be available at or below the price cap', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000, { upQuote: { bid: 0.39, ask: 0.40, size: 299 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /full visible ask depth/);
  f.tick(WINDOW_START + 2_000, { upQuote: { bid: 0.39, ask: 0.40, size: 300 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].shares, 300);
});

test('a signal flip keeps the original position open and buys calculated recovery shares without the cap', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  const original = f.bot.accounts['5m'].positions[0];
  appendThirtySecondDrop(f.feed.candles);
  const printed = calculateSupertrend(f.feed.candles).at(-1);
  assert.equal(printed.marker, 'SELL');
  f.tick(WINDOW_START + CANDLE_MS + 1_000, {
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(original.status, 'OPEN');
  const recovery = f.bot.accounts['5m'].positions.find((position) => position.entryType === 'RECOVERY');
  assert.ok(recovery);
  assert.equal(recovery.side, 'DOWN');
  assert.equal(recovery.entryPrice, 0.70);
  assert.ok(Math.abs(recovery.shares - 400) < 0.001);
  assert.equal(recovery.recoveryTarget.requiredNetProfit, 120);
  assert.ok(recovery.recoveryTarget.scenarioPnlAfter >= 0);
  const schedule = f.bot.windowSchedules[String(WINDOW_START)];
  assert.equal(schedule.entryCount, 2);
  assert.equal(schedule.recoveryCount, 1);
  assert.equal(f.bot.snapshot().currentWindow.intraWindowFlip, true);
  assert.ok(f.bot.snapshot().currentWindow.audit.some((event) =>
    event.type === 'SUPERTREND_ENTRY' && event.entryType === 'RECOVERY'));
  assert.ok(!f.bot.snapshot().currentWindow.audit.some((event) =>
    event.type.startsWith('SUPERTREND_FLIP_EXIT')));
});

test('each later signal can add a recovery position, all remain open until resolution', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  appendThirtySecondDrop(f.feed.candles);
  f.tick(WINDOW_START + CANDLE_MS + 1_000, {
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  appendThirtySecondRise(f.feed.candles);
  assert.equal(calculateSupertrend(f.feed.candles).at(-1).marker, 'BUY');
  f.tick(WINDOW_START + 2 * CANDLE_MS + 1_000, {
    upQuote: { bid: 0.39, ask: 0.40, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 3);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].entryType, 'RECOVERY');
  assert.equal(f.bot.accounts['5m'].positions[0].recoveryTarget.requiredNetProfit, 100);
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].entryCount, 3);
});

test('recovery waits for enough full depth to cover the modeled deficit without partial entry', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  appendThirtySecondDrop(f.feed.candles);
  f.tick(WINDOW_START + CANDLE_MS + 1_000, {
    downQuote: { bid: 0.69, ask: 0.70, size: 399 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.match(f.bot.records['5m'].status, /full visible ask depth and paper cash/);
  f.tick(WINDOW_START + CANDLE_MS + 2_000, {
    downQuote: { bid: 0.69, ask: 0.70, size: 400 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].positions[0].shares, 400);
});

test('does not enter a window that was already underway when the bot activated', () => {
  const f = fixture({ eligible: WINDOW_START + WINDOW_MS });
  f.tick(WINDOW_START + 1_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /next full five-minute window/);
});

test('a preserved open position remains eligible for recovery entries after restart', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  f.bot.firstEligibleWindowStart = WINDOW_START + WINDOW_MS;
  appendThirtySecondDrop(f.feed.candles);
  f.tick(WINDOW_START + CANDLE_MS + 1_000, {
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.ok(f.bot.accounts['5m'].positions.every((position) => position.status === 'OPEN'));
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].entryCount, 2);
});

test('dashboard state exposes only active 30s signals and the active paper account', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  const snapshot = f.bot.snapshot();
  assert.equal(snapshot.supertrend.timeframe, '30s');
  assert.equal(snapshot.supertrend.atrLength, 10);
  assert.equal(snapshot.supertrend.factor, 3);
  assert.equal(snapshot.strategy.initialEntryPriceCap, 0.40);
  assert.ok(snapshot.supertrend.candles.length > 0);
  assert.ok(snapshot.supertrend.signals.some((signal) => signal.signal === 'BUY'));
  assert.equal(snapshot.supertrend.signals.find((signal) => signal.signal === 'BUY').closed, true);
  assert.equal(snapshot.threeMinuteShadow, undefined);
  assert.equal(snapshot.shadowBtcCandleFeed, undefined);
  assert.ok(snapshot.currentWindow.audit.some((event) => event.type === 'SUPERTREND_ENTRY'));
  assert.equal(snapshot.currentWindow.audit.find((event) => event.type === 'SUPERTREND_ENTRY').signalCandle.closed, true);
});
