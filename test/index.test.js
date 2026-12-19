'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');
const { quote } = require('../calibrated-bot');
const {
  archivePreviousLedger,
  startApplication,
  STRATEGY,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAMES,
} = require('../index');

const START = Math.floor(1_750_000_000_000 / 300_000) * 300_000;

function makeSignal(at, side = 'UP', status = 'SIGNAL') {
  const up = side === 'UP';
  return {
    status,
    at,
    side: status === 'SIGNAL' ? side : null,
    candidateSide: side,
    confidence: 82,
    upScore: up ? 82 : 18,
    downScore: up ? 18 : 82,
    upProbability: up ? 0.55 : 0.45,
    downProbability: up ? 0.45 : 0.55,
    sideProbability: 0.55,
    reason: `${side} directional indicator signal`,
  };
}

function fakeIndicator(readSignal = () => makeSignal(START)) {
  let listener = null;
  return {
    evaluate: (_market, at) => ({ ...readSignal(at), at }),
    start: async () => {},
    stop: () => {},
    snapshot: () => ({ status: 'CONNECTED', latestPrice: 100_100 }),
    feed: {
      onTick(callback) {
        listener = callback;
        return () => { listener = null; };
      },
      emit(tick) { listener?.(tick); },
    },
  };
}

function fixture({ signalSide = 'UP', feesEnabled = false, cash = 1000 } = {}) {
  let now = START + 1000;
  let side = signalSide;
  let signalStatus = 'SIGNAL';
  const market = {
    id: 'btc-5m-indicator-test',
    slug: 'btc-updown-5m-indicator-test',
    title: 'BTC Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled,
    feeSchedule: feesEnabled ? { rate: 0.05, exponent: 1 } : null,
    raw: {},
  };
  const marketData = {
    getMarket: async () => null,
    resolvedWinner: () => null,
  };
  const indicator = fakeIndicator((at) => makeSignal(at, side, signalStatus));
  const bot = new ClobDipStrategyBot({
    marketData,
    indicator,
    now: () => now,
    ledgerStore: { save: async () => {} },
  });
  bot.accounts['5m'].cash = cash;
  bot.strategyActivatedAt = START;
  bot.records['5m'].market = market;

  function setBooks({
    upAsk = 0.4, downAsk = 0.4, upDepth = 1000, downDepth = 1000,
    upLevels, downLevels,
  } = {}) {
    for (const [tokenSide, ask, depth, levels] of [
      ['UP', upAsk, upDepth, upLevels],
      ['DOWN', downAsk, downDepth, downLevels],
    ]) {
      bot.records['5m'].quotes[tokenSide] = quote({
        asset_id: market.tokens[tokenSide],
        timestamp: now,
        bids: [{ price: String(ask - 0.01), size: '1000' }],
        asks: (levels || [{ price: ask, size: depth }])
          .map(level => ({ price: String(level.price), size: String(level.size) })),
      }, market, tokenSide, now);
    }
  }

  function evaluate(second, books = {}) {
    now = START + second * 1000;
    setBooks(books);
    bot.consider('5m', now);
    return bot.records['5m'].decision;
  }

  return {
    bot, market, indicator, evaluate,
    setSide(value) { side = value; },
    setSignalStatus(value) { signalStatus = value; },
    setBooks,
  };
}

test('target uses paper-only $10,000 capital, one entry per window, and a fixed $50 cap', () => {
  const bot = new ClobDipStrategyBot({ indicator: fakeIndicator() });
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER');
  assert.equal(state.accounts['5m'].initialCapital, 10000);
  assert.equal(state.accounts['5m'].cash, 10000);
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.fixedStakeUsd, 50);
  assert.equal(STRATEGY.maxEntriesPerWindow, 1);
  assert.equal(STRATEGY.minimumSideProbability, 0.5);
  assert.equal(STRATEGY.version, 10);
});

test('restart restores a ledger from the previous indicator version without resetting it', () => {
  const bot = new ClobDipStrategyBot({ indicator: fakeIndicator() });
  const saved = {
    strategyId: STRATEGY.id,
    strategyVersion: 4,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 10000,
        cash: 750,
        positions: [],
        history: [],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 5,
    windowSchedules: {},
  };
  assert.doesNotThrow(() => bot.restoreLedger(saved));
  assert.equal(bot.accounts['5m'].cash, 750);
  assert.equal(bot.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);
});

