'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SupertrendStrategyBot = require('../supertrend-strategy-bot');
const { calculateSupertrend } = require('../supertrend-indicator');

const WINDOW_MS = 300_000;
const CANDLE_MS = 30_000;
const ONE_MINUTE_MS = 60_000;
const THREE_MINUTE_MS = 180_000;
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
      source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_30S',
    });
    price = close;
  }
  return candles;
}

function buildShadowMinuteCandles() {
  const candles = [];
  let price = 100;
  const start = BASE - (90 * ONE_MINUTE_MS);
  for (let index = 0; index < 120; index += 1) {
    const open = price;
    const close = index < 80 ? price - 0.1
      : index < 88 ? price + 0.1
        : price + 2.4;
    candles.push({
      startAt: start + index * ONE_MINUTE_MS,
      endAt: start + (index + 1) * ONE_MINUTE_MS,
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
  const shadowFeed = {
    candles: buildShadowMinuteCandles(),
    lastSuccessAt: now,
    isFresh: (at) => at - shadowFeed.lastSuccessAt <= 15_000,
    snapshot: () => ({
      status: 'READY',
      dataFresh: now - shadowFeed.lastSuccessAt <= 15_000,
      lastSuccessAt: shadowFeed.lastSuccessAt,
      latestClosedCandleAgeMs: 0,
    }),
    start() {},
    stop() {},
  };
  const bot = new SupertrendStrategyBot({
    now: () => now,
    marketData: {},
    candleFeed: feed,
    shadowCandleFeed: shadowFeed,
    firstEligibleWindowStart: eligible,
  });
  bot.records['5m'].market = market;
  bot.records['5m'].quotes.UP = quoteFor(market, 'UP', now);
  bot.records['5m'].quotes.DOWN = quoteFor(market, 'DOWN', now, { bid: 0.54, ask: 0.55 });
  function tick(at, options = {}) {
    now = at;
    feed.lastSuccessAt = at;
    shadowFeed.lastSuccessAt = at;
    if (options.upQuote) bot.records['5m'].quotes.UP = quoteFor(market, 'UP', at, options.upQuote);
    if (options.downQuote) bot.records['5m'].quotes.DOWN = quoteFor(market, 'DOWN', at, options.downQuote);
    bot.consider('5m', at);
  }
  return {
    bot,
    feed,
    shadowFeed,
    market,
    tick,
    setNow: (at) => {
      now = at;
      feed.lastSuccessAt = at;
      shadowFeed.lastSuccessAt = at;
    },
  };
}

test('strategy metadata is paper-only with the active 30s ATR 10, factor 3 indicator and 300 shares', () => {
  const { STRATEGY } = SupertrendStrategyBot;
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.version, 5);
  assert.equal(STRATEGY.chartTimeframe, '30s');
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

test('active strategy rejects one-minute bars instead of silently using the old timeframe', () => {
  const f = fixture();
  f.feed.candles = f.shadowFeed.candles;
  f.tick(WINDOW_START + 1_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /10 complete 30-second candles/);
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
  appendThirtySecondDrop(f.feed.candles);
  const printed = calculateSupertrend(f.feed.candles).at(-1);
  assert.equal(printed.marker, 'SELL');
  f.tick(WINDOW_START + CANDLE_MS + 1_000, {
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

  f.tick(WINDOW_START + CANDLE_MS + 2_000, {
    downQuote: { bid: 0.54, ask: 0.55, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0, 'must wait until the next 5m window');
});

test('a flip exit retries only the unsold remainder when displayed bid depth is partial', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  appendThirtySecondDrop(f.feed.candles);
  f.tick(WINDOW_START + CANDLE_MS + 1_000, {
    upQuote: { bid: 0.42, ask: 0.43, size: 100 },
  });
  const [position] = f.bot.accounts['5m'].positions;
  assert.equal(position.shares, 200);
  assert.equal(position.status, 'EXIT_PENDING_SUPERTREND_FLIP');
  assert.equal(position.exitPending, true);
  assert.ok(f.bot.snapshot().currentWindow.audit.some((event) => event.type === 'SUPERTREND_FLIP_EXIT_PARTIAL'));

  f.tick(WINDOW_START + CANDLE_MS + 2_000, {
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
  appendThirtySecondDrop(f.feed.candles);
  f.tick(WINDOW_START + CANDLE_MS + 1_000, {
    upQuote: { bid: 0.42, ask: 0.43, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(f.bot.accounts['5m'].history[0].status, 'CLOSED_ON_SUPERTREND_FLIP');
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].entryCount, 1);
});

test('dashboard state exposes active 30s signals and separate 3m shadow markers', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  const snapshot = f.bot.snapshot();
  assert.equal(snapshot.supertrend.timeframe, '30s');
  assert.equal(snapshot.supertrend.atrLength, 10);
  assert.equal(snapshot.supertrend.factor, 3);
  assert.ok(snapshot.supertrend.candles.length > 0);
  assert.ok(snapshot.supertrend.signals.some((signal) => signal.signal === 'BUY'));
  assert.equal(snapshot.supertrend.signals.find((signal) => signal.signal === 'BUY').closed, true);
  assert.equal(snapshot.threeMinuteShadow.timeframe, '3m');
  assert.equal(snapshot.threeMinuteShadow.affectsTrading, false);
  assert.equal(snapshot.threeMinuteShadow.account.initialCapital, 10_000);
  assert.equal(snapshot.threeMinuteShadow.account.liveOrdersPlaced, false);
  assert.ok(snapshot.threeMinuteShadow.candles.length > 0);
  assert.ok(snapshot.threeMinuteShadow.signals.some((signal) => signal.signal === 'BUY'));
  assert.equal(snapshot.threeMinuteShadow.signals.find((signal) => signal.signal === 'BUY').sourceBars.length, 3);
  assert.ok(snapshot.currentWindow.audit.some((event) => event.type === 'SUPERTREND_ENTRY'));
  assert.equal(snapshot.currentWindow.audit.find((event) => event.type === 'SUPERTREND_ENTRY').signalCandle.closed, true);
});

test('3m shadow signals are recorded without changing active positions or the window audit', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  const positionId = f.bot.accounts['5m'].positions[0].id;
  const schedule = f.bot.windowSchedules[String(WINDOW_START)];
  const auditCount = schedule.audit.length;
  const sourceBars = [0, 1, 2].map((index) => ({
    startAt: WINDOW_START + index * ONE_MINUTE_MS,
    endAt: WINDOW_START + (index + 1) * ONE_MINUTE_MS,
    open: 100 + index,
    high: 102 + index,
    low: 99 + index,
    close: 101 + index,
    source: 'BINANCE_BTCUSDT_1M_WEBSOCKET',
    closed: true,
  }));
  f.bot.processThreeMinuteShadowSignals([{
    startAt: WINDOW_START,
    endAt: WINDOW_START + THREE_MINUTE_MS,
    open: 100,
    high: 104,
    low: 98,
    close: 99,
    volume: 30,
    atr: 1.5,
    upperBand: 105,
    lowerBand: 95,
    supertrend: 105,
    trend: 'DOWN',
    marker: 'SELL',
    source: 'BINANCE_BTCUSDT_1M_AGGREGATED_TO_3M',
    sourceBars,
  }], WINDOW_START + THREE_MINUTE_MS + 1);
  assert.equal(f.bot.threeMinuteShadowSignals.length, 1);
  assert.equal(f.bot.threeMinuteShadowSignals[0].sourceBars.length, 3);
  assert.equal(f.bot.accounts['5m'].positions[0].id, positionId);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(schedule.audit.length, auditCount);
  assert.equal(schedule.intraWindowFlip, false);
});

test('3m shadow simulation starts at $10,000 and cannot debit or open positions in the active account', () => {
  const f = fixture();
  const active = f.bot.accounts['5m'];
  const rows = f.bot.threeMinuteShadowRows(WINDOW_START + 1_000);
  f.bot.considerThreeMinuteShadow(f.market, WINDOW_START + 1_000, rows);

  assert.equal(f.bot.threeMinuteShadowAccount.initialCapital, 10_000);
  assert.equal(f.bot.threeMinuteShadowAccount.positions.length, 1);
  assert.equal(f.bot.threeMinuteShadowAccount.positions[0].side, 'UP');
  assert.equal(f.bot.threeMinuteShadowAccount.positions[0].shares, 300);
  assert.equal(f.bot.threeMinuteShadowAccount.positions[0].simulationOnly, true);
  assert.equal(f.bot.threeMinuteShadowAccount.positions[0].entryTick.actualOrderPlaced, false);
  assert.equal(f.bot.threeMinuteShadowAccount.cash, 9_865);
  assert.equal(active.cash, 10_000);
  assert.equal(active.positions.length, 0);
  assert.ok(f.bot.shadowSchedules[String(WINDOW_START)].audit.some((event) => event.type === 'SHADOW_ENTRY'));

  const shadowView = f.bot.snapshot().threeMinuteShadow.account;
  assert.equal(shadowView.initialCapital, 10_000);
  assert.equal(shadowView.liveOrdersPlaced, false);
  assert.equal(shadowView.positions.length, 1);
});

test('3m shadow flip exit books fee-aware simulated proceeds without touching active history', () => {
  const f = fixture();
  const rows = f.bot.threeMinuteShadowRows(WINDOW_START + 1_000);
  f.bot.considerThreeMinuteShadow(f.market, WINDOW_START + 1_000, rows);
  const schedule = f.bot.shadowSchedules[String(WINDOW_START)];
  schedule.intraWindowFlip = true;
  schedule.flipAt = WINDOW_START + THREE_MINUTE_MS;
  schedule.flipSignal = 'SELL';
  f.tick(WINDOW_START + THREE_MINUTE_MS + 1_000, {
    upQuote: { bid: 0.42, ask: 0.43, size: 1_000 },
  });

  const account = f.bot.threeMinuteShadowAccount;
  assert.equal(account.positions.length, 0);
  assert.equal(account.history.length, 1);
  assert.equal(account.history[0].status, 'CLOSED_ON_SUPERTREND_FLIP');
  assert.equal(account.history[0].pnl, -9);
  assert.equal(account.cash, 9_991);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.ok(schedule.audit.some((event) => event.type === 'SHADOW_FLIP_EXIT'));
});

test('3m shadow resolution credits only its own account and records the net result once', async () => {
  const f = fixture();
  const rows = f.bot.threeMinuteShadowRows(WINDOW_START + 1_000);
  f.bot.considerThreeMinuteShadow(f.market, WINDOW_START + 1_000, rows);
  f.bot.data = { getMarket: async () => f.market, resolvedWinner: () => 'UP' };
  const resolvedAt = f.market.end + 1_000;
  f.setNow(resolvedAt);
  await f.bot.settle(resolvedAt);
  await f.bot.settle(resolvedAt + 1);

  const account = f.bot.threeMinuteShadowAccount;
  assert.equal(account.positions.length, 0);
  assert.equal(account.history.length, 1);
  assert.equal(account.history[0].status, 'RESOLVED');
  assert.equal(account.history[0].pnl, 165);
  assert.equal(account.cash, 10_165);
  assert.equal(account.history[0].winner, 'UP');
  assert.equal(f.bot.accounts['5m'].cash, 10_000);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.snapshot().threeMinuteShadow.account.settledBalance, 10_165);
});
