'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');

const { STRATEGY, quote } = ClobDipStrategyBot;
const START = Math.floor(1_750_000_000_000 / 300_000) * 300_000;

function fixture({ feesEnabled = false, cash } = {}) {
  let now = START;
  const market = {
    id: 'm1', slug: 'btc-test', title: 'BTC Up or Down', start: START, end: START + 300_000,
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
  f.tick(1, side, 0.50);
  f.tick(2, side, 0.45);
  const [lot] = f.lots();
  f.bot.accounts['5m'].cash -= 45 - lot.cost;
  Object.assign(lot, { entryPrice: 0.90, cost: 45, initialCost: 45 });
}

for (const side of ['UP', 'DOWN']) {
  test(`${side}: exactly $0.05 drop enters 50 shares; $0.049 does not`, () => {
    const f = fixture();
    f.tick(1, side, 0.35);
    f.tick(2, side, 0.301);
    assert.equal(f.lots().length, 0);
    f.tick(3, side, 0.35);
    f.tick(4, side, 0.30); // 0.35 - 0.30 is 0.04999999999999999 in floating point
    assert.equal(f.lots().length, 1);
    assert.equal(f.lots()[0].side, side);
    assert.equal(f.lots()[0].shares, 50);
    assert.equal(f.lots()[0].entryPrice, 0.30);
  });
}

test('falls spread over more than one second are not accumulated', () => {
  const f = fixture();
  [0.45, 0.42, 0.39, 0.36].forEach((ask, i) => f.tick(i + 1, 'UP', ask));
  assert.equal(f.lots().length, 0);
});

test('each side keeps its own reference and triggers independently', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.50);
  f.tick(2, 'DOWN', 0.32);
  f.tick(3, 'DOWN', 0.31);
  assert.equal(f.lots().length, 0, 'DOWN must not be compared with the UP ask');
  f.tick(4, 'UP', 0.45);
  f.tick(5, 'DOWN', 0.26);
  assert.deepEqual(f.lots().map((l) => l.side).sort(), ['DOWN', 'UP']);
});

test('duplicate quote ticks and re-evaluation never repeat an entry', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.40);
  f.tick(2, 'UP', 0.35);
  f.tick(2.5, 'UP', 0.35, 0.34, { exchangeAt: START + 2000 });
  f.bot.consider('5m', START + 2600);
  f.tick(3, 'UP', 0.35); // new timestamp, unchanged ask
  assert.equal(f.lots().length, 1);
});

test('a stale tick neither triggers nor replaces the reference', () => {
  const f = fixture();
  f.tick(5, 'UP', 0.40);
  f.tick(7, 'UP', 0.30, 0.29, { exchangeAt: START + 3500 });
  assert.equal(f.lots().length, 0);
  f.tick(7.5, 'UP', 0.35);
  assert.equal(f.lots().length, 1);
});

test('a disconnect makes the next tick a baseline', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.50);
  f.bot.onStreamStatus({ status: 'DISCONNECTED' });
  f.tick(2, 'UP', 0.35);
  assert.equal(f.lots().length, 0);
});