test('a window permits only one entry, even after the signal changes sides', () => {
  const f = fixture();
  f.evaluate(1, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].riskBudget, 50);
  assert.ok(f.bot.accounts['5m'].positions[0].totalCost <= 50);

  f.setSide('DOWN');
  f.evaluate(2, { upAsk: 0.6, downAsk: 0.4 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.records['5m'].decision.action, 'ENTRY_USED');

  f.setSignalStatus('NO_SIGNAL');
  f.evaluate(3, { upAsk: 0.6, downAsk: 0.4 });
  f.setSignalStatus('SIGNAL');
  f.evaluate(4, { upAsk: 0.6, downAsk: 0.4 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.ok(f.bot.accounts['5m'].positions.every(position => position.totalCost <= 50));
  assert.equal(f.bot.records['5m'].decision.action, 'ENTRY_USED');
});

test('a new signal waits for positive edge and can enter later without an extra entry', () => {
  const f = fixture();
  f.evaluate(1, { upAsk: 0.51, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  f.evaluate(2, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
});

test('does not impose the old $0.10 entry-price floor', () => {
  const f = fixture();
  f.evaluate(1, { upAsk: 0.09, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].entryPrice, 0.09);
});

test('a later opposite signal cannot create a second same-window position', () => {
  const f = fixture();
  f.evaluate(1, { upAsk: 0.4, downAsk: 0.6 });
  f.setSide('DOWN');
  f.evaluate(2, { upAsk: 0.6, downAsk: 0.4 });
  assert.deepEqual(f.bot.accounts['5m'].positions.map(position => position.side), ['UP']);
  assert.equal(f.bot.records['5m'].decision.action, 'ENTRY_USED');
});

test('the fixed $50 trigger cap includes actual taker fees and visible depth', () => {
  const f = fixture({ feesEnabled: true });
  f.evaluate(1, {
    upAsk: 0.4,
    downAsk: 0.6,
    upDepth: 1000,
    upLevels: [{ price: 0.4, size: 200 }, { price: 0.42, size: 200 }],
  });
  const position = f.bot.accounts['5m'].positions[0];
  assert.ok(position);
  assert.equal(position.riskBudget, 50);
  assert.ok(position.totalCost <= 50);
  assert.ok(position.entryFees > 0);
  assert.ok(position.fills.every(fill => fill.expectedEdge > 0));
});

test('version-nine paper history and open positions restore without a reset', () => {
  const bot = new ClobDipStrategyBot({
    indicator: fakeIndicator(),
    now: () => START + 10_000,
  });
  const trade = (id, side, windowStart) => ({
    id,
    strategyId: STRATEGY.id,
    side,
    windowStart,
    initialShares: 10,
    shares: 10,
    cost: 5,
    entryFees: 0,
    proceeds: 0,
    status: 'RESOLVED',
    pnl: 1,
  });
  const history = Array.from({ length: 449 }, (_, index) => (
    trade(`closed-${index}`, index % 2 ? 'DOWN' : 'UP', START - (index + 1) * 300_000)
  ));
  const positions = Array.from({ length: 7 }, (_, index) => ({
    ...trade(`open-${index}`, index % 2 ? 'DOWN' : 'UP', index < 6 ? START : START - 300_000),
    status: 'OPEN',
  }));
  const saved = {
    strategyId: STRATEGY.id,
    strategyVersion: 9,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: {
      '5m': {
        initialCapital: 10000,
        cash: 12832.203516,
        positions,
        history,
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 447,
    windowSchedules: {
      [String(START)]: {
        windowStart: START,
        entryCount: 2,
        entryCountsBySide: { UP: 1, DOWN: 1 },
        lastDirectionalSide: 'DOWN',
      },
    },
  };

  bot.restoreLedger(saved);
  assert.equal(bot.accounts['5m'].initialCapital, 10000);
  assert.equal(bot.accounts['5m'].cash, 12832.203516);
  assert.equal(bot.accounts['5m'].history.length, 449);
  assert.equal(bot.accounts['5m'].positions.length, 7);
  assert.equal(bot.windowSchedules[String(START)].entryUsed, true);

  bot.strategyActivatedAt = START;
  bot.records['5m'].market = {
    id: 'btc-current',
    slug: 'btc-current',
    title: 'BTC Up or Down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    raw: {},
  };
  for (const side of ['UP', 'DOWN']) {
    bot.records['5m'].quotes[side] = quote({
      asset_id: `token-${side.toLowerCase()}`,
      timestamp: START + 10_000,
      bids: [{ price: '0.39', size: '1000' }],
      asks: [{ price: '0.4', size: '1000' }],
    }, bot.records['5m'].market, side, START + 10_000);
  }
  bot.consider('5m', START + 10_000);
  assert.equal(bot.accounts['5m'].history.length, 449);
  assert.equal(bot.accounts['5m'].positions.length, 7);
  assert.equal(bot.records['5m'].decision.action, 'ENTRY_USED');
});

test('first target startup archives old history and creates a clean $10,000 ledger', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-indicator-reset-'));
  const oldPath = path.join(directory, PREVIOUS_PAPER_LEDGER_FILENAMES[0]);
  const oldContents = JSON.stringify({
    strategyId: 'old-target-strategy',
    trades: [{ id: 'old-1' }, { id: 'old-2' }],
    positions: [{ id: 'old-open' }],
    account: { cash: 812.5 },
  });
  await fs.writeFile(oldPath, oldContents);
  let application;
  try {
    application = await startApplication({
      env: { BOT_STATE_DIR: directory },
      port: 0,
      marketData: {
        getBtcMarket: async () => null,
        getBook: async () => ({ bids: [], asks: [] }),
        getMarket: async () => null,
        resolvedWinner: () => null,
      },
      indicator: fakeIndicator(),
      listen: false,
    });
    const state = application.bot.snapshot();
    assert.equal(state.strategy.id, STRATEGY.id);
    assert.equal(state.accounts['5m'].initialCapital, 10000);
    assert.equal(state.accounts['5m'].cash, 10000);
    assert.equal(state.accounts?.['5m']?.history?.length || 0, 0);
    assert.equal(state.ledgerReset.archivedClosed, 2);
    assert.equal(state.ledgerReset.archivedOpen, 1);
    assert.equal(await fs.readFile(oldPath, 'utf8'), oldContents);
    assert.equal(await fs.readFile(path.join(directory, state.ledgerReset.archiveFile), 'utf8'), oldContents);
    const saved = JSON.parse(await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8'));
    assert.equal(saved.strategyId, STRATEGY.id);
    assert.equal(saved.accounts['5m'].cash, 10000);
    assert.equal(saved.accounts['5m'].history.length, 0);
  } finally {
    if (application) {
      application.bot.stop();
      await application.bot.flushLedger();
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a new reset request archives the current paper ledger and starts at $10,000', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-indicator-active-reset-'));
  const ledgerPath = path.join(directory, PAPER_LEDGER_FILENAME);
  const oldLedger = {
    strategyId: STRATEGY.id,
    strategyVersion: 7,
    historyResetRequestId: 'polymarket-btc5m-indicator-fixed50-reset-20261219-v3',
    accounts: {
      '5m': {
        initialCapital: 1000,
        cash: 12.5,
        positions: [{ id: 'open-1', status: 'PENDING_RESOLUTION', remainingShares: 10, shares: 10 }],
        history: [{ id: 'closed-1' }],
        equityCurve: [],
      },
    },
    events: [],
    tradeSequence: 2,
    windowSchedules: {},
  };
  await fs.writeFile(ledgerPath, JSON.stringify(oldLedger));
  let application;
  try {
    application = await startApplication({
      env: { BOT_STATE_DIR: directory },
      port: 0,
      marketData: {
        getBtcMarket: async () => null,
        getBook: async () => ({ bids: [], asks: [] }),
        getMarket: async () => null,
        resolvedWinner: () => null,
      },
      indicator: fakeIndicator(),
      listen: false,
    });
    const state = application.bot.snapshot();
    assert.equal(state.accounts['5m'].initialCapital, 10000);
    assert.equal(state.accounts['5m'].cash, 10000);
    assert.equal(state.accounts['5m'].history.length, 0);
    assert.equal(state.accounts['5m'].positions.length, 0);
    assert.equal(state.ledgerReset.archivedClosed, 1);
    assert.equal(state.ledgerReset.archivedOpen, 1);
    assert.equal(state.ledgerReset.previousCash, 12.5);
    assert.equal(state.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);
    const archivePath = path.join(directory, `${PAPER_LEDGER_FILENAME}.archive-${ClobDipStrategyBot.RESET_REQUEST_ID}`);
    assert.deepEqual(JSON.parse(await fs.readFile(archivePath, 'utf8')), oldLedger);
    const saved = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
    assert.equal(saved.accounts['5m'].initialCapital, 10000);
    assert.equal(saved.accounts['5m'].positions.length, 0);
  } finally {
    if (application) {
      application.bot.stop();
      await application.bot.flushLedger();
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});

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
