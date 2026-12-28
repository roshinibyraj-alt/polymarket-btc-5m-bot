'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SupertrendStrategyBot = require('../supertrend-strategy-bot');
const { calculateSupertrend } = require('../supertrend-indicator');

const WINDOW_MS = 300_000;
const CANDLE_MS = 10_000;
const BASE = 1_800_000_000_000;
const WINDOW_START = BASE + (60 * CANDLE_MS);

function buildCandles() {
  const candles = [];
  let price = 100;
  for (let index = 0; index < 60; index += 1) {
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
      source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_10S',
    });
    price = close;
  }
  return candles;
}

function appendTenSecondDrop(candles) {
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
    source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_10S',
  });
}

function appendTenSecondRise(candles) {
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
    source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_10S',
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

test('strategy metadata specifies the $0.35 trigger, $0.70 cap, stop, and drawdown stake sizes', () => {
  const { STRATEGY } = SupertrendStrategyBot;
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.version, 17);
  assert.equal(STRATEGY.chartTimeframe, '10s');
  assert.equal(STRATEGY.atrLength, 10);
  assert.equal(STRATEGY.factor, 3);
  assert.equal(STRATEGY.maxEntriesPerWindow, 1);
  assert.equal(STRATEGY.initialEntryBudgetUsd, 150);
  assert.equal(STRATEGY.drawdownEntryBudgetUsd, 300);
  assert.equal(STRATEGY.drawdownTriggerUsd, 400);
  assert.equal(STRATEGY.initialEntryDelayMs, 5_000);
  assert.equal(STRATEGY.maxCandleAgeMs, 10_000);
  assert.equal(STRATEGY.signalSideTriggerPrice, 0.35);
  assert.equal(STRATEGY.initialEntryPriceCap, 0.70);
  assert.equal(STRATEGY.maxEntryAsk, 0.70);
  assert.equal(STRATEGY.stopLossBid, 0.30);
  assert.equal(STRATEGY.signalSideRule, 'OPPOSITE');
  assert.match(STRATEGY.entryRule, /at least 5 seconds/);
  assert.match(STRATEGY.entryRule, /BUY signal means DOWN entry and SELL signal means UP entry/);
  assert.match(STRATEGY.entryRule, /signal side has a fresh best ask at or below \$0\.35/);
  assert.match(STRATEGY.entryRule, /arm the opposite side/);
  assert.match(STRATEGY.entryRule, /best ask reaches \$0\.70 or lower/);
  assert.match(STRATEGY.entryRule, /asks at or below \$0\.70/);
  assert.match(STRATEGY.entryRule, /Use a \$150 all-in entry budget by default/);
  assert.match(STRATEGY.entryRule, /at least \$400 below that peak, use \$300 all-in per entry/);
  assert.match(STRATEGY.entryRule, /recovers to the peak, then return to \$150/);
  assert.match(STRATEGY.entryRule, /keep waiting for updated qualifying books/);
  assert.equal(STRATEGY.recoverySizing, undefined);
  assert.match(STRATEGY.flipRule, /Do not sell or add positions/);
  assert.match(STRATEGY.flipRule, /\$0\.30 stop-loss/);
  assert.match(STRATEGY.exitRule, /official market resolution/);
  assert.match(STRATEGY.exitRule, /No recovery entry/);
});