for (const side of ['UP', 'DOWN']) {
  for (const ask of [0.10, 0.11, 0.49, 0.50]) {
    test(`${side}: entry band includes a $${ask} ask`, () => {
      const f = fixture();
      f.tick(1, side, Number((ask + 0.05).toFixed(3)));
      f.tick(2, side, ask);
      assert.equal(f.lots().length, 1);
      assert.equal(f.lots()[0].shares, 50);
      assert.ok(Math.abs(f.lots()[0].entryPrice - ask) < 1e-12);
    });
  }

  for (const [ask, reason] of [
    [0.099, 'ASK_BELOW_ENTRY_FLOOR'], [0.09, 'ASK_BELOW_ENTRY_FLOOR'],
    [0.501, 'ASK_ABOVE_ENTRY_CEILING'], [0.51, 'ASK_ABOVE_ENTRY_CEILING'],
  ]) {
    test(`${side}: entry band rejects a $${ask} ask`, () => {
      const f = fixture();
      f.tick(1, side, Number((ask + 0.05).toFixed(3)));
      f.tick(2, side, ask);
      assert.equal(f.lots().length, 0);
      assert.equal(f.bot.accounts['5m'].cash, 10_000);
      assert.deepEqual(f.skips(), [reason]);
    });
  }

  test(`${side}: no share is filled above $0.50`, () => {
    const short = fixture();
    short.tick(1, side, 0.55);
    short.tick(2, side, 0.49, 0.48, { asks: [[0.49, 30], [0.50, 19], [0.51, 1000]] });
    assert.equal(short.lots().length, 0);
    assert.deepEqual(short.skips(), ['INSUFFICIENT_ASK_DEPTH']);

    const exact = fixture();
    exact.tick(1, side, 0.55);
    exact.tick(2, side, 0.49, 0.48, { asks: [[0.49, 30], [0.50, 20], [0.51, 1000]] });
    assert.deepEqual(exact.lots()[0].fills.map((x) => [x.price, x.shares]), [[0.49, 30], [0.50, 20]]);
  });
}

test('fees are charged on top and never reduce the 50 shares, including across levels', () => {
  const f = fixture({ feesEnabled: true });
  f.tick(1, 'UP', 0.40);
  f.tick(2, 'UP', 0.30, 0.29, { asks: [[0.30, 20], [0.32, 100]] });
  const [lot] = f.lots();
  assert.equal(lot.shares, 50);
  assert.equal(lot.fills.reduce((s, x) => s + x.shares, 0), 50);
  assert.ok(Math.abs(lot.entryPrice - 0.312) < 1e-12);
  assert.ok(lot.entryFees > 0);
  assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 - 15.6 - lot.entryFees)) < 1e-9);
});

test('insufficient depth skips the whole lot', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.40);
  f.tick(2, 'UP', 0.30, 0.29, { asks: [[0.30, 49]] });
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.skips(), ['INSUFFICIENT_ASK_DEPTH']);
});

