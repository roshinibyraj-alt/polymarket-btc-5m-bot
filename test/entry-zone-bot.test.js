'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Bot = require('../entry-zone-bot');
const PaperLedgerStore = require('../paper-ledger-store');
const { startApplication, LEDGER_FILENAME } = require('../index');

const START = 1_800_000_000_000;
const WINDOW = 300_000;

function book(ask, size = 5000, bid = ask - 0.01, moreAsks = []) {
  return {
    bids: [{ price: bid, size: 5000 }],
    asks: [{ price: ask, size }, ...moreAsks.map(([price, levelSize]) => ({ price, size: levelSize }))],
  };
}

function btcFeedForDirection(direction = 'UP') {
  return {
    setDirection(next) { direction = next; },
    priceAtOrBefore(targetAt) {
      const target = Number(targetAt);
      if (direction === 'STALE') return null;
      if (direction === 'FLAT') return { price: 100_000, at: target, ageMs: 0 };
      if (direction === 'CONFLICT') {
        const price = target < START + 120_000 ? 100_200 : 100_100;
        return { price, at: target, ageMs: 0 };
      }
      if (direction === 'WEAK') {
        const price = target < START + 120_000 ? 100_010 : 100_030;
        return { price, at: target, ageMs: 0 };
      }
      const elapsedFromTwoMinuteStart = target - (START + 60_000);
      const drift = Math.max(0, elapsedFromTwoMinuteStart / 120_000 * 100);
      const price = 100_000 + (direction === 'DOWN' ? -drift : drift);
      return { price, at: target, ageMs: 0 };
    },
  };
}

async function fixture({
  winner = null,
  initialUp = 0.35,
  initialDown = 0.40,
  upSize = 5000,
  store = null,
  btcDirection = 'UP',
} = {}) {
  let clock = START + 1000;
  const books = {
    u: book(initialUp, upSize),
    d: book(initialDown),
  };
  const marketData = {
    getBtcMarket: async (start, windowMs) => ({
      id: `m-${start}`,
      start,
      end: start + windowMs,
      title: 'BTC 5m',
      tokens: { UP: 'u', DOWN: 'd' },
      feeSchedule: { rate: 0.05, exponent: 1 },
    }),
    getBtcPriceToBeat: async (market) => ({
      price: 100_000, at: clock, referenceTimestamp: market.start,
      source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    }),
    getBook: async (token) => books[token],
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => winner,
  };
  const btcFeed = btcFeedForDirection(btcDirection);
  const bot = new Bot({ now: () => clock, marketData, btcFeed, store });
  bot.log = () => {};
  await bot.tick(clock);
  const quote = (side, at, nextBook) => {
    clock = START + at;
    const token = side === 'UP' ? 'u' : 'd';
    books[token] = nextBook;
    bot.applyBook(side, nextBook, clock);
    bot.evaluate(clock);
  };
  const quoteBoth = (at, upBook, downBook) => {
    clock = START + at;
    books.u = upBook;
    books.d = downBook;
    bot.applyBook('UP', upBook, clock);
    bot.applyBook('DOWN', downBook, clock);
    bot.evaluate(clock);
  };
  const tick = async (at) => {
    clock = START + at;
    await bot.tick(clock);
  };
  return { bot, quote, quoteBoth, tick, books, marketData, btcFeed, now: () => clock };
}