test('waits five seconds and buys opposite only after its ask is at or below $0.70', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /Waiting until 5 seconds/);
  f.tick(WINDOW_START + 4_999);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.74, ask: 0.75, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /waiting for the opposite DOWN ask to reach \$0\.70 or lower/);
  f.tick(WINDOW_START + 6_000, {
    upQuote: { bid: 0.39, ask: 0.40, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  const [position] = f.bot.accounts['5m'].positions;
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(position.side, 'DOWN');
  assert.equal(position.shares, 214.2857);
  assert.equal(position.initialShares, 214.2857);
  assert.equal(position.supertrend.signal, 'BUY');
  assert.equal(position.supertrend.direction, 'UP');
  assert.equal(position.supertrend.entrySide, 'DOWN');
  assert.equal(position.entryType, 'INITIAL');
  assert.ok(Math.abs(position.entryPrice - 0.70) < 1e-9);
  assert.equal(position.entryBudgetUsd, 150);
  assert.ok(Math.abs(position.totalSpend - 150) < 0.01);
  assert.equal(position.entryTick.at, WINDOW_START + 6_000);
  assert.equal(position.entryTick.signalSide, 'UP');
  assert.equal(position.entryTick.signalSideAsk, 0.35);
  assert.equal(position.entryTick.orderType, 'PAPER_MARKET_FOK');
  assert.deepEqual(f.bot.accounts['5m'].entryPriceStats.UP,
    { shares: 0, cost: 0, entries: 0 });
  assert.deepEqual(f.bot.accounts['5m'].entryPriceStats.DOWN,
    { shares: 214.2857, cost: 149.99999, entries: 1 });
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].initialSignal, 'UP');
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].lastEntrySignalDirection, 'UP');
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].armedSignalAt, WINDOW_START + 5_000);
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].armedSignalSideAsk, 0.35);
  assert.ok(f.bot.snapshot().currentWindow.audit.some((event) =>
    event.type === 'SUPERTREND_ENTRY_ARMED'));
  assert.equal(f.bot.snapshot().supertrend.direction, 'UP');
  assert.equal(f.bot.snapshot().currentWindow.activeEntrySide, 'DOWN');
});

test('requires the signal ask and the opposite-side ask to satisfy their respective caps', () => {
  const f = fixture();
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.35, ask: 0.36, size: 1_000 },
    downQuote: { bid: 0.94, ask: 0.95, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /signal side to reach an ask at or below \$0\.35/);

  f.tick(WINDOW_START + 6_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.ok(Math.abs(f.bot.accounts['5m'].positions[0].entryPrice - 0.70) < 1e-9);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.ok(Math.abs(f.bot.accounts['5m'].positions[0].totalSpend - 150) <= 0.01);
});

test('never sweeps above $0.70 to complete a full $150 all-in entry', () => {
  const f = fixture();
  f.bot.records['5m'].quotes.UP = quoteFor(f.market, 'UP', WINDOW_START + 5_000, {
    bid: 0.34, ask: 0.35, size: 1_000,
  });
  const downQuote = quoteFor(f.market, 'DOWN', WINDOW_START + 5_000, {
    bid: 0.68, ask: 0.69, size: 100,
  });
  downQuote.asks = [
    { price: 0.69, size: 100 },
    { price: 0.71, size: 1_000 },
  ];
  f.bot.records['5m'].quotes.DOWN = downQuote;
  f.tick(WINDOW_START + 5_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /ask depth at or below \$0\.70/);
});

test('a signal flip cancels an armed side and requires the new signal-side trigger', () => {
  const f = fixture();
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.74, ask: 0.75, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  appendTenSecondDrop(f.feed.candles);
  f.tick(WINDOW_START + CANDLE_MS + 5_000, {
    upQuote: { bid: 0.39, ask: 0.40, size: 1_000 },
    downQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
  });

  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  const audit = f.bot.snapshot().currentWindow.audit;
  assert.ok(audit.some((event) => event.type === 'SUPERTREND_ENTRY_ARM_CANCELLED'));
  assert.ok(audit.some((event) => event.type === 'SUPERTREND_ENTRY'
    && event.signalDirection === 'DOWN' && event.side === 'UP'));
});

test('SELL signal buys UP when the opposite-side ask qualifies', () => {
  const f = fixture();
  appendTenSecondDrop(f.feed.candles);
  f.tick(WINDOW_START + 15_000, {
    upQuote: { bid: 0.64, ask: 0.65, size: 1_000 },
    downQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
  });

  const [position] = f.bot.accounts['5m'].positions;
  assert.ok(position);
  assert.equal(f.bot.snapshot().supertrend.direction, 'DOWN');
  assert.equal(position.side, 'UP');
  assert.equal(position.supertrend.signal, 'SELL');
  assert.equal(position.supertrend.direction, 'DOWN');
  assert.equal(position.supertrend.entrySide, 'UP');
});

