'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SupertrendStrategyBot = require('../supertrend-strategy-bot');
const { aggregateMinuteCandlesTo3m, calculateSupertrend } = require('../supertrend-indicator');

const WINDOW_MS = 300_000;
const CANDLE_MS = 60_000;
const BASE = 1_800_000_000_000;
const WINDOW_START = BASE + (45 * CANDLE_MS);

function buildCandles() {
  const candles = [];
  let price = 100;
  for (let index = 0; index < 45; index += 1) {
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
      source: 'BINANCE_BTCUSDT_1M_WEBSOCKET',
    });
    price = close;
  }
  return candles;
}

function appendThreeMinuteDrop(candles) {
  let open = candles.at(-1).close;
  let startAt = candles.at(-1).endAt;
  for (let index = 0; index < 3; index += 1) {
    const close = index === 2 ? 70 : open - 0.1;
    candles.push({
      startAt,
      endAt: startAt + CANDLE_MS,
      open,
      high: Math.max(open, close) + 0.4,
      low: Math.min(open, close) - 0.4,
      close,
      volume: 10,
      source: 'BINANCE_BTCUSDT_1M_WEBSOCKET',
    });
    open = close;
    startAt += CANDLE_MS;
  }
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
  bot.records['5m'].quotes.UP = quoteFor(market, 'UP', now);
  bot.records['5m'].quotes.DOWN = quoteFor(market, 'DOWN', now, { bid: 0.54, ask: 0.55 });
  function tick(at, options = {}) {
    now = at;
    feed.lastSuccessAt = at;
    if (options.upQuote) bot.records['5m'].quotes.UP = quoteFor(market, 'UP', at, options.upQuote);
    if (options.downQuote) bot.records['5m'].quotes.DOWN = quoteFor(market, 'DOWN', at, options.downQuote);
    bot.consider('5m', at);
  }
  return { bot, feed, market, tick, setNow: (at) => { now = at; feed.lastSuccessAt = at; } };
}

test('strategy metadata is paper-only with the 3m ATR 10, factor 3 indicator and 300 shares', () => {
  const { STRATEGY } = SupertrendStrategyBot;
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.version, 2);
  assert.equal(STRATEGY.chartTimeframe, '3m');
  assert.equal(STRATEGY.atrLength, 10);
  assert.equal(STRATEGY.factor, 3);
  assert.equal(STRATEGY.targetShares, 300);
  assert.match(STRATEGY.flipRule, /next 5-minute window/);
});

test('buys exactly 300 shares on the active signal at the first eligible window', () => {
  const f = fixture();
  f.bot.consider('5m', WINDOW_START + 1_000);
  const [position] = f.bot.accounts['5m'].positions;
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(position.side, 'UP');
  assert.equal(position.shares, 300);
  assert.equal(position.initialShares, 300);
  assert.equal(position.supertrend.signal, 'BUY');
  assert.equal(position.entryTick.orderType, 'PAPER_MARKET_FOK');
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].initialSignal, 'UP');
  assert.equal(f.bot.snapshot().supertrend.direction, 'UP');
});

test('waits for full visible depth instead of partially buying fewer than 300 shares', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000, { upQuote: { bid: 0.44, ask: 0.45, size: 299 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /full visible ask depth/);
  f.tick(WINDOW_START + 2_000, { upQuote: { bid: 0.44, ask: 0.45, size: 300 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].shares, 300);
});

test('a SELL marker closes UP at available bids and blocks a same-window DOWN entry', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  const position = f.bot.accounts['5m'].positions[0];
  appendThreeMinuteDrop(f.feed.candles);
  const printed = calculateSupertrend(aggregateMinuteCandlesTo3m(f.feed.candles)).at(-1);
  assert.equal(printed.marker, 'SELL');
  f.tick(WINDOW_START + (3 * CANDLE_MS) + 1_000, {
    upQuote: { bid: 0.42, ask: 0.43, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].id, position.id);
  assert.equal(f.bot.accounts['5m'].history[0].status, 'CLOSED_ON_SUPERTREND_FLIP');
  assert.equal(f.bot.accounts['5m'].history[0].sales[0].price, 0.42);
  const schedule = f.bot.windowSchedules[String(WINDOW_START)];
  assert.equal(schedule.flipSignal, 'SELL');
  assert.equal(schedule.entryCount, 1);
  assert.equal(f.bot.snapshot().currentWindow.intraWindowFlip, true);
  assert.ok(f.bot.snapshot().currentWindow.audit.some((event) => event.type === 'SUPERTREND_FLIP_EXIT'));

  f.tick(WINDOW_START + (3 * CANDLE_MS) + 2_000, {
    downQuote: { bid: 0.54, ask: 0.55, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0, 'must wait until the next 5m window');
});

test('a flip exit retries only the unsold remainder when displayed bid depth is partial', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  appendThreeMinuteDrop(f.feed.candles);
  f.tick(WINDOW_START + (3 * CANDLE_MS) + 1_000, {
    upQuote: { bid: 0.42, ask: 0.43, size: 100 },
  });
  const [position] = f.bot.accounts['5m'].positions;
  assert.equal(position.shares, 200);
  assert.equal(position.status, 'EXIT_PENDING_SUPERTREND_FLIP');
  assert.equal(position.exitPending, true);
  assert.ok(f.bot.snapshot().currentWindow.audit.some((event) => event.type === 'SUPERTREND_FLIP_EXIT_PARTIAL'));

  f.tick(WINDOW_START + (3 * CANDLE_MS) + 2_000, {
    upQuote: { bid: 0.41, ask: 0.42, size: 300 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].sales.reduce((sum, sale) => sum + sale.shares, 0), 300);
});

test('does not enter a window that was already underway when the bot activated', () => {
  const f = fixture({ eligible: WINDOW_START + WINDOW_MS });
  f.tick(WINDOW_START + 1_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /next full five-minute window/);
});

test('a preserved open position remains eligible for flip management after a mid-window restart', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  f.bot.firstEligibleWindowStart = WINDOW_START + WINDOW_MS;
  appendThreeMinuteDrop(f.feed.candles);
  f.tick(WINDOW_START + (3 * CANDLE_MS) + 1_000, {
    upQuote: { bid: 0.42, ask: 0.43, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].status, 'CLOSED_ON_SUPERTREND_FLIP');
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].entryCount, 1);
});

test('dashboard state exposes chart candles and detailed signal marks', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  const snapshot = f.bot.snapshot();
  assert.equal(snapshot.supertrend.timeframe, '3m');
  assert.equal(snapshot.supertrend.atrLength, 10);
  assert.equal(snapshot.supertrend.factor, 3);
  assert.ok(snapshot.supertrend.candles.length > 0);
  assert.ok(snapshot.supertrend.signals.some((signal) => signal.signal === 'BUY'));
  assert.equal(snapshot.supertrend.signals.find((signal) => signal.signal === 'BUY').sourceBars.length, 3);
  assert.ok(snapshot.currentWindow.audit.some((event) => event.type === 'SUPERTREND_ENTRY'));
});
