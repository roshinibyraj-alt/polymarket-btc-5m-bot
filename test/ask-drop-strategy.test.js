'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');

const { STRATEGY, quote, signalsFor } = ClobDipStrategyBot;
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
    source: 'COINBASE_BTC_USD_1M_CLOSED_CANDLE',
  };
}

function fixture({ candles = [candle(START - 60_000, 'RED'), candle(START, 'GREEN')], feesEnabled = false } = {}) {
  let now = START + 2000;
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
      latestCandles: feed.candles.slice(-3),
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
  return { bot, market, feed, tick, positions, schedule, now: () => now, setNow: (value) => { now = value; } };
}

test('strategy publishes the new paper-only candle rules and removes old exits', () => {
  assert.equal(STRATEGY.id, 'invented-btc5m-coinbase-1m-pattern-under30-200-allin-v1');
  assert.equal(STRATEGY.version, 6);
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.entryBudgetAllIn, 200);
  assert.equal(STRATEGY.entryPriceStrictlyBelow, 0.30);
  assert.equal(STRATEGY.maxSignalCandleAgeMs, 90_000);
  assert.match(STRATEGY.entryRule, /Coinbase BTC-USD 1-minute/);
  assert.match(STRATEGY.entryRule, /more than 90 seconds old/);
  assert.match(STRATEGY.exitRule, /No intrawindow stop or take-profit/);
});

test('recognizes both two-candle and three-candle UP and DOWN sequences', () => {
  const cases = [
    [['RED', 'GREEN'], [['UP', 'RED→GREEN']]],
    [['RED', 'RED', 'GREEN'], [['UP', 'RED→GREEN'], ['UP', 'RED→RED→GREEN']]],
    [['GREEN', 'RED'], [['DOWN', 'GREEN→RED']]],
    [['GREEN', 'GREEN', 'RED'], [['DOWN', 'GREEN→RED'], ['DOWN', 'GREEN→GREEN→RED']]],
  ];
  for (const [colors, expected] of cases) {
    const candles = colors.map((tone, i) => candle(START - (colors.length - i - 1) * 60_000, tone));
    assert.deepEqual(signalsFor(candles, candles.length - 1).map(({ side, pattern }) => [side, pattern]), expected);
  }
});

test('dojis and unrelated candle sequences do not signal', () => {
  for (const colors of [['DOJI', 'GREEN'], ['GREEN', 'GREEN'], ['RED', 'RED', 'RED']]) {
    const candles = colors.map((tone, i) => candle(START - (colors.length - i - 1) * 60_000, tone));
    assert.deepEqual(signalsFor(candles, candles.length - 1), []);
  }
});

test('UP fills one $200 all-in FOK when the two-candle pattern is current and ask is below 0.30', () => {
  const f = fixture();
  f.tick('UP', 0.20);
  assert.equal(f.positions().length, 1);
  const [position] = f.positions();
  assert.equal(position.side, 'UP');
  assert.ok(Math.abs(position.shares - 1000) < 0.001);
  assert.ok(position.totalSpend <= 200);
  assert.ok(position.totalSpend > 199.99);
  assert.equal(position.entryFees, 0);
  assert.equal(position.signal.pattern, 'RED→GREEN');
  assert.equal(f.schedule().entriesBySide.UP, 1);
});

test('three-candle UP signal records its full pattern and fee-inclusive spend stays under $200', () => {
  const f = fixture({
    feesEnabled: true,
    candles: [
      candle(START - 120_000, 'RED'),
      candle(START - 60_000, 'RED'),
      candle(START, 'GREEN'),
    ],
  });
  f.tick('UP', 0.20);
  const [position] = f.positions();
  assert.equal(position.signal.pattern, 'RED→RED→GREEN');
  assert.ok(position.totalSpend <= 200);
  assert.ok(position.totalSpend > 199.98);
  assert.ok(position.entryFees > 0);
  assert.equal(position.orderBudget, 200);
});

test('the $0.30 entry boundary is strict; a matching signal waits for ask below $0.30', () => {
  const f = fixture();
  f.tick('UP', 0.30);
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals[0].status, 'WAITING_FOR_PRICE');
  f.tick('UP', 0.299, {
    now: START + 3000,
    asks: [[0.299, 10_000]],
  });
  assert.equal(f.positions().length, 1);
  assert.ok(f.positions()[0].entryPrice < 0.30);
});

test('FOK only uses asks strictly below $0.30 and waits when that depth cannot cover $200', () => {
  const f = fixture();
  f.tick('UP', 0.29, { asks: [[0.29, 10], [0.30, 10_000]] });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals[0].status, 'WAITING_FOR_PRICE');
  assert.match(f.schedule().signals[0].waitReason, /INSUFFICIENT_ASK_DEPTH/);
  f.tick('UP', 0.28, {
    now: START + 3000,
    asks: [[0.28, 10_000], [0.30, 10_000]],
  });
  assert.equal(f.positions().length, 1);
  assert.ok(f.positions()[0].fills.every((fill) => fill.price < 0.30));
});