test('cash guard includes fees and cash never goes negative', () => {
  const short = fixture({ feesEnabled: true, cash: 15 });
  short.tick(1, 'UP', 0.40);
  short.tick(2, 'UP', 0.30); // 50 × 0.30 = $15.00 before the fee
  assert.equal(short.lots().length, 0);
  assert.equal(short.bot.accounts['5m'].cash, 15);
  assert.deepEqual(short.skips(), ['INSUFFICIENT_PAPER_CASH']);

  const exact = fixture({ cash: 15 });
  exact.tick(1, 'UP', 0.40);
  exact.tick(2, 'UP', 0.30);
  assert.equal(exact.lots().length, 1);
  assert.equal(exact.bot.accounts['5m'].cash, 0);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: take profit at exactly average entry + $0.14, not below; fees are in net P&L`, () => {
    const f = fixture({ feesEnabled: true });
    f.tick(1, side, 0.35);
    f.tick(2, side, 0.30, 0.29, { asks: [[0.30, 25], [0.32, 100]] }); // average 0.31
    f.tick(3, side, 0.46, 0.449);
    assert.equal(f.lots().length, 1);
    f.tick(4, side, 0.46, 0.45);
    const [lot] = f.closed();
    assert.equal(lot.exitReason, 'TAKE_PROFIT');
    assert.ok(lot.entryFees > 0 && lot.exitFees > 0);
    assert.ok(Math.abs(lot.pnl - (7 - lot.entryFees - lot.exitFees)) < 1e-9);
    assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 + lot.pnl)) < 1e-9);
  });

  test(`${side}: stop at exactly average entry − $0.07, not above; fees are in net P&L`, () => {
    const f = fixture({ feesEnabled: true });
    f.tick(1, side, 0.35);
    f.tick(2, side, 0.30, 0.29, { asks: [[0.30, 25], [0.32, 100]] }); // average 0.31
    f.tick(3, side, 0.27, 0.241);
    assert.equal(f.lots().length, 1);
    f.tick(4, side, 0.26, 0.24);
    const [lot] = f.closed();
    assert.equal(lot.exitReason, 'STOP_LOSS');
    assert.ok(lot.entryFees > 0 && lot.exitFees > 0);
    assert.ok(Math.abs(lot.pnl - (-3.5 - lot.entryFees - lot.exitFees)) < 1e-9);
    assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 + lot.pnl)) < 1e-9);
  });

  for (const winner of ['UP', 'DOWN']) {
    test(`${side}: a lot with a target above $1 holds to ${winner} settlement`, async () => {
      const f = fixture({ feesEnabled: true });
      seedHighLot(f, side);
      f.tick(3, side, 0.999, 0.998);
      f.tick(250, side, 0.999, 0.998);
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

  test(`${side}: a high entry still stops at entry − $0.07`, () => {
    const f = fixture();
    seedHighLot(f, side);
    f.tick(3, side, 0.50, 0.48);
    assert.equal(f.closed()[0].exitReason, 'STOP_LOSS');
  });
}

test('a lot is only exited by its own side', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.35);
  f.tick(2, 'UP', 0.30);
  f.tick(3, 'DOWN', 0.90, 0.89);
  f.tick(4, 'DOWN', 0.55, 0.01);
  assert.equal(f.lots().length, 1);
});

test('lots are managed independently by their own entry price', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.40);
  f.tick(2, 'UP', 0.35);
  f.tick(3, 'UP', 0.30, 0.29);
  assert.equal(f.lots().length, 2);
  f.tick(4, 'UP', 0.45, 0.44); // +0.14 for the 0.30 lot only
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryPrice, 0.35);
  assert.equal(f.closed()[0].entryPrice, 0.30);
});

test('cutoff at +240s blocks entries only; take profit and stop still run', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.35);
  f.tick(2, 'DOWN', 0.35);
  f.tick(3, 'UP', 0.30);
  f.tick(4, 'DOWN', 0.30);
  f.tick(238, 'UP', 0.35, 0.29);
  f.tick(239.999, 'UP', 0.30, 0.29);
  assert.equal(f.lots().length, 3);
  f.tick(240, 'DOWN', 0.40, 0.29);
  f.tick(241, 'DOWN', 0.30, 0.29);
  assert.equal(f.lots().length, 3);
  assert.deepEqual(f.skips(), ['AFTER_ENTRY_CUTOFF']);
  f.tick(270, 'UP', 0.45, 0.44);
  f.tick(299, 'DOWN', 0.25, 0.23);
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.closed().map((l) => l.exitReason).sort(), ['STOP_LOSS', 'TAKE_PROFIT', 'TAKE_PROFIT']);
});

test('many entries and exits per side in one window: no 5/10 caps', () => {
  const f = fixture();
  let second = 1;
  for (let i = 0; i < 12; i += 1) {
    for (const side of ['UP', 'DOWN']) {
      f.tick(second++, side, 0.40);
      f.tick(second++, side, 0.35); // $17.50 lot
      f.tick(second++, side, 0.51, 0.49);
    }
  }
  assert.equal(f.closed().length, 24);
  assert.deepEqual(f.bot.snapshot().currentWindow.entriesBySide, { UP: 12, DOWN: 12 });
  for (let i = 0; i < 12; i += 1) {
    f.tick(second++, 'UP', 0.40);
    f.tick(second++, 'UP', 0.35);
  }
  assert.equal(f.lots().length, 12, 'open lots are not capped either');
  assert.ok(f.lots()[0].cost + f.lots()[1].cost > 30);
});

test('partial take profit only sells at or above target and never reuses depth', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.35);
  f.tick(2, 'UP', 0.30);
  f.tick(3, 'UP', 0.45, 0.44, { bids: [[0.44, 30], [0.42, 100]] });
  assert.equal(f.lots()[0].shares, 20);
  f.bot.consider('5m', START + 3000);
  f.tick(4, 'UP', 0.46, 0.44, { bids: [[0.44, 30], [0.42, 100]] });
  assert.equal(f.lots()[0].shares, 20);
  f.tick(5, 'UP', 0.46, 0.44, { bids: [[0.44, 50]] });
  assert.equal(f.lots().length, 0);
  assert.equal(f.closed()[0].sales.reduce((s, x) => s + x.shares, 0), 50);
});

test('a triggered stop keeps selling the remainder after the bid rebounds', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.35);
  f.tick(2, 'UP', 0.30);
  f.tick(3, 'UP', 0.27, 0.23, { bids: [[0.23, 10]] });
  assert.equal(f.lots()[0].shares, 40);
  f.tick(4, 'UP', 0.31, 0.30);
  assert.equal(f.lots().length, 0);
  assert.equal(f.closed()[0].exitReason, 'STOP_LOSS');
});

test('a lot open at window end settles at the official result', async () => {
  const f = fixture();
  f.tick(1, 'UP', 0.35);
  f.tick(2, 'UP', 0.30);
  f.bot.data = { getMarket: async () => ({ id: 'm1' }), resolvedWinner: () => 'UP' };
  await f.bot.settle(START + 320_000);
  assert.equal(f.closed()[0].exitReason, 'MARKET_RESOLUTION');
  assert.equal(f.closed()[0].pnl, 35);
});

test('audit records tick, trigger, fill and exit reason, and survives restore', async () => {
  let saved;
  const f = fixture();
  f.bot.ledgerStore = { save: async (value) => { saved = value; } };
  f.tick(1, 'UP', 0.35);
  f.tick(2, 'UP', 0.30);
  f.tick(3, 'UP', 0.45, 0.44);
  const [entry, exit] = f.bot.auditSnapshot().windows[0].audit;
  assert.deepEqual(
    [entry.type, entry.side, entry.previousAsk, entry.ask, entry.shares, entry.exchangeAt],
    ['ENTRY', 'UP', 0.35, 0.30, 50, START + 2000],
  );
  assert.deepEqual([exit.type, exit.reason, exit.shares, exit.lotId], ['EXIT', 'TAKE_PROFIT', 50, entry.lotId]);
  await f.bot.flushLedger();
  const restored = new ClobDipStrategyBot({ marketData: {} });
  restored.restoreLedger(saved);
  assert.equal(restored.accounts['5m'].history.length, 1);
  assert.equal(restored.auditSnapshot().windows[0].audit.length, 2);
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
    [STRATEGY.minimumEntryAsk, STRATEGY.maximumEntryAsk, STRATEGY.stopLossPerShare, STRATEGY.takeProfitPerShare, STRATEGY.entryCutoffMs],
    [0.10, 0.50, 0.07, 0.14, 240_000],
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
  f.bot.handleMarketMessage(book('UP', START + 1000, 0.35), f.market);
  f.at(2);
  f.bot.handleMarketMessage({
    event_type: 'price_change', timestamp: String(START + 2000),
    price_changes: [
      { asset_id: 'token-up', side: 'SELL', price: '0.35', size: '0' },
      { asset_id: 'token-up', side: 'SELL', price: '0.30', size: '80' },
    ],
  }, f.market);
  assert.equal(f.lots().length, 1);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: gradual falls within one second add up to a trigger`, () => {
    const f = fixture();
    f.tick(1, side, 0.40);
    f.tick(1.3, side, 0.38);
    f.tick(1.6, side, 0.36);
    assert.equal(f.lots().length, 0);
    f.tick(2, side, 0.35);
    assert.equal(f.lots().length, 1);
    const [entry] = f.bot.auditSnapshot().windows[0].audit;
    assert.deepEqual([entry.previousAsk, entry.ask, entry.drop], [0.40, 0.35, 0.05]);
  });
}

