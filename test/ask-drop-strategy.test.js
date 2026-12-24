'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');

const { STRATEGY, quote } = ClobDipStrategyBot;
const START = Math.floor(1_750_000_000_000 / 300_000) * 300_000;

function fixture({ feesEnabled = false, cash } = {}) {
  let now = START;
  const market = {
    id: 'm1', slug: 'btc-test', title: 'BTC Up or Down', start: START - 30_000, end: START + 270_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled, feeSchedule: feesEnabled ? { rate: 0.07, exponent: 1 } : null, raw: {},
  };
  const bot = new ClobDipStrategyBot({ now: () => now, marketData: {} });
  if (cash != null) bot.accounts['5m'].cash = cash;
  bot.records['5m'].market = market;
  const rows = (levels) => levels.map(([price, size]) => ({ price: String(price), size: String(size) }));
  // tick(second, 'UP', ask, bid): one new quote for one side.
  function tick(second, side, ask, bid = Number((ask - 0.01).toFixed(3)), options = {}) {
    now = START + second * 1000;
    bot.records['5m'].quotes[side] = quote({
      asset_id: market.tokens[side],
      timestamp: options.exchangeAt ?? now,
      asks: rows(options.asks || [[ask, 1000]]),
      bids: rows(options.bids || [[bid, 1000]]),
    }, market, side, now);
    bot.consider('5m', now);
  }
  const lots = () => bot.accounts['5m'].positions;
  const closed = () => bot.accounts['5m'].history;
  const skips = () => bot.auditSnapshot().windows[0].audit
    .filter((e) => e.type === 'TRIGGER_SKIPPED').map((e) => e.reason);
  return { bot, market, tick, lots, closed, skips, at: (second) => { now = START + second * 1000; } };
}

// Enters in band, then rewrites the lot to a $0.90 average to exercise the exit rules.
function seedHighLot(f, side) {
  f.tick(1, side, 0.80);
  f.tick(2, side, 0.75);
  const [lot] = f.lots();
  f.bot.accounts['5m'].cash -= 45 - lot.cost;
  Object.assign(lot, { entryPrice: 0.90, cost: 45, initialCost: 45 });
}

for (const side of ['UP', 'DOWN']) {
  test(`${side}: exactly $0.05 drop enters 50 shares; $0.049 does not`, () => {
    const f = fixture();
    f.tick(1, side, 0.75);
    f.tick(2, side, 0.701);
    assert.equal(f.lots().length, 0);
    f.tick(3, side, 0.75);
    f.tick(4, side, 0.70); // 0.75 - 0.70 is 0.04999999999999999 in floating point
    assert.equal(f.lots().length, 1);
    assert.equal(f.lots()[0].side, side);
    assert.equal(f.lots()[0].shares, 50);
    assert.equal(f.lots()[0].entryPrice, 0.70);
  });
}

test('falls spread over more than one second are not accumulated', () => {
  const f = fixture();
  [0.85, 0.82, 0.79, 0.76].forEach((ask, i) => f.tick(i + 1, 'UP', ask));
  assert.equal(f.lots().length, 0);
});

test('each side keeps its own reference and triggers independently', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.90);
  f.tick(2, 'DOWN', 0.72);
  f.tick(3, 'DOWN', 0.71);
  assert.equal(f.lots().length, 0, 'DOWN must not be compared with the UP ask');
  f.tick(4, 'UP', 0.85);
  f.tick(5, 'DOWN', 0.66);
  assert.deepEqual(f.lots().map((l) => l.side).sort(), ['DOWN', 'UP']);
});

test('duplicate quote ticks and re-evaluation never repeat an entry', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.80);
  f.tick(2, 'UP', 0.75);
  f.tick(2.5, 'UP', 0.75, 0.74, { exchangeAt: START + 2000 });
  f.bot.consider('5m', START + 2600);
  f.tick(3, 'UP', 0.75); // new timestamp, unchanged ask
  assert.equal(f.lots().length, 1);
});

test('a stale tick neither triggers nor replaces the reference', () => {
  const f = fixture();
  f.tick(5, 'UP', 0.80);
  f.tick(7, 'UP', 0.70, 0.69, { exchangeAt: START + 3500 });
  assert.equal(f.lots().length, 0);
  f.tick(7.5, 'UP', 0.75);
  assert.equal(f.lots().length, 1);
});