test('includes entry fees inside the $150 all-in budget', () => {
  const f = fixture();
  f.market.feesEnabled = true;
  f.market.feeSchedule = { rate: 0.02, exponent: 1 };
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.64, ask: 0.65, size: 1_000 },
  });
  const [position] = f.bot.accounts['5m'].positions;
  assert.ok(position);
  assert.equal(position.side, 'DOWN');
  assert.ok(position.entryFees > 0);
  assert.ok(position.totalSpend <= 150);
  assert.ok(position.totalSpend >= 149.99);
  assert.equal(position.entryBudgetUsd, 150);
  assert.equal(Number((position.cost + position.entryFees).toFixed(5)), position.totalSpend);
});

test('drawdown stake switches to $300 and stays there until realized balance regains its peak', () => {
  const f = fixture();
  const account = f.bot.accounts['5m'];
  account.history = [
    { closedAt: 1, pnl: 500 },
    { closedAt: 2, pnl: -900 },
  ];

  const triggered = f.bot.refreshStakeSizing(account, WINDOW_START);
  assert.equal(triggered.currentRealizedBalance, 9_600);
  assert.equal(triggered.highWaterMark, 10_500);
  assert.equal(triggered.drawdownFromPeak, 900);
  assert.equal(triggered.recoveryActive, true);
  assert.equal(triggered.recoveryTarget, 10_500);
  assert.equal(triggered.currentEntryBudgetUsd, 300);

  account.history.unshift({ closedAt: 3, pnl: 600 });
  const stillRecovering = f.bot.refreshStakeSizing(account, WINDOW_START + 1);
  assert.equal(stillRecovering.currentRealizedBalance, 10_200);
  assert.equal(stillRecovering.drawdownFromPeak, 300);
  assert.equal(stillRecovering.recoveryActive, true);
  assert.equal(stillRecovering.currentEntryBudgetUsd, 300);

  account.history.unshift({ closedAt: 4, pnl: 300 });
  const recovered = f.bot.refreshStakeSizing(account, WINDOW_START + 2);
  assert.equal(recovered.currentRealizedBalance, 10_500);
  assert.equal(recovered.highWaterMark, 10_500);
  assert.equal(recovered.recoveryActive, false);
  assert.equal(recovered.recoveryTarget, null);
  assert.equal(recovered.currentEntryBudgetUsd, 150);
});

test('drawdown sizing activates at exactly $400 below the high-water mark', () => {
  const f = fixture();
  const account = f.bot.accounts['5m'];
  account.history = [
    { closedAt: 1, pnl: 500 },
    { closedAt: 2, pnl: -400 },
  ];
  const sizing = f.bot.refreshStakeSizing(account, WINDOW_START);
  assert.equal(sizing.highWaterMark, 10_500);
  assert.equal(sizing.currentRealizedBalance, 10_100);
  assert.equal(sizing.drawdownFromPeak, 400);
  assert.equal(sizing.recoveryActive, true);
  assert.equal(sizing.currentEntryBudgetUsd, 300);
});

test('the $300 recovery budget is all-in and recorded on the next position', () => {
  const f = fixture();
  const account = f.bot.accounts['5m'];
  account.history = [
    { closedAt: 1, pnl: 500 },
    { closedAt: 2, pnl: -900 },
  ];
  f.bot.refreshStakeSizing(account, WINDOW_START);
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });

  const [position] = account.positions;
  assert.ok(position);
  assert.equal(position.entryBudgetUsd, 300);
  assert.equal(position.stakeMode, 'DRAWDOWN_RECOVERY');
  assert.ok(position.totalSpend <= 300);
  assert.ok(position.totalSpend >= 299.99);
  assert.equal(position.entryTick.entryBudgetUsd, 300);
  assert.equal(position.entryTick.recoveryTarget, 10_500);
  assert.ok(f.bot.snapshot().accounts['5m'].stakeSizing.recoveryActive);
  assert.equal(f.bot.snapshot().currentWindow.entryBudgetUsd, 300);
});