test('the reference is the ask showing one second earlier, not an older one', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.45);
  f.tick(1.5, 'UP', 0.42);
  f.tick(2.5, 'UP', 0.40); // against 0.42, showing at 1.5s; 0.45 has aged out
  assert.equal(f.lots().length, 0);
  f.tick(3.4, 'UP', 0.37); // against 0.42, still showing at 2.4s
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.42);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: the reference must be at least 1000 ms old`, () => {
    for (const second of [1.001, 1.5, 1.999]) {
      const f = fixture();
      f.tick(1, side, 0.40);
      f.tick(second, side, 0.35);
      assert.equal(f.lots().length, 0, `${second}`);
      assert.equal(f.bot.auditSnapshot().windows.length, 0);
    }
    const f = fixture();
    f.tick(1, side, 0.40);
    f.tick(2, side, 0.35);
    assert.equal(f.lots().length, 1);
  });

  test(`${side}: a reference older than 3000 ms is discarded and the quote becomes a baseline`, () => {
    const edge = fixture();
    edge.tick(1, side, 0.40);
    edge.tick(4, side, 0.35);
    assert.equal(edge.lots().length, 1);

    const f = fixture();
    f.tick(1, side, 0.50);
    f.tick(4.001, side, 0.40);
    assert.equal(f.lots().length, 0);
    f.tick(4.5, side, 0.35);
    assert.equal(f.lots().length, 0);
    f.tick(5.001, side, 0.35);
    assert.equal(f.lots().length, 1);
    assert.equal(f.lots()[0].entryTick.previousAsk, 0.40);
  });
}

for (const side of ['UP', 'DOWN']) {
  test(`${side}: a rise and fall back within one second does not trigger`, () => {
    const f = fixture();
    f.tick(1, side, 0.35);
    f.tick(3, side, 0.40);
    f.tick(3.2, side, 0.35); // one second earlier the ask was 0.35
    assert.equal(f.lots().length, 0);
    assert.equal(f.bot.auditSnapshot().windows.length, 0);
  });
}

test('a sustained dip fires once; a further $0.05 from the trigger fires again', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.50);
  [0.45, 0.44, 0.43, 0.42, 0.41].forEach((ask, i) => f.tick(2 + i * 0.1, 'UP', ask));
  assert.equal(f.lots().length, 1);
  f.tick(3, 'UP', 0.40);
  assert.equal(f.lots().length, 2);
  f.tick(4, 'UP', 0.40);
  assert.equal(f.lots().length, 2);
});

test('after a trigger the same side needs a full new second', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.50);
  f.tick(2, 'UP', 0.45);
  f.tick(2.999, 'UP', 0.40);
  assert.equal(f.lots().length, 1);
  f.tick(3, 'UP', 0.40);
  assert.equal(f.lots().length, 2);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.45);
});

test('a trigger blocked by the floor also restarts the baseline', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.14);
  f.tick(2, 'UP', 0.09);
  f.tick(2.5, 'UP', 0.04);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR']);
  f.tick(3, 'UP', 0.04);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR', 'ASK_BELOW_ENTRY_FLOOR']);
  assert.equal(f.lots().length, 0);
});

test('after a reconnect the new baseline needs a full second and the cached quote cannot seed it', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.50);
  f.at(1.5);
  f.bot.onStreamStatus({ status: 'DISCONNECTED' });
  f.bot.consider('5m', START + 2000); // timer pass while the old quote still looks fresh
  f.tick(2.2, 'UP', 0.40);
  f.tick(2.7, 'UP', 0.35);
  assert.equal(f.lots().length, 0);
  f.tick(3.2, 'UP', 0.35);
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.40);
});

test('a new window starts its own baseline', () => {
  const f = fixture();
  f.tick(299, 'UP', 0.50);
  Object.assign(f.market, { id: 'm2', start: START + 300_000, end: START + 600_000 });
  f.tick(300.1, 'UP', 0.40);
  f.tick(300.6, 'UP', 0.35);
  assert.equal(f.lots().length, 0);
  f.tick(301.1, 'UP', 0.35);
  assert.equal(f.lots().length, 1);
});

test('a gradual drop completing at the cutoff does not enter', () => {
  const f = fixture();
  f.tick(238.9, 'UP', 0.40);
  f.tick(239.5, 'UP', 0.37);
  f.tick(240, 'UP', 0.35);
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.skips(), ['AFTER_ENTRY_CUTOFF']);
});