test('a disconnect makes the next tick a baseline', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.90);
  f.bot.onStreamStatus({ status: 'DISCONNECTED' });
  f.tick(2, 'UP', 0.75);
  assert.equal(f.lots().length, 0);
});

test('entry floor is $0.60, with no upper price cap', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.65);
  f.tick(2, 'UP', 0.60);
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryPrice, 0.60);

  const high = fixture();
  high.tick(1, 'DOWN', 0.97);
  high.tick(2, 'DOWN', 0.92);
  assert.equal(high.lots().length, 1);
  assert.equal(high.lots()[0].entryPrice, 0.92);

  const below = fixture();
  below.tick(1, 'UP', 0.66);
  below.tick(2, 'UP', 0.599);
  assert.equal(below.lots().length, 0);
  assert.deepEqual(below.skips(), ['ASK_BELOW_ENTRY_FLOOR']);
});

test('no new entry can start before 30 seconds, but the boundary is open', () => {
  const f = fixture();
  f.tick(-2, 'UP', 0.80); // window +28s
  f.tick(-1, 'UP', 0.75); // window +29s; qualifying dip is skipped
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.skips(), ['BEFORE_ENTRY_DELAY']);
  f.tick(0, 'UP', 0.70); // exactly +30s, using the +29s reference
  assert.equal(f.lots().length, 1);
  assert.equal(f.bot.snapshot().currentWindow.entryDelayRemainingMs, 0);
  assert.equal(f.bot.snapshot().currentWindow.entriesOpen, true);
});

test('fees are charged on top and never reduce the 50 shares, including across levels', () => {
  const f = fixture({ feesEnabled: true });
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.70, 0.69, { asks: [[0.70, 20], [0.72, 100]] });
  const [lot] = f.lots();
  assert.equal(lot.shares, 50);
  assert.equal(lot.fills.reduce((s, x) => s + x.shares, 0), 50);
  assert.ok(Math.abs(lot.entryPrice - 0.712) < 1e-12);
  assert.ok(lot.entryFees > 0);
  assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 - 35.6 - lot.entryFees)) < 1e-9);
});

test('insufficient depth skips the whole lot', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.70, 0.69, { asks: [[0.70, 49]] });
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.skips(), ['INSUFFICIENT_ASK_DEPTH']);
});