test('waits for the 3:15 BTC confirmation before selecting the signalled side', async () => {
  const f = await fixture();
  f.quoteBoth(179_999, book(0.35), book(0.40));
  assert.equal(f.bot.snapshot().positions.length, 0);
  f.quoteBoth(180_000, book(0.35), book(0.40));
  assert.equal(f.bot.snapshot().positions.length, 0);
  assert.equal(f.bot.snapshot().currentWindow.btcCheck.confirmationCount, 1);
  f.quoteBoth(195_000, book(0.35), book(0.40));
  const state = f.bot.snapshot();
  assert.equal(state.currentWindow.end - state.currentWindow.start, WINDOW);
  assert.equal(state.positions.length, 1);
  assert.deepEqual(
    [state.positions[0].side, state.positions[0].shares, state.positions[0].requestedShares],
    ['UP', 300, 300],
  );
  assert.equal(state.positions[0].signalSide, 'UP');
  assert.equal(state.positions[0].signalAsk, 0.35);
  assert.equal(state.positions[0].sideSelection, 'SIGNAL_SIDE');
  assert.equal(state.positions[0].btcConfirmationCount, 2);
  assert.equal(state.positions[0].entryPrice, 0.35);
  assert.equal(state.positions[0].orderType, 'PAPER_TAKER_MARKET');
  assert.equal(state.strategy.entryDelayMs, 180_000);
  assert.equal(state.strategy.entryIntervalMs, 15_000);
  assert.equal(state.strategy.maxFilledEntriesPerWindow, 3);
});

test('rebuilds settled equity history and drawdown metrics from the saved trade ledger', async () => {
  const saved = {
    schemaVersion: 1,
    strategyId: Bot.STRATEGY.id,
    createdAt: START,
    account: {
      startingCapital: 10_000,
      cash: 10_000,
      realizedPnl: 0,
      fees: 0,
      entries: 3,
      wins: 2,
      losses: 1,
      stops: 0,
      settlements: 3,
    },
    currentWindowStart: null,
    windows: [],
    positions: [],
    trades: [
      { id: 'latest', closedAt: START + 3000, pnl: 100 },
      { id: 'trough', closedAt: START + 2000, pnl: -150 },
      { id: 'peak', closedAt: START + 1000, pnl: 50 },
    ],
    events: [],
    marketFeed: { status: 'WAITING', lastMessageAt: null, error: null },
    persistence: { enabled: true, error: null, lastSavedAt: START },
  };
  let written;
  const store = {
    load: () => structuredClone(saved),
    async save(value) { written = structuredClone(value); },
  };
  const bot = new Bot({ now: () => START + 4000, marketData: {}, store });
  await bot.initialize();
  const account = bot.snapshot().account;
  assert.deepEqual(account.equityCurve, [
    { at: START, equity: 10_000 },
    { at: START + 1000, equity: 10_050 },
    { at: START + 2000, equity: 9900 },
    { at: START + 3000, equity: 10_000 },
  ]);
  assert.equal(account.settledBalance, 10_000);
  assert.equal(account.peakEquity, 10_050);
  assert.equal(account.drawdownFromPeak, 50);
  assert.equal(account.drawdownPercent, 0.5);
  assert.equal(account.maxDrawdown, 150);
  assert.equal(account.equityHistoryComplete, true);
  assert.deepEqual(written.equityCurve, account.equityCurve);
});

test('uses BTC confirmation to choose the signal or opposite side, skipping ties and band edges', async () => {
  const cases = [
    { up: 0.35, down: 0.35, expected: 0 },
    { up: 0.20, down: 0.40, expected: 0 },
    { up: 0.40, down: 0.60, expected: 0 },
    { up: 0.60, down: 0.40, expected: 0 },
    { up: 0.399, down: 0.60, expected: 1, side: 'UP', signalSide: 'UP' },
    { up: 0.35, down: 0.40, expected: 1, side: 'UP', signalSide: 'UP' },
    { up: 0.40, down: 0.35, expected: 1, side: 'UP', signalSide: 'DOWN' },
  ];
  for (const scenario of cases) {
    const f = await fixture();
    f.quoteBoth(180_000, book(scenario.up), book(scenario.down));
    f.quoteBoth(195_000, book(scenario.up), book(scenario.down));
    const { positions } = f.bot.snapshot();
    assert.equal(positions.length, scenario.expected, `${scenario.up}/${scenario.down}`);
    if (scenario.side) {
      assert.equal(positions[0].side, scenario.side);
      assert.equal(positions[0].signalSide, scenario.signalSide);
    }
  }
  const opposite = await fixture({ btcDirection: 'DOWN' });
  opposite.quoteBoth(180_000, book(0.35), book(0.40));
  opposite.quoteBoth(195_000, book(0.35), book(0.40));
  assert.equal(opposite.bot.snapshot().positions[0].side, 'DOWN');
  assert.equal(opposite.bot.snapshot().positions[0].sideSelection, 'OPPOSITE_SIDE');
});

