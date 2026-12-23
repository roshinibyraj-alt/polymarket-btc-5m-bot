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
  PREVIOUS_PAPER_LEDGER_FILENAMES,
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

const OLD_NAME = PREVIOUS_PAPER_LEDGER_FILENAMES[0];
const marketData = { getBtcMarket: async () => null, getMarket: async () => null, resolvedWinner: () => null };

async function withDirectory(run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-ask-drop-'));
  const apps = [];
  const boot = async (approval) => {
    const app = await startApplication({
      env: { BOT_STATE_DIR: directory, PAPER_RESET_APPROVAL: approval },
      marketData,
      listen: false,
    });
    apps.push(app);
    return app.bot;
  };
  try {
    await run(directory, boot);
  } finally {
    for (const { bot } of apps) {
      bot.stop();
      await bot.flushLedger();
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test('without reset approval the previous ledger is untouched and nothing trades', () => withDirectory(async (directory, boot) => {
  const contents = JSON.stringify(legacyLedger());
  await fs.writeFile(path.join(directory, OLD_NAME), contents);
  for (const approval of [undefined, 'yes']) {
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

test('approved archive keeps the old ledger and starts at $10,000 once', () => withDirectory(async (directory, boot) => {
  const contents = JSON.stringify(legacyLedger());
  await fs.writeFile(path.join(directory, OLD_NAME), contents);
  const bot = await boot('archive');
  assert.equal(bot.accounts['5m'].cash, 10000);
  assert.equal(bot.ledgerReset.archivedOpen, 1);
  assert.equal(await fs.readFile(path.join(directory, bot.ledgerReset.archiveFile), 'utf8'), contents);
  assert.equal(await fs.readFile(path.join(directory, OLD_NAME), 'utf8'), contents);

  const saved = JSON.parse(await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8'));
  saved.accounts['5m'].cash = 9000;
  await fs.writeFile(path.join(directory, PAPER_LEDGER_FILENAME), JSON.stringify(saved));
  const restarted = await boot('clear'); // ignored once the new ledger exists
  assert.equal(restarted.accounts['5m'].cash, 9000);
  await fs.access(path.join(directory, OLD_NAME));
}));

test('approved clear removes old ledgers and archives and starts at $10,000', () => withDirectory(async (directory, boot) => {
  await fs.writeFile(path.join(directory, OLD_NAME), JSON.stringify(legacyLedger()));
  await fs.writeFile(path.join(directory, `${OLD_NAME}.archive-x`), '{}');
  await fs.writeFile(path.join(directory, 'unrelated.json'), '{}');
  const bot = await boot('clear');
  assert.equal(bot.accounts['5m'].cash, 10000);
  assert.equal(bot.ledgerReset.permanentClear, true);
  assert.deepEqual((await fs.readdir(directory)).sort(), [PAPER_LEDGER_FILENAME, 'unrelated.json']);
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
