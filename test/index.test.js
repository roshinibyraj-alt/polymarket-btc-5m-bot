'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { archivePreviousLedger, startApplication } = require('../index');
const { HISTORY_RESET_REQUEST_ID, STRATEGY, initialState } = require('../btc-hedge-bot');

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

test('BTC strategy reset archives the active v2 ledger and counts archived open positions', async () => {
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

test('BTC strategy startup archives old history, waits for the first move, and serves the dashboard', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'trend-app-start-'));
  const previousPath = path.join(directory, 'top-movers-paper-v4.json');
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
  let sequence = 0;
  const instrument = {
    instrument_id: 6,
    symbol: 'BTC-USD',
    base_asset: 'BTC',
    instrument_type: 'perpetual',
    category: 'crypto',
    close_only: false,
    post_only: false,
    max_leverage: 50,
    quantity_decimals: 5,
    price_decimals: 1,
    min_notional: '10',
    funding_interval: '1h',
    risk_tiers: [{ lower_bound: '0', max_leverage: 50 }, { lower_bound: '250000', max_leverage: 25 }],
  };
  const api = {
    instruments: async () => [instrument],
    fees: async () => ({ fee_schedule: [] }),
    tickers: async () => [{
      instrument_id: 6, symbol: 'BTC-USD', mark_price: '50000', index_price: '50000',
      timestamp: Date.now(), funding_rate: '0.00001', next_funding: Date.now() + 3_600_000,
    }],
    book: async () => ({
      instrument_id: 6, timestamp: Date.now(), sequence: ++sequence,
      bids: [[49999.9, 1]], asks: [[50000.1, 1]],
    }),
  };
  const referenceApi = {
    candles: async () => {
      const now = Date.now();
      return [0, 1, 2].map((index) => ({
        t: now - (3 - index) * 5 * 60_000,
        T: now - (2 - index) * 5 * 60_000 - 1,
        h: '50100', l: '50000', c: '50050',
      }));
    },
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
    for (let attempt = 0; attempt < 50 && !application.bot.snapshot().round; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const state = application.bot.snapshot();
    assert.equal(state.strategyId, STRATEGY.id);
    assert.equal(state.account.startingCapital, 5000);
    assert.equal(state.account.closedNetEquity, 5000);
    assert.equal(state.positions.length, 0);
    assert.equal(state.trades.length, 0);
    assert.equal(state.round.gapUsd, 50);
    assert.equal(state.round.phase, 'WAITING_ENTRY');
    assert.equal(state.historyReset.archived, true);
    assert.equal(state.historyReset.previousTradeCount, 1);
    assert.equal(state.historyReset.previousOpenPositionCount, 20);
    assert.match(state.historyReset.requestId, /rolling-range-double-reversal-reset/);
    assert.equal(await fs.readFile(previousPath, 'utf8'), previous);
    assert.equal(await fs.readFile(path.join(directory, state.historyReset.archiveName), 'utf8'), previous);

    const address = application.server.address();
    const health = await fetch(`http://127.0.0.1:${address.port}/api/healthz`);
    assert.equal(health.status, 200);
    const snapshot = await fetch(`http://127.0.0.1:${address.port}/api/state`);
    assert.equal(snapshot.status, 200);
    assert.equal((await snapshot.json()).strategy.id, STRATEGY.id);
    const page = await fetch(`http://127.0.0.1:${address.port}/`);
    const dashboard = await page.text();
    assert.match(dashboard, /BTC Rolling-Gap Desk/);
    assert.match(dashboard, /Equity curve/);
    assert.match(dashboard, /refreshed every 5 minutes/);
    assert.match(dashboard, /2× cost estimate/);
    assert.match(dashboard, /Cost estimates are advisory only/);
    assert.match(dashboard, /0\.25% of current gross BTC notional/);
    assert.match(dashboard, /Keep every earlier leg open/);
    assert.doesNotMatch(dashboard, /15m trend structure|swing rejection/);

    const saved = JSON.parse(await fs.readFile(path.join(directory, 'top-movers-paper-v5.json'), 'utf8'));
    assert.equal(saved.state.strategyId, STRATEGY.id);
    assert.equal(saved.state.positions.length, 0);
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

test('current reset marker migrates the existing position without archiving or resetting it', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-preserve-ledger-'));
  const ledgerPath = path.join(directory, 'top-movers-paper-v5.json');
  const now = Date.now();
  const saved = initialState(now, {
    requestId: HISTORY_RESET_REQUEST_ID,
    archived: true,
    archiveName: 'prior-ledger.archive.json',
    previousTradeCount: 195,
    previousOpenPositionCount: 0,
    at: now,
  });
  saved.strategyId = 'polymarket-btc-half-range-double-reversal-v2';
  saved.account.cash = 4998.75;
  saved.account.closedNetEquity = 5000;
  saved.account.closedNetPnl = 0;
  saved.account.fees = 1.25;
  saved.roundCounter = 11;
  saved.tradeCounter = 1;
  saved.trades = [{ id: 'existing-trade', timestamp: now - 1000 }];
  saved.market.mark = 50_000;
  saved.market.markAt = now;
  saved.round = {
    id: 'btc-round-11',
    status: 'ACTIVE',
    phase: 'DIRECTIONAL',
    startedAt: now - 60_000,
    anchorPrice: 50_000,
    gapUsd: 1000,
    gapRawRangeUsd: 2000,
    gapFraction: 0.5,
    gapAsOf: now,
    gapHigh: 52_000,
    gapLow: 50_000,
    gapCandleCount: 3,
    gapUpdatedAt: now,
    baseEquity: 5000,
    baseMarginTotal: 50,
    baseMarginPerSide: 25,
    baseUnitNotional: 1250,
    upperTrigger: 51_000,
    lowerTrigger: 49_000,
    activeDirection: 'LONG',
    activeUnits: 2,
    activeEntryMark: 50_000,
    targetPrice: 51_000,
    reversalPrice: 49_000,
    reversalCount: 0,
    reversalBlocked: false,
    realizedGross: 0,
    fees: 1.25,
    fundingPnl: 0,
  };
  saved.positions = [{
    id: 'existing-long',
    roundId: 'btc-round-11',
    instrumentId: 6,
    symbol: 'BTC-USD',
    direction: 'LONG',
    units: 2,
    quantity: 0.05,
    entryPrice: 50_000,
    entryNotional: 2500,
    entryFee: 1.25,
    mark: 50_000,
    markAt: now,
    realizedPnl: 0,
    exitFees: 0,
    fundingPnl: 0,
    fundingQuote: null,
  }];
  await fs.writeFile(ledgerPath, JSON.stringify({ version: 1, state: saved }));

  const instrument = {
    instrument_id: 6,
    symbol: 'BTC-USD',
    base_asset: 'BTC',
    instrument_type: 'perpetual',
    category: 'crypto',
    close_only: false,
    post_only: false,
    max_leverage: 50,
    quantity_decimals: 5,
    price_decimals: 1,
    min_notional: '10',
    funding_interval: '1h',
    risk_tiers: [{ lower_bound: '0', max_leverage: 50 }],
  };
  const api = {
    instruments: async () => [instrument],
    fees: async () => ({ fee_schedule: [] }),
    tickers: async () => [{
      instrument_id: 6,
      symbol: 'BTC-USD',
      mark_price: '50000',
      index_price: '50000',
      timestamp: Date.now(),
      funding_rate: '0.00001',
      next_funding: Date.now() + 3_600_000,
    }],
    book: async () => ({
      instrument_id: 6,
      timestamp: Date.now(),
      sequence: 1,
      bids: [[49_999.9, 1]],
      asks: [[50_000.1, 1]],
    }),
  };
  const referenceApi = { candles: async () => [] };
  let application;
  try {
    application = await startApplication({
      env: { BOT_STATE_DIR: directory },
      port: 0,
      api,
      referenceApi,
      listen: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const state = application.bot.snapshot();
    assert.equal(state.strategyId, STRATEGY.id);
    assert.equal(state.positions.length, 1);
    assert.equal(state.positions[0].id, 'existing-long');
    assert.equal(state.positions[0].quantity, 0.05);
    assert.equal(state.positions[0].units, 1);
    assert.equal(state.trades.length, 1);
    assert.equal(state.historyReset.requestId, HISTORY_RESET_REQUEST_ID);
    assert.equal(state.historyReset.previousTradeCount, 195);
    assert.equal(state.round.activeDirection, 'LONG');
    assert.equal(state.round.baseUnitNotional, 2500);
    await assert.rejects(fs.access(`${ledgerPath}.archive-${HISTORY_RESET_REQUEST_ID}`), { code: 'ENOENT' });
  } finally {
    if (application) await application.bot.stopAndFlush();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('explicit reset archives active v5 history once and starts fresh at $5,000', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'trend-active-reset-'));
  const activePath = path.join(directory, 'top-movers-paper-v5.json');
  const previousState = {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    historyReset: { requestId: 'polymarket-btc-rolling-range-double-reversal-reset-previous-v1' },
    account: { startingCapital: 5000, cash: 4789.88, closedNetEquity: 4532.71 },
    trades: [{ id: 'closed-one' }, { id: 'closed-two' }],
    tradeCounter: 18,
    positions: Array.from({ length: 6 }, (_, index) => ({ id: `open-short-${index}` })),
  };
  const previous = JSON.stringify({ version: 1, state: previousState });
  await fs.writeFile(activePath, previous);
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
  let restarted;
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

    const reset = application.bot.snapshot();
    assert.equal(reset.historyReset.requestId, HISTORY_RESET_REQUEST_ID);
    assert.equal(reset.historyReset.archived, true);
    assert.equal(reset.historyReset.previousTradeCount, 2);
    assert.equal(reset.historyReset.previousOpenPositionCount, 6);
    assert.equal(reset.account.startingCapital, 5000);
    assert.equal(reset.account.cash, 5000);
    assert.equal(reset.account.closedNetEquity, 5000);
    assert.equal(reset.positions.length, 0);
    assert.equal(reset.trades.length, 0);
    assert.equal(await fs.readFile(path.join(directory, reset.historyReset.archiveName), 'utf8'), previous);

    application.bot.state.trades.push({ id: 'fresh-trade' });
    await application.bot.persist();
    await application.bot.stopAndFlush();
    await new Promise((resolve) => application.server.close(resolve));
    application = null;

    restarted = await startApplication({
      env: { BOT_STATE_DIR: directory },
      port: 0,
      api,
      referenceApi,
      listen: false,
    });
    const restored = restarted.bot.snapshot();
    assert.equal(restored.historyReset.requestId, HISTORY_RESET_REQUEST_ID);
    assert.equal(restored.trades.length, 1);
    assert.equal(restored.trades[0].id, 'fresh-trade');
    assert.equal(restored.account.closedNetEquity, 5000);
  } finally {
    if (application) {
      await application.bot.stopAndFlush();
      if (application.server.listening) {
        await new Promise((resolve) => application.server.close(resolve));
      }
    }
    if (restarted) await restarted.bot.stopAndFlush();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('startup refuses live trading mode before creating a service', async () => {
  await assert.rejects(
    startApplication({ env: { LIVE_TRADING: 'true' }, listen: false }),
    /paper-only; LIVE_TRADING must not be enabled/,
  );
});
