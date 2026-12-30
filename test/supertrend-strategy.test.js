'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SupertrendStrategyBot = require('../supertrend-strategy-bot');

const WINDOW_MS = 300_000;
const WINDOW_START = 1_800_000_000_000;

function quoteFor(market, side, now, { bid = 0.69, ask = 0.70, size = 1_000 } = {}) {
  return {
    tokenId: market.tokens[side],
    updatedAt: now,
    exchangeAt: now,
    bestBid: bid,
    bestAsk: ask,
    bids: [{ price: bid, size }],
    asks: [{ price: ask, size }],
  };
}

function fixture({ marketData = {} } = {}) {
  let now = WINDOW_START + 1_000;
  const market = {
    id: 'independent-band-test-market',
    slug: 'btc-updown-5m-independent-band-test',
    title: 'Bitcoin Up or Down',
    start: WINDOW_START,
    end: WINDOW_START + WINDOW_MS,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    raw: {},
  };
  const bot = new SupertrendStrategyBot({
    now: () => now,
    marketData,
  });
  bot.records['5m'].market = market;
  bot.records['5m'].quotes.UP = quoteFor(market, 'UP', now, { ask: 0.73 });
  bot.records['5m'].quotes.DOWN = quoteFor(market, 'DOWN', now, { ask: 0.73 });

  function tick(at, quotes = {}) {
    now = at;
    for (const side of ['UP', 'DOWN']) {
      if (quotes[side]) bot.records['5m'].quotes[side] = quoteFor(market, side, at, quotes[side]);
      else {
        const current = bot.records['5m'].quotes[side];
        bot.records['5m'].quotes[side] = {
          ...current,
          updatedAt: at,
          exchangeAt: at,
        };
      }
    }
    bot.consider('5m', at);
  }

  return { bot, market, tick, stop: () => bot.stop() };
}

test('strategy metadata preserves entries, stop, and recovery target while adding take-profit', () => {
  const { STRATEGY } = SupertrendStrategyBot;
  assert.equal(STRATEGY.id, 'btc5m-clob-independent-070-recovery-cutoff-v1');
  assert.equal(STRATEGY.version, 4);
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.sharesPerEntry, 50);
  assert.equal(STRATEGY.entryPriceMin, 0.70);
  assert.equal(STRATEGY.entryPriceMax, 0.72);
  assert.equal(STRATEGY.stopLossBid, 0.50);
  assert.equal(STRATEGY.takeProfitBid, 0.99);
  assert.equal(STRATEGY.takeProfitPayoutPerShare, 1);
  assert.equal(STRATEGY.entryCutoffMs, 270_000);
  assert.equal(STRATEGY.cutoffExitBid, 0.90);
  assert.equal(STRATEGY.recoveryProfitTargetUsd, 10);
  assert.match(STRATEGY.recoverySizing, /recovery deficit plus the \$10 target/i);
  assert.equal(STRATEGY.maxEntriesPerSidePerWindow, 1);
  assert.match(STRATEGY.entryRule, /at most one filled entry per side per five-minute window/i);
  assert.match(STRATEGY.entryRule, /in the next window/i);
  assert.match(STRATEGY.exitRule, /official market result/);
});

test('buys exactly 50 shares when either independent side ask is inside the entry band', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000, {
    UP: { bid: 0.69, ask: 0.70 },
    DOWN: { bid: 0.71, ask: 0.72 },
  });

  const positions = f.bot.accounts['5m'].positions;
  assert.equal(positions.length, 2);
  assert.deepEqual(positions.map((position) => [position.side, position.shares]), [
    ['DOWN', 50],
    ['UP', 50],
  ]);
  assert.equal(f.bot.snapshot().currentWindow.entriesBySide.UP, 1);
  assert.equal(f.bot.snapshot().currentWindow.entriesBySide.DOWN, 1);
  f.stop();
});