test('skips weak or conflicting BTC direction and restarts confirmation after a side flip', async () => {
  for (const btcDirection of ['FLAT', 'WEAK', 'CONFLICT', 'STALE']) {
    const f = await fixture({ btcDirection });
    f.quoteBoth(180_000, book(0.35), book(0.40));
    f.quoteBoth(195_000, book(0.35), book(0.40));
    assert.equal(f.bot.snapshot().positions.length, 0, btcDirection);
  }

  const f = await fixture();
  f.quoteBoth(180_000, book(0.35), book(0.40));
  assert.equal(f.bot.snapshot().currentWindow.btcCheck.confirmationCount, 1);
  f.btcFeed.setDirection('DOWN');
  f.quoteBoth(195_000, book(0.35), book(0.40));
  assert.equal(f.bot.snapshot().positions.length, 0, 'the changed direction starts a new confirmation');
  assert.equal(f.bot.snapshot().currentWindow.btcCheck.confirmationCount, 1);
  f.quoteBoth(210_000, book(0.35), book(0.40));
  assert.equal(f.bot.snapshot().positions[0].side, 'DOWN');
});

test('fails closed when the official opening reference is unavailable', async () => {
  const f = await fixture();
  f.bot.currentWindow.openingReference = null;
  f.bot.currentWindow.openingReferenceStatus = 'UNAVAILABLE';
  f.quoteBoth(180_000, book(0.35), book(0.40));
  f.quoteBoth(195_000, book(0.35), book(0.40));
  assert.equal(f.bot.snapshot().positions.length, 0);
  assert.match(f.bot.snapshot().currentWindow.btcCheck.message, /opening reference/i);
});

test('keeps a signal active and buys after BTC confirms on the next 15-second block', async () => {
  const f = await fixture();
  f.quoteBoth(180_000, book(0.45), book(0.55));
  assert.equal(f.bot.snapshot().positions.length, 0);
  assert.equal(f.bot.currentWindow.activeEntrySlotStatus, 'WAITING');

  f.quoteBoth(187_500, book(0.39), book(0.55));
  assert.equal(f.bot.snapshot().positions.length, 0);
  assert.equal(f.bot.snapshot().currentWindow.btcCheck.confirmationCount, 1);

  f.quoteBoth(195_000, book(0.39), book(0.55));
  let state = f.bot.snapshot();
  assert.equal(state.positions.length, 1);
  assert.equal(state.positions[0].triggerSlotIndex, 1);
  assert.equal(state.positions[0].side, 'UP');
  assert.equal(state.positions[0].signalSide, 'UP');

  f.quoteBoth(194_999, book(0.38), book(0.55));
  assert.equal(f.bot.snapshot().positions.length, 1, 'one entry maximum within a block');
});

test('expires an untriggered signal and requires two fresh confirmation blocks', async () => {
  const f = await fixture();
  f.quoteBoth(180_000, book(0.45), book(0.55));
  f.quoteBoth(194_999, book(0.45), book(0.55));
  assert.equal(f.bot.snapshot().positions.length, 0);

  f.quoteBoth(195_000, book(0.45), book(0.55));
  assert.equal(f.bot.currentWindow.lastEntrySlotIndex, 0);
  assert.equal(f.bot.currentWindow.activeEntrySlotIndex, 1);
  f.quoteBoth(202_000, book(0.39), book(0.55));
  assert.equal(f.bot.snapshot().positions.length, 0);
  f.quoteBoth(210_000, book(0.39), book(0.55));
  const state = f.bot.snapshot();
  assert.equal(state.positions.length, 1);
  assert.equal(state.positions[0].triggerSlotIndex, 2);
});

