'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { archivePreviousLedger, startApplication } = require('../index');
const {
  TailSweeperBot,
  STRATEGY,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAMES,
} = require('../tail-sweeper-bot');

const marketData = {
  getBtcMarket: async () => null,
  getBook: async () => ({ bids: [], asks: [] }),
  getMarket: async () => null,
  resolvedWinner: () => null,
};

function createFeed() {
  return {
    started: false,
    stopped: false,
    start() { this.started = true; },
    stop() { this.stopped = true; },
    snapshot() {
      return {
        status: 'CONNECTED',
        source: 'Coinbase BTC-USD trades (proxy, not Chainlink)',
        sampleCount: 10,
        lastTradeAt: 10_000,
        lastTradeAgeMs: 0,
      };
    },
    twapAt(at) {
      return { price: at < 250_000 ? 99_900 : 100_100, at, source: 'test-twap' };
    },
  };
}

function createBot(now = 240_000, options = {}) {
  let clock = now;
  const bot = new TailSweeperBot({
    now: () => clock,
    marketData,
    priceFeed: createFeed(),
    pollIntervalMs: 60_000,
    ...options,
  });
  return { bot, setNow: (value) => { clock = value; } };
}

function createFakeTimers() {
  const timers = [];
  return {
    timers,
    setTimeout(callback, delay) {
      const timer = { callback, delay, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
  };
}

function addMarket(bot, quoteAt = 240_000) {
  const market = {
    id: 'market-0',
    slug: 'btc-updown-5m-0',
    title: 'Bitcoin Up or Down',
    start: 0,
    end: STRATEGY.windowMs,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
    raw: {
      description: 'Resolve by Chainlink BTC/USD 60-second TWAP.',
      resolutionSource: 'Chainlink 60s stream',
    },
  };
  bot.market = market;
  const window = bot.getOrCreateWindow(0);
  window.marketId = market.id;
  window.marketSlug = market.slug;
  window.marketTitle = market.title;
  window.openingTwap = 100_000;
  window.openingTwapAt = 0;
  window.openingTwapSource = 'test-twap';
  bot.applyBook('UP', {
    asks: [{ price: 0.49, size: 100 }],
    bids: [{ price: 0.48, size: 100 }],
  }, quoteAt);
  bot.applyBook('DOWN', {
    asks: [{ price: 0.49, size: 100 }],
    bids: [{ price: 0.48, size: 100 }],
  }, quoteAt);
  return { market, window };
}

test('strategy is paper-only with three independent $25 checkpoints', () => {
  const { bot } = createBot();
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER ONLY');
  assert.equal(state.strategy.id, STRATEGY.id);
  assert.equal(state.account.startingCapital, 1000);
  assert.equal(state.account.cash, 1000);
  assert.deepEqual(STRATEGY.checkpointsSecondsLeft, [120, 60, 30]);
  assert.deepEqual(STRATEGY.checkpointPriceCaps, { 120: 0.50, 60: 0.60, 30: 0.70 });
  const { bot: scheduleBot } = createBot(180_000);
  assert.deepEqual(addMarket(scheduleBot, 180_000).window.checkpoints
    .map((checkpoint) => checkpoint.dueAt), [180_000, 240_000, 270_000]);
  assert.equal(STRATEGY.stakePerEntry, 25);
  assert.match(state.strategy.checkpointBehavior, /below \$0\.50\/\$0\.60\/\$0\.70/);
  assert.match(state.strategy.checkpointBehavior, /120\/60\/30 seconds left/);
  assert.equal(state.strategy.execution.includes('no live order'), true);
});

test('first checkpoint follows current TWAP and spends at most $25 including taker fees', () => {
  const { bot } = createBot(180_000);
  const { window } = addMarket(bot, 180_000);
  bot.evaluateDueCheckpoints(window, 180_000);

  const checkpoint = window.checkpoints[0];
  const position = bot.state.positions[0];
  const order = bot.state.orders[0];
  assert.equal(checkpoint.status, 'FILLED');
  assert.equal(checkpoint.side, 'DOWN');
  assert.equal(order.type, 'TAKER_SWEEP');
  assert.ok(order.totalCost <= 25);
  assert.equal(order.feeRate, 0.05);
  assert.equal(position.side, 'DOWN');
  assert.ok(position.entryFees > 0);
  assert.ok(position.totalCost <= 25);
  assert.ok(Math.abs(bot.state.account.cash - (1000 - position.totalCost)) < 0.000001);
});

test('the 120-, 60-, and 30-second checkpoints can independently select sides', () => {
  const { bot } = createBot(180_000);
  const { window } = addMarket(bot, 180_000);

  bot.evaluateDueCheckpoints(window, 180_000);
  bot.applyBook('UP', { asks: [{ price: 0.52, size: 100 }], bids: [{ price: 0.51, size: 100 }] }, 240_000);
  bot.applyBook('DOWN', { asks: [{ price: 0.49, size: 100 }], bids: [{ price: 0.48, size: 100 }] }, 240_000);
  bot.evaluateDueCheckpoints(window, 240_000);
  bot.applyBook('UP', { asks: [{ price: 0.52, size: 100 }], bids: [{ price: 0.51, size: 100 }] }, 270_000);
  bot.applyBook('DOWN', { asks: [{ price: 0.49, size: 100 }], bids: [{ price: 0.48, size: 100 }] }, 270_000);
  bot.evaluateDueCheckpoints(window, 270_000);

  assert.deepEqual(window.checkpoints.map((checkpoint) => checkpoint.status), [
    'FILLED', 'FILLED', 'FILLED',
  ]);
  assert.deepEqual(window.checkpoints.map((checkpoint) => checkpoint.side), [
    'DOWN', 'DOWN', 'UP',
  ]);
  assert.equal(bot.state.orders.length, 3);
  assert.equal(bot.state.positions.length, 3);
  assert.ok(bot.state.orders.every((order) => order.requestedStake <= 25));
  assert.deepEqual(window.checkpoints.map((checkpoint) => checkpoint.priceThreshold), [
    0.50, 0.60, 0.70,
  ]);
});

test('checkpoint signal waits for a strict best-ask crossing and caps every swept fill', async () => {
  const { bot } = createBot(180_000);
  const { window } = addMarket(bot, 180_000);
  bot.applyBook('DOWN', {
    asks: [{ price: 0.50, size: 100 }, { price: 0.51, size: 100 }],
    bids: [{ price: 0.49, size: 100 }],
  }, 180_000);
  bot.evaluateDueCheckpoints(window, 180_000);

  const checkpoint = window.checkpoints[0];
  assert.equal(checkpoint.side, 'DOWN');
  assert.equal(checkpoint.priceThreshold, 0.50);
  assert.equal(checkpoint.status, 'WAITING_FOR_PRICE');
  assert.equal(bot.state.orders.length, 0);

  bot.priceFeed.twapAt = (at) => ({ price: 100_100, at, source: 'changed-test-twap' });
  bot.running = true;
  bot.applyBook('DOWN', {
    asks: [
      { price: 0.49, size: 20 },
      { price: 0.50, size: 100 },
      { price: 0.51, size: 100 },
    ],
    bids: [{ price: 0.48, size: 100 }],
  }, 180_050);

  const order = bot.state.orders[0];
  assert.equal(checkpoint.side, 'DOWN');
  assert.equal(checkpoint.status, 'FILLED');
  assert.equal(order.maxFillPrice, 0.50);
  assert.ok(order.fills.length > 1);
  assert.ok(order.fills.every((fill) => fill.price <= 0.50));
  await bot.stopAndFlush();
});

test('pending checkpoint signals expire at window end without entering above their cap', async () => {
  const { bot } = createBot(180_000);
  const { window } = addMarket(bot, 180_000);
  bot.applyBook('DOWN', {
    asks: [{ price: 0.52, size: 100 }],
    bids: [{ price: 0.51, size: 100 }],
  }, 180_000);
  bot.evaluateDueCheckpoints(window, 180_000);
  assert.equal(window.checkpoints[0].status, 'WAITING_FOR_PRICE');

  await bot.finishExpiredWindows(window.end);
  assert.equal(window.checkpoints[0].status, 'MISSED_WINDOW_END');
  assert.equal(bot.state.orders.length, 0);
});

test('dedicated checkpoint timers fire on schedule without calling the regular poll loop', async () => {
  const timers = createFakeTimers();
  const { bot, setNow } = createBot(150_000, {
    checkpointSetTimeout: timers.setTimeout,
    checkpointClearTimeout: timers.clearTimeout,
  });
  const { window } = addMarket(bot, 150_000);
  bot.running = true;
  let regularTicks = 0;
  bot.tick = async () => { regularTicks += 1; };

  bot.scheduleCheckpointTimers(window, 150_000);
  bot.scheduleCheckpointTimers(window, 150_000);

  assert.equal(STRATEGY.pollingMs, 1000);
  assert.deepEqual(timers.timers.map((timer) => timer.delay), [30_000, 90_000, 120_000]);
  assert.equal(timers.timers.length, 3);

  setNow(180_060);
  bot.applyBook('UP', { asks: [{ price: 0.49, size: 100 }], bids: [{ price: 0.48, size: 100 }] }, 180_060);
  bot.applyBook('DOWN', { asks: [{ price: 0.49, size: 100 }], bids: [{ price: 0.48, size: 100 }] }, 180_060);
  await timers.timers[0].callback();

  assert.equal(window.checkpoints[0].status, 'FILLED');
  assert.equal(window.checkpoints[0].evaluatedAt, 180_060);
  assert.deepEqual(window.checkpoints.slice(1).map((checkpoint) => checkpoint.status), [
    'WAITING', 'WAITING',
  ]);
  assert.equal(regularTicks, 0);
  await bot.stopAndFlush();
  assert.equal(timers.timers[1].cleared, true);
  assert.equal(timers.timers[2].cleared, true);
});

test('checkpoint timer retries briefly while a regular tick is busy and cannot double-enter', async () => {
  const timers = createFakeTimers();
  const { bot, setNow } = createBot(180_000, {
    checkpointSetTimeout: timers.setTimeout,
    checkpointClearTimeout: timers.clearTimeout,
  });
  const { window } = addMarket(bot, 180_000);
  bot.running = true;
  bot.busy = true;

  bot.scheduleCheckpointTimers(window, 180_000);
  await timers.timers[0].callback();

  assert.equal(window.checkpoints[0].status, 'WAITING');
  assert.equal(timers.timers[3].delay, 25);

  bot.busy = false;
  setNow(180_025);
  await timers.timers[3].callback();
  bot.evaluateDueCheckpoints(window, 180_026);

  assert.equal(window.checkpoints[0].status, 'FILLED');
  assert.equal(bot.state.orders.length, 1);
  await bot.stopAndFlush();
});

test('the TWAP tie selects UP, and missing/stale signal data skips rather than guessing', () => {
  const { bot } = createBot(180_000);
  const { window } = addMarket(bot, 180_000);
  bot.priceFeed.twapAt = (at) => ({ price: 100_000, at, source: 'test-twap' });
  bot.evaluateDueCheckpoints(window, 180_000);
  assert.equal(window.checkpoints[0].side, 'UP');
  assert.equal(bot.state.positions[0].side, 'UP');

  const second = window.checkpoints[1];
  bot.priceFeed.twapAt = () => null;
  bot.applyBook('UP', { asks: [{ price: 0.49, size: 100 }], bids: [{ price: 0.48, size: 100 }] }, 240_000);
  bot.applyBook('DOWN', { asks: [{ price: 0.49, size: 100 }], bids: [{ price: 0.48, size: 100 }] }, 240_000);
  bot.evaluateDueCheckpoints(window, 240_000);
  assert.equal(second.status, 'SKIPPED_NO_CURRENT_TWAP');
  assert.equal(bot.state.positions.length, 1);
});

test('a market without Chainlink 60-second TWAP rules is rejected', async () => {
  const { bot } = createBot(0);
  bot.marketData = {
    ...marketData,
    getBtcMarket: async () => ({
      id: 'wrong-market',
      start: 0,
      end: STRATEGY.windowMs,
      tokens: { UP: 'u', DOWN: 'd' },
      raw: { description: 'Other settlement source', resolutionSource: 'other' },
    }),
  };
  const window = bot.getOrCreateWindow(0);
  await bot.discoverMarket(window, 0);
  assert.equal(window.status, 'UNSUPPORTED_MARKET_RULES');
  assert.match(window.marketError, /Chainlink 60-second TWAP/);
});

test('settlement adds the binary payout and realizes fees-inclusive P&L', async () => {
  const { bot } = createBot(180_000);
  const { window } = addMarket(bot, 180_000);
  bot.evaluateDueCheckpoints(window, 180_000);
  const position = bot.state.positions[0];
  const cashBefore = bot.state.account.cash;
  position.status = 'PENDING_RESOLUTION';
  bot.marketData = {
    ...marketData,
    getMarket: async () => ({ closed: true }),
    resolvedWinner: () => 'DOWN',
  };
  await bot.resolvePendingPositions(300_000);

  const trade = bot.state.trades[0];
  assert.equal(position.status, 'RESOLVED_WIN');
  assert.equal(trade.outcome, 'WIN');
  assert.equal(trade.payout, position.shares);
  assert.ok(Math.abs(trade.realizedPnl - (position.shares - position.totalCost)) < 0.000001);
  assert.ok(Math.abs(bot.state.account.cash - (cashBefore + position.shares)) < 0.000001);
  assert.equal(bot.state.account.realizedPnl, trade.realizedPnl);
});

test('reset archives the previous ledger and starts a clean $1,000 ledger', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tail-sweeper-reset-'));
  const oldPath = path.join(directory, PREVIOUS_PAPER_LEDGER_FILENAMES[0]);
  const oldContents = JSON.stringify({
    strategyId: 'old-btc-strategy',
    trades: [{ id: 'old-trade-1' }, { id: 'old-trade-2' }],
    positions: [{ id: 'old-open-position' }],
    account: { cash: 812.5 },
  });
  await fs.writeFile(oldPath, oldContents);
  let application;
  try {
    application = await startApplication({
      env: { BOT_STATE_DIR: directory },
      port: 0,
      marketData,
      priceFeed: createFeed(),
      listen: false,
    });
    const state = application.bot.snapshot();
    assert.equal(state.strategy.id, STRATEGY.id);
    assert.equal(state.account.startingCapital, 1000);
    assert.equal(state.account.cash, 1000);
    assert.equal(state.trades.length, 0);
    assert.equal(state.positions.length, 0);
    assert.equal(state.historyReset.archived, true);
    assert.equal(state.historyReset.previousTradeCount, 2);
    assert.equal(state.historyReset.previousOpenPositionCount, 1);
    const archivePath = path.join(directory, state.historyReset.archiveName);
    assert.equal(await fs.readFile(oldPath, 'utf8'), oldContents);
    assert.equal(await fs.readFile(archivePath, 'utf8'), oldContents);
    const saved = JSON.parse(await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8'));
    assert.equal(saved.strategyId, STRATEGY.id);
    assert.equal(saved.account.cash, 1000);
    assert.equal(saved.trades.length, 0);
  } finally {
    if (application) await application.bot.stopAndFlush();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('startup refuses any accidental live-trading mode', async () => {
  await assert.rejects(
    startApplication({ env: { LIVE_TRADING: 'true', BOT_STATE_DIR: os.tmpdir() }, listen: false }),
    /paper-only/i,
  );
});

test('legacy-ledger archival is safe when no old history exists', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tail-sweeper-empty-'));
  try {
    const result = await archivePreviousLedger(path.join(directory, 'absent.json'));
    assert.equal(result.archived, false);
    assert.equal(result.previousTradeCount, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