test('cash guard includes fees and cash never goes negative', () => {
  const short = fixture({ feesEnabled: true, cash: 35 });
  short.tick(1, 'UP', 0.75);
  short.tick(2, 'UP', 0.70); // 50 × 0.70 = $35.00 before the fee
  assert.equal(short.lots().length, 0);
  assert.equal(short.bot.accounts['5m'].cash, 35);
  assert.deepEqual(short.skips(), ['INSUFFICIENT_PAPER_CASH']);

  const exact = fixture({ cash: 35 });
  exact.tick(1, 'UP', 0.75);
  exact.tick(2, 'UP', 0.70);
  assert.equal(exact.lots().length, 1);
  assert.equal(exact.bot.accounts['5m'].cash, 0);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: shared $0.99 TP credits $1/share and charges fees at actual fills`, () => {
    const f = fixture({ feesEnabled: true });
    f.tick(1, side, 0.75);
    f.tick(2, side, 0.70, 0.69, { asks: [[0.70, 25], [0.72, 100]] }); // average 0.71
    f.tick(3, side, 1.00, 0.989);
    assert.equal(f.lots().length, 1);
    f.tick(4, side, 1.00, 0.99);
    const [lot] = f.closed();
    assert.equal(lot.exitReason, 'TAKE_PROFIT');
    assert.ok(lot.entryFees > 0 && lot.exitFees > 0);
    assert.ok(Math.abs(lot.exitPrice - 1.00) < 1e-9);
    assert.ok(lot.sales.every((sale) => sale.price === 0.99 && sale.paperCreditPrice === 1));
    assert.ok(Math.abs(lot.pnl - (14.5 - lot.entryFees - lot.exitFees)) < 1e-9);
    assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 + lot.pnl)) < 1e-9);
  });

  test(`${side}: absolute $0.40 hard stop is independent of entry price`, () => {
    const f = fixture({ feesEnabled: true });
    f.tick(1, side, 0.95);
    f.tick(2, side, 0.90, 0.89);
    f.tick(3, side, 0.50, 0.401);
    assert.equal(f.lots().length, 1);
    f.tick(4, side, 0.50, 0.40);
    const [lot] = f.closed();
    assert.equal(lot.exitReason, 'STOP_LOSS');
    assert.ok(lot.entryFees > 0 && lot.exitFees > 0);
    assert.ok(Math.abs(lot.pnl - (-25 - lot.entryFees - lot.exitFees)) < 1e-9);
    assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 + lot.pnl)) < 1e-9);
  });

  for (const winner of ['UP', 'DOWN']) {
    test(`${side}: a lot without a hit on the shared TP or stop settles to ${winner}`, async () => {
      const f = fixture({ feesEnabled: true });
      seedHighLot(f, side);
      f.tick(3, side, 0.90, 0.89);
      f.tick(250, side, 0.90, 0.89);
      assert.equal(f.lots().length, 1);
      f.bot.data = { getMarket: async () => ({ id: 'm1' }), resolvedWinner: () => winner };
      await f.bot.settle(START + 320_000);
      const [lot] = f.closed();
      assert.equal(lot.exitReason, 'MARKET_RESOLUTION');
      assert.equal(lot.exitFees, 0);
      assert.ok(lot.entryFees > 0);
      assert.ok(Math.abs(lot.pnl - ((winner === side ? 5 : -45) - lot.entryFees)) < 1e-9);
    });
  }

  test(`${side}: a stop starts a shared 10-second entry cooldown`, () => {
    const f = fixture();
    seedHighLot(f, side);
    f.tick(3, side, 0.50, 0.40);
    assert.equal(f.closed()[0].exitReason, 'STOP_LOSS');
    assert.equal(f.bot.entryCooldownUntil, START + 13_000);
    const other = side === 'UP' ? 'DOWN' : 'UP';
    f.tick(4, other, 0.80);
    f.tick(5, other, 0.75);
    assert.equal(f.lots().length, 0);
    assert.ok(f.skips().includes('STOP_COOLDOWN_ACTIVE'));
  });
}

test('cooldown persists across restore and does not block exits', async () => {
  let saved;
  const f = fixture();
  f.bot.ledgerStore = { save: async (value) => { saved = value; } };
  f.tick(1, 'UP', 0.80);
  f.tick(2, 'UP', 0.75);
  f.tick(3, 'DOWN', 0.80);
  f.tick(4, 'DOWN', 0.75);
  f.tick(5, 'UP', 0.50, 0.40);
  assert.equal(f.bot.entryCooldownUntil, START + 15_000);
  f.tick(6, 'DOWN', 1.00, 0.99);
  assert.equal(f.closed().length, 2);
  assert.ok(f.closed().some((lot) => lot.exitReason === 'TAKE_PROFIT'),
    'the opposite side can still take profit during cooldown');
  await f.bot.flushLedger();

  const restored = new ClobDipStrategyBot({ marketData: {} });
  restored.restoreLedger(saved);
  assert.equal(restored.entryCooldownUntil, START + 15_000);
});

test('a lot is only exited by its own side', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.70);
  f.tick(3, 'DOWN', 0.90, 0.89);
  f.tick(4, 'DOWN', 0.89, 0.01);
  assert.equal(f.lots().length, 1);
});

test('all lots share the same $0.99 take-profit threshold', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.80);
  f.tick(2, 'UP', 0.75);
  f.tick(3, 'UP', 0.70);
  assert.equal(f.lots().length, 2);
  f.tick(4, 'UP', 1.00, 0.98);
  assert.equal(f.lots().length, 2);
  f.tick(5, 'UP', 1.00, 0.99, { bids: [[0.99, 100]] });
  assert.equal(f.lots().length, 0);
  assert.equal(f.closed().length, 2);
  assert.ok(f.closed().every((lot) => lot.exitReason === 'TAKE_PROFIT' && lot.exitPrice === 1));
});

test('cutoff at +240s blocks entries only; take profit and stop still run', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'DOWN', 0.75);
  f.tick(3, 'UP', 0.70);
  f.tick(4, 'DOWN', 0.70);
  f.tick(208, 'UP', 0.75);
  f.tick(209.999, 'UP', 0.70);
  assert.equal(f.lots().length, 3);
  f.tick(210, 'DOWN', 0.75);
  f.tick(211, 'DOWN', 0.70);
  assert.equal(f.lots().length, 3);
  assert.deepEqual(f.skips(), ['AFTER_ENTRY_CUTOFF']);
  f.tick(240, 'UP', 1.00, 0.99);
  f.tick(269, 'DOWN', 0.50, 0.40);
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.closed().map((l) => l.exitReason).sort(), ['STOP_LOSS', 'TAKE_PROFIT', 'TAKE_PROFIT']);
});

test('many entries and exits per side in one window: no 5/10 caps', () => {
  const f = fixture();
  let second = 31;
  for (let i = 0; i < 12; i += 1) {
    for (const side of ['UP', 'DOWN']) {
      f.tick(second++, side, 0.80);
      f.tick(second++, side, 0.75);
      f.tick(second++, side, 1.00, 0.99);
    }
  }
  assert.equal(f.closed().length, 24);
  assert.deepEqual(f.bot.snapshot().currentWindow.entriesBySide, { UP: 12, DOWN: 12 });
  for (let i = 0; i < 12; i += 1) {
    f.tick(second++, 'UP', 0.80);
    f.tick(second++, 'UP', 0.75);
  }
  assert.equal(f.lots().length, 12, 'open lots are not capped either');
  assert.ok(f.lots()[0].cost + f.lots()[1].cost > 30);
});

test('partial take profit only sells at or above $0.99 and never reuses depth', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.70);
  f.tick(3, 'UP', 1.00, 0.99, { bids: [[0.99, 30], [0.98, 100]] });
  assert.equal(f.lots()[0].shares, 20);
  f.bot.consider('5m', START + 3000);
  f.tick(4, 'UP', 1.00, 0.99, { bids: [[0.99, 30], [0.98, 100]] });
  assert.equal(f.lots()[0].shares, 20);
  f.tick(5, 'UP', 1.00, 0.99, { bids: [[0.99, 50]] });
  assert.equal(f.lots().length, 0);
  assert.equal(f.closed()[0].sales.reduce((s, x) => s + x.shares, 0), 50);
});

test('a triggered stop keeps selling the remainder after the bid rebounds', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.70);
  f.tick(3, 'UP', 0.50, 0.40, { bids: [[0.40, 10]] });
  assert.equal(f.lots()[0].shares, 40);
  f.tick(4, 'UP', 0.65, 0.60);
  assert.equal(f.lots().length, 0);
  assert.equal(f.closed()[0].exitReason, 'STOP_LOSS');
});

test('a lot open at window end settles at the official result', async () => {
  const f = fixture();
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.70);
  f.bot.data = { getMarket: async () => ({ id: 'm1' }), resolvedWinner: () => 'UP' };
  await f.bot.settle(START + 320_000);
  assert.equal(f.closed()[0].exitReason, 'MARKET_RESOLUTION');
  assert.equal(f.closed()[0].pnl, 15);
});

test('audit records tick, trigger, fill and exit reason, and survives restore', async () => {
  let saved;
  const f = fixture();
  f.bot.ledgerStore = { save: async (value) => { saved = value; } };
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.70);
  f.tick(3, 'UP', 1.00, 0.99);
  const [entry, exit] = f.bot.auditSnapshot().windows[0].audit;
  assert.deepEqual(
    [entry.type, entry.side, entry.previousAsk, entry.ask, entry.shares, entry.exchangeAt],
    ['ENTRY', 'UP', 0.75, 0.70, 50, START + 2000],
  );
  assert.deepEqual([exit.type, exit.reason, exit.shares, exit.lotId], ['EXIT', 'TAKE_PROFIT', 50, entry.lotId]);
  await f.bot.flushLedger();
  assert.equal(saved.entryCooldownUntil, 0);
  const restored = new ClobDipStrategyBot({ marketData: {} });
  restored.restoreLedger(saved);
  assert.equal(restored.accounts['5m'].history.length, 1);
  assert.equal(restored.auditSnapshot().windows[0].audit.length, 2);
});

test('shadow variants persist separately without entering or clearing the active ledger', async () => {
  let saved;
  const f = fixture();
  f.bot.shadowComparison.state.startedAt = f.market.start;
  f.bot.shadowComparison.state.eligibleWindowStart = f.market.start;
  f.bot.historyResetRequestId = ClobDipStrategyBot.RESET_REQUEST_ID;
  f.bot.ledgerReset = { requestId: ClobDipStrategyBot.RESET_REQUEST_ID, at: START, initialCapital: 10_000 };
  f.bot.ledgerStore = { save: async (value) => { saved = value; } };
  f.tick(1, 'UP', 0.80);
  f.tick(2, 'UP', 0.75);
  f.tick(3, 'UP', 0.75, 0.40);

  const active = f.bot.accounts['5m'];
  assert.equal(active.history.length, 1);
  assert.equal(active.history[0].exitReason, 'STOP_LOSS');
  assert.equal(active.positions.length, 0);
  assert.equal(f.bot.shadowComparison.state.variants.baseline99.history.length, 1);
  assert.equal(f.bot.shadowComparison.state.variants.stopDisabled.positions.length, 1);
  assert.equal(f.bot.shadowComparison.state.variants.entryBand8090.history.length, 0);

  await f.bot.flushLedger();
  assert.equal(saved.ledgerReset.requestId, ClobDipStrategyBot.RESET_REQUEST_ID);
  assert.equal(saved.accounts['5m'].history.length, 1);
  assert.equal(saved.accounts['5m'].positions.length, 0);
  assert.equal(saved.shadowComparison.targetWindows, 100);
  assert.equal(saved.shadowComparison.variants.stopDisabled.positions.length, 1);

  const restored = new ClobDipStrategyBot({ marketData: {} });
  restored.restoreLedger(saved);
  assert.equal(restored.accounts['5m'].history.length, 1);
  assert.equal(restored.accounts['5m'].positions.length, 0);
  assert.equal(restored.shadowComparison.summary().variants.stopDisabled.openLots, 1);
  assert.equal(restored.shadowComparison.summary().variants.baseline99.closedTrades, 1);
});

test('paper-only metadata carries no old indicator gates or caps', () => {
  assert.equal(STRATEGY.mode, 'PAPER');
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.startingCapital, 10_000);
  assert.equal(STRATEGY.entryShares, 50);
  assert.deepEqual(
    [STRATEGY.entryAskDrop, STRATEGY.entryLookbackMs, STRATEGY.entryReferenceMaxAgeMs],
    [0.05, 1000, 3000],
  );
  assert.deepEqual(
    [STRATEGY.minimumEntryAsk, STRATEGY.entryDelayMs, STRATEGY.entryCutoffMs, STRATEGY.stopLossBid,
      STRATEGY.entryCooldownMs, STRATEGY.takeProfitBid, STRATEGY.takeProfitCreditPerShare],
    [0.60, 30_000, 240_000, 0.40, 10_000, 0.99, 1.00],
  );
  for (const key of ['maxEntriesPerSide', 'maxEntriesPerWindow', 'fixedStakeUsd', 'maxStakeUsd',
    'minimumSideProbability', 'modelUncertaintyHaircut', 'adaptiveWeighting']) {
    assert.equal(STRATEGY[key], undefined, key);
  }
  assert.doesNotMatch(JSON.stringify(STRATEGY), /indicator|probability|chainlink/i);
});

test('entries work from CLOB WebSocket messages without any reference or indicator feed', () => {
  const f = fixture();
  f.bot.running = true;
  f.at(1);
  const book = (side, ts, ask) => ({
    event_type: 'book', asset_id: f.market.tokens[side], timestamp: String(ts),
    bids: [{ price: '0.20', size: '100' }], asks: [{ price: String(ask), size: '100' }],
  });
  f.bot.handleMarketMessage(book('UP', START + 1000, 0.80), f.market);
  f.at(2);
  f.bot.handleMarketMessage({
    event_type: 'price_change', timestamp: String(START + 2000),
    price_changes: [
      { asset_id: 'token-up', side: 'SELL', price: '0.80', size: '0' },
      { asset_id: 'token-up', side: 'SELL', price: '0.75', size: '80' },
    ],
  }, f.market);
  assert.equal(f.lots().length, 1);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: gradual falls within one second add up to a trigger`, () => {
    const f = fixture();
    f.tick(1, side, 0.80);
    f.tick(1.3, side, 0.78);
    f.tick(1.6, side, 0.76);
    assert.equal(f.lots().length, 0);
    f.tick(2, side, 0.75);
    assert.equal(f.lots().length, 1);
    const [entry] = f.bot.auditSnapshot().windows[0].audit;
    assert.deepEqual([entry.previousAsk, entry.ask, entry.drop], [0.80, 0.75, 0.05]);
  });
}

