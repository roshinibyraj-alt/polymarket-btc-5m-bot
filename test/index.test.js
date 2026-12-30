'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  startApplication,
  countArchivedOpenPositions,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_LEDGER_FILENAME,
  PREVIOUS_CURRENT_RESET_REQUEST_ID,
  OLDER_CURRENT_RESET_REQUEST_ID,
  PREVIOUS_RESET_REQUEST_ID,
  PREVIOUS_ACTIVE_RESET_REQUEST_ID,
  PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID,
  PREVIOUS_SUPERTREND_RESET_REQUEST_ID,
  PREVIOUS_SUPERTREND_STRATEGY_ID,
  PREVIOUS_RECOVERY_RESET_REQUEST_ID,
  PREVIOUS_STRATEGY_ID,
  CONFIRMED_RESET_COUNTS,
  RESET_MODE,
  CLEAR_APPROVAL,
  PEAK_SHARES_COUNTER_RESET_REQUEST_ID,
  STRATEGY,
} = require('../index');

const legacyResetCounts = Object.freeze({ closed: 15, open: 2 });

const oldLedger = () => ({
  strategyId: PREVIOUS_STRATEGY_ID,
  strategyVersion: 8,
  historyResetRequestId: PREVIOUS_RESET_REQUEST_ID,
  accounts: { '5m': {
    initialCapital: 10_000,
    cash: 7100,
    positions: Array.from({ length: legacyResetCounts.open }, (_, index) => ({
      id: `open-${index + 1}`,
      strategyId: PREVIOUS_STRATEGY_ID,
      side: index % 2 ? 'DOWN' : 'UP',
      status: 'OPEN',
      shares: 50,
    })),
    history: Array.from({ length: legacyResetCounts.closed }, (_, index) => ({ id: `closed-${index + 1}` })),
    equityCurve: [{ at: 1, equity: 9000 }],
  } },
  events: [{ at: 1, message: 'old strategy' }],
  tradeSequence: 3,
  windowSchedules: {},
  shadowComparison: { status: 'COLLECTING', observedWindows: 48 },
  ledgerReset: { requestId: PREVIOUS_RESET_REQUEST_ID, clearPending: false },
});

const confirmedOldLedger = () => {
  const saved = oldLedger();
  saved.accounts['5m'].positions = saved.accounts['5m'].positions.slice(0, 1);
  saved.accounts['5m'].history = Array.from({ length: 28 }, (_, index) => ({
    id: `confirmed-closed-${index + 1}`,
    strategyId: PREVIOUS_STRATEGY_ID,
    side: index % 2 ? 'DOWN' : 'UP',
    status: 'RESOLVED',
    initialShares: 100,
    shares: 100,
    cost: 40,
    entryFees: 0.5,
  }));
  return saved;
};

const previousActiveLedger = () => ({
  strategyId: PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID,
  strategyVersion: 10,
  historyResetRequestId: PREVIOUS_ACTIVE_RESET_REQUEST_ID,
  accounts: { '5m': {
    initialCapital: 10_000,
    cash: 10_000 - (150 * legacyResetCounts.open),
    positions: Array.from({ length: legacyResetCounts.open }, (_, index) => ({
      id: `pre-reset-${index === 0 ? 'open' : 'awaiting'}`,
      strategyId: PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID,
      side: index % 2 ? 'DOWN' : 'UP',
      status: index === 0 ? 'OPEN' : 'AWAITING_RESOLUTION',
      shares: 200,
      initialShares: 200,
      cost: 150,
      entryFees: 0,
    })),
    history: Array.from({ length: legacyResetCounts.closed }, (_, index) => ({
      id: `pre-reset-closed-${index + 1}`,
      strategyId: PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID,
      side: index % 2 ? 'DOWN' : 'UP',
      status: 'RESOLVED',
      initialShares: 100,
      shares: 100,
      cost: 50,
      entryFees: 0,
    })),
    equityCurve: [{ at: 1, equity: 10_000 }],
    totalClosed: 15,
  } },
  events: [{ at: 1, message: 'previous active Supertrend ledger' }],
  tradeSequence: 15,
  windowSchedules: {},
  ledgerReset: { requestId: PREVIOUS_ACTIVE_RESET_REQUEST_ID, mode: 'archive_reset' },
});

