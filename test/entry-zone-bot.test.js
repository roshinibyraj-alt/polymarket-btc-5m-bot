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

async function fixture({ winner = null, initialUp = 0.35, initialDown = 0.40, upSize = 5000 } = {}) {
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
    getBook: async (token) => books[token],
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => winner,
  };
  const bot = new Bot({ now: () => clock, marketData });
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
  return { bot, quote, quoteBoth, tick, books };
}

test('uses five-minute markets and waits until the 3:00 trigger', async () => {
  const f = await fixture();
  f.quoteBoth(179_999, book(0.35), book(0.40));
  assert.equal(f.bot.snapshot().positions.length, 0);
  f.quoteBoth(180_000, book(0.35), book(0.40));
  const state = f.bot.snapshot();
  assert.equal(state.currentWindow.end - state.currentWindow.start, WINDOW);
  assert.equal(state.positions.length, 1);
  assert.deepEqual(
    [state.positions[0].side, state.positions[0].shares, state.positions[0].requestedShares],
    ['UP', 300, 300],
  );
  assert.equal(state.positions[0].orderType, 'PAPER_TAKER_MARKET');
  assert.equal(state.strategy.entryDelayMs, 180_000);
  assert.equal(state.strategy.entryIntervalMs, 15_000);
});

test('uses only the cheaper best ask and skips a tie or either strict price boundary', async () => {
  const cases = [
    { up: 0.35, down: 0.35, expected: 0 },
    { up: 0.20, down: 0.40, expected: 0 },
    { up: 0.40, down: 0.60, expected: 0 },
    { up: 0.60, down: 0.40, expected: 0 },
    { up: 0.399, down: 0.60, expected: 1, side: 'UP' },
    { up: 0.35, down: 0.40, expected: 1, side: 'UP' },
    { up: 0.40, down: 0.35, expected: 1, side: 'DOWN' },
  ];
  for (const scenario of cases) {
    const f = await fixture();
    f.quoteBoth(180_000, book(scenario.up), book(scenario.down));
    const { positions } = f.bot.snapshot();
    assert.equal(positions.length, scenario.expected, `${scenario.up}/${scenario.down}`);
    if (scenario.side) assert.equal(positions[0].side, scenario.side);
  }
});

test('keeps a signal active until the next 15-second boundary and buys when the ask enters the band', async () => {
  const f = await fixture();
  f.quoteBoth(180_000, book(0.45), book(0.55));
  assert.equal(f.bot.snapshot().positions.length, 0);
  assert.equal(f.bot.currentWindow.activeEntrySlotStatus, 'WAITING');

  f.quoteBoth(187_500, book(0.39), book(0.55));
  let state = f.bot.snapshot();
  assert.equal(state.positions.length, 1);
  assert.equal(state.positions[0].triggerSlotIndex, 0);
  assert.equal(state.positions[0].side, 'UP');

  f.quoteBoth(194_999, book(0.38), book(0.55));
  assert.equal(f.bot.snapshot().positions.length, 1, 'one entry maximum within a block');
});

test('expires an untriggered signal at the boundary and arms the next block', async () => {
  const f = await fixture();
  f.quoteBoth(180_000, book(0.45), book(0.55));
  f.quoteBoth(194_999, book(0.45), book(0.55));
  assert.equal(f.bot.snapshot().positions.length, 0);

  f.quoteBoth(195_000, book(0.45), book(0.55));
  assert.equal(f.bot.currentWindow.lastEntrySlotIndex, 0);
  assert.equal(f.bot.currentWindow.activeEntrySlotIndex, 1);
  f.quoteBoth(202_000, book(0.39), book(0.55));
  const state = f.bot.snapshot();
  assert.equal(state.positions.length, 1);
  assert.equal(state.positions[0].triggerSlotIndex, 1);
});