test('stops after three filled entries even though more 15-second slots remain', async () => {
  const f = await fixture();
  f.quoteBoth(180_000, book(0.30, 5000), book(0.40));
  for (let index = 1; index < 8; index += 1) {
    const at = 180_000 + index * 15_000;
    f.quoteBoth(at, book(0.30, 5000), book(0.40));
    f.bot.evaluate(START + at + 100);
  }
  f.quoteBoth(299_999, book(0.30, 5000), book(0.40));
  const state = f.bot.snapshot();
  assert.equal(state.positions.length, 3);
  assert.deepEqual(state.positions.map((position) => position.triggerSlotIndex).sort(), [1, 2, 3]);
  assert.equal(state.currentWindow.entryCount, 3);
  assert.equal(state.currentWindow.maxFilledEntries, 3);
  assert.equal(state.currentWindow.entryCapReached, true);
  assert.match(f.bot.statusMessage(f.bot.currentWindow, START + 299_999), /3-trade cap reached/);
  f.quoteBoth(300_000, book(0.30), book(0.40));
  assert.equal(f.bot.snapshot().positions.length, 3);
});

test('missed signal blocks do not consume the three-entry cap', async () => {
  const f = await fixture();
  f.quoteBoth(180_000, book(0.45), book(0.55));
  f.quoteBoth(195_000, book(0.39), book(0.55));
  assert.equal(f.bot.snapshot().currentWindow.entryCount, 0);
  f.quoteBoth(210_000, book(0.39), book(0.55));
  assert.equal(f.bot.snapshot().currentWindow.entryCount, 1);
  f.quoteBoth(225_000, book(0.45), book(0.55));
  f.quoteBoth(240_000, book(0.39), book(0.55));
  f.quoteBoth(255_000, book(0.39), book(0.55));
  f.quoteBoth(270_000, book(0.39), book(0.55));
  f.quoteBoth(285_000, book(0.39), book(0.55));
  const state = f.bot.snapshot();
  assert.equal(state.positions.length, 3);
  assert.deepEqual(state.positions.map((position) => position.triggerSlotIndex).sort(), [2, 5, 6]);
  assert.equal(state.currentWindow.entryCapReached, true);
});

test('restoring an active window preserves the filled-entry cap', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cheap-side-entry-cap-'));
  const store = new PaperLedgerStore(path.join(directory, 'ledger.json'));
  const f = await fixture({ store });
  for (let index = 0; index < 6; index += 1) {
    f.quoteBoth(180_000 + index * 15_000, book(0.30), book(0.40));
  }
  await f.bot.persist();

  const restored = new Bot({ now: f.now, marketData: f.marketData, store });
  restored.log = () => {};
  await restored.initialize();
  await restored.tick(START + 225_000);
  const state = restored.snapshot();
  assert.equal(state.positions.length, 3);
  assert.equal(state.currentWindow.entryCount, 3);
  assert.equal(state.currentWindow.entryCapReached, true);
  await fs.rm(directory, { recursive: true, force: true });
});

test('restores a BTC side confirmation and completes it on the next block', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cheap-side-armed-slot-'));
  const store = new PaperLedgerStore(path.join(directory, 'ledger.json'));
  let clock = START + 1000;
  let upBook = book(0.45);
  const marketData = {
    getBtcMarket: async (start, windowMs) => ({
      id: `m-${start}`, start, end: start + windowMs, title: 'BTC 5m',
      tokens: { UP: 'u', DOWN: 'd' },
    }),
    getBtcPriceToBeat: async (market) => ({
      price: 100_000, at: clock, referenceTimestamp: market.start,
    }),
    getBook: async (token) => token === 'u' ? upBook : book(0.55),
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => null,
  };
  const btcFeed = btcFeedForDirection();
  const first = new Bot({ now: () => clock, marketData, btcFeed, store });
  first.log = () => {};
  await first.initialize();
  await first.tick(clock);
  clock = START + 180_000;
  first.applyBook('UP', upBook, clock);
  first.applyBook('DOWN', book(0.55), clock);
  first.evaluate(clock);
  await first.persist();

  clock = START + 187_500;
  upBook = book(0.39);
  const restored = new Bot({ now: () => clock, marketData, btcFeed, store });
  restored.log = () => {};
  await restored.initialize();
  await restored.tick(clock);
  assert.equal(restored.snapshot().positions.length, 0);
  clock = START + 195_000;
  await restored.tick(clock);
  assert.equal(restored.snapshot().positions.length, 1);
  assert.equal(restored.snapshot().positions[0].triggerSlotIndex, 1);
  assert.equal(restored.snapshot().positions[0].side, 'UP');
  await fs.rm(directory, { recursive: true, force: true });
});