const currentSupertrendLedger = () => ({
  strategyId: STRATEGY.id,
  strategyVersion: STRATEGY.version,
  historyResetRequestId: CLEAR_APPROVAL,
  accounts: { '5m': {
    initialCapital: 10_000,
    cash: 9_820,
    positions: [{
      id: 'active-open-position',
      strategyId: STRATEGY.id,
      status: 'OPEN',
      side: 'UP',
      shares: 300,
      initialShares: 300,
      cost: 180,
      entryFees: 3.6,
      windowStart: 1_798_244_400_000,
      windowEnd: 1_798_244_700_000,
    }],
    history: [{
      id: 'active-closed-position',
      strategyId: STRATEGY.id,
      status: 'RESOLVED',
      side: 'DOWN',
      initialShares: 300,
      cost: 150,
      entryFees: 3,
    }],
    equityCurve: [{ at: 1, equity: 9_500 }],
  } },
  threeMinuteShadowAccount: {
    initialCapital: 10_000,
    cash: 9_900,
    positions: [{ id: 'shadow-open-position', side: 'UP', shares: 300 }],
    history: [{ id: 'shadow-closed-position' }],
    equityCurve: [{ at: 1, equity: 9_900 }],
  },
  shadowLedgerVersion: 1,
  lastProcessedShadowCandleEndAt: 1_800_000_000_000,
  threeMinuteShadowSignals: [{ id: 'shadow-signal' }],
  events: [{ at: 1, message: 'current strategy history' }],
  tradeSequence: 2,
  shadowTradeSequence: 2,
  windowSchedules: {},
  shadowSchedules: {},
  shadowComparison: { status: 'COLLECTING' },
  ledgerReset: {
    requestId: CLEAR_APPROVAL,
    mode: 'archive_reset',
    permanentClear: false,
    clearedClosed: 355,
    clearedOpen: 2,
    archivedClosed: 355,
    archivedOpen: 2,
    clearPending: false,
  },
});

const previousRecoveryLedger = () => {
  const saved = currentSupertrendLedger();
  saved.strategyVersion = 1;
  saved.historyResetRequestId = PREVIOUS_RECOVERY_RESET_REQUEST_ID;
  saved.ledgerReset.requestId = PREVIOUS_RECOVERY_RESET_REQUEST_ID;
  return saved;
};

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

test('active strategy is independent CLOB band trading with an approved archive reset', () => {
  assert.equal(STRATEGY.id, 'btc5m-clob-independent-070-recovery-cutoff-v1');
  assert.equal(STRATEGY.version, 4);
  assert.equal(STRATEGY.sharesPerEntry, 50);
  assert.equal(STRATEGY.entryPriceMin, 0.70);
  assert.equal(STRATEGY.entryPriceMax, 0.72);
  assert.equal(STRATEGY.stopLossBid, 0.50);
  assert.equal(STRATEGY.takeProfitBid, 0.99);
  assert.equal(STRATEGY.takeProfitPayoutPerShare, 1);
  assert.equal(STRATEGY.entryCutoffMs, 270_000);
  assert.equal(STRATEGY.cutoffExitBid, 0.90);
  assert.equal(STRATEGY.recoveryProfitTargetUsd, 10);
  assert.equal(CLEAR_APPROVAL, 'polymarket-btc5m-history-reset-20261231-v1');
  assert.equal(PREVIOUS_SUPERTREND_RESET_REQUEST_ID, 'polymarket-btc5m-supertrend-flat300shares-reset-20261229-v9');
  assert.equal(PREVIOUS_SUPERTREND_STRATEGY_ID, 'btc5m-binance-10s-supertrend-v7');
  assert.equal(PREVIOUS_CURRENT_RESET_REQUEST_ID, 'polymarket-btc5m-supertrend-reverse-reset-20261229-v8');
  assert.equal(OLDER_CURRENT_RESET_REQUEST_ID, 'polymarket-btc5m-supertrend-reset-20261227-v5');
  assert.equal(PREVIOUS_ACTIVE_RESET_REQUEST_ID, 'polymarket-btc5m-supertrend-reset-20261227-v4');
  assert.equal(PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID, 'btc5m-binance-30s-supertrend-v6');
  assert.equal(PREVIOUS_STRATEGY_ID, 'btc5m-lagging-side-momentum-overtake-v1');
  assert.equal(PREVIOUS_RESET_REQUEST_ID, 'polymarket-btc5m-momentum-overtake-reset-20261225-v1');
  assert.deepEqual(CONFIRMED_RESET_COUNTS, { closed: 28, open: 1 });
  assert.equal(RESET_MODE, 'archive_reset');
});