test('places one market buy per 15-second slot, through the final 4:45 check', async () => {
  const f = await fixture();
  f.quoteBoth(180_000, book(0.30, 5000), book(0.40));
  for (let index = 1; index < 8; index += 1) {
    const at = 180_000 + index * 15_000;
    f.quoteBoth(at, book(0.30, 5000), book(0.40));
    f.bot.evaluate(START + at + 100);
  }
  f.quoteBoth(299_999, book(0.30, 5000), book(0.40));
  const state = f.bot.snapshot();
  assert.equal(state.positions.length, 8);
  assert.deepEqual(state.positions.map((position) => position.triggerSlotIndex).sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(state.currentWindow.entryCount, 8);
  f.quoteBoth(300_000, book(0.30), book(0.40));
  assert.equal(f.bot.snapshot().positions.length, 8);
});

test('restores an armed signal and can fill it later in the same block', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cheap-side-armed-slot-'));
  const store = new PaperLedgerStore(path.join(directory, 'ledger.json'));
  let clock = START + 1000;
  let upBook = book(0.45);
  const marketData = {
    getBtcMarket: async (start, windowMs) => ({
      id: `m-${start}`, start, end: start + windowMs, title: 'BTC 5m',
      tokens: { UP: 'u', DOWN: 'd' },
    }),
    getBook: async (token) => token === 'u' ? upBook : book(0.55),
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => null,
  };
  const first = new Bot({ now: () => clock, marketData, store });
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
  const restored = new Bot({ now: () => clock, marketData, store });
  restored.log = () => {};
  await restored.initialize();
  await restored.tick(clock);
  assert.equal(restored.snapshot().positions.length, 1);
  assert.equal(restored.snapshot().positions[0].triggerSlotIndex, 0);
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
    getBook: async (token) => token === 'u' ? book(0.35) : book(0.40),
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => null,
  };
  let clock = START + 1000;
  const first = new Bot({ now: () => clock, marketData, store });
  await first.initialize();
  await first.tick(clock);
  clock = START + 180_000;
  first.applyBook('UP', book(0.35), clock);
  first.applyBook('DOWN', book(0.40), clock);
  first.evaluate(clock);
  await first.persist();

  clock = START + 180_500;
  const restored = new Bot({ now: () => clock, marketData, store });
  await restored.initialize();
  await restored.tick(clock);
  assert.equal(restored.snapshot().positions.length, 1);
  assert.equal(restored.snapshot().account.entries, 1);
  await fs.rm(directory, { recursive: true, force: true });
});

test('executes immediately across visible asks and reports actual partial fills', async () => {
  const f = await fixture();
  f.quoteBoth(180_000, book(0.39, 100, 0.38, [[0.55, 500]]), book(0.60));
  const [position] = f.bot.snapshot().positions;
  assert.equal(position.orderType, 'PAPER_TAKER_MARKET');
  assert.equal(position.requestedShares, 300);
  assert.equal(position.shares, 300);
  assert.equal(position.entryPrice, 0.496667);
  assert.equal(position.unfilledShares, 0);
  assert.deepEqual(position.entryFills.map((fill) => [fill.price, fill.shares]), [[0.39, 100], [0.55, 200]]);

  const partial = await fixture();
  partial.quoteBoth(180_000, book(0.30, 120), book(0.40));
  const [partialPosition] = partial.bot.snapshot().positions;
  assert.equal(partialPosition.requestedShares, 300);
  assert.equal(partialPosition.shares, 120);
  assert.equal(partialPosition.unfilledShares, 180);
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
  const f = await fixture({ winner: 'UP' });
  f.quoteBoth(180_000, book(0.35), book(0.40));
  f.quote('UP', 181_000, book(0.05, 5000, 0.04));
  assert.equal(f.bot.snapshot().trades.length, 0);
  assert.equal(f.bot.snapshot().positions[0].status, 'OPEN');
  await f.tick(WINDOW + 5000);
  const state = f.bot.snapshot();
  assert.equal(state.positions.length, 0);
  assert.equal(state.trades[0].reason, 'SETTLEMENT_WIN');
  assert.equal(state.trades[0].winner, 'UP');
  assert.equal(state.account.stops, 0);
});

test('starts a fresh $10,000 ledger without deleting the prior 15-minute history', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cheap-side-paper-'));
  const legacyPath = path.join(directory, 'btc-15m-entry-zone-paper-v1.json');
  const legacy = { oldStrategy: true, account: { cash: 1234 }, trades: [{ id: 'old-trade' }] };
  await fs.writeFile(legacyPath, JSON.stringify(legacy));
  const marketData = { getBtcMarket: async () => null };
  const first = await startApplication({ env: { BOT_STATE_DIR: directory }, marketData, listen: false });
  await first.bot.stopAndFlush();
  assert.equal(first.bot.snapshot().strategy.id, 'polymarket-btc5m-cheap-side-15s-paper-v1');
  assert.equal(first.bot.snapshot().historyResetId, 'btc5m-cheap-side-15s-reset-20270101-v1');
  assert.equal(first.bot.snapshot().account.cash, 10_000);
  assert.equal(first.bot.snapshot().account.entries, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(legacyPath, 'utf8')), legacy);
  const saved = new PaperLedgerStore(path.join(directory, LEDGER_FILENAME)).load();
  assert.equal(saved.strategyId, first.bot.snapshot().strategy.id);

  saved.account.cash = 9500;
  await new PaperLedgerStore(path.join(directory, LEDGER_FILENAME)).save(saved);
  const second = await startApplication({ env: { BOT_STATE_DIR: directory }, marketData, listen: false });
  await second.bot.stopAndFlush();
  assert.equal(second.bot.snapshot().account.cash, 9500);
  await fs.rm(directory, { recursive: true, force: true });
});
