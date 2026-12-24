'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ClobDipStrategyBot = require('../clob-dip-strategy-bot');
const AskDropShadowComparison = require('../ask-drop-shadow-comparison');

const START = 1_800_000_000_000;

function fixture() {
  let now = START + 31_000;
  const market = {
    id: 'shadow-market',
    slug: 'btc-updown-5m-shadow',
    title: 'BTC up or down',
    start: START,
    end: START + 300_000,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    feeSchedule: null,
  };
  const shadow = new AskDropShadowComparison({
    now: () => now,
    startedAt: START,
    feeSchedule: ClobDipStrategyBot.feeSchedule,
    takerFee: ClobDipStrategyBot.takerFee,
  });
  shadow.observeWindow(market, now);

  function quoteFor(side, ask, bid = ask - 0.01, size = 1_000) {
    return {
      tokenId: market.tokens[side],
      updatedAt: now,
      exchangeAt: now,
      bestAsk: ask,
      bestBid: bid,
      asks: [{ price: ask, size }],
      bids: [{ price: bid, size }],
    };
  }

  function signal(side, ask, bid, second, tickDrop = 0.05) {
    now = START + second * 1_000;
    const q = quoteFor(side, ask, bid);
    shadow.manageQuote(market, side, q, now);
    shadow.onTrigger(market, side, q, {
      at: now,
      side,
      previousAsk: Number((ask + tickDrop).toFixed(3)),
      ask,
      bid,
      drop: tickDrop,
      exchangeAt: now,
      previousExchangeAt: now - 1_000,
    }, now);
    return q;
  }

  return {
    shadow,
    market,
    signal,
    quoteFor,
    now: () => now,
    setNow: (value) => { now = value; },
  };
}

test('entry-band shadow uses trigger ask, while stop-off uses the current floor', () => {
  const f = fixture();
  f.signal('UP', 0.70, 0.69, 32);

  const variants = f.shadow.state.variants;
  assert.equal(variants.baseline99.positions.length, 1);
  assert.equal(variants.stopDisabled.positions.length, 1);
  assert.equal(variants.entryBand8090.positions.length, 0);
  assert.equal(variants.entryBand8090.skipped.ASK_BELOW_ENTRY_FLOOR, 1);
  assert.equal(variants.baseline99.cash, 9_965);
  assert.equal(variants.stopDisabled.cash, 9_965);
});

test('the $0.80–$0.90 shadow band includes both endpoints and TP credits $0.99', () => {
  const f = fixture();
  f.signal('UP', 0.80, 0.79, 32);
  assert.equal(f.shadow.state.variants.entryBand8090.positions.length, 1);

  f.signal('UP', 0.90, 0.89, 33);
  assert.equal(f.shadow.state.variants.entryBand8090.positions.length, 2);
  assert.equal(f.shadow.state.variants.entryBand8090.positions[0].triggerAsk, 0.90);

  f.setNow(START + 34_000);
  f.shadow.manageQuote(f.market, 'UP', f.quoteFor('UP', 0.99, 0.99), f.now());
  const closed = f.shadow.state.variants.entryBand8090.history[0];
  assert.equal(closed.exitReason, 'TAKE_PROFIT');
  assert.equal(closed.triggerAsk, 0.90);
  assert.ok(closed.sales.every((sale) => sale.paperCreditPrice === 0.99));
  assert.ok(Math.abs(closed.pnl - 4.5) < 1e-9);
});

test('stop-on variants exit at $0.40 while stop-off holds to settlement', async () => {
  const f = fixture();
  f.signal('UP', 0.75, 0.74, 32);
  f.setNow(START + 33_000);
  f.shadow.manageQuote(f.market, 'UP', f.quoteFor('UP', 0.75, 0.40), f.now());

  const variants = f.shadow.state.variants;
  assert.equal(variants.baseline99.history[0].exitReason, 'STOP_LOSS');
  assert.equal(variants.baseline99.history[0].pnl, -17.5);
  assert.equal(variants.stopDisabled.history.length, 0);
  assert.equal(variants.stopDisabled.positions.length, 1);

  await f.shadow.settle(f.market.end, {
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => 'UP',
  });
  assert.equal(variants.stopDisabled.history[0].exitReason, 'MARKET_RESOLUTION');
  assert.equal(variants.stopDisabled.history[0].pnl, 12.5);
  assert.equal(f.shadow.state.status, 'COLLECTING');
});

test('the 100-window sample finishes after every observed window resolves', async () => {
  const f = fixture();
  f.shadow.state.startedAt = f.market.start;
  f.shadow.state.eligibleWindowStart = f.market.start;
  f.shadow.state.windows = [];
  for (let index = 0; index < AskDropShadowComparison.TARGET_WINDOWS; index += 1) {
    const market = {
      ...f.market,
      id: `market-${index}`,
      start: START + index * 300_000,
      end: START + (index + 1) * 300_000,
    };
    f.shadow.observeWindow(market, market.start + 31_000);
    await f.shadow.settle(market.end, {
      getMarket: async (id) => ({ id }),
      resolvedWinner: () => 'UP',
    });
  }
  assert.equal(f.shadow.state.windows.length, 100);
  assert.equal(f.shadow.summary().completedWindows, 100);
  assert.equal(f.shadow.state.status, 'COMPLETE');
  assert.equal(f.shadow.observeWindow({
    ...f.market, id: 'beyond-sample', start: START + 100 * 300_000, end: START + 101 * 300_000,
  }, START + 100 * 300_000), false);
});

test('shadow results persist independently and restore without market-book depth', () => {
  const f = fixture();
  f.signal('DOWN', 0.85, 0.84, 32);
  const saved = f.shadow.exportState();
  const restored = new AskDropShadowComparison({
    now: () => f.now() + 1_000,
    feeSchedule: ClobDipStrategyBot.feeSchedule,
    takerFee: ClobDipStrategyBot.takerFee,
  });
  restored.restore(saved);
  assert.equal(restored.summary().observedWindows, 1);
  assert.equal(restored.summary().variants.entryBand8090.openLots, 1);
  assert.deepEqual(restored.state.variants.entryBand8090.depth, {});
});