test('does not enter outside the $0.70–$0.72 band or without full visible depth', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000, {
    UP: { bid: 0.68, ask: 0.69 },
    DOWN: { bid: 0.72, ask: 0.73 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);

  f.tick(WINDOW_START + 2_000, {
    UP: { bid: 0.69, ask: 0.70, size: 49 },
    DOWN: { bid: 0.71, ask: 0.72, size: 1_000 },
  });
  assert.deepEqual(f.bot.accounts['5m'].positions.map((position) => position.side), ['DOWN']);

  f.tick(WINDOW_START + 3_000, {
    UP: { bid: 0.69, ask: 0.70, size: 50 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 2);
  f.stop();
});

test('a stop blocks same-window re-entry and sizes recovery in the next window', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000, {
    UP: { bid: 0.69, ask: 0.70 },
    DOWN: { bid: 0.49, ask: 0.50 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].side, 'UP');

  f.tick(WINDOW_START + 2_000, {
    UP: { bid: 0.50, ask: 0.51 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  const [stopped] = f.bot.accounts['5m'].history;
  assert.equal(stopped.exitReason, 'STOP_LOSS');
  assert.equal(stopped.pnl, -10);
  assert.equal(f.bot.accounts['5m'].recoveryBySide.UP.active, true);
  assert.equal(f.bot.accounts['5m'].recoveryBySide.UP.netPnl, -10);
  assert.equal(f.bot.snapshot().currentWindow.sideStates.UP.recovery.remainingToTarget, 20);

  f.tick(WINDOW_START + 3_000, {
    UP: { bid: 0.69, ask: 0.70 },
  });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.snapshot().currentWindow.entriesBySide.UP, 1);
  assert.match(f.bot.records['5m'].status, /recovery is deferred to the next window/i);

  f.market.start = WINDOW_START + WINDOW_MS;
  f.market.end = f.market.start + WINDOW_MS;
  f.market.id = 'independent-band-test-market-recovery-window';
  f.tick(f.market.start + 1_000, {
    UP: { bid: 0.69, ask: 0.70 },
  });
  const [reentry] = f.bot.accounts['5m'].positions;
  assert.equal(reentry.side, 'UP');
  assert.ok(Math.abs(reentry.shares - (20 / 0.30)) < 0.0001);
  assert.equal(reentry.entryType, 'RECOVERY');
  assert.equal(reentry.recoveryTargetProfit, 20);
  assert.ok(reentry.projectedSettlementProfit >= reentry.recoveryTargetProfit);
  assert.equal(f.bot.snapshot().currentWindow.entriesBySide.UP, 1);
  f.stop();
});

test('recovery share sizing includes fees, grows after another stop, and waits for next window', () => {
  const f = fixture();
  f.market.feesEnabled = true;
  f.market.feeSchedule = { rate: 0.02, exponent: 1 };
  Object.assign(f.bot.accounts['5m'].recoveryBySide.UP, {
    active: true,
    netPnl: -10,
    targetNetPnl: 10,
    startedAt: WINDOW_START,
    stopCount: 1,
  });
  f.tick(WINDOW_START + 1_000, { UP: { bid: 0.69, ask: 0.70 } });
  const [firstRecovery] = f.bot.accounts['5m'].positions;
  assert.ok(firstRecovery.shares > 60);
  assert.equal(firstRecovery.recoveryTargetProfit, 20);
  assert.ok(firstRecovery.projectedSettlementProfit >= 20);

  f.tick(WINDOW_START + 2_000, { UP: { bid: 0.50, ask: 0.51 } });
  const recovery = f.bot.accounts['5m'].recoveryBySide.UP;
  const nextTarget = recovery.targetNetPnl - recovery.netPnl;
  assert.ok(nextTarget > 30);
  f.tick(WINDOW_START + 3_000, { UP: { bid: 0.69, ask: 0.70 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);

  f.market.start = WINDOW_START + WINDOW_MS;
  f.market.end = f.market.start + WINDOW_MS;
  f.market.id = 'independent-band-test-market-larger-recovery';
  f.tick(f.market.start + 1_000, { UP: { bid: 0.69, ask: 0.70 } });
  const [secondRecovery] = f.bot.accounts['5m'].positions;
  assert.ok(secondRecovery.shares > firstRecovery.shares);
  assert.ok(secondRecovery.recoveryTargetProfit > firstRecovery.recoveryTargetProfit);
  assert.ok(secondRecovery.projectedSettlementProfit >= nextTarget);
  f.stop();
});

test('recovery waits for the complete calculated share size instead of partially entering', () => {
  const f = fixture();
  Object.assign(f.bot.accounts['5m'].recoveryBySide.UP, {
    active: true,
    netPnl: -10,
    startedAt: WINDOW_START - WINDOW_MS,
    stopCount: 1,
  });
  f.tick(WINDOW_START + 1_000, { UP: { bid: 0.70, ask: 0.71, size: 60 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.match(f.bot.records['5m'].status, /waiting for enough visible ask depth/i);

  f.tick(WINDOW_START + 2_000, { UP: { bid: 0.70, ask: 0.71, size: 100 } });
  const [recovery] = f.bot.accounts['5m'].positions;
  assert.equal(recovery.entryType, 'RECOVERY');
  assert.ok(recovery.shares > 60);
  f.stop();
});

test('recovery cycle ends when the stopped side nets losses plus $10', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000, { UP: { bid: 0.69, ask: 0.70 } });
  f.tick(WINDOW_START + 2_000, { UP: { bid: 0.50, ask: 0.51 } });
  const recovery = f.bot.accounts['5m'].recoveryBySide.UP;

  f.bot.applyRecoveryOutcome({
    id: 'recovery-profit-one',
    side: 'UP',
    pnl: 19,
    openedAt: recovery.startedAt + 1,
    windowStart: WINDOW_START,
  }, recovery.startedAt + 2, 'MARKET_RESOLUTION');
  assert.equal(recovery.active, true);
  assert.equal(recovery.netPnl, 9);

  f.bot.applyRecoveryOutcome({
    id: 'recovery-profit-two',
    side: 'UP',
    pnl: 1,
    openedAt: recovery.startedAt + 3,
    windowStart: WINDOW_START,
  }, recovery.startedAt + 4, 'MARKET_RESOLUTION');
  assert.equal(recovery.active, false);
  assert.equal(recovery.lastCompletedNetPnl, 10);
  assert.equal(recovery.completedAt, recovery.startedAt + 4);
  f.stop();
});

test('a $0.99 bid credits $1 per share, schedules next-window reset, and reconciles resolution', async () => {
  const f = fixture({
    marketData: {
      async getMarket(id) {
        return { id };
      },
      resolvedWinner() {
        return 'DOWN';
      },
    },
  });
  f.tick(WINDOW_START + 1_000, { UP: { bid: 0.69, ask: 0.70 } });
  f.tick(WINDOW_START + 2_000, { UP: { bid: 0.50, ask: 0.51 } });
  f.tick(WINDOW_START + 3_000, { UP: { bid: 0.69, ask: 0.70 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  f.market.start = WINDOW_START + WINDOW_MS;
  f.market.end = f.market.start + WINDOW_MS;
  f.market.id = 'independent-band-test-market-tp-recovery';
  f.tick(f.market.start + 1_000, { UP: { bid: 0.69, ask: 0.70 } });
  assert.equal(f.bot.accounts['5m'].positions[0].entryType, 'RECOVERY');

  f.tick(f.market.start + 2_000, { UP: { bid: 0.99, ask: 0.995 } });
  const [takeProfit] = f.bot.accounts['5m'].history;
  const recovery = f.bot.accounts['5m'].recoveryBySide.UP;
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(takeProfit.status, 'TAKE_PROFIT');
  assert.equal(takeProfit.exitReason, 'TAKE_PROFIT_099');
  assert.equal(takeProfit.exitPrice, 1);
  assert.equal(takeProfit.payout, takeProfit.initialShares);
  assert.ok(Math.abs(takeProfit.pnl - 20) < 0.01);
  assert.equal(takeProfit.resolutionReconciliationStatus, 'PENDING');
  assert.equal(recovery.active, true);
  assert.equal(recovery.pendingResetAtWindowStart, WINDOW_START + 2 * WINDOW_MS);
  assert.equal(f.bot.snapshot().currentWindow.recoveryBySide.UP.resetPending, true);

  await f.bot.settle(WINDOW_START + 2 * WINDOW_MS + 10_000);
  assert.equal(takeProfit.resolutionReconciliationStatus, 'RECONCILED');
  assert.equal(takeProfit.resolutionReconciliationWinner, 'DOWN');
  assert.equal(takeProfit.resolutionReconciliationMatches, false);
  assert.ok(Math.abs(takeProfit.pnl - 20) < 0.01,
    'official reconciliation does not rewrite the requested $1/share TP accounting');
  assert.equal(recovery.active, true);

  const nextWindowStart = WINDOW_START + 2 * WINDOW_MS;
  f.market.start = nextWindowStart;
  f.market.end = nextWindowStart + WINDOW_MS;
  f.market.id = 'independent-band-test-market-next';
  f.tick(nextWindowStart + 1_000, { UP: { bid: 0.69, ask: 0.70 } });
  assert.equal(recovery.active, false);
  assert.equal(recovery.netPnl, 0);
  assert.equal(recovery.pendingResetAtWindowStart, null);
  assert.equal(recovery.resetReason, 'TAKE_PROFIT_099');
  assert.ok(Math.abs(recovery.lastCompletedNetPnl - 10) < 0.01);
  assert.equal(f.bot.snapshot().currentWindow.recoveryBySide.UP.resetPending, false);
  assert.equal(f.bot.accounts['5m'].positions[0].shares, 50);
  f.stop();
});

test('at 4:30 entries stop and positions below $0.90 are sold regardless of P&L', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000, { UP: { bid: 0.69, ask: 0.70 } });
  f.tick(WINDOW_START + 270_000, { UP: { bid: 0.89, ask: 0.90 } });

  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history[0].exitReason, 'WINDOW_CUTOFF');
  assert.equal(f.bot.accounts['5m'].history[0].pnl, 9.5);
  assert.equal(f.bot.snapshot().currentWindow.entriesOpen, false);
  assert.equal(f.bot.snapshot().currentWindow.cutoffReached, true);
  f.stop();
});

test('at and above $0.90 at cutoff holds for settlement but keeps checking after cutoff', () => {
  const f = fixture();
  f.tick(WINDOW_START + 1_000, { UP: { bid: 0.69, ask: 0.70 } });
  f.tick(WINDOW_START + 270_000, { UP: { bid: 0.90, ask: 0.91 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.snapshot().currentWindow.sideStates.UP.status, 'HOLD TO SETTLEMENT');

  f.tick(WINDOW_START + 275_000, { UP: { bid: 0.89, ask: 0.90 } });
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.accounts['5m'].history[0].exitReason, 'WINDOW_CUTOFF');
  f.stop();
});

test('snapshot exposes per-side recovery, entry counts, cutoff, and window share peak', () => {
  const f = fixture();
  const snapshot = f.bot.snapshot();
  assert.equal(snapshot.strategy.entryPriceMin, 0.70);
  assert.equal(snapshot.currentWindow.entriesOpen, true);
  assert.deepEqual(snapshot.currentWindow.entriesBySide, { UP: 0, DOWN: 0 });
  assert.equal(snapshot.currentWindow.sideStates.UP.status, 'MONITORING PRICE BAND');
  assert.equal(snapshot.accounts['5m'].recoveryBySide.DOWN.active, false);
  assert.equal(snapshot.currentWindow.sideStates.DOWN.nextEntryShares, 50);
  assert.deepEqual(snapshot.currentWindow.highestSharesInWindow, {
    shares: 0,
    entries: 0,
    windowStart: null,
  });
  f.stop();
});

test('snapshot previews dynamic recovery shares from the qualifying ask ladder', () => {
  const f = fixture();
  Object.assign(f.bot.accounts['5m'].recoveryBySide.UP, {
    active: true,
    netPnl: -10,
    startedAt: WINDOW_START,
    stopCount: 1,
  });
  const quote = quoteFor(f.market, 'UP', WINDOW_START + 1_000, {
    bid: 0.70,
    ask: 0.71,
    size: 1_000,
  });
  f.bot.records['5m'].quotes.UP = quote;
  f.bot.syncDepth('UP', quote);

  const side = f.bot.snapshot().currentWindow.sideStates.UP;
  assert.ok(Math.abs(side.nextEntryShares - (20 / 0.29)) < 0.0001);
  assert.equal(side.nextEntrySizingStatus, 'Recovery size ready');
  f.stop();
});

test('window-share tracker reports current total and the largest historical window', () => {
  const f = fixture();
  f.bot.accounts['5m'].history.push(
    { id: 'old-up', side: 'UP', windowStart: WINDOW_START - WINDOW_MS, initialShares: 90 },
    { id: 'old-down', side: 'DOWN', windowStart: WINDOW_START - WINDOW_MS, initialShares: 35 },
    { id: 'current-up', side: 'UP', windowStart: WINDOW_START, initialShares: 50 },
    { id: 'current-down', side: 'DOWN', windowStart: WINDOW_START, initialShares: 30 },
  );
  const { currentWindow } = f.bot.snapshot();
  assert.equal(currentWindow.totalEntryShares, 80);
  assert.deepEqual(currentWindow.highestSharesInWindow, {
    windowStart: WINDOW_START - WINDOW_MS,
    shares: 125,
    entries: 2,
  });
  f.stop();
});

test('peak-share reset leaves history and current-window totals intact, then tracks future windows', () => {
  const f = fixture();
  f.bot.accounts['5m'].history.push(
    { id: 'old-window-up', side: 'UP', windowStart: WINDOW_START - WINDOW_MS, initialShares: 80 },
    { id: 'old-window-down', side: 'DOWN', windowStart: WINDOW_START - WINDOW_MS, initialShares: 40 },
    { id: 'current-window-up', side: 'UP', windowStart: WINDOW_START, initialShares: 50 },
  );
  const beforeCount = f.bot.accounts['5m'].history.length;
  f.bot.resetPeakSharesCounter('test-peak-reset');

  assert.equal(f.bot.accounts['5m'].history.length, beforeCount);
  assert.deepEqual(f.bot.highestSharesInOneWindow(), {
    shares: 0,
    entries: 0,
    windowStart: null,
  });
  assert.equal(f.bot.snapshot().currentWindow.totalEntryShares, 50);

  f.bot.accounts['5m'].history.push(
    { id: 'future-window-up', side: 'UP', windowStart: WINDOW_START + WINDOW_MS, initialShares: 70 },
    { id: 'future-window-down', side: 'DOWN', windowStart: WINDOW_START + WINDOW_MS, initialShares: 30 },
  );
  assert.deepEqual(f.bot.highestSharesInOneWindow(), {
    windowStart: WINDOW_START + WINDOW_MS,
    shares: 100,
    entries: 2,
  });
  f.stop();
});
