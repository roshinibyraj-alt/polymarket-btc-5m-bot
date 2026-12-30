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

function fixture() {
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
    marketData: {},
  });
  bot.records['5m'].market = market;
  bot.records['5m'].quotes.UP = quoteFor(market, 'UP', now, { ask: 0.50 });
  bot.records['5m'].quotes.DOWN = quoteFor(market, 'DOWN', now, { ask: 0.50 });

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

test('strategy metadata describes independent 50-share CLOB entries and requested exits', () => {
  const { STRATEGY } = SupertrendStrategyBot;
  assert.equal(STRATEGY.id, 'btc5m-clob-independent-070-recovery-cutoff-v1');
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.sharesPerEntry, 50);
  assert.equal(STRATEGY.entryPriceMin, 0.70);
  assert.equal(STRATEGY.entryPriceMax, 0.72);
  assert.equal(STRATEGY.stopLossBid, 0.50);
  assert.equal(STRATEGY.entryCutoffMs, 270_000);
  assert.equal(STRATEGY.cutoffExitBid, 0.90);
  assert.equal(STRATEGY.recoveryProfitTargetUsd, 10);
  assert.match(STRATEGY.entryRule, /UP and DOWN independently/);
  assert.match(STRATEGY.exitRule, /regardless of P&L/);
});

test('buys exactly 50 shares when a side ask is within the inclusive entry band', () => {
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

test('a stop closes only that side and permits a later 50-share re-entry', () => {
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
    UP: { bid: 0.70, ask: 0.71 },
  });
  const [reentry] = f.bot.accounts['5m'].positions;
  assert.equal(reentry.side, 'UP');
  assert.equal(reentry.shares, 50);
  assert.equal(reentry.entryType, 'RECOVERY');
  assert.equal(f.bot.snapshot().currentWindow.entriesBySide.UP, 2);
  f.stop();
});

test('recovery cycle ends only after the stopped side nets its losses plus $10', () => {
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

test('snapshot exposes per-side recovery, entry counts, and cutoff state', () => {
  const f = fixture();
  const snapshot = f.bot.snapshot();
  assert.equal(snapshot.strategy.entryPriceMin, 0.70);
  assert.equal(snapshot.currentWindow.entriesOpen, true);
  assert.deepEqual(snapshot.currentWindow.entriesBySide, { UP: 0, DOWN: 0 });
  assert.equal(snapshot.currentWindow.sideStates.UP.status, 'MONITORING PRICE BAND');
  assert.equal(snapshot.accounts['5m'].recoveryBySide.DOWN.active, false);
  f.stop();
});
