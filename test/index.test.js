'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const SupertrendStrategyBot = require('../supertrend-strategy-bot');
const {
  startApplication,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_LEDGER_FILENAME,
  PREVIOUS_RESET_REQUEST_ID,
  PREVIOUS_SUPERTREND_RESET_REQUEST_ID,
  PREVIOUS_STRATEGY_ID,
  CONFIRMED_RESET_COUNTS,
  CONFIRMED_SUPERTREND_RESET_COUNTS,
  CLEAR_APPROVAL,
  STRATEGY,
} = require('../index');

const oldLedger = () => ({
  strategyId: PREVIOUS_STRATEGY_ID,
  strategyVersion: 8,
  historyResetRequestId: PREVIOUS_RESET_REQUEST_ID,
  accounts: { '5m': {
    initialCapital: 10_000,
    cash: 7100,
    positions: Array.from({ length: CONFIRMED_RESET_COUNTS.open }, (_, index) => ({
      id: `open-${index + 1}`,
      strategyId: PREVIOUS_STRATEGY_ID,
      side: index % 2 ? 'DOWN' : 'UP',
      status: 'OPEN',
      shares: 50,
    })),
    history: Array.from({ length: CONFIRMED_RESET_COUNTS.closed }, (_, index) => ({ id: `closed-${index + 1}` })),
    equityCurve: [{ at: 1, equity: 9000 }],
  } },
  events: [{ at: 1, message: 'old strategy' }],
  tradeSequence: 3,
  windowSchedules: {},
  shadowComparison: { status: 'COLLECTING', observedWindows: 48 },
  ledgerReset: { requestId: PREVIOUS_RESET_REQUEST_ID, clearPending: false },
});

const currentSupertrendLedger = () => ({
  strategyId: STRATEGY.id,
  strategyVersion: STRATEGY.version,
  historyResetRequestId: PREVIOUS_SUPERTREND_RESET_REQUEST_ID,
  accounts: { '5m': {
    initialCapital: 10_000,
    cash: 6_720.972366838002,
    positions: CONFIRMED_SUPERTREND_RESET_COUNTS.activeOpenPositions.map((position, index) => ({
      ...position,
      strategyId: STRATEGY.id,
      status: 'OPEN',
      initialShares: position.shares,
      cost: 180,
      entryFees: 3.6,
      windowStart: 1_798_244_400_000 + index * 300_000,
      windowEnd: 1_798_244_700_000 + index * 300_000,
    })),
    history: Array.from({ length: CONFIRMED_SUPERTREND_RESET_COUNTS.activeClosed },
      (_, index) => ({ id: `active-closed-${index + 1}` })),
    equityCurve: [{ at: 1, equity: 9_500 }],
  } },
  threeMinuteShadowAccount: {
    initialCapital: 10_000,
    cash: 9_676.45238,
    positions: CONFIRMED_SUPERTREND_RESET_COUNTS.shadowOpenPositions.map((position, index) => ({
      ...position,
      strategyId: SupertrendStrategyBot.SHADOW_STRATEGY_ID,
      status: 'OPEN',
      initialShares: position.shares,
      cost: 180,
      entryFees: 3.6,
      windowStart: 1_798_244_400_000 + index * 300_000,
      windowEnd: 1_798_244_700_000 + index * 300_000,
    })),
    history: [{ id: 'shadow-closed-1' }],
    equityCurve: [{ at: 1, equity: 9_900 }],
  },
  shadowLedgerVersion: 1,
  events: [{ at: 1, message: 'current strategy history' }],
  tradeSequence: 124,
  shadowTradeSequence: 2,
  windowSchedules: {},
  shadowSchedules: {},
  ledgerReset: { requestId: PREVIOUS_SUPERTREND_RESET_REQUEST_ID, clearPending: false },
});

