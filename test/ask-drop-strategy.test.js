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
    f.tick(1, side, 0.45);
    f.tick(2, side, 0.401);
    assert.equal(f.lots().length, 0);
    f.tick(3, side, 0.45);
    f.tick(4, side, 0.40); // 0.45 - 0.40 is 0.04999999999999999 in floating point
    assert.equal(f.lots().length, 1);
    assert.equal(f.lots()[0].side, side);
    assert.equal(f.lots()[0].shares, 50);
    assert.equal(f.lots()[0].entryPrice, 0.40);
  });
}

test('falls spread over more than one second are not accumulated', () => {
  const f = fixture();
  [0.60, 0.57, 0.54, 0.51].forEach((ask, i) => f.tick(i + 1, 'UP', ask));
  assert.equal(f.lots().length, 0);
});

test('each side keeps its own reference and triggers independently', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.60);
  f.tick(2, 'DOWN', 0.42);
  f.tick(3, 'DOWN', 0.41);
  assert.equal(f.lots().length, 0, 'DOWN must not be compared with the UP ask');
  f.tick(4, 'UP', 0.55);
  f.tick(5, 'DOWN', 0.36);
  assert.deepEqual(f.lots().map((l) => l.side).sort(), ['DOWN', 'UP']);
});

test('duplicate quote ticks and re-evaluation never repeat an entry', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.50);
  f.tick(2, 'UP', 0.45);
  f.tick(2.5, 'UP', 0.45, 0.44, { exchangeAt: START + 2000 });
  f.bot.consider('5m', START + 2600);
  f.tick(3, 'UP', 0.45); // new timestamp, unchanged ask
  assert.equal(f.lots().length, 1);
});

test('a stale tick neither triggers nor replaces the reference', () => {
  const f = fixture();
  f.tick(5, 'UP', 0.50);
  f.tick(7, 'UP', 0.40, 0.39, { exchangeAt: START + 3500 });
  assert.equal(f.lots().length, 0);
  f.tick(7.5, 'UP', 0.45);
  assert.equal(f.lots().length, 1);
});

test('a disconnect makes the next tick a baseline', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.60);
  f.bot.onStreamStatus({ status: 'DISCONNECTED' });
  f.tick(2, 'UP', 0.45);
  assert.equal(f.lots().length, 0);
});

test('entry floor: $0.35 enters, below it does not', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.40);
  f.tick(2, 'UP', 0.35);
  assert.equal(f.lots().length, 1);
  f.tick(3, 'DOWN', 0.40);
  f.tick(4, 'DOWN', 0.349);
  assert.equal(f.lots().length, 1);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR']);
});

test('fees are charged on top and never reduce the 50 shares, including across levels', () => {
  const f = fixture({ feesEnabled: true });
  f.tick(1, 'UP', 0.50);
  f.tick(2, 'UP', 0.40, 0.39, { asks: [[0.40, 20], [0.42, 100]] });
  const [lot] = f.lots();
  assert.equal(lot.shares, 50);
  assert.equal(lot.fills.reduce((s, x) => s + x.shares, 0), 50);
  assert.ok(Math.abs(lot.entryPrice - 0.412) < 1e-12);
  assert.ok(lot.entryFees > 0);
  assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 - 20.6 - lot.entryFees)) < 1e-9);
});

test('insufficient depth skips the whole lot', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.50);
  f.tick(2, 'UP', 0.40, 0.39, { asks: [[0.40, 49]] });
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.skips(), ['INSUFFICIENT_ASK_DEPTH']);
});