test('archive counts include positions waiting for official resolution', () => {
  assert.equal(countArchivedOpenPositions({
    accounts: { '5m': { positions: [{ id: 'awaiting', status: 'AWAITING_RESOLUTION', shares: 20 }] } },
  }), 1);
});

test('startup deletes legacy shadow state while preserving the active paper ledger', () => withDirectory(async (directory, boot) => {
  const prior = currentSupertrendLedger();
  const priorWindowStart = Date.now() - 600_000;
  prior.accounts['5m'].positions[0].windowStart = priorWindowStart;
  prior.accounts['5m'].history[0].windowStart = priorWindowStart;
  await write(directory, prior);
  const bot = await boot();
  assert.equal(bot.resetHold, null);
  assert.equal(bot.accounts['5m'].cash, 9_820);
  assert.equal(bot.accounts['5m'].positions[0].id, 'active-open-position');
  assert.equal(bot.accounts['5m'].history[0].id, 'active-closed-position');
  assert.equal(bot.accounts['5m'].history.length, 1);
  assert.equal(bot.historyResetRequestId, CLEAR_APPROVAL);
  assert.equal(bot.peakSharesCounterResetRequestId, PEAK_SHARES_COUNTER_RESET_REQUEST_ID);
  assert.ok(bot.peakSharesCounterResetAt >= priorWindowStart + 600_000);
  assert.deepEqual(bot.highestSharesInOneWindow(), { shares: 0, entries: 0, windowStart: null });
  assert.equal(bot.snapshot().threeMinuteShadow, undefined);
  assert.equal(bot.auditSnapshot().threeMinuteShadow, undefined);
  bot.stop();
  while (bot.busy) await delay();
  await bot.saveChain;

  const saved = await read(directory);
  assert.equal(saved.strategyId, STRATEGY.id);
  assert.equal(saved.historyResetRequestId, CLEAR_APPROVAL);
  assert.equal(saved.accounts['5m'].cash, 9_820);
  assert.equal(saved.accounts['5m'].positions[0].id, 'active-open-position');
  assert.equal(saved.accounts['5m'].history[0].id, 'active-closed-position');
  assert.equal(saved.peakSharesCounterResetRequestId, PEAK_SHARES_COUNTER_RESET_REQUEST_ID);
  assert.equal(saved.peakSharesCounterResetAt, bot.peakSharesCounterResetAt);
  const resetMarker = JSON.parse(await fs.readFile(
    path.join(directory, 'btc-5m-peak-shares-counter-reset.json'),
    'utf8',
  ));
  assert.deepEqual(resetMarker, {
    requestId: PEAK_SHARES_COUNTER_RESET_REQUEST_ID,
    at: bot.peakSharesCounterResetAt,
  });
  for (const key of [
    'threeMinuteShadowAccount', 'shadowLedgerVersion', 'lastProcessedShadowCandleEndAt',
    'threeMinuteShadowSignals', 'shadowSchedules', 'shadowTradeSequence', 'shadowComparison',
  ]) assert.equal(saved[key], undefined, `${key} is removed from persisted state`);
  assert.equal(saved.ledgerReset.requestId, CLEAR_APPROVAL);
  assert.equal(saved.ledgerReset.clearedClosed, 355);
  assert.equal(saved.ledgerReset.clearedOpen, 2);
  assert.equal(saved.ledgerReset.archivedClosed, 355);
  assert.equal(saved.ledgerReset.archivedOpen, 2);
  assert.equal(saved.ledgerReset.clearedShadowClosed, undefined);
  assert.equal(saved.ledgerReset.resetScope, undefined);
  assert.equal((await fs.readdir(directory)).some((name) => name.includes('.archive-')), false);

  const resetAt = bot.peakSharesCounterResetAt;
  const restarted = await boot();
  assert.equal(restarted.peakSharesCounterResetAt, resetAt);
  assert.equal(restarted.accounts['5m'].history.length, 1);
  assert.equal(restarted.accounts['5m'].positions.length, 1);
}));

