'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { archivePreviousLedger, startApplication } = require('../index');

test('first movers startup archives prior paper history without changing its source file', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'movers-index-'));
  try {
    const legacyPath = path.join(directory, 'top-movers-paper-v1.json');
    const previous = JSON.stringify({
      state: {
        trades: [{ id: 'one' }, { id: 'two' }],
        tradeCounter: 17,
        positions: [{ id: 'open-one' }],
      },
    });
    await fs.writeFile(legacyPath, previous);
    const marker = await archivePreviousLedger(legacyPath);
    assert.equal(marker.archived, true);
    assert.equal(marker.previousTradeCount, 2);
    assert.equal(marker.previousTradeCounter, 17);
    assert.equal(marker.previousOpenPositionCount, 1);
    assert.equal(await fs.readFile(legacyPath, 'utf8'), previous);
    assert.equal(await fs.readFile(path.join(directory, marker.archiveName), 'utf8'), previous);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('trend strategy reset archives the active v2 ledger and counts archived open positions', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'trend-reset-'));
  try {
    const previousPath = path.join(directory, 'top-movers-paper-v2.json');
    const previous = JSON.stringify({
      version: 1,
      state: {
        strategyId: 'polymarket-top-crypto-movers-dollar-exits-v2',
        trades: [{ id: 'old-trade' }],
        tradeCounter: 41,
        positions: [{ id: 'open-long' }, { id: 'open-short' }],
        account: { cash: 4970.13 },
      },
    });
    await fs.writeFile(previousPath, previous);
    const marker = await archivePreviousLedger(previousPath);
    assert.equal(marker.archived, true);
    assert.equal(marker.previousStrategyId, 'polymarket-top-crypto-movers-dollar-exits-v2');
    assert.equal(marker.previousTradeCount, 1);
    assert.equal(marker.previousTradeCounter, 41);
    assert.equal(marker.previousOpenPositionCount, 2);
    assert.equal(marker.previousCash, 4970.13);
    assert.equal(await fs.readFile(previousPath, 'utf8'), previous);
    assert.equal(await fs.readFile(path.join(directory, marker.archiveName), 'utf8'), previous);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('compounding startup archives active history, writes a fresh v4 ledger, and serves the new dashboard', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'trend-app-start-'));
  const previousPath = path.join(directory, 'top-movers-paper-v3.json');
  const previous = JSON.stringify({
    version: 1,
    savedAt: 'before-reset',
    state: {
      strategyId: 'polymarket-15m-trend-5m-breakout-atr-trail-v1',
      trades: [{ id: 'previous-trade' }],
      tradeCounter: 42,
      positions: Array.from({ length: 20 }, (_, index) => ({ id: `old-${index}` })),
      account: { startingCapital: 5000, cash: 4800 },
    },
  });
  await fs.writeFile(previousPath, previous);
  const api = {
    instruments: async () => [],
    fees: async () => ({ fee_schedule: [] }),
    tickers: async () => [],
    book: async () => { throw new Error('no instruments should request a book'); },
  };
  const referenceApi = {
    marketSnapshot: async () => [
      { universe: [{ name: 'BTC' }] },
      [{ markPx: '100', prevDayPx: '100' }],
    ],
    candles: async () => { throw new Error('no instruments should request candles'); },
  };
  let application;
  try {
    application = await startApplication({
      env: { BOT_STATE_DIR: directory },
      port: 0,
      api,
      referenceApi,
      listen: true,
    });
    for (let attempt = 0; attempt < 30 && application.bot.snapshot().status === 'starting'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const state = application.bot.snapshot();
    assert.equal(state.strategyId, 'polymarket-15m-trend-5m-breakout-atr-compound-v2');
    assert.equal(state.account.startingCapital, 5000);
    assert.equal(state.account.closedNetEquity, 5000);
    assert.equal(state.positions.length, 0);
    assert.equal(state.trades.length, 0);
    assert.equal(state.historyReset.archived, true);
    assert.equal(state.historyReset.previousTradeCount, 1);
    assert.equal(state.historyReset.previousOpenPositionCount, 20);
    assert.equal(await fs.readFile(previousPath, 'utf8'), previous);
    assert.equal(await fs.readFile(path.join(directory, state.historyReset.archiveName), 'utf8'), previous);

    const address = application.server.address();
    const health = await fetch(`http://127.0.0.1:${address.port}/api/healthz`);
    assert.equal(health.status, 200);
    const snapshot = await fetch(`http://127.0.0.1:${address.port}/api/state`);
    assert.equal(snapshot.status, 200);
    assert.equal((await snapshot.json()).strategy.id, 'polymarket-15m-trend-5m-breakout-atr-compound-v2');
    const page = await fetch(`http://127.0.0.1:${address.port}/`);
    assert.match(await page.text(), /Trend Desk/);

    const saved = JSON.parse(await fs.readFile(path.join(directory, 'top-movers-paper-v4.json'), 'utf8'));
    assert.equal(saved.state.strategyId, 'polymarket-15m-trend-5m-breakout-atr-compound-v2');
  } finally {
    if (application) {
      await application.bot.stopAndFlush();
      if (application.server.listening) {
        await new Promise((resolve) => application.server.close(resolve));
      }
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('startup refuses live trading mode before creating a service', async () => {
  await assert.rejects(
    startApplication({ env: { LIVE_TRADING: 'true' }, listen: false }),
    /paper-only; LIVE_TRADING must not be enabled/,
  );
});
