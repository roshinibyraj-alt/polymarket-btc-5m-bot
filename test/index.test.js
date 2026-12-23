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

function fixture({ signalSide = 'UP', feesEnabled = false, cash = 1000, candleColor = null } = {}) {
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
  const coinbaseCandleFeed = {
    previousClosedCandleBefore: () => candleColor ? {
      startAt: START - 300_000,
      endAt: START,
      open: candleColor === 'GREEN' ? 100 : candleColor === 'RED' ? 101 : 100,
      close: candleColor === 'GREEN' ? 101 : candleColor === 'RED' ? 100 : 100,
      color: candleColor,
      source: 'COINBASE_BTC_USD_5M_CLOSED_CANDLE',
    } : null,
    snapshot: () => ({ status: candleColor ? 'READY' : 'WAITING' }),
  };
  const bot = new ClobDipStrategyBot({
    marketData,
    indicator,
    coinbaseCandleFeed,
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

test('target uses paper-only $10,000 capital, five entries per side, and flat $50 caps', () => {
  const bot = new ClobDipStrategyBot({ indicator: fakeIndicator() });
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER');
  assert.equal(state.accounts['5m'].initialCapital, 10000);
  assert.equal(state.accounts['5m'].cash, 10000);
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.fixedStakeUsd, 50);
  assert.equal(STRATEGY.maxStakeUsd, 50);
  assert.match(STRATEGY.stakeSizingRule, /flat \$50.*either UP or DOWN.*fees are included/i);
  assert.equal(STRATEGY.maxEntriesPerWindow, 10);
  assert.equal(STRATEGY.maxEntriesPerSide, 5);
  assert.equal(STRATEGY.minimumSideProbability, 0.55);
  assert.equal(STRATEGY.version, 16);
  assert.equal(STRATEGY.adaptiveWeighting.enabled, true);
  assert.equal(STRATEGY.adaptiveWeighting.maximumDeviationPoints, 7);
  assert.equal(STRATEGY.executionOrderType, 'PAPER_MARKET_FOK');
  assert.equal(STRATEGY.partialFillsAllowed, false);
  assert.deepEqual(STRATEGY.entryReservations, {
    fourthEntryAfterElapsedSeconds: 240,
    fifthEntryAfterElapsedSeconds: 270,
  });
});

test('every eligible side uses a fee-inclusive flat $50 cap regardless of Coinbase candle', () => {
  for (const [signalSide, candleColor] of [
    ['UP', 'GREEN'], ['UP', 'RED'], ['DOWN', 'GREEN'], ['DOWN', 'RED'],
  ]) {
    const f = fixture({ signalSide, candleColor, feesEnabled: true });
    f.evaluate(1, { upAsk: 0.4, downAsk: 0.4 });
    const state = f.bot.snapshot();
    const position = f.bot.accounts['5m'].positions[0];
    assert.equal(position.side, signalSide);
    assert.equal(position.riskBudget, 50);
    assert.ok(position.totalCost <= 50);
    assert.equal(position.requestedShares, position.filledShares);
    assert.equal(position.fillPolicy, 'FOK');
    assert.equal(position.stakeSizingMode, 'FLAT_FIXED_USD');
    assert.deepEqual(state.currentWindow.stakeBySide, { UP: 50, DOWN: 50 });
    assert.equal(state.currentWindow.stakeSizingMode, 'FLAT_FIXED_USD');
    assert.equal(state.currentWindow.coinbaseCandleSizing, undefined);
    assert.equal(position.coinbaseCandleColor, undefined);
  }
});

test('a FOK entry skips entirely when visible depth cannot fill the full $50 target', () => {
  const f = fixture({ feesEnabled: true });
  const cashBefore = f.bot.accounts['5m'].cash;
  const decision = f.evaluate(1, {
    upAsk: 0.4,
    downAsk: 0.6,
    upDepth: 25,
  });
  assert.equal(decision.action, 'WAITING_FOR_DEPTH');
  assert.equal(decision.fillPolicy, 'FOK');
  assert.match(decision.reason, /no partial position was opened/i);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].cash, cashBefore);
  assert.equal(f.bot.windowSchedules[String(START)].entryCountsBySide.UP, 0);
});