test('approved recovery-sizing reset archives the previous live ledger and starts fresh', () => withDirectory(async (directory, boot) => {
  const previous = previousRecoveryLedger();
  await write(directory, previous);
  const bot = await boot(CLEAR_APPROVAL);
  assert.equal(bot.resetHold, null);
  assert.equal(bot.accounts['5m'].initialCapital, 10_000);
  assert.equal(bot.accounts['5m'].cash, 10_000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.accounts['5m'].history.length, 0);
  const current = await read(directory);
  assert.equal(current.historyResetRequestId, CLEAR_APPROVAL);
  assert.equal(current.ledgerReset.archivedClosed, previous.accounts['5m'].history.length);
  assert.equal(current.ledgerReset.archivedOpen, previous.accounts['5m'].positions.length);
  const archive = JSON.parse(await fs.readFile(path.join(directory, current.ledgerReset.archiveName), 'utf8'));
  assert.equal(archive.historyResetRequestId, PREVIOUS_RECOVERY_RESET_REQUEST_ID);
  assert.equal(archive.accounts['5m'].positions[0].id, 'active-open-position');
  assert.equal(archive.accounts['5m'].history[0].id, 'active-closed-position');
}));

test('history-only reset archives the sizing-release ledger and clears recovery state', () => withDirectory(async (directory, boot) => {
  const previous = currentSupertrendLedger();
  previous.historyResetRequestId = 'polymarket-btc5m-independent-070-recovery-sizing-reset-20261230-v1';
  previous.ledgerReset.requestId = previous.historyResetRequestId;
  previous.accounts['5m'].recoveryBySide = { UP: { netPnl: -50, targetNetPnl: 10 }, DOWN: { netPnl: 0, targetNetPnl: 10 } };
  await write(directory, previous);
  const bot = await boot(CLEAR_APPROVAL);
  assert.equal(bot.resetHold, null);
  assert.equal(bot.accounts['5m'].cash, 10_000);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.accounts['5m'].recoveryBySide.UP.netPnl, 0);
  const current = await read(directory);
  const archive = JSON.parse(await fs.readFile(path.join(directory, current.ledgerReset.archiveName), 'utf8'));
  assert.equal(archive.accounts['5m'].history[0].id, 'active-closed-position');
}));

test('previous strategy ledger is held and untouched without the exact reset approval', () => withDirectory(async (directory, boot) => {
  const saved = oldLedger();
  await write(directory, saved);
  const before = await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8');
  for (const approval of [undefined, 'true', PREVIOUS_RESET_REQUEST_ID, `${CLEAR_APPROVAL}x`]) {
    const bot = await boot(approval);
    assert.ok(bot.resetHold);
    assert.equal(bot.running, false);
    assert.deepEqual([bot.resetHold.previousClosed, bot.resetHold.previousOpen], [15, 2]);
    assert.equal(await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8'), before);
  }
}));

test('approved archive reset preserves a copy and starts a fresh ledger', () => withDirectory(async (directory, boot) => {
  const priorLedger = confirmedOldLedger();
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
    entryPriceStats: {
      UP: { shares: 0, cost: 0, entries: 0 },
      DOWN: { shares: 0, cost: 0, entries: 0 },
    },
    recoveryBySide: {
      UP: { active: false, netPnl: 0, targetNetPnl: 10, stopCount: 0, startedAt: null, completedAt: null, lastCompletedNetPnl: null, pendingResetAtWindowStart: null, resetAppliedAt: null },
      DOWN: { active: false, netPnl: 0, targetNetPnl: 10, stopCount: 0, startedAt: null, completedAt: null, lastCompletedNetPnl: null, pendingResetAtWindowStart: null, resetAppliedAt: null },
    },
  });
  assert.equal(ledgerAtScan.shadowComparison, undefined);
  assert.deepEqual([ledgerAtScan.ledgerReset.mode, ledgerAtScan.ledgerReset.permanentClear,
    ledgerAtScan.ledgerReset.clearedClosed, ledgerAtScan.ledgerReset.clearedOpen,
    ledgerAtScan.ledgerReset.archivedClosed, ledgerAtScan.ledgerReset.archivedOpen],
   ['archive_reset', false, 28, 1, 28, 1]);
  assert.equal(ledgerAtScan.ledgerReset.previousStrategyId, PREVIOUS_STRATEGY_ID);
  assert.equal(ledgerAtScan.ledgerReset.clearPending, false);
  assert.ok(ledgerAtScan.ledgerReset.clearCompletedAt);
  const archiveName = `paper-ledger-archive-${CLEAR_APPROVAL}.json`;
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, archiveName), 'utf8')), priorLedger);
  assert.deepEqual((await fs.readdir(directory)).sort(),
    [
      PAPER_LEDGER_FILENAME,
      PREVIOUS_LEDGER_FILENAME,
      'btc-5m-peak-shares-counter-reset.json',
      unrelatedArchive,
      oldArchive,
      archiveName,
    ].sort());
}));