test('cash guard includes fees and cash never goes negative', () => {
  const short = fixture({ feesEnabled: true, cash: 20 });
  short.tick(1, 'UP', 0.50);
  short.tick(2, 'UP', 0.40); // 50 × 0.40 = $20 before the fee
  assert.equal(short.lots().length, 0);
  assert.equal(short.bot.accounts['5m'].cash, 20);
  assert.deepEqual(short.skips(), ['INSUFFICIENT_PAPER_CASH']);

  const exact = fixture({ cash: 20 });
  exact.tick(1, 'UP', 0.50);
  exact.tick(2, 'UP', 0.40);
  assert.equal(exact.lots().length, 1);
  assert.equal(exact.bot.accounts['5m'].cash, 0);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: take profit at exactly entry + $0.05, not below`, () => {
    const f = fixture({ feesEnabled: true });
    f.tick(1, side, 0.45);
    f.tick(2, side, 0.40);
    f.tick(3, side, 0.46, 0.449);
    assert.equal(f.lots().length, 1);
    f.tick(4, side, 0.46, 0.45);
    assert.equal(f.lots().length, 0);
    const [lot] = f.closed();
    assert.equal(lot.exitReason, 'TAKE_PROFIT');
    assert.ok(lot.exitFees > 0);
    assert.ok(Math.abs(lot.pnl - (2.5 - lot.entryFees - lot.exitFees)) < 1e-9);
    assert.ok(Math.abs(f.bot.accounts['5m'].cash - (10_000 + lot.pnl)) < 1e-9);
  });

  test(`${side}: hard stop at exactly $0.20, not above`, () => {
    const f = fixture();
    f.tick(1, side, 0.45);
    f.tick(2, side, 0.40);
    f.tick(3, side, 0.25, 0.201);
    assert.equal(f.lots().length, 1);
    f.tick(4, side, 0.22, 0.20);
    assert.equal(f.closed()[0].exitReason, 'STOP_LOSS');
    assert.ok(Math.abs(f.closed()[0].pnl - (-10)) < 1e-9);
  });
}

test('a lot is only exited by its own side', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.45);
  f.tick(2, 'UP', 0.40);
  f.tick(3, 'DOWN', 0.90, 0.89);
  f.tick(4, 'DOWN', 0.20, 0.10);
  assert.equal(f.lots().length, 1);
});

test('lots are managed independently by their own entry price', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.65);
  f.tick(2, 'UP', 0.60);
  f.tick(3, 'UP', 0.50);
  assert.equal(f.lots().length, 2);
  f.tick(4, 'UP', 0.56, 0.55);
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryPrice, 0.60);
  assert.equal(f.closed()[0].entryPrice, 0.50);
});

test('cutoff at +180s blocks entries only; take profit and stop still run', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.45);
  f.tick(2, 'DOWN', 0.45);
  f.tick(3, 'UP', 0.40);
  f.tick(4, 'DOWN', 0.40);
  f.tick(178, 'UP', 0.45, 0.39);
  f.tick(179.999, 'UP', 0.40, 0.39);
  assert.equal(f.lots().length, 3);
  f.tick(180, 'DOWN', 0.50, 0.39);
  f.tick(181, 'DOWN', 0.40, 0.39);
  assert.equal(f.lots().length, 3);
  assert.deepEqual(f.skips(), ['AFTER_ENTRY_CUTOFF']);
  f.tick(240, 'UP', 0.46, 0.45);
  f.tick(299, 'DOWN', 0.21, 0.19);
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.closed().map((l) => l.exitReason).sort(), ['STOP_LOSS', 'TAKE_PROFIT', 'TAKE_PROFIT']);
});

test('many entries and exits per side in one window: no 5/10 caps or $50 stake cap', () => {
  const f = fixture();
  let second = 1;
  for (let i = 0; i < 12; i += 1) {
    for (const side of ['UP', 'DOWN']) {
      f.tick(second++, side, 0.95);
      f.tick(second++, side, 0.90); // $45 lot
      f.tick(second++, side, 0.97, 0.95);
    }
  }
  assert.equal(f.closed().length, 24);
  assert.deepEqual(f.bot.snapshot().currentWindow.entriesBySide, { UP: 12, DOWN: 12 });
  for (let i = 0; i < 12; i += 1) {
    f.tick(second++, 'UP', 0.99);
    f.tick(second++, 'UP', 0.94);
  }
  assert.equal(f.lots().length, 12, 'open lots are not capped either');
  assert.ok(f.lots()[0].cost + f.lots()[1].cost > 50);
});

test('partial take profit only sells at or above target and never reuses depth', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.45);
  f.tick(2, 'UP', 0.40);
  f.tick(3, 'UP', 0.47, 0.46, { bids: [[0.46, 30], [0.44, 100]] });
  assert.equal(f.lots()[0].shares, 20);
  f.bot.consider('5m', START + 3000);
  f.tick(4, 'UP', 0.48, 0.46, { bids: [[0.46, 30], [0.44, 100]] });
  assert.equal(f.lots()[0].shares, 20);
  f.tick(5, 'UP', 0.48, 0.46, { bids: [[0.46, 50]] });
  assert.equal(f.lots().length, 0);
  assert.equal(f.closed()[0].sales.reduce((s, x) => s + x.shares, 0), 50);
});

test('a triggered stop keeps selling the remainder after the bid rebounds', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.45);
  f.tick(2, 'UP', 0.40);
  f.tick(3, 'UP', 0.22, 0.20, { bids: [[0.20, 10]] });
  assert.equal(f.lots()[0].shares, 40);
  f.tick(4, 'UP', 0.31, 0.30);
  assert.equal(f.lots().length, 0);
  assert.equal(f.closed()[0].exitReason, 'STOP_LOSS');
});

test('a lot open at window end settles at the official result', async () => {
  const f = fixture();
  f.tick(1, 'UP', 0.45);
  f.tick(2, 'UP', 0.40);
  f.bot.data = { getMarket: async () => ({ id: 'm1' }), resolvedWinner: () => 'UP' };
  await f.bot.settle(START + 320_000);
  assert.equal(f.closed()[0].exitReason, 'MARKET_RESOLUTION');
  assert.equal(f.closed()[0].pnl, 30);
});

test('audit records tick, trigger, fill and exit reason, and survives restore', async () => {
  let saved;
  const f = fixture();
  f.bot.ledgerStore = { save: async (value) => { saved = value; } };
  f.tick(1, 'UP', 0.45);
  f.tick(2, 'UP', 0.40);
  f.tick(3, 'UP', 0.46, 0.45);
  const [entry, exit] = f.bot.auditSnapshot().windows[0].audit;
  assert.deepEqual(
    [entry.type, entry.side, entry.previousAsk, entry.ask, entry.shares, entry.exchangeAt],
    ['ENTRY', 'UP', 0.45, 0.40, 50, START + 2000],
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
    bids: [{ price: '0.30', size: '100' }], asks: [{ price: String(ask), size: '100' }],
  });
  f.bot.handleMarketMessage(book('UP', START + 1000, 0.45), f.market);
  f.at(2);
  f.bot.handleMarketMessage({
    event_type: 'price_change', timestamp: String(START + 2000),
    price_changes: [
      { asset_id: 'token-up', side: 'SELL', price: '0.45', size: '0' },
      { asset_id: 'token-up', side: 'SELL', price: '0.40', size: '80' },
    ],
  }, f.market);
  assert.equal(f.lots().length, 1);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: gradual falls within one second add up to a trigger`, () => {
    const f = fixture();
    f.tick(1, side, 0.50);
    f.tick(1.3, side, 0.48);
    f.tick(1.6, side, 0.46);
    assert.equal(f.lots().length, 0);
    f.tick(2, side, 0.45);
    assert.equal(f.lots().length, 1);
    const [entry] = f.bot.auditSnapshot().windows[0].audit;
    assert.deepEqual([entry.previousAsk, entry.ask, entry.drop], [0.50, 0.45, 0.05]);
  });
}