test('same candle cannot duplicate a fill, but each new closed pattern may create another entry', () => {
  const f = fixture();
  f.tick('UP', 0.20);
  f.tick('UP', 0.20, { now: START + 3000, asks: [[0.20, 20_000]] });
  assert.equal(f.positions().length, 1);
  const nextCandles = [
    candle(START - 60_000, 'RED'),
    candle(START, 'GREEN'),
    candle(START + 60_000, 'RED'),
  ];
  f.tick('DOWN', 0.20, {
    now: START + 62_000,
    feedCandles: nextCandles,
    feedLastSuccessAt: START + 62_000,
  });
  assert.equal(f.positions().length, 2);
  assert.deepEqual(f.positions().map((position) => position.side).sort(), ['DOWN', 'UP']);
  assert.equal(f.schedule().entriesBySide.UP, 1);
  assert.equal(f.schedule().entriesBySide.DOWN, 1);
});

test('one close matching two- and three-candle patterns creates two independent triggers and fills', () => {
  const f = fixture({
    candles: [
      candle(START - 120_000, 'RED'),
      candle(START - 60_000, 'RED'),
      candle(START, 'GREEN'),
    ],
  });
  f.tick('UP', 0.20);
  assert.equal(f.positions().length, 2);
  assert.deepEqual(f.positions().map((position) => position.signal.pattern).sort(), [
    'RED→GREEN',
    'RED→RED→GREEN',
  ]);
  assert.equal(new Set(f.schedule().signals.map((signal) => signal.id)).size, 2);
  assert.equal(f.schedule().entriesBySide.UP, 2);
});

test('a signal expires at the next one-minute close and cannot buy later in the window', () => {
  const f = fixture();
  f.tick('UP', 0.30);
  f.tick('UP', 0.20, { now: START + 60_000 });
  assert.equal(f.positions().length, 0);
  assert.ok(f.schedule().signals.some((signal) => signal.status === 'EXPIRED'));
});

test('stale Coinbase data blocks a pending signal from filling', () => {
  const f = fixture();
  f.tick('UP', 0.30);
  f.tick('UP', 0.20, {
    now: START + 3000,
    feedStatus: 'STALE',
    feedLastSuccessAt: START - 30_000,
  });
  assert.equal(f.positions().length, 0);
});

test('a matching candle older than 90 seconds is audited and cannot create triggers', () => {
  const f = fixture();
  const now = START + 90_001;
  f.tick('UP', 0.20, {
    now,
    feedLastSuccessAt: now,
  });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().signals.length, 0);
  assert.equal(f.schedule().candleChecks[0].status, 'BLOCKED_STALE_CANDLE');
  assert.equal(f.schedule().candleChecks[0].reason, 'CANDLE_OLDER_THAN_90_SECONDS');
  assert.equal(f.schedule().audit[0].type, 'CANDLE_BLOCKED_STALE');
  assert.equal(f.bot.snapshot().coinbaseFeed.triggerCandleFresh, false);
  assert.equal(f.bot.snapshot().coinbaseFeed.latestClosedCandleAgeMs, 90_001);
});

test('the 90-second freshness ceiling does not extend the existing one-minute signal lifetime', () => {
  const f = fixture();
  const now = START + 90_000;
  f.tick('UP', 0.20, {
    now,
    feedLastSuccessAt: now,
  });
  assert.equal(f.positions().length, 0);
  assert.equal(f.schedule().candleChecks[0].status, 'CHECKED_MATCH');
  assert.equal(f.schedule().signals[0].status, 'EXPIRED');
  assert.equal(f.bot.snapshot().coinbaseFeed.triggerCandleFresh, true);
});

test('positions ignore old stop and take-profit rules and settle at official window resolution', async () => {
  const f = fixture();
  f.tick('UP', 0.20, { bids: [[0.10, 10_000]] });
  assert.equal(f.positions().length, 1);
  f.tick('UP', 0.20, { now: START + 5000, bids: [[0.01, 10_000]] });
  assert.equal(f.positions().length, 1);
  f.bot.data = {
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => 'UP',
  };
  await f.bot.settle(f.market.end + 10_000);
  assert.equal(f.positions().length, 0);
  assert.equal(f.bot.accounts['5m'].history[0].exitReason, 'MARKET_RESOLUTION');
  assert.ok(Math.abs(f.bot.accounts['5m'].history[0].pnl - 800) < 0.001);
});

test('new ledger snapshot exposes Coinbase feed, signal details, and no shadow comparison', () => {
  const f = fixture();
  f.tick('UP', 0.20);
  const state = f.bot.snapshot();
  assert.equal(state.coinbaseFeed.source, 'Coinbase BTC-USD 1-minute REST candles');
  assert.equal(state.currentWindow.signals[0].pattern, 'RED→GREEN');
  assert.equal('shadowComparison' in state, false);
  assert.equal(typeof state.currentWindow.signals[0].candleEndAt, 'number');
});