test('approved active-Supertrend reset archives the current ledger and clears only active state', () => withDirectory(async (directory, boot) => {
  const priorLedger = previousActiveLedger();
  priorLedger.accounts['5m'].positions = priorLedger.accounts['5m'].positions.slice(0, 1);
  priorLedger.accounts['5m'].history = Array.from({ length: 28 }, (_, index) => ({
    id: `pre-reset-closed-${index + 1}`,
    strategyId: PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID,
    side: index % 2 ? 'DOWN' : 'UP',
    status: 'RESOLVED',
    initialShares: 100,
    shares: 100,
    cost: 50,
    entryFees: 0,
  }));
  await write(directory, priorLedger);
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

  const archiveName = `paper-ledger-archive-${CLEAR_APPROVAL}.json`;
  const archived = JSON.parse(await fs.readFile(path.join(directory, archiveName), 'utf8'));
  assert.deepEqual(archived, priorLedger);
  assert.equal(ledgerAtScan.strategyId, STRATEGY.id);
  assert.equal(ledgerAtScan.strategyVersion, STRATEGY.version);
  assert.equal(ledgerAtScan.historyResetRequestId, CLEAR_APPROVAL);
  assert.deepEqual(ledgerAtScan.accounts['5m'], {
    initialCapital: 10_000,
    cash: 10_000,
    positions: [],
    history: [],
    equityCurve: [],
    entryPriceStats: {
      UP: { shares: 0, cost: 0, entries: 0 },
      DOWN: { shares: 0, cost: 0, entries: 0 },
    },
    recoveryBySide: {
      UP: { active: false, netPnl: 0, targetNetPnl: 10, stopCount: 0, startedAt: null, completedAt: null, lastCompletedNetPnl: null, pendingResetAtWindowStart: null, resetAppliedAt: null },
      DOWN: { active: false, netPnl: 0, targetNetPnl: 10, stopCount: 0, startedAt: null, completedAt: null, lastCompletedNetPnl: null, pendingResetAtWindowStart: null, resetAppliedAt: null },
    },
  });
  assert.deepEqual([ledgerAtScan.ledgerReset.mode, ledgerAtScan.ledgerReset.permanentClear,
    ledgerAtScan.ledgerReset.clearedClosed, ledgerAtScan.ledgerReset.clearedOpen,
    ledgerAtScan.ledgerReset.archivedClosed, ledgerAtScan.ledgerReset.archivedOpen],
    ['archive_reset', false, 28, 1, 28, 1]);
  assert.equal(ledgerAtScan.ledgerReset.previousRequestId, PREVIOUS_ACTIVE_RESET_REQUEST_ID);
  assert.equal(ledgerAtScan.ledgerReset.previousStrategyId, PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID);
  assert.equal(ledgerAtScan.ledgerReset.archiveName, archiveName);
  assert.equal(ledgerAtScan.ledgerReset.clearPending, false);

  const saved = await read(directory);
  assert.equal(saved.accounts['5m'].initialCapital, 10_000);
  assert.equal(saved.accounts['5m'].cash, 10_000);
  assert.deepEqual(saved.accounts['5m'].positions, []);
  assert.deepEqual(saved.accounts['5m'].history, []);
}));