test('the reference is the ask showing one second earlier, not an older one', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.55);
  f.tick(1.5, 'UP', 0.52);
  f.tick(2.5, 'UP', 0.50); // against 0.52, showing at 1.5s; 0.55 has aged out
  assert.equal(f.lots().length, 0);
  f.tick(3.4, 'UP', 0.47); // against 0.52, still showing at 2.4s
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.52);
});

for (const side of ['UP', 'DOWN']) {
  test(`${side}: the reference must be at least 1000 ms old`, () => {
    for (const second of [1.001, 1.5, 1.999]) {
      const f = fixture();
      f.tick(1, side, 0.50);
      f.tick(second, side, 0.45);
      assert.equal(f.lots().length, 0, `${second}`);
      assert.equal(f.bot.auditSnapshot().windows.length, 0);
    }
    const f = fixture();
    f.tick(1, side, 0.50);
    f.tick(2, side, 0.45);
    assert.equal(f.lots().length, 1);
  });

  test(`${side}: a reference older than 3000 ms is discarded and the quote becomes a baseline`, () => {
    const edge = fixture();
    edge.tick(1, side, 0.50);
    edge.tick(4, side, 0.45);
    assert.equal(edge.lots().length, 1);

    const f = fixture();
    f.tick(1, side, 0.60);
    f.tick(4.001, side, 0.50);
    assert.equal(f.lots().length, 0);
    f.tick(4.5, side, 0.45);
    assert.equal(f.lots().length, 0);
    f.tick(5.001, side, 0.45);
    assert.equal(f.lots().length, 1);
    assert.equal(f.lots()[0].entryTick.previousAsk, 0.50);
  });
}

