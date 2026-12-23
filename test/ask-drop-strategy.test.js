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

for (const side of ['UP', 'DOWN']) {
  test(`${side}: exactly $0.05 drop enters 50 shares; $0.049 does not`, () => {
    const f = fixture();
    f.tick(1, side, 0.70);
    f.tick(2, side, 0.651);
    assert.equal(f.lots().length, 0);
    f.tick(3, side, 0.70);
    f.tick(4, side, 0.65); // 0.70 - 0.65 is 0.04999999999999999 in floating point
    assert.equal(f.lots().length, 1);
    assert.equal(f.lots()[0].side, side);
    assert.equal(f.lots()[0].shares, 50);
    assert.equal(f.lots()[0].entryPrice, 0.65);
  });
}

test('falls spread over more than one second are not accumulated', () => {
  const f = fixture();
  [0.80, 0.77, 0.74, 0.71].forEach((ask, i) => f.tick(i + 1, 'UP', ask));
  assert.equal(f.lots().length, 0);
});

test('each side keeps its own reference and triggers independently', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.85);
  f.tick(2, 'DOWN', 0.67);
  f.tick(3, 'DOWN', 0.66);
  assert.equal(f.lots().length, 0, 'DOWN must not be compared with the UP ask');
  f.tick(4, 'UP', 0.80);
  f.tick(5, 'DOWN', 0.61);
  assert.deepEqual(f.lots().map((l) => l.side).sort(), ['DOWN', 'UP']);
});

test('duplicate quote ticks and re-evaluation never repeat an entry', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.70);
  f.tick(2.5, 'UP', 0.70, 0.69, { exchangeAt: START + 2000 });
  f.bot.consider('5m', START + 2600);
  f.tick(3, 'UP', 0.70); // new timestamp, unchanged ask
  assert.equal(f.lots().length, 1);
});

test('a stale tick neither triggers nor replaces the reference', () => {
  const f = fixture();
  f.tick(5, 'UP', 0.75);
  f.tick(7, 'UP', 0.65, 0.64, { exchangeAt: START + 3500 });
  assert.equal(f.lots().length, 0);
  f.tick(7.5, 'UP', 0.70);
  assert.equal(f.lots().length, 1);
});

test('a disconnect makes the next tick a baseline', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.85);
  f.bot.onStreamStatus({ status: 'DISCONNECTED' });
  f.tick(2, 'UP', 0.70);
  assert.equal(f.lots().length, 0);
});

test('entry floor: $0.60 enters, below it does not', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.65);
  f.tick(2, 'UP', 0.60);
  assert.equal(f.lots().length, 1);
  f.tick(3, 'DOWN', 0.65);
  f.tick(4, 'DOWN', 0.599);
  assert.equal(f.lots().length, 1);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR']);
});

test('fees are charged on top and never reduce the 50 shares, including across levels', () => {
  const f = fixture({ feesEnabled: true });
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.65, 0.64, { asks: [[0.65, 20], [0.67, 100]] });
  const [lot] = f.lots();
  assert.equal(lot.shares, 50);
  assert.equal(lot.fills.reduce((s, x) => s + x.shares, 0), 50);
  assert.ok(Math.abs(lot.entryPrice - 0.662) < 1e-12);
  assert.ok(lot.entryFees > 0);
  assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 - 33.1 - lot.entryFees)) < 1e-9);
});

test('insufficient depth skips the whole lot', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.65, 0.64, { asks: [[0.65, 49]] });
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.skips(), ['INSUFFICIENT_ASK_DEPTH']);
});