test('restoring the ledger does not repeat a slot already bought', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cheap-side-slot-'));
  const store = new PaperLedgerStore(path.join(directory, 'ledger.json'));
  const marketData = {
    getBtcMarket: async (start, windowMs) => ({
      id: `m-${start}`, start, end: start + windowMs, title: 'BTC 5m',
      tokens: { UP: 'u', DOWN: 'd' },
    }),
    getBtcPriceToBeat: async (market) => ({
      price: 100_000, at: clock, referenceTimestamp: market.start,
    }),
    getBook: async (token) => token === 'u' ? book(0.35) : book(0.40),
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => null,
  };
  let clock = START + 1000;
  const btcFeed = btcFeedForDirection();
  const first = new Bot({ now: () => clock, marketData, btcFeed, store });
  await first.initialize();
  await first.tick(clock);
  clock = START + 180_000;
  first.applyBook('UP', book(0.35), clock);
  first.applyBook('DOWN', book(0.40), clock);
  first.evaluate(clock);
  clock = START + 195_000;
  first.applyBook('UP', book(0.35), clock);
  first.applyBook('DOWN', book(0.40), clock);
  first.evaluate(clock);
  await first.persist();

  clock = START + 195_500;
  const restored = new Bot({ now: () => clock, marketData, btcFeed, store });
  await restored.initialize();
  await restored.tick(clock);
  assert.equal(restored.snapshot().positions.length, 1);
  assert.equal(restored.snapshot().account.entries, 1);
  assert.equal(restored.snapshot().positions[0].side, 'UP');
  await fs.rm(directory, { recursive: true, force: true });
});

test('executes immediately across visible asks and reports actual partial fills', async () => {
  const f = await fixture({ btcDirection: 'DOWN' });
  f.quoteBoth(180_000, book(0.39), book(0.49, 100, 0.48, [[0.55, 500]]));
  f.quoteBoth(195_000, book(0.39), book(0.49, 100, 0.48, [[0.55, 500]]));
  const [position] = f.bot.snapshot().positions;
  assert.equal(position.orderType, 'PAPER_TAKER_MARKET');
  assert.equal(position.side, 'DOWN');
  assert.equal(position.signalSide, 'UP');
  assert.equal(position.signalAsk, 0.39);
  assert.equal(position.requestedShares, 300);
  assert.equal(position.shares, 300);
  assert.equal(position.entryPrice, 0.53);
  assert.equal(position.unfilledShares, 0);
  assert.deepEqual(position.entryFills.map((fill) => [fill.price, fill.shares]), [[0.49, 100], [0.55, 200]]);

  const partial = await fixture({ btcDirection: 'DOWN' });
  partial.quoteBoth(180_000, book(0.30), book(0.40, 120));
  partial.quoteBoth(195_000, book(0.30), book(0.40, 120));
  const [partialPosition] = partial.bot.snapshot().positions;
  assert.equal(partialPosition.side, 'DOWN');
  assert.equal(partialPosition.requestedShares, 300);
  assert.equal(partialPosition.shares, 120);
  assert.equal(partialPosition.unfilledShares, 180);
  assert.equal(partial.bot.snapshot().currentWindow.entryCount, 1, 'a partial fill counts as one filled entry');
});