for (const side of ['UP', 'DOWN']) {
  test(`${side}: a rise and fall back within one second does not trigger`, () => {
    const f = fixture();
    f.tick(1, side, 0.45);
    f.tick(3, side, 0.50);
    f.tick(3.2, side, 0.45); // one second earlier the ask was 0.45
    assert.equal(f.lots().length, 0);
    assert.equal(f.bot.auditSnapshot().windows.length, 0);
  });
}

test('a sustained dip fires once; a further $0.05 from the trigger fires again', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.60);
  [0.55, 0.54, 0.53, 0.52, 0.51].forEach((ask, i) => f.tick(2 + i * 0.1, 'UP', ask));
  assert.equal(f.lots().length, 1);
  f.tick(3, 'UP', 0.50);
  assert.equal(f.lots().length, 2);
  f.tick(4, 'UP', 0.50);
  assert.equal(f.lots().length, 2);
});

test('after a trigger the same side needs a full new second', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.60);
  f.tick(2, 'UP', 0.55);
  f.tick(2.999, 'UP', 0.45);
  assert.equal(f.lots().length, 1);
  f.tick(3, 'UP', 0.45);
  assert.equal(f.lots().length, 2);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.55);
});

test('a trigger blocked by the floor also restarts the baseline', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.39);
  f.tick(2, 'UP', 0.34);
  f.tick(2.5, 'UP', 0.29);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR']);
  f.tick(3, 'UP', 0.29);
  assert.deepEqual(f.skips(), ['ASK_BELOW_ENTRY_FLOOR', 'ASK_BELOW_ENTRY_FLOOR']);
  assert.equal(f.lots().length, 0);
});

test('after a reconnect the new baseline needs a full second and the cached quote cannot seed it', () => {
  const f = fixture();
  f.tick(1, 'UP', 0.60);
  f.at(1.5);
  f.bot.onStreamStatus({ status: 'DISCONNECTED' });
  f.bot.consider('5m', START + 2000); // timer pass while the old quote still looks fresh
  f.tick(2.2, 'UP', 0.50);
  f.tick(2.7, 'UP', 0.45);
  assert.equal(f.lots().length, 0);
  f.tick(3.2, 'UP', 0.45);
  assert.equal(f.lots().length, 1);
  assert.equal(f.lots()[0].entryTick.previousAsk, 0.50);
});

test('a new window starts its own baseline', () => {
  const f = fixture();
  f.tick(299, 'UP', 0.60);
  Object.assign(f.market, { id: 'm2', start: START + 300_000, end: START + 600_000 });
  f.tick(300.1, 'UP', 0.50);
  f.tick(300.6, 'UP', 0.45);
  assert.equal(f.lots().length, 0);
  f.tick(301.1, 'UP', 0.45);
  assert.equal(f.lots().length, 1);
});

test('a gradual drop completing at the cutoff does not enter', () => {
  const f = fixture();
  f.tick(178.9, 'UP', 0.50);
  f.tick(179.5, 'UP', 0.47);
  f.tick(180, 'UP', 0.45);
  assert.equal(f.lots().length, 0);
  assert.deepEqual(f.skips(), ['AFTER_ENTRY_CUTOFF']);
});
