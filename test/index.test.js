'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  archivePreviousLedger,
  startApplication,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_LEDGER_FILENAME,
  CLEAR_APPROVAL,
  STRATEGY,
} = require('../index');

function legacyLedger() {
  return {
    strategyId: 'invented-btc5m-btc-indicator-paper-v1',
    historyResetRequestId: 'polymarket-btc5m-flat50-permanent-clear-20261223-v1',
    accounts: { '5m': {
      initialCapital: 10000, cash: 9472.81,
      positions: [{ id: 'open-1', status: 'OPEN', shares: 99 }],
      history: [{ id: 'closed-1' }], equityCurve: [],
    } },
  };
}

const OLD_NAME = PREVIOUS_LEDGER_FILENAME;
// The first tick runs in the background; wait for it before touching its files.
async function idle(bot) {
  while (bot.busy) await new Promise((resolve) => setTimeout(resolve, 5));
  await bot.saveChain;
}
const marketData = { getBtcMarket: async () => null, getMarket: async () => null, resolvedWinner: () => null };

async function withDirectory(run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-ask-drop-'));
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
    for (const { bot } of apps) await idle(bot);
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test('without reset approval the previous ledger is untouched and nothing trades', () => withDirectory(async (directory, boot) => {
  const contents = JSON.stringify(legacyLedger());
  await fs.writeFile(path.join(directory, OLD_NAME), contents);
  for (const approval of [undefined, 'clear', 'archive', 'true']) {
    const bot = await boot(approval);
    const state = bot.snapshot();
    assert.equal(state.resetHold.previousOpen, 1);
    assert.equal(state.resetHold.previousClosed, 1);
    assert.equal(bot.running, false);
    assert.equal(state.accounts['5m'].positions.length, 0);
    await bot.settle(Date.now());
    await bot.flushLedger();
    assert.deepEqual(await fs.readdir(directory), [OLD_NAME]);
    assert.equal(await fs.readFile(path.join(directory, OLD_NAME), 'utf8'), contents);
  }
}));

const read = async (directory, name) => JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
const write = (directory, name, value) => fs.writeFile(path.join(directory, name), JSON.stringify(value));

test('approved clear is complete, at $10,000, before the first market scan', () => withDirectory(async (directory, boot) => {
  await write(directory, OLD_NAME, legacyLedger());
  await write(directory, `${OLD_NAME}.archive-x`, {});
  await write(directory, `${OLD_NAME}.123.tmp`, {});
  await write(directory, 'top-movers-paper-v5.json', {});
  await write(directory, 'unrelated.json', {});
  let filesAtScan;
  let ledgerAtScan;
  const bot = await boot(CLEAR_APPROVAL, {
    ...marketData,
    getBtcMarket: async () => {
      filesAtScan = (await fs.readdir(directory)).filter((name) => name.startsWith(OLD_NAME));
      ledgerAtScan = await read(directory, PAPER_LEDGER_FILENAME);
      return null;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(filesAtScan, []);
  assert.equal(ledgerAtScan.ledgerReset.clearPending, false);
  assert.equal(bot.accounts['5m'].initialCapital, 10000);
  assert.equal(bot.accounts['5m'].cash, 10000);
  assert.deepEqual([bot.accounts['5m'].positions, bot.accounts['5m'].history], [[], []]);
  assert.equal(bot.ledgerReset.requestId, CLEAR_APPROVAL);
  assert.equal(bot.ledgerReset.permanentClear, true);
  assert.equal(bot.ledgerReset.clearedOpen, 1);
  assert.equal(bot.ledgerReset.clearedClosed, 1);
  assert.deepEqual((await fs.readdir(directory)).sort(),
    [PAPER_LEDGER_FILENAME, 'top-movers-paper-v5.json', 'unrelated.json']);
}));

test('a completed clear never repeats, with or without the variable', () => withDirectory(async (directory, boot) => {
  await write(directory, OLD_NAME, legacyLedger());
  const first = await boot(CLEAR_APPROVAL);
  first.stop();
  await idle(first);
  const saved = await read(directory, PAPER_LEDGER_FILENAME);
  saved.accounts['5m'].cash = 9000;
  await write(directory, PAPER_LEDGER_FILENAME, saved);
  // e.g. a rollback to the old code recreated its ledger
  await write(directory, OLD_NAME, legacyLedger());
  for (const approval of [CLEAR_APPROVAL, undefined]) {
    const bot = await boot(approval);
    bot.stop();
    await idle(bot);
    assert.equal(bot.accounts['5m'].cash, 9000);
    assert.equal(bot.resetHold, null);
    await fs.access(path.join(directory, OLD_NAME));
  }
}));

test('an interrupted clear is finished on the next start', () => withDirectory(async (directory, boot) => {
  await write(directory, OLD_NAME, legacyLedger());
  const unlink = fs.unlink;
  fs.unlink = async () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); };
  try {
    await assert.rejects(boot(CLEAR_APPROVAL, {
      getBtcMarket: async () => assert.fail('must not scan'),
    }), /Could not permanently clear/);
  } finally {
    fs.unlink = unlink;
  }
  assert.equal((await read(directory, PAPER_LEDGER_FILENAME)).ledgerReset.clearPending, true);
  const bot = await boot();
  assert.equal(bot.ledgerReset.clearPending, false);
  assert.equal(bot.accounts['5m'].cash, 10000);
  await assert.rejects(fs.access(path.join(directory, OLD_NAME)), { code: 'ENOENT' });
}));

test('nothing is deleted when the fresh marker cannot be written', () => withDirectory(async (directory, boot) => {
  await write(directory, OLD_NAME, legacyLedger());
  await fs.mkdir(path.join(directory, `${PAPER_LEDGER_FILENAME}.${process.pid}.tmp`));
  await assert.rejects(boot(CLEAR_APPROVAL));
  assert.deepEqual(await read(directory, OLD_NAME), legacyLedger());
}));

test('an unexpected ledger under the old name is never deleted', () => withDirectory(async (directory, boot) => {
  await write(directory, OLD_NAME, { ...legacyLedger(), strategyId: 'something-else' });
  const bot = await boot(CLEAR_APPROVAL);
  assert.match(bot.resetHold.reason, /nothing was deleted/);
  assert.deepEqual(await fs.readdir(directory), [OLD_NAME]);
}));

test('an empty state directory starts a fresh $10,000 ledger', () => withDirectory(async (directory, boot) => {
  const bot = await boot();
  assert.equal(bot.resetHold, null);
  assert.equal(bot.accounts['5m'].cash, 10000);
  await fs.access(path.join(directory, PAPER_LEDGER_FILENAME));
}));

test('startup rejects accidental live mode and missing legacy archives are harmless', async () => {
  await assert.rejects(
    startApplication({ env: { LIVE_TRADING: 'true' }, listen: false }),
    /paper-only/i,
  );
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-indicator-empty-'));
  try {
    const result = await archivePreviousLedger(path.join(directory, 'missing.json'));
    assert.equal(result.archived, false);
    assert.equal(result.previousTradeCount, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

const RESET_ID = 'polymarket-btc5m-floor60-sl07-tp14-cutoff240-reset-20261223-v1';
const OLD_RESET_ID = 'polymarket-btc5m-ask-drop-50sh-20261223-v1';

function currentLedger(overrides = {}) {
  return {
    strategyId: STRATEGY.id,
    strategyVersion: 1,
    historyResetRequestId: OLD_RESET_ID,
    accounts: { '5m': {
      initialCapital: 10000, cash: 9123.45,
      positions: [{ id: 'open-1', status: 'OPEN' }, { id: 'open-2', status: 'AWAITING_RESOLUTION' }],
      history: [{ id: 'closed-1' }, { id: 'closed-2' }, { id: 'closed-3' }],
      equityCurve: [{ at: 1, equity: 9123.45 }],
    } },
    events: [{ at: 1, message: 'old' }],
    tradeSequence: 5,
    windowSchedules: { 1: { windowStart: 1, audit: [] } },
    ledgerReset: { requestId: OLD_RESET_ID, clearPending: false },
    ...overrides,
  };
}

const sideFiles = [`${PAPER_LEDGER_FILENAME}.archive-x`, `${PAPER_LEDGER_FILENAME}.123.tmp`];
const unrelated = [OLD_NAME, 'top-movers-paper-v5.json', 'unrelated.json'];

async function seed(directory, ledger = currentLedger()) {
  await write(directory, PAPER_LEDGER_FILENAME, ledger);
  for (const name of [...sideFiles, ...unrelated]) await write(directory, name, {});
}

async function snapshotFiles(directory) {
  const names = (await fs.readdir(directory)).sort();
  return Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(directory, name), 'utf8')]));
}

async function assertHeld(directory, boot, approval) {
  const before = await snapshotFiles(directory);
  const bot = await boot(approval, { getBtcMarket: async () => assert.fail('must not scan') });
  assert.ok(bot.resetHold);
  assert.equal(bot.running, false);
  await bot.settle(Date.now());
  await bot.flushLedger();
  assert.deepEqual(await snapshotFiles(directory), before);
  return bot;
}

test('the reset has a new request ID and keeps the strategy ID', () => {
  assert.equal(CLEAR_APPROVAL, RESET_ID);
  assert.equal(STRATEGY.id, 'invented-btc5m-ask-drop-50sh-paper-v1');
});

test('current ledger: absent or wrong approval holds without writing', () => withDirectory(async (directory, boot) => {
  await seed(directory);
  for (const approval of [undefined, 'true', OLD_RESET_ID, `${RESET_ID}x`]) {
    const bot = await assertHeld(directory, boot, approval);
    assert.deepEqual([bot.resetHold.previousClosed, bot.resetHold.previousOpen], [3, 2]);
    assert.match(bot.resetHold.reason, /Paused until/);
  }
}));

for (const [label, ledger] of [
  ['another strategy ID', currentLedger({ strategyId: 'something-else' })],
  ['an unknown reset marker', currentLedger({ historyResetRequestId: 'other' })],
  ['no account', currentLedger({ accounts: {} })],
  ['a broken ledger with the new marker', currentLedger({ historyResetRequestId: RESET_ID, accounts: {} })],
]) {
  test(`current ledger with ${label} is held even when approved`, () => withDirectory(async (directory, boot) => {
    await seed(directory, ledger);
    assert.match((await assertHeld(directory, boot, CLEAR_APPROVAL)).resetHold.reason, /not the expected one/);
  }));
}

test('an unreadable current ledger is held, not overwritten', () => withDirectory(async (directory, boot) => {
  await fs.writeFile(path.join(directory, PAPER_LEDGER_FILENAME), '{"truncated');
  await assertHeld(directory, boot, CLEAR_APPROVAL);
}));

test('approved reset writes a fresh $10,000 ledger and completes before any scan', () => withDirectory(async (directory, boot) => {
  await seed(directory);
  let atScan;
  const bot = await boot(CLEAR_APPROVAL, {
    ...marketData,
    getBtcMarket: async () => {
      atScan = { files: (await fs.readdir(directory)).sort(), ledger: await read(directory, PAPER_LEDGER_FILENAME) };
      return null;
    },
  });
  bot.stop();
  await idle(bot);
  assert.deepEqual(atScan.files, [PAPER_LEDGER_FILENAME, ...unrelated].sort());
  const { ledger } = atScan;
  assert.equal(ledger.strategyId, STRATEGY.id);
  assert.equal(ledger.historyResetRequestId, RESET_ID);
  assert.deepEqual(ledger.accounts['5m'],
    { initialCapital: 10000, cash: 10000, positions: [], history: [], equityCurve: [] });
  assert.deepEqual([ledger.tradeSequence, ledger.windowSchedules], [0, {}]);
  assert.deepEqual(
    [ledger.ledgerReset.requestId, ledger.ledgerReset.clearPending, ledger.ledgerReset.clearedClosed, ledger.ledgerReset.clearedOpen],
    [RESET_ID, false, 3, 2],
  );
  assert.ok(ledger.ledgerReset.clearCompletedAt);
}));

test('restart with the variable still set does not reset again', () => withDirectory(async (directory, boot) => {
  await seed(directory);
  const first = await boot(CLEAR_APPROVAL);
  first.stop();
  await idle(first);
  const saved = await read(directory, PAPER_LEDGER_FILENAME);
  saved.accounts['5m'].cash = 9000;
  await write(directory, PAPER_LEDGER_FILENAME, saved);
  for (const approval of [CLEAR_APPROVAL, undefined, CLEAR_APPROVAL]) {
    const bot = await boot(approval);
    bot.stop();
    await idle(bot);
    assert.equal(bot.resetHold, null);
    assert.equal(bot.accounts['5m'].cash, 9000);
    assert.equal(bot.ledgerReset.clearedClosed, 3);
  }
}));

test('an interrupted current-ledger reset finishes on the next start', () => withDirectory(async (directory, boot) => {
  await seed(directory);
  const unlink = fs.unlink;
  fs.unlink = async () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); };
  try {
    await assert.rejects(boot(CLEAR_APPROVAL, {
      getBtcMarket: async () => assert.fail('must not scan'),
    }), /Could not permanently clear/);
  } finally {
    fs.unlink = unlink;
  }
  assert.equal((await read(directory, PAPER_LEDGER_FILENAME)).ledgerReset.clearPending, true);
  const bot = await boot();
  bot.stop();
  await idle(bot);
  assert.equal(bot.ledgerReset.clearPending, false);
  assert.equal(bot.ledgerReset.clearedOpen, 2);
  assert.deepEqual((await fs.readdir(directory)).sort(), [PAPER_LEDGER_FILENAME, ...unrelated].sort());
}));

test('the old ledger survives when the fresh marker cannot be written', () => withDirectory(async (directory, boot) => {
  await write(directory, PAPER_LEDGER_FILENAME, currentLedger());
  await fs.mkdir(path.join(directory, `${PAPER_LEDGER_FILENAME}.${process.pid}.tmp`));
  await assert.rejects(boot(CLEAR_APPROVAL));
  assert.deepEqual(await read(directory, PAPER_LEDGER_FILENAME), currentLedger());
}));