test('the reset approval is idempotent on restart and preserves new strategy trades', () => withDirectory(async (directory, boot) => {
  await write(directory, confirmedOldLedger());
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
    assert.equal(bot.ledgerReset.clearedClosed, 28);
  }
}));

test('archive reset preserves all current activity even when counts changed before startup', () => withDirectory(async (directory, boot) => {
  const changed = currentSupertrendLedger();
  changed.strategyId = PREVIOUS_SUPERTREND_STRATEGY_ID;
  changed.historyResetRequestId = PREVIOUS_SUPERTREND_RESET_REQUEST_ID;
  changed.ledgerReset.requestId = PREVIOUS_SUPERTREND_RESET_REQUEST_ID;
  changed.accounts['5m'].history = Array.from({ length: 29 }, (_, index) => ({
    id: `closed-${index + 1}`,
    strategyId: STRATEGY.id,
    side: index % 2 ? 'DOWN' : 'UP',
    status: 'RESOLVED',
    initialShares: 100,
    cost: 40,
    entryFees: 0.5,
  }));
  await write(directory, changed);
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
  assert.equal(bot.resetHold, null);
  const archiveName = `paper-ledger-archive-${CLEAR_APPROVAL}.json`;
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, archiveName), 'utf8')), changed);
  assert.deepEqual([ledgerAtScan.ledgerReset.archivedClosed, ledgerAtScan.ledgerReset.archivedOpen], [29, 1]);
  assert.equal(ledgerAtScan.accounts['5m'].initialCapital, 10_000);
  assert.equal(ledgerAtScan.accounts['5m'].cash, 10_000);
  assert.deepEqual(ledgerAtScan.accounts['5m'].history, []);
  assert.deepEqual(ledgerAtScan.accounts['5m'].positions, []);
}));

test('approved reset archives the current Supertrend ledger and captures later activity', () => withDirectory(async (directory, boot) => {
  const position = {
    id: 'still-open', strategyId: PREVIOUS_SUPERTREND_STRATEGY_ID, side: 'UP', status: 'OPEN',
    shares: 200, initialShares: 200, cost: 60, entryFees: 1,
    windowStart: 1_800_000_000_000, windowEnd: 1_800_000_300_000,
  };
  const priorLedger = {
    strategyId: PREVIOUS_SUPERTREND_STRATEGY_ID,
    strategyVersion: 20,
    historyResetRequestId: PREVIOUS_SUPERTREND_RESET_REQUEST_ID,
    accounts: { '5m': {
      initialCapital: 10_000,
      cash: 8_000,
      positions: [position],
      history: Array.from({ length: 27 }, (_, index) => ({
        id: `confirmed-closed-${index + 1}`, strategyId: PREVIOUS_SUPERTREND_STRATEGY_ID, side: 'DOWN',
        status: 'RESOLVED', initialShares: 100, cost: 40, entryFees: 0.5,
      })),
      equityCurve: [{ at: 1, equity: 9_000 }],
    } },
    events: [],
    tradeSequence: 30,
    windowSchedules: {},
    ledgerReset: { requestId: PREVIOUS_SUPERTREND_RESET_REQUEST_ID, mode: 'archive_reset' },
  };
  priorLedger.accounts['5m'].history.push({
    id: 'closed-after-choice', strategyId: PREVIOUS_SUPERTREND_STRATEGY_ID, side: 'UP',
    status: 'RESOLVED', initialShares: 50, cost: 10, entryFees: 0.2,
  });
  await write(directory, priorLedger);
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

  const archiveName = `paper-ledger-archive-${CLEAR_APPROVAL}.json`;
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, archiveName), 'utf8')), priorLedger);
  assert.equal(ledgerAtScan.historyResetRequestId, CLEAR_APPROVAL);
  assert.deepEqual([ledgerAtScan.ledgerReset.archivedClosed, ledgerAtScan.ledgerReset.archivedOpen],
    [28, 1]);
  assert.equal(ledgerAtScan.accounts['5m'].cash, 10_000);
  assert.equal(ledgerAtScan.accounts['5m'].history.length, 0);
  assert.equal(ledgerAtScan.accounts['5m'].positions.length, 0);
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