test('restoring a version-16 ledger reconstructs the peak and recovery mode without resetting records', () => {
  const original = fixture();
  const account = original.bot.accounts['5m'];
  account.history = [
    {
      id: 'peak-win',
      strategyId: SupertrendStrategyBot.STRATEGY.id,
      side: 'UP',
      status: 'RESOLVED',
      initialShares: 1,
      shares: 1,
      cost: 1,
      entryFees: 0,
      pnl: 500,
      closedAt: 1,
    },
    {
      id: 'drawdown-loss',
      strategyId: SupertrendStrategyBot.STRATEGY.id,
      side: 'DOWN',
      status: 'STOPPED',
      initialShares: 1,
      shares: 1,
      cost: 1,
      entryFees: 0,
      pnl: -900,
      closedAt: 2,
    },
  ];
  account.cash = 9_600;
  const resetMarker = {
    requestId: 'preserved-reset-marker',
    at: WINDOW_START - 1,
    initialCapital: 10_000,
    mode: 'archive_reset',
  };
  const saved = {
    strategyId: SupertrendStrategyBot.STRATEGY.id,
    strategyVersion: 16,
    historyResetRequestId: SupertrendStrategyBot.RESET_REQUEST_ID,
    accounts: structuredClone(original.bot.accounts),
    events: [],
    tradeSequence: 0,
    windowSchedules: {},
    ledgerReset: resetMarker,
  };
  const restored = fixture();
  restored.bot.restoreLedger(saved);
  const sizing = restored.bot.snapshot().accounts['5m'].stakeSizing;

  assert.equal(sizing.highWaterMark, 10_500);
  assert.equal(sizing.currentRealizedBalance, 9_600);
  assert.equal(sizing.recoveryActive, true);
  assert.equal(sizing.currentEntryBudgetUsd, 300);
  assert.deepEqual(restored.bot.accounts['5m'].history.map((trade) => trade.id),
    ['peak-win', 'drawdown-loss']);
  assert.deepEqual(restored.bot.ledgerReset, resetMarker);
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
  f.tick(WINDOW_START + 5_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /10 complete 10-second candles/);
});