const marketData = { getBtcMarket: async () => null, getMarket: async () => null, resolvedWinner: () => null };
const delay = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function withDirectory(run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-pattern-reset-'));
  const apps = [];
  const boot = async (approval, data = marketData) => {
    const app = await startApplication({
      env: { BOT_STATE_DIR: directory, PAPER_RESET_APPROVAL: approval },
      marketData: data,
      listen: false,
    });
    apps.push(app);
    return app.bot;
  };
  try {
    await run(directory, boot);
  } finally {
    for (const { bot } of apps) bot.stop();
    for (const { bot } of apps) {
      while (bot.busy) await delay();
      await bot.saveChain;
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const read = async (directory) => JSON.parse(await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8'));
const write = async (directory, ledger) => fs.writeFile(path.join(directory, PAPER_LEDGER_FILENAME), JSON.stringify(ledger));

test('Supertrend reset is scoped to the confirmed previous ledger', () => {
  assert.equal(STRATEGY.id, 'btc5m-binance-30s-supertrend-v5');
  assert.equal(CLEAR_APPROVAL, 'polymarket-btc5m-supertrend-reset-20261226-v3');
  assert.equal(PREVIOUS_SUPERTREND_RESET_REQUEST_ID, 'polymarket-btc5m-supertrend-reset-20261226-v1');
  assert.equal(PREVIOUS_STRATEGY_ID, 'btc5m-lagging-side-momentum-overtake-v1');
  assert.equal(PREVIOUS_RESET_REQUEST_ID, 'polymarket-btc5m-momentum-overtake-reset-20261225-v1');
  assert.deepEqual(CONFIRMED_RESET_COUNTS, { closed: 202, open: 0 });
  assert.deepEqual({
    activeClosed: CONFIRMED_SUPERTREND_RESET_COUNTS.activeClosed,
    activeOpen: CONFIRMED_SUPERTREND_RESET_COUNTS.activeOpen,
    activeOpenPositions: CONFIRMED_SUPERTREND_RESET_COUNTS.activeOpenPositions,
    shadowClosed: CONFIRMED_SUPERTREND_RESET_COUNTS.shadowClosed,
    shadowOpen: CONFIRMED_SUPERTREND_RESET_COUNTS.shadowOpen,
    shadowOpenPositions: CONFIRMED_SUPERTREND_RESET_COUNTS.shadowOpenPositions,
  }, {
    activeClosed: 123,
    activeOpen: 2,
    activeOpenPositions: [
      { id: 'btc-supertrend-1798244400000-DOWN-124', side: 'DOWN', shares: 300 },
      { id: 'btc-supertrend-1798244700000-DOWN-125', side: 'DOWN', shares: 300 },
    ],
    shadowClosed: 1,
    shadowOpen: 2,
    shadowOpenPositions: [
      { id: 'btc-supertrend-shadow-1798244400000-DOWN-2', side: 'DOWN', shares: 300 },
      { id: 'btc-supertrend-shadow-1798244700000-DOWN-3', side: 'DOWN', shares: 300 },
    ],
  });
});

test('30-second strategy migration preserves an existing v4 ledger and reset marker', () => withDirectory(async (directory, boot) => {
  const oldStrategyId = 'btc5m-binance-1m-supertrend-v4';
  const trade = {
    id: 'v4-open-position',
    strategyId: oldStrategyId,
    side: 'UP',
    status: 'OPEN',
    initialShares: 300,
    shares: 300,
    cost: 135,
    entryFees: 0,
    windowStart: 1_800_000_000_000,
    windowEnd: 1_800_000_300_000,
  };
  await write(directory, {
    strategyId: oldStrategyId,
    strategyVersion: 4,
    historyResetRequestId: CLEAR_APPROVAL,
    accounts: { '5m': {
      initialCapital: 10_000,
      cash: 9_865,
      positions: [trade],
      history: [{ ...trade, id: 'v4-closed-position', status: 'RESOLVED' }],
      equityCurve: [{ at: 1, equity: 10_000 }],
    } },
    threeMinuteShadowAccount: {
      initialCapital: 10_000,
      cash: 10_000,
      positions: [],
      history: [],
      equityCurve: [],
    },
    shadowLedgerVersion: 1,
    events: [],
    tradeSequence: 96,
    shadowTradeSequence: 0,
    windowSchedules: {},
    shadowSchedules: {},
    lastProcessedCandleEndAt: 1_800_000_000_000,
    lastProcessedShadowCandleEndAt: 1_800_000_000_000,
    ledgerReset: { requestId: CLEAR_APPROVAL, mode: 'permanent_clear' },
  });

  const bot = await boot();
  assert.equal(bot.resetHold, null);
  assert.equal(bot.accounts['5m'].cash, 9_865);
  assert.equal(bot.accounts['5m'].positions[0].id, 'v4-open-position');
  assert.equal(bot.accounts['5m'].history[0].id, 'v4-closed-position');
  assert.equal(bot.historyResetRequestId, CLEAR_APPROVAL);

  const saved = await read(directory);
  assert.equal(saved.strategyId, STRATEGY.id);
  assert.equal(saved.historyResetRequestId, CLEAR_APPROVAL);
  assert.equal(saved.accounts['5m'].cash, 9_865);
  assert.equal(saved.accounts['5m'].positions[0].id, 'v4-open-position');
  assert.equal(saved.accounts['5m'].history[0].id, 'v4-closed-position');
  assert.equal(saved.ledgerReset.requestId, CLEAR_APPROVAL);
}));

test('30-second active upgrade preserves the paper ledger and starts a separate $10,000 shadow account', () => withDirectory(async (directory, boot) => {
  const oldStrategyId = SupertrendStrategyBot.PREVIOUS_SUPERTREND_STRATEGY_ID;
  const saved = {
    strategyId: oldStrategyId,
    strategyVersion: 2,
    historyResetRequestId: CLEAR_APPROVAL,
    accounts: { '5m': {
      initialCapital: 10_000,
      cash: 9_700,
      positions: [{
        id: 'open-before-timeframe-upgrade',
        strategyId: oldStrategyId,
        side: 'UP',
        initialShares: 10,
        shares: 10,
        cost: 300,
        entryFees: 0,
      }],
      history: [{
        id: 'closed-before-timeframe-upgrade',
        strategyId: SupertrendStrategyBot.LEGACY_ONE_MINUTE_STRATEGY_ID,
        side: 'DOWN',
        initialShares: 5,
        cost: 100,
        entryFees: 0,
      }],
      equityCurve: [{ at: 1, equity: 10_000 }],
    } },
    events: [],
    tradeSequence: 2,
    windowSchedules: {},
    lastProcessedCandleEndAt: 1_800_000_000_000,
    ledgerReset: {
      requestId: CLEAR_APPROVAL,
      mode: 'permanent_clear',
      permanentClear: true,
      clearedClosed: 202,
      clearedOpen: 0,
      initialCapital: 10_000,
    },
  };
  await write(directory, saved);

  const bot = await boot();
  assert.equal(bot.resetHold, null);
  assert.equal(bot.accounts['5m'].cash, 9_700);
  assert.equal(bot.accounts['5m'].positions.length, 1);
  assert.equal(bot.accounts['5m'].history.length, 1);
  assert.equal(bot.threeMinuteShadowAccount.initialCapital, 10_000);
  assert.equal(bot.threeMinuteShadowAccount.cash, 10_000);
  assert.equal(bot.threeMinuteShadowAccount.positions.length, 0);
  assert.equal(bot.threeMinuteShadowAccount.history.length, 0);
  assert.equal(bot.shadowLedgerVersion, 1);
  const shadowSignal = {
    type: 'SUPERTREND_SHADOW_SIGNAL',
    signal: 'SELL',
    direction: 'DOWN',
    candleStartAt: 1_800_000_180_000,
    candleEndAt: 1_800_000_360_000,
    closed: true,
    sourceBars: [{ startAt: 1_800_000_180_000, endAt: 1_800_000_240_000, closed: true }],
  };
  bot.threeMinuteShadowSignals = [shadowSignal];
  bot.lastProcessedShadowCandleEndAt = shadowSignal.candleEndAt;
  bot.dirty = true;
  await bot.flushLedger();
  bot.stop();
  while (bot.busy) await delay();
  await bot.saveChain;

  const migrated = await read(directory);
  assert.equal(migrated.strategyId, STRATEGY.id);
  assert.equal(migrated.historyResetRequestId, CLEAR_APPROVAL);
  assert.equal(migrated.accounts['5m'].cash, 9_700);
  assert.equal(migrated.accounts['5m'].positions[0].id, 'open-before-timeframe-upgrade');
  assert.equal(migrated.accounts['5m'].history[0].id, 'closed-before-timeframe-upgrade');
  assert.equal(migrated.threeMinuteShadowAccount.initialCapital, 10_000);
  assert.equal(migrated.threeMinuteShadowAccount.cash, 10_000);
  assert.equal(migrated.shadowLedgerVersion, 1);
  assert.equal(migrated.ledgerReset.requestId, CLEAR_APPROVAL);
  assert.equal(migrated.ledgerReset.clearedClosed, 202);
  assert.equal(migrated.threeMinuteShadowSignals[0].candleEndAt, shadowSignal.candleEndAt);
  assert.equal(migrated.lastProcessedShadowCandleEndAt, shadowSignal.candleEndAt);
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.archive-')), false);
  const restored = await boot();
  assert.equal(restored.threeMinuteShadowSignals[0].candleEndAt, shadowSignal.candleEndAt);
  assert.equal(restored.accounts['5m'].positions[0].id, 'open-before-timeframe-upgrade');
}));

test('shadow cash, positions, results, and equity survive restart independently', () => withDirectory(async (directory, boot) => {
  const bot = await boot();
  const closed = {
    id: 'shadow-closed-1',
    strategyId: SupertrendStrategyBot.SHADOW_STRATEGY_ID,
    side: 'UP',
    status: 'RESOLVED',
    initialShares: 300,
    shares: 300,
    cost: 135,
    entryFees: 1,
    fees: 2,
    pnl: 20,
    closedAt: 100,
  };
  const open = {
    id: 'shadow-open-2',
    strategyId: SupertrendStrategyBot.SHADOW_STRATEGY_ID,
    side: 'DOWN',
    status: 'OPEN',
    initialShares: 300,
    shares: 300,
    cost: 120,
    entryFees: 1,
    fees: 1,
    windowStart: 1_800_000_000_000,
    windowEnd: 1_800_000_300_000,
    mark: { at: 200, value: 150, bid: 0.5 },
  };
  bot.threeMinuteShadowAccount.cash = 9_845;
  bot.threeMinuteShadowAccount.positions = [open];
  bot.threeMinuteShadowAccount.history = [closed];
  bot.threeMinuteShadowAccount.equityCurve = [{ at: 200, equity: 10_015, settledBalance: 10_020 }];
  bot.shadowSchedules = { '1800000000000': { windowStart: 1_800_000_000_000, audit: [] } };
  bot.dirty = true;
  await bot.flushLedger();
  bot.stop();
  while (bot.busy) await delay();
  await bot.saveChain;

  const restored = await boot();
  assert.equal(restored.accounts['5m'].cash, 10_000);
  assert.equal(restored.threeMinuteShadowAccount.cash, 9_845);
  assert.equal(restored.threeMinuteShadowAccount.positions[0].id, open.id);
  assert.equal(restored.threeMinuteShadowAccount.history[0].id, closed.id);
  assert.equal(restored.threeMinuteShadowAccount.equityCurve[0].equity, 10_015);
  assert.ok(restored.shadowSchedules['1800000000000']);
}));

test('previous strategy ledger is held and untouched without the exact reset approval', () => withDirectory(async (directory, boot) => {
  const saved = oldLedger();
  await write(directory, saved);
  const before = await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8');
  for (const approval of [undefined, 'true', PREVIOUS_RESET_REQUEST_ID, `${CLEAR_APPROVAL}x`]) {
    const bot = await boot(approval);
    assert.ok(bot.resetHold);
    assert.equal(bot.running, false);
    assert.deepEqual([bot.resetHold.previousClosed, bot.resetHold.previousOpen], [202, 0]);
    assert.equal(await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8'), before);
  }
}));

test('approved permanent reset clears the confirmed ledger and old BTC archives', () => withDirectory(async (directory, boot) => {
  const priorLedger = oldLedger();
  await write(directory, priorLedger);
  const sideFiles = [
    `${PAPER_LEDGER_FILENAME}.archive-old`,
    `${PAPER_LEDGER_FILENAME}.123.tmp`,
  ];
  for (const name of sideFiles) await fs.writeFile(path.join(directory, name), 'old');
  const oldArchive = 'paper-ledger-archive-polymarket-btc5m-old.json';
  await fs.writeFile(path.join(directory, oldArchive), 'old BTC history');
  const unrelatedArchive = 'paper-ledger-archive-unrelated-bot.json';
  await fs.writeFile(path.join(directory, unrelatedArchive), 'keep');
  await fs.writeFile(path.join(directory, PREVIOUS_LEDGER_FILENAME), 'unrelated');
  let ledgerAtScan;
  const bot = await boot(CLEAR_APPROVAL, {
    ...marketData,
    getBtcMarket: async () => {
      ledgerAtScan = await read(directory);
      return null;
    },
  });
  bot.stop();
  while (bot.busy) await delay();
  await bot.saveChain;
  assert.equal(ledgerAtScan.strategyId, STRATEGY.id);
  assert.equal(ledgerAtScan.historyResetRequestId, CLEAR_APPROVAL);
  assert.deepEqual(ledgerAtScan.accounts['5m'], {
    initialCapital: 10_000, cash: 10_000, positions: [], history: [], equityCurve: [],
  });
  assert.equal(ledgerAtScan.shadowComparison, undefined);
  assert.deepEqual([ledgerAtScan.ledgerReset.mode, ledgerAtScan.ledgerReset.permanentClear,
    ledgerAtScan.ledgerReset.clearedClosed, ledgerAtScan.ledgerReset.clearedOpen],
   ['permanent_clear', true, 202, 0]);
  assert.equal(ledgerAtScan.ledgerReset.clearPending, false);
  assert.ok(ledgerAtScan.ledgerReset.clearCompletedAt);
  assert.deepEqual((await fs.readdir(directory)).sort(),
    [PAPER_LEDGER_FILENAME, PREVIOUS_LEDGER_FILENAME, unrelatedArchive].sort());
}));

test('the reset approval is idempotent on restart and preserves new strategy trades', () => withDirectory(async (directory, boot) => {
  await write(directory, oldLedger());
  const first = await boot(CLEAR_APPROVAL);
  first.stop();
  while (first.busy) await delay();
  await first.saveChain;
  const saved = await read(directory);
  saved.accounts['5m'].cash = 9300;
  saved.accounts['5m'].history.push({
    id: 'new-trade',
    strategyId: STRATEGY.id,
    side: 'UP',
    initialShares: 20,
    cost: 5,
    entryFees: 0,
  });
  await write(directory, saved);
  for (const approval of [CLEAR_APPROVAL, undefined]) {
    const bot = await boot(approval);
    bot.stop();
    while (bot.busy) await delay();
    await bot.saveChain;
    assert.equal(bot.resetHold, null);
    assert.equal(bot.accounts['5m'].cash, 9300);
    assert.equal(bot.accounts['5m'].history.length, 1);
    assert.equal(bot.ledgerReset.clearedClosed, 202);
  }
}));

test('approved reset pauses without touching a ledger whose counts changed', () => withDirectory(async (directory, boot) => {
  const changed = oldLedger();
  changed.accounts['5m'].history.push({ id: 'closed-after-confirmation' });
  await write(directory, changed);
  const before = await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8');
  const bot = await boot(CLEAR_APPROVAL);
  assert.ok(bot.resetHold);
  assert.deepEqual([bot.resetHold.previousClosed, bot.resetHold.previousOpen], [203, 0]);
  assert.match(bot.resetHold.reason, /Nothing was archived or reset/);
  assert.equal(await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8'), before);
  assert.deepEqual((await fs.readdir(directory)).sort(), [PAPER_LEDGER_FILENAME]);
}));

test('approved permanent reset clears both confirmed Supertrend ledgers', () => withDirectory(async (directory, boot) => {
  await write(directory, currentSupertrendLedger());
  await fs.writeFile(path.join(directory, `${PAPER_LEDGER_FILENAME}.archive-old`), 'temporary history');
  await fs.writeFile(path.join(directory, 'paper-ledger-archive-polymarket-btc5m-old.json'), 'old archive');
  await fs.writeFile(path.join(directory, 'paper-ledger-archive-unrelated.json'), 'keep');
  const bot = await boot(CLEAR_APPROVAL);
  bot.stop();
  while (bot.busy) await delay();
  await bot.saveChain;

  const saved = await read(directory);
  assert.equal(saved.historyResetRequestId, CLEAR_APPROVAL);
  for (const account of [saved.accounts['5m'], saved.threeMinuteShadowAccount]) {
    assert.equal(account.initialCapital, 10_000);
    assert.equal(account.cash, 10_000);
    assert.deepEqual(account.positions, []);
    assert.deepEqual(account.history, []);
    assert.ok(account.equityCurve.every((point) => point.equity === 10_000));
  }
  assert.equal(saved.ledgerReset.resetScope, 'active_and_shadow');
  assert.equal(saved.ledgerReset.clearedClosed, 123);
  assert.equal(saved.ledgerReset.clearedOpen, 2);
  assert.equal(saved.ledgerReset.clearedShadowClosed, 1);
  assert.equal(saved.ledgerReset.clearedShadowOpen, 2);
  assert.equal(saved.ledgerReset.permanentClear, true);
  assert.equal(saved.ledgerReset.clearPending, false);
  assert.ok(saved.ledgerReset.clearCompletedAt);
  assert.deepEqual((await fs.readdir(directory)).sort(), [
    PAPER_LEDGER_FILENAME,
    'paper-ledger-archive-unrelated.json',
  ].sort());
}));

test('two-ledger reset refuses to clear if a confirmed position changes', () => withDirectory(async (directory, boot) => {
  const changed = currentSupertrendLedger();
  changed.threeMinuteShadowAccount.positions[0].id = 'a-different-shadow-position';
  await write(directory, changed);
  const before = await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8');
  const bot = await boot(CLEAR_APPROVAL);
  assert.ok(bot.resetHold);
  assert.match(bot.resetHold.reason, /counts or open positions differ/);
  assert.equal(await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8'), before);
  assert.deepEqual((await fs.readdir(directory)).sort(), [PAPER_LEDGER_FILENAME]);
}));

test('unrecognized or malformed history is held even when reset was approved', () => withDirectory(async (directory, boot) => {
  const mismatched = oldLedger();
  mismatched.strategyId = 'unexpected-strategy';
  await write(directory, mismatched);
  const bot = await boot(CLEAR_APPROVAL);
  assert.ok(bot.resetHold);
  assert.match(bot.resetHold.reason, /not the expected one/);
  assert.deepEqual((await read(directory)).accounts, mismatched.accounts);
}));

test('startup rejects live trading mode', async () => {
  await assert.rejects(
    startApplication({ env: { LIVE_TRADING: 'true' }, listen: false }),
    /paper-only/i,
  );
});