test('a FOK entry never reduces its share target when cash is below $50', () => {
  const f = fixture({ cash: 49.99, feesEnabled: true });
  const decision = f.evaluate(1, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(decision.action, 'WAITING_FOR_FULL_STAKE');
  assert.match(decision.reason, /partial entries are not allowed/i);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].cash, 49.99);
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

test('each fresh directional signal can enter once, but a persistent signal cannot repeat', () => {
  const f = fixture();
  f.evaluate(1, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');
  assert.equal(f.bot.accounts['5m'].positions[0].riskBudget, 50);
  assert.ok(f.bot.accounts['5m'].positions[0].totalCost <= 50);

  f.evaluate(2, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.records['5m'].decision.action, 'SIGNAL_ALREADY_TRIGGERED');

  f.setSide('DOWN');
  f.evaluate(3, { upAsk: 0.6, downAsk: 0.4 });
  assert.deepEqual(f.bot.accounts['5m'].positions.map(position => position.side), ['DOWN', 'UP']);
  assert.equal(f.bot.accounts['5m'].positions[0].riskBudget, 50);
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

test('UP and DOWN each allow five distinct signal-triggered entries per window', () => {
  const f = fixture({ cash: 1000 });
  const entries = [
    ['UP', 1], ['DOWN', 2], ['UP', 3], ['DOWN', 4], ['UP', 5], ['DOWN', 6],
    ['UP', 240], ['DOWN', 241], ['UP', 270], ['DOWN', 271],
  ];

  entries.forEach(([side, second]) => {
    f.setSide(side);
    f.evaluate(second, {
      upAsk: side === 'UP' ? 0.4 : 0.6,
      downAsk: side === 'DOWN' ? 0.4 : 0.6,
    });
  });

  assert.equal(f.bot.accounts['5m'].positions.length, 10);
  assert.deepEqual(f.bot.windowSchedules[String(START)].entryCountsBySide, { UP: 5, DOWN: 5 });
  assert.equal(f.bot.windowSchedules[String(START)].entryCount, 10);

  f.setSide('UP');
  f.evaluate(272, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 10);
  assert.equal(f.bot.records['5m'].decision.action, 'SIDE_ENTRY_LIMIT_REACHED');
  f.evaluate(272.5, { upAsk: 0.4, downAsk: 0.6 });
  assert.equal(f.bot.accounts['5m'].positions.length, 10);
  assert.equal(f.bot.records['5m'].decision.action, 'SIGNAL_ALREADY_TRIGGERED');

  f.setSide('DOWN');
  f.evaluate(273, { upAsk: 0.6, downAsk: 0.4 });
  assert.equal(f.bot.accounts['5m'].positions.length, 10);
  assert.equal(f.bot.records['5m'].decision.action, 'SIDE_ENTRY_LIMIT_REACHED');
});

test('keeps one entry per side reserved until 4:00 and another until 4:30', () => {
  const f = fixture({ cash: 1000 });
  const evaluateUp = (second) => {
    f.setSide('UP');
    return f.evaluate(second, { upAsk: 0.4, downAsk: 0.9 });
  };
  const evaluateDownWithoutFill = (second) => {
    f.setSide('DOWN');
    return f.evaluate(second, { upAsk: 0.4, downAsk: 0.9 });
  };

  evaluateUp(239);
  evaluateDownWithoutFill(239.1);
  evaluateUp(239.2);
  evaluateDownWithoutFill(239.3);
  evaluateUp(239.4);
  evaluateDownWithoutFill(239.5);
  const fourthReserved = evaluateUp(239.999);
  assert.equal(f.bot.accounts['5m'].positions.filter(position => position.side === 'UP').length, 3);
  assert.equal(fourthReserved.action, 'ENTRY_SLOT_RESERVED');
  assert.equal(fourthReserved.nextEntryAvailableAtSeconds, 240);
  assert.equal(f.bot.snapshot().currentWindow.entriesAvailablePerSideAtElapsed, 3);

  const fourthUnlocked = evaluateUp(240);
  assert.equal(fourthUnlocked.action, 'TRADED');
  assert.equal(f.bot.accounts['5m'].positions.filter(position => position.side === 'UP').length, 4);
  assert.equal(f.bot.snapshot().currentWindow.entriesAvailablePerSideAtElapsed, 4);

  evaluateDownWithoutFill(240.1);
  const fifthReserved = evaluateUp(240.2);
  assert.equal(f.bot.accounts['5m'].positions.filter(position => position.side === 'UP').length, 4);
  assert.equal(fifthReserved.action, 'ENTRY_SLOT_RESERVED');
  assert.equal(fifthReserved.nextEntryAvailableAtSeconds, 270);
  assert.equal(evaluateUp(269.999).action, 'ENTRY_SLOT_RESERVED');

  assert.equal(evaluateUp(270).action, 'TRADED');
  assert.equal(f.bot.accounts['5m'].positions.filter(position => position.side === 'UP').length, 5);
  assert.equal(f.bot.snapshot().currentWindow.entriesAvailablePerSideAtElapsed, 5);
  assert.equal(f.bot.accounts['5m'].positions.filter(position => position.side === 'DOWN').length, 0);
});

test('per-side entry counts survive a restart and still allow unused signal capacity', () => {
  const f = fixture({ cash: 1000 });
  const sides = ['UP', 'DOWN', 'UP', 'DOWN'];
  sides.forEach((side, index) => {
    f.setSide(side);
    f.evaluate(index + 1, {
      upAsk: side === 'UP' ? 0.4 : 0.6,
      downAsk: side === 'DOWN' ? 0.4 : 0.6,
    });
  });

  const saved = {
    strategyId: STRATEGY.id,
    strategyVersion: STRATEGY.version,
    historyResetRequestId: ClobDipStrategyBot.RESET_REQUEST_ID,
    accounts: f.bot.accounts,
    events: f.bot.events,
    tradeSequence: f.bot.tradeSequence,
    windowSchedules: f.bot.windowSchedules,
  };
  let now = START + 5_000;
  const restored = new ClobDipStrategyBot({
    indicator: fakeIndicator((at) => makeSignal(at, 'UP')),
    now: () => now,
    ledgerStore: { save: async () => {} },
  });
  restored.strategyActivatedAt = START;
  restored.restoreLedger(saved);
  restored.records['5m'].market = f.market;
  restored.records['5m'].quotes.UP = quote({
    asset_id: f.market.tokens.UP,
    timestamp: now,
    bids: [{ price: '0.39', size: '1000' }],
    asks: [{ price: '0.4', size: '1000' }],
  }, f.market, 'UP', now);
  restored.records['5m'].quotes.DOWN = quote({
    asset_id: f.market.tokens.DOWN,
    timestamp: now,
    bids: [{ price: '0.39', size: '1000' }],
    asks: [{ price: '0.4', size: '1000' }],
  }, f.market, 'DOWN', now);

  restored.consider('5m', now);
  assert.equal(restored.accounts['5m'].positions.length, 5);
  assert.equal(restored.records['5m'].decision.action, 'TRADED');
  assert.deepEqual(restored.windowSchedules[String(START)].entryCountsBySide, { UP: 3, DOWN: 2 });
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

test('existing paper history restores and reconciles per-side entry counts', () => {
  const bot = new ClobDipStrategyBot({
    indicator: fakeIndicator(),
    now: () => START + 240_000,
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
      timestamp: START + 240_000,
      bids: [{ price: '0.39', size: '1000' }],
      asks: [{ price: '0.4', size: '1000' }],
    }, bot.records['5m'].market, side, START + 240_000);
  }
  bot.consider('5m', START + 240_000);
  assert.equal(bot.accounts['5m'].history.length, 449);
  assert.equal(bot.accounts['5m'].positions.length, 8);
  assert.equal(bot.records['5m'].decision.action, 'TRADED');
  assert.equal(bot.windowSchedules[String(START)].entryCount, 7);
  assert.deepEqual(bot.windowSchedules[String(START)].entryCountsBySide, { UP: 4, DOWN: 3 });
});

test('first target startup permanently clears prior history and creates a clean $10,000 ledger', async () => {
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
    assert.equal(state.accounts['5m'].positions.length, 0);
    assert.equal(state.ledgerReset.permanentClear, true);
    assert.equal(state.ledgerReset.archived, false);
    assert.equal(state.ledgerReset.archivedClosed, 0);
    assert.equal(state.ledgerReset.archivedOpen, 0);
    assert.equal(state.ledgerReset.archiveFile, null);
    await assert.rejects(fs.access(oldPath), { code: 'ENOENT' });
    assert.equal((await fs.readdir(directory)).some(name => name.includes('.archive-')), false);
    const saved = JSON.parse(await fs.readFile(path.join(directory, PAPER_LEDGER_FILENAME), 'utf8'));
    assert.equal(saved.strategyId, STRATEGY.id);
    assert.equal(saved.accounts['5m'].cash, 10000);
    assert.equal(saved.accounts['5m'].history.length, 0);
    assert.equal(saved.ledgerReset.permanentClear, true);
  } finally {
    if (application) {
      application.bot.stop();
      await application.bot.flushLedger();
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('permanent reset removes the current ledger and old archives before starting at $10,000', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-indicator-active-reset-'));
  const ledgerPath = path.join(directory, PAPER_LEDGER_FILENAME);
  const oldArchivePath = `${ledgerPath}.archive-polymarket-btc5m-indicator-fixed50-reset-20261219-v4`;
  const oldLegacyPath = path.join(directory, PREVIOUS_PAPER_LEDGER_FILENAMES[0]);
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
  await fs.writeFile(oldArchivePath, JSON.stringify({ history: [{ id: 'archived-old' }] }));
  await fs.writeFile(oldLegacyPath, JSON.stringify({ trades: [{ id: 'legacy-old' }] }));
  let application;
  let restartedApplication;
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
    assert.equal(state.ledgerReset.permanentClear, true);
    assert.equal(state.ledgerReset.archived, false);
    assert.equal(state.ledgerReset.archivedClosed, 0);
    assert.equal(state.ledgerReset.archivedOpen, 0);
    assert.equal(state.ledgerReset.archiveFile, null);
    assert.equal(state.historyResetRequestId, ClobDipStrategyBot.RESET_REQUEST_ID);
    await assert.rejects(fs.access(oldArchivePath), { code: 'ENOENT' });
    await assert.rejects(fs.access(oldLegacyPath), { code: 'ENOENT' });
    const saved = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
    assert.equal(saved.accounts['5m'].initialCapital, 10000);
    assert.equal(saved.accounts['5m'].positions.length, 0);
    assert.equal(saved.accounts['5m'].history.length, 0);
    assert.equal(saved.ledgerReset.permanentClear, true);
    saved.events = [{ type: 'RESET_IDEMPOTENCE_CHECK', message: 'retained after restart' }];
    await fs.writeFile(ledgerPath, JSON.stringify(saved));
    restartedApplication = await startApplication({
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
    assert.equal(restartedApplication.bot.accounts['5m'].history.length, 0);
    assert.equal(restartedApplication.bot.accounts['5m'].positions.length, 0);
    assert.equal(restartedApplication.bot.events[0].message, 'retained after restart');
  } finally {
    if (application) {
      application.bot.stop();
      await application.bot.flushLedger();
    }
    if (restartedApplication) {
      restartedApplication.bot.stop();
      await restartedApplication.bot.flushLedger();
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