test('waits rather than partially filling when visible depth cannot use the full $150 budget', () => {
  const f = fixture();
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 200 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /full \$150\.00 all-in budget/);
  f.tick(WINDOW_START + 6_000, {
    downQuote: { bid: 0.69, ask: 0.70, size: 220 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.ok(f.bot.accounts['5m'].positions[0].shares > 200);
});

test('uses only available opposite-side asks at or below $0.70', () => {
  const f = fixture();
  f.bot.records['5m'].quotes.UP = quoteFor(f.market, 'UP', WINDOW_START + 5_000, {
    bid: 0.34, ask: 0.35, size: 1_000,
  });
  const quote = quoteFor(f.market, 'DOWN', WINDOW_START + 5_000, { bid: 0.69, ask: 0.70, size: 100 });
  quote.asks = [{ price: 0.70, size: 2_000 }];
  f.bot.records['5m'].quotes.DOWN = quote;
  f.tick(WINDOW_START + 5_000);
  const [position] = f.bot.accounts['5m'].positions;
  assert.ok(position);
  assert.equal(position.side, 'DOWN');
  assert.ok(Math.abs(position.entryPrice - 0.70) < 1e-9);
  assert.ok(Math.abs(position.totalSpend - 150) <= 0.01);
});

test('stops and records the position when its best bid reaches exactly $0.30', () => {
  const f = fixture();
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  const [position] = f.bot.accounts['5m'].positions;
  f.tick(WINDOW_START + 6_000, {
    downQuote: { bid: 0.30, ask: 0.31, size: 1_000 },
  });

  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(position.status, 'STOPPED');
  assert.equal(position.exitReason, 'STOP_LOSS');
  assert.equal(position.exitPrice, 0.30);
  assert.equal(position.sales.reduce((sum, fill) => sum + fill.shares, 0), position.initialShares);
  assert.ok(position.pnl < 0);
  assert.ok(f.bot.snapshot().currentWindow.audit.some((event) =>
    event.type === 'SUPERTREND_STOP_TRIGGER' && event.threshold === 0.30));
  assert.ok(f.bot.snapshot().currentWindow.audit.some((event) =>
    event.type === 'SUPERTREND_STOPPED'));
});

test('keeps a partial stop pending until later bid depth sells the remaining shares', () => {
  const f = fixture();
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  const position = f.bot.accounts['5m'].positions[0];
  f.tick(WINDOW_START + 6_000, {
    downQuote: { bid: 0.30, ask: 0.31, size: 100 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(position.status, 'STOP_PENDING');
  assert.equal(position.shares, 114.2857);

  f.tick(WINDOW_START + 7_000, {
    downQuote: { bid: 0.29, ask: 0.30, size: 220 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history.length, 1);
  assert.equal(position.status, 'STOPPED');
  assert.ok(position.sales.reduce((sum, fill) => sum + fill.shares, 0) >= position.initialShares - 0.0001);
});

test('a signal flip neither sells nor adds a position', () => {
  const f = fixture();
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  const original = f.bot.accounts['5m'].positions[0];
  appendTenSecondDrop(f.feed.candles);
  const printed = calculateSupertrend(f.feed.candles).at(-1);
  assert.equal(printed.marker, 'SELL');
  f.tick(WINDOW_START + CANDLE_MS + 5_000, {
    upQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(original.status, 'OPEN');
  const schedule = f.bot.windowSchedules[String(WINDOW_START)];
  assert.equal(schedule.entryCount, 1);
  assert.equal(schedule.recoveryCount, undefined);
  assert.equal(f.bot.snapshot().currentWindow.intraWindowFlip, true);
  assert.equal(f.bot.snapshot().currentWindow.audit.filter((event) =>
    event.type === 'SUPERTREND_ENTRY').length, 1);
  assert.match(f.bot.records['5m'].status, /Position open · waiting for a fresh DOWN bid|Holding DOWN · stop-loss at or below \$0\.30 bid/);
  assert.ok(!f.bot.snapshot().currentWindow.audit.some((event) =>
    event.type.startsWith('SUPERTREND_FLIP_EXIT')));
});

test('repeated signal flips do not add or sell positions during a window', () => {
  const f = fixture();
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  appendTenSecondDrop(f.feed.candles);
  f.tick(WINDOW_START + CANDLE_MS + 5_000, {
    upQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  appendTenSecondRise(f.feed.candles);
  assert.equal(calculateSupertrend(f.feed.candles).at(-1).marker, 'BUY');
  f.tick(WINDOW_START + 2 * CANDLE_MS + 5_000, {
    downQuote: { bid: 0.31, ask: 0.32, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'DOWN');
  assert.equal(f.bot.accounts['5m'].positions[0].entryType, 'INITIAL');
  assert.equal(f.bot.accounts['5m'].positions[0].status, 'OPEN');
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].entryCount, 1);
  assert.equal(f.bot.snapshot().currentWindow.audit.filter((event) =>
    event.type === 'SUPERTREND_ENTRY').length, 1);
});

test('does not enter a window that was already underway when the bot activated', () => {
  const f = fixture({ eligible: WINDOW_START + WINDOW_MS });
  f.tick(WINDOW_START + 1_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /next full five-minute window/);
});

test('a preserved open position stays unchanged after a signal flip following restart', () => {
  const f = fixture();
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  f.bot.firstEligibleWindowStart = WINDOW_START + WINDOW_MS;
  appendTenSecondDrop(f.feed.candles);
  f.tick(WINDOW_START + CANDLE_MS + 5_000, {
    upQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].history.length, 0);
  assert.ok(f.bot.accounts['5m'].positions.every((position) => position.status === 'OPEN'));
  assert.equal(f.bot.windowSchedules[String(WINDOW_START)].entryCount, 1);
});

test('strategy version upgrade preserves the paper ledger, open positions, and reset marker', () => {
  const original = fixture();
  original.tick(WINDOW_START + 5_000, {
    downQuote: { bid: 0.24, ask: 0.25, size: 1_000 },
  });
  const sourceAccount = original.bot.accounts['5m'];
  const saved = {
    strategyId: SupertrendStrategyBot.STRATEGY.id,
    strategyVersion: 9,
    historyResetRequestId: SupertrendStrategyBot.RESET_REQUEST_ID,
    accounts: structuredClone(original.bot.accounts),
    events: structuredClone(original.bot.events),
    tradeSequence: original.bot.tradeSequence,
    windowSchedules: structuredClone(original.bot.windowSchedules),
    ledgerReset: {
      requestId: 'preserved-paper-reset-marker',
      at: WINDOW_START - 100,
      initialCapital: 10_000,
      mode: 'permanent_clear',
      permanentClear: true,
      clearPending: false,
    },
  };
  delete saved.accounts['5m'].entryPriceStats;
  const restored = fixture();
  restored.bot.restoreLedger(saved);

  assert.equal(restored.bot.accounts['5m'].cash, sourceAccount.cash);
  assert.deepEqual(restored.bot.accounts['5m'].positions.map((position) => position.id),
    sourceAccount.positions.map((position) => position.id));
  assert.deepEqual(restored.bot.accounts['5m'].history, sourceAccount.history);
  assert.deepEqual(restored.bot.accounts['5m'].entryPriceStats, sourceAccount.entryPriceStats);
  assert.deepEqual(restored.bot.ledgerReset, saved.ledgerReset);
  assert.equal(restored.bot.dirty, true);
});

test('dashboard state exposes only active 10s signals and the active paper account', () => {
  const f = fixture();
  f.tick(WINDOW_START + 5_000, {
    upQuote: { bid: 0.34, ask: 0.35, size: 1_000 },
    downQuote: { bid: 0.69, ask: 0.70, size: 1_000 },
  });
  const snapshot = f.bot.snapshot();
  assert.equal(snapshot.supertrend.timeframe, '10s');
  assert.equal(snapshot.supertrend.atrLength, 10);
  assert.equal(snapshot.supertrend.factor, 3);
  assert.equal(snapshot.strategy.signalSideTriggerPrice, 0.35);
  assert.equal(snapshot.strategy.initialEntryPriceCap, 0.70);
  assert.equal(snapshot.strategy.maxEntryAsk, 0.70);
  assert.equal(snapshot.strategy.stopLossBid, 0.30);
  assert.equal(snapshot.strategy.initialEntryBudgetUsd, 150);
  assert.equal(snapshot.strategy.drawdownEntryBudgetUsd, 300);
  assert.equal(snapshot.strategy.drawdownTriggerUsd, 400);
  assert.equal(snapshot.strategy.initialEntryDelayMs, 5_000);
  assert.equal(snapshot.strategy.version, 17);
  assert.equal(snapshot.strategy.signalSideRule, 'OPPOSITE');
  assert.deepEqual(snapshot.accounts['5m'].entryPriceStats.DOWN,
    { shares: 214.2857, cost: 149.99999, entries: 1 });
  assert.ok(snapshot.supertrend.candles.length > 0);
  assert.ok(snapshot.supertrend.signals.some((signal) => signal.signal === 'BUY'));
  assert.equal(snapshot.supertrend.signals.find((signal) => signal.signal === 'BUY').closed, true);
  assert.equal(snapshot.threeMinuteShadow, undefined);
  assert.equal(snapshot.shadowBtcCandleFeed, undefined);
  assert.ok(snapshot.currentWindow.audit.some((event) => event.type === 'SUPERTREND_ENTRY'));
  assert.equal(snapshot.currentWindow.audit.find((event) => event.type === 'SUPERTREND_ENTRY').signalCandle.closed, true);
});