test('does not use stale or crossed asks to choose a side', async () => {
  const stale = await fixture();
  stale.bot.evaluate(START + 180_000);
  assert.equal(stale.bot.snapshot().positions.length, 0);

  const crossed = await fixture();
  crossed.quoteBoth(180_000, book(0.35, 5000, 0.35), book(0.40));
  assert.equal(crossed.bot.snapshot().positions.length, 0);
});

test('holds bought shares without stops and settles only after official resolution', async () => {
  const f = await fixture({ winner: 'DOWN', btcDirection: 'DOWN' });
  f.quoteBoth(180_000, book(0.35), book(0.40));
  f.quoteBoth(195_000, book(0.35), book(0.40));
  f.quote('DOWN', 181_000, book(0.05, 5000, 0.04));
  assert.equal(f.bot.snapshot().trades.length, 0);
  assert.equal(f.bot.snapshot().positions[0].status, 'OPEN');
  await f.tick(WINDOW + 5000);
  const state = f.bot.snapshot();
  assert.equal(state.positions.length, 0);
  assert.equal(state.trades[0].reason, 'SETTLEMENT_WIN');
  assert.equal(state.trades[0].winner, 'DOWN');
  assert.equal(state.account.stops, 0);
  assert.equal(state.account.equityCurve.at(-1).equity, state.account.settledBalance);
  assert.equal(state.account.drawdownFromPeak, 0);
});

test('starts a fresh $10,000 BTC-confirmed ledger and preserves the prior history file', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cheap-side-paper-'));
  const previousCheapSidePath = path.join(directory, 'btc-5m-opposite-cheap-side-15s-paper-v2.json');
  const previousFifteenMinutePath = path.join(directory, 'btc-15m-entry-zone-paper-v1.json');
  const previousCheapSide = { strategyId: 'old-cheap-side', account: { cash: 1234 }, trades: [{ id: 'old-trade' }] };
  const previousFifteenMinute = { oldStrategy: true, account: { cash: 2345 }, trades: [{ id: 'old-15m-trade' }] };
  await fs.writeFile(previousCheapSidePath, JSON.stringify(previousCheapSide));
  await fs.writeFile(previousFifteenMinutePath, JSON.stringify(previousFifteenMinute));
  const marketData = { getBtcMarket: async () => null };
  const btcFeed = { start() {}, stop() {}, snapshot: () => ({ status: 'CONNECTED' }) };
  const first = await startApplication({ env: { BOT_STATE_DIR: directory }, marketData, btcFeed, listen: false });
  await first.bot.stopAndFlush();
  assert.equal(first.bot.snapshot().strategy.id, 'polymarket-btc5m-btc-confirmed-side-15s-paper-v3');
  assert.equal(first.bot.snapshot().historyResetId, 'btc5m-btc-confirmed-side-reset-20270102-v1');
  assert.equal(first.bot.snapshot().account.cash, 10_000);
  assert.equal(first.bot.snapshot().account.entries, 0);
  assert.deepEqual(first.bot.snapshot().positions, []);
  assert.deepEqual(first.bot.snapshot().trades, []);
  assert.deepEqual(JSON.parse(await fs.readFile(previousCheapSidePath, 'utf8')), previousCheapSide);
  assert.deepEqual(JSON.parse(await fs.readFile(previousFifteenMinutePath, 'utf8')), previousFifteenMinute);
  const saved = new PaperLedgerStore(path.join(directory, LEDGER_FILENAME)).load();
  assert.equal(saved.strategyId, first.bot.snapshot().strategy.id);

  saved.account.cash = 9500;
  await new PaperLedgerStore(path.join(directory, LEDGER_FILENAME)).save(saved);
  const second = await startApplication({ env: { BOT_STATE_DIR: directory }, marketData, btcFeed, listen: false });
  await second.bot.stopAndFlush();
  assert.equal(second.bot.snapshot().account.cash, 9500);
  await fs.rm(directory, { recursive: true, force: true });
});