test('cash guard includes fees and cash never goes negative', () => {
  const short = fixture({ feesEnabled: true, cash: 32.5 });
  short.tick(1, 'UP', 0.75);
  short.tick(2, 'UP', 0.65); // 50 × 0.65 = $32.50 before the fee
  assert.equal(short.lots().length, 0);
  assert.equal(short.bot.accounts['5m'].cash, 32.5);
  assert.deepEqual(short.skips(), ['INSUFFICIENT_PAPER_CASH']);

  const exact = fixture({ cash: 32.5 });
  exact.tick(1, 'UP', 0.75);
  exact.tick(2, 'UP', 0.65);
  assert.equal(exact.lots().length, 1);
  assert.equal(exact.bot.accounts['5m'].cash, 0);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: take profit at exactly average entry + $0.14, not below; fees are in net P&L`, () => {
    const f = fixture({ feesEnabled: true });
    f.tick(1, side, 0.70);
    f.tick(2, side, 0.65, 0.64, { asks: [[0.65, 25], [0.67, 100]] }); // average 0.66
    f.tick(3, side, 0.81, 0.799);
    assert.equal(f.lots().length, 1);
    f.tick(4, side, 0.81, 0.80);
    const [lot] = f.closed();
    assert.equal(lot.exitReason, 'TAKE_PROFIT');
    assert.ok(lot.entryFees > 0 && lot.exitFees > 0);
    assert.ok(Math.abs(lot.pnl - (7 - lot.entryFees - lot.exitFees)) < 1e-9);
    assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 + lot.pnl)) < 1e-9);
  });

  test(`${side}: stop at exactly average entry − $0.07, not above; fees are in net P&L`, () => {
    const f = fixture({ feesEnabled: true });
    f.tick(1, side, 0.70);
    f.tick(2, side, 0.65, 0.64, { asks: [[0.65, 25], [0.67, 100]] }); // average 0.66
    f.tick(3, side, 0.62, 0.591);
    assert.equal(f.lots().length, 1);
    f.tick(4, side, 0.61, 0.59);
    const [lot] = f.closed();
    assert.equal(lot.exitReason, 'STOP_LOSS');
    assert.ok(lot.entryFees > 0 && lot.exitFees > 0);
    assert.ok(Math.abs(lot.pnl - (-3.5 - lot.entryFees - lot.exitFees)) < 1e-9);
    assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 + lot.pnl)) < 1e-9);
  });

  for (const winner of ['UP', 'DOWN']) {
    test(`${side}: entry above $0.86 is not capped or blocked and holds to ${winner} settlement`, async () => {
      const f = fixture({ feesEnabled: true });
      f.tick(1, side, 0.95);
      f.tick(2, side, 0.90);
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
    f.tick(1, side, 0.95);
    f.tick(2, side, 0.90);
    f.tick(3, side, 0.85, 0.83);
    assert.equal(f.closed()[0].exitReason, 'STOP_LOSS');
  });
}

test('a lot is only exited by its own side', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.70);
  f.tick(2, 'UP', 0.65);
  f.tick(3, 'DOWN', 0.90, 0.89);
  f.tick(4, 'DOWN', 0.50, 0.10);
  assert.equal(f.lots().length, 1);
});

test('lots are managed independently by their own entry price', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.75);
  f.tick(2, 'UP', 0.70);
  f.tick(3, 'UP', 0.65, 0.64);
  assert.equal(f.lots().length, 2);
  f.tick(4, 'UP', 0.80, 0.79); // +0.14 for the 0.65 lot only
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryPrice, 0.70);
  assert.equal(f.closed()[0].entryPrice, 0.65);
});

test('cutoff at +240s blocks entries only; take profit and stop still run', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.70);
  f.tick(2, 'DOWN', 0.70);
  f.tick(3, 'UP', 0.65);
  f.tick(4, 'DOWN', 0.65);
  f.tick(238, 'UP', 0.70, 0.64);
  f.tick(239.999, 'UP', 0.65, 0.64);
  assert.equal(f.lots().length, 3);
  f.tick(240, 'DOWN', 0.75, 0.64);
  f.tick(241, 'DOWN', 0.65, 0.64);
  assert.equal(f.lots().length, 3);
  assert.deepEqual(f.skips(), ['AFTER_ENTRY_CUTOFF']);
  f.tick(270, 'UP', 0.80, 0.79);
  f.tick(299, 'DOWN', 0.60, 0.58);
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.closed().map((l) => l.exitReason).sort(), ['STOP_LOSS', 'TAKE_PROFIT', 'TAKE_PROFIT']);
});

test('many entries and exits per side in one window: no 5/10 caps or $50 stake cap', () => {
  const f = fixture();
  let second = 1;
  for (let i = 0; i < 12; i += 1) {
    for (const side of ['UP', 'DOWN']) {
      f.tick(second++, side, 0.75);
      f.tick(second++, side, 0.70); // $35 lot
      f.tick(second++, side, 0.86, 0.84);
    }
  }
  assert.equal(f.closed().length, 24);
  assert.deepEqual(f.bot.snapshot().currentWindow.entriesBySide, { UP: 12, DOWN: 12 });
  for (let i = 0; i < 12; i += 1) {
    f.tick(second++, 'UP', 0.75);
    f.tick(second++, 'UP', 0.70);
  }
  assert.equal(f.lots().length, 12, 'open lots are not capped either');
  assert.ok(f.lots()[0].cost + f.lots()[1].cost > 50);
});

test('partial take profit only sells at or above target and never reuses depth', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.70);
  f.tick(2, 'UP', 0.65);
  f.tick(3, 'UP', 0.80, 0.79, { bids: [[0.79, 30], [0.77, 100]] });
  assert.equal(f.lots()[0].shares, 20);
  f.bot.consider('5m', START + 3000);
  f.tick(4, 'UP', 0.81, 0.79, { bids: [[0.79, 30], [0.77, 100]] });
  assert.equal(f.lots()[0].shares, 20);
  f.tick(5, 'UP', 0.81, 0.79, { bids: [[0.79, 50]] });
  assert.equal(f.lots().length, 0);
  assert.equal(f.closed()[0].sales.reduce((s, x) => s + x.shares, 0), 50);
});

test('a triggered stop keeps selling the remainder after the bid rebounds', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.70);
  f.tick(2, 'UP', 0.65);
  f.tick(3, 'UP', 0.62, 0.58, { bids: [[0.58, 10]] });
  assert.equal(f.lots()[0].shares, 40);
  f.tick(4, 'UP', 0.66, 0.65);
  assert.equal(f.lots().length, 0);
  assert.equal(f.closed()[0].exitReason, 'STOP_LOSS');
});

test('a lot open at window end settles at the official result', async () => {
  const f = fixture();
  f.tick(1, 'UP', 0.70);
  f.tick(2, 'UP', 0.65);
  f.bot.data = { getMarket: async () => ({ id: 'm1' }), resolvedWinner: () => 'UP' };
  await f.bot.settle(START + 320_000);
  assert.equal(f.closed()[0].exitReason, 'MARKET_RESOLUTION');
  assert.equal(f.closed()[0].pnl, 17.5);
});

test('audit records tick, trigger, fill and exit reason, and survives restore', async () => {
  let saved;
  const f = fixture();
  f.bot.ledgerStore = { save: async (value) => { saved = value; } };
  f.tick(1, 'UP', 0.70);
  f.tick(2, 'UP', 0.65);
  f.tick(3, 'UP', 0.80, 0.79);
  const [entry, exit] = f.bot.auditSnapshot().windows[0].audit;
  assert.deepEqual(
    [entry.type, entry.side, entry.previousAsk, entry.ask, entry.shares, entry.exchangeAt],
    ['ENTRY', 'UP', 0.70, 0.65, 50, START + 2000],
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
    [STRATEGY.minimumEntryAsk, STRATEGY.stopLossPerShare, STRATEGY.takeProfitPerShare, STRATEGY.entryCutoffMs],
    [0.60, 0.07, 0.14, 240_000],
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
    bids: [{ price: '0.55', size: '100' }], asks: [{ price: String(ask), size: '100' }],
  });
  f.bot.handleMarketMessage(book('UP', START + 1000, 0.70), f.market);
  f.at(2);
  f.bot.handleMarketMessage({
    event_type: 'price_change', timestamp: String(START + 2000),
    price_changes: [
      { asset_id: 'token-up', side: 'SELL', price: '0.70', size: '0' },
      { asset_id: 'token-up', side: 'SELL', price: '0.65', size: '80' },
    ],
  }, f.market);
  assert.equal(f.lots().length, 1);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: gradual falls within one second add up to a trigger`, () => {
    const f = fixture();
    f.tick(1, side, 0.75);
    f.tick(1.3, side, 0.73);
    f.tick(1.6, side, 0.71);
    assert.equal(f.lots().length, 0);
    f.tick(2, side, 0.70);
    assert.equal(f.lots().length, 1);
    const [entry] = f.bot.auditSnapshot().windows[0].audit;
    assert.deepEqual([entry.previousAsk, entry.ask, entry.drop], [0.75, 0.70, 0.05]);
  });
}