test('the reference is the ask showing one second earlier, not an older one', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.85);
  f.tick(1.5, 'UP', 0.82);
  f.tick(2.5, 'UP', 0.80); // against 0.82, showing at 1.5s; 0.85 has aged out
  assert.equal(f.lots().length, 0);
  f.tick(3.4, 'UP', 0.77); // against 0.82, still showing at 2.4s
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.82);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: the reference must be at least 1000 ms old`, () => {
    for (const second of [1.001, 1.5, 1.999]) {
      const f = fixture();
      f.tick(1, side, 0.80);
      f.tick(second, side, 0.75);
      assert.equal(f.lots().length, 0, `${second}`);
      assert.equal(f.bot.auditSnapshot().windows.length, 0);
    }
    const f = fixture();
    f.tick(1, side, 0.80);
    f.tick(2, side, 0.75);
    assert.equal(f.lots().length, 1);
  });

  test(`${side}: a reference older than 3000 ms is discarded and the quote becomes a baseline`, () => {
    const edge = fixture();
    edge.tick(1, side, 0.80);
    edge.tick(4, side, 0.75);
    assert.equal(edge.lots().length, 1);

    const f = fixture();
    f.tick(1, side, 0.90);
    f.tick(4.001, side, 0.80);
    assert.equal(f.lots().length, 0);
    f.tick(4.5, side, 0.75);
    assert.equal(f.lots().length, 0);
    f.tick(5.001, side, 0.75);
    assert.equal(f.lots().length, 1);
    assert.equal(f.lots()[0].entryTick.previousAsk, 0.80);
  });
}

for (const side of ['UP', 'DOWN']) {
  test(`${side}: a rise and fall back within one second does not trigger`, () => {
    const f = fixture();
    f.tick(1, side, 0.75);
    f.tick(3, side, 0.80);
    f.tick(3.2, side, 0.75); // one second earlier the ask was 0.75
    assert.equal(f.lots().length, 0);
    assert.equal(f.bot.auditSnapshot().windows.length, 0);
  });
}

test('a sustained dip fires once; a further $0.05 from the trigger fires again', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.90);
  [0.85, 0.84, 0.83, 0.82, 0.81].forEach((ask, i) => f.tick(2 + i * 0.1, 'UP', ask));
  assert.equal(f.lots().length, 1);
  f.tick(3, 'UP', 0.80);
  assert.equal(f.lots().length, 2);
  f.tick(4, 'UP', 0.80);
  assert.equal(f.lots().length, 2);
});

test('after a trigger the same side needs a full new second', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.90);
  f.tick(2, 'UP', 0.85);
  f.tick(2.999, 'UP', 0.80);
  assert.equal(f.lots().length, 1);
  f.tick(3, 'UP', 0.80);
  assert.equal(f.lots().length, 2);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.85);
});

test('a trigger blocked by the floor also restarts the baseline', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.65);
  f.tick(2, 'UP', 0.59);
  f.tick(2.5, 'UP', 0.54);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR']);
  f.tick(3, 'UP', 0.54);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR', 'ASK_BELOW_ENTRY_FLOOR']);
  assert.equal(f.lots().length, 0);
});

test('after a reconnect the new baseline needs a full second and the cached quote cannot seed it', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.90);
  f.at(1.5);
  f.bot.onStreamStatus({ status: 'DISCONNECTED' });
  f.bot.consider('5m', START + 2000); // timer pass while the old quote still looks fresh
  f.tick(2.2, 'UP', 0.80);
  f.tick(2.7, 'UP', 0.75);
  assert.equal(f.lots().length, 0);
  f.tick(3.2, 'UP', 0.75);
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.80);
});

test('a new window starts its own baseline', () => {
  const f = fixture();
  f.tick(269, 'UP', 0.90);
  Object.assign(f.market, { id: 'm2', start: START + 300_000, end: START + 600_000 });
  f.tick(330.1, 'UP', 0.80);
  f.tick(330.6, 'UP', 0.75);
  assert.equal(f.lots().length, 0);
  f.tick(331.1, 'UP', 0.75);
  assert.equal(f.lots().length, 1);
});

test('a gradual drop completing at the cutoff does not enter', () => {
  const f = fixture();
  f.tick(208.9, 'UP', 0.80);
  f.tick(209.5, 'UP', 0.77);
  f.tick(210, 'UP', 0.75);
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.skips(), ['AFTER_ENTRY_CUTOFF']);
});