test('the reference is the ask showing one second earlier, not an older one', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.80);
  f.tick(1.5, 'UP', 0.77);
  f.tick(2.5, 'UP', 0.75); // against 0.77, showing at 1.5s; 0.80 has aged out
  assert.equal(f.lots().length, 0);
  f.tick(3.4, 'UP', 0.72); // against 0.77, still showing at 2.4s
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.77);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: the reference must be at least 1000 ms old`, () => {
    for (const second of [1.001, 1.5, 1.999]) {
      const f = fixture();
      f.tick(1, side, 0.75);
      f.tick(second, side, 0.70);
      assert.equal(f.lots().length, 0, `${second}`);
      assert.equal(f.bot.auditSnapshot().windows.length, 0);
    }
    const f = fixture();
    f.tick(1, side, 0.75);
    f.tick(2, side, 0.70);
    assert.equal(f.lots().length, 1);
  });

  test(`${side}: a reference older than 3000 ms is discarded and the quote becomes a baseline`, () => {
    const edge = fixture();
    edge.tick(1, side, 0.75);
    edge.tick(4, side, 0.70);
    assert.equal(edge.lots().length, 1);

    const f = fixture();
    f.tick(1, side, 0.85);
    f.tick(4.001, side, 0.75);
    assert.equal(f.lots().length, 0);
    f.tick(4.5, side, 0.70);
    assert.equal(f.lots().length, 0);
    f.tick(5.001, side, 0.70);
    assert.equal(f.lots().length, 1);
    assert.equal(f.lots()[0].entryTick.previousAsk, 0.75);
  });
}

for (const side of ['UP', 'DOWN']) {
  test(`${side}: a rise and fall back within one second does not trigger`, () => {
    const f = fixture();
    f.tick(1, side, 0.70);
    f.tick(3, side, 0.75);
    f.tick(3.2, side, 0.70); // one second earlier the ask was 0.70
    assert.equal(f.lots().length, 0);
    assert.equal(f.bot.auditSnapshot().windows.length, 0);
  });
}

test('a sustained dip fires once; a further $0.05 from the trigger fires again', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.85);
  [0.80, 0.79, 0.78, 0.77, 0.76].forEach((ask, i) => f.tick(2 + i * 0.1, 'UP', ask));
  assert.equal(f.lots().length, 1);
  f.tick(3, 'UP', 0.75);
  assert.equal(f.lots().length, 2);
  f.tick(4, 'UP', 0.75);
  assert.equal(f.lots().length, 2);
});

test('after a trigger the same side needs a full new second', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.85);
  f.tick(2, 'UP', 0.80);
  f.tick(2.999, 'UP', 0.75);
  assert.equal(f.lots().length, 1);
  f.tick(3, 'UP', 0.75);
  assert.equal(f.lots().length, 2);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.80);
});

test('a trigger blocked by the floor also restarts the baseline', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.64);
  f.tick(2, 'UP', 0.59);
  f.tick(2.5, 'UP', 0.54);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR']);
  f.tick(3, 'UP', 0.54);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR', 'ASK_BELOW_ENTRY_FLOOR']);
  assert.equal(f.lots().length, 0);
});

test('after a reconnect the new baseline needs a full second and the cached quote cannot seed it', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.85);
  f.at(1.5);
  f.bot.onStreamStatus({ status: 'DISCONNECTED' });
  f.bot.consider('5m', START + 2000); // timer pass while the old quote still looks fresh
  f.tick(2.2, 'UP', 0.75);
  f.tick(2.7, 'UP', 0.70);
  assert.equal(f.lots().length, 0);
  f.tick(3.2, 'UP', 0.70);
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.75);
});

test('a new window starts its own baseline', () => {
  const f = fixture();
  f.tick(299, 'UP', 0.85);
  Object.assign(f.market, { id: 'm2', start: START + 300_000, end: START + 600_000 });
  f.tick(300.1, 'UP', 0.75);
  f.tick(300.6, 'UP', 0.70);
  assert.equal(f.lots().length, 0);
  f.tick(301.1, 'UP', 0.70);
  assert.equal(f.lots().length, 1);
});

test('a gradual drop completing at the cutoff does not enter', () => {
  const f = fixture();
  f.tick(238.9, 'UP', 0.75);
  f.tick(239.5, 'UP', 0.72);
  f.tick(240, 'UP', 0.70);
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.skips(), ['AFTER_ENTRY_CUTOFF']);
});
