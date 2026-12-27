'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const startServer = require('../server');

test('state endpoint returns the current paper strategy without caching', async (t) => {
  const expected = {
    mode: 'PAPER ONLY',
    strategy: { id: 'polymarket-btc-5m-tail-sweeper-v1' },
    status: 'running',
  };
  const server = startServer({ snapshot: () => expected }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/state`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const dashboardResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard-state`);
  assert.equal(dashboardResponse.status, 200);
  assert.deepEqual(await dashboardResponse.json(), expected);
});

test('live quote endpoint returns the compact websocket-backed state without caching', async (t) => {
  const expected = {
    now: 123,
    windowStart: 0,
    websocket: { status: 'CONNECTED' },
    quotes: { UP: { bestAsk: 0.42 }, DOWN: { bestAsk: 0.58 } },
  };
  const server = startServer({
    snapshot: () => ({}),
    liveQuotesSnapshot: () => expected,
  }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/live-quotes`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('health endpoint reports a running paper service without secrets', async (t) => {
  const server = startServer({
    snapshot: () => ({ mode: 'PAPER ONLY', status: 'running', now: 123 }),
  }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, mode: 'PAPER ONLY', status: 'running', now: 123,
  });
});

test('health endpoint reports a waiting strategy as unhealthy', async (t) => {
  const server = startServer({
    snapshot: () => ({ mode: 'PAPER ONLY', status: 'waiting', now: 123 }),
  }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false, mode: 'PAPER ONLY', status: 'waiting', now: 123,
  });
});

test('dashboard exposes only the active Supertrend paper account', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  for (const text of [/BTC paper bot/, /ACTIVE PAPER ACCOUNT · 30s/,
    /Active 30-second Supertrend chart/, /Printed BUY \/ SELL markers/,
    /complete UTC-aligned 30-second Binance BTCUSDT candles/, /BUY means UP; SELL means DOWN/,
    /Wait 5 seconds after the 5-minute window opens/, /\$150 total budget including fees/,
    /at or below \$0\.50/, /Do not sell or add positions/, /no recovery entries/i,
    /OHLC/, /ATR/, /PAPER ONLY/, /api\/audit/, /api\/dashboard-state/,
    /api\/live-quotes/, /Ledger not loaded/, /saved ledger is preserved but not loaded/]) {
    assert.match(html, text);
  }
  for (const text of [/30-second warm-up/, /five-tick mean/, /at or below \$0\.40/,
    /Multiple \$100 all-in/, /recovery ladder/, /momentum state/]) assert.doesNotMatch(html, text);
  assert.match(html, /UP · LIVE BID \/ ASK/);
  assert.match(html, /DOWN · LIVE BID \/ ASK/);
  assert.match(html, /Shares filled this window/);
  assert.doesNotMatch(html, /SHADOW|3-minute|threeMinuteShadow|shadowChart|shadowCapital/);
  assert.match(html, /quotePair\(quotes\.UP,sameWindow\)/);
  assert.match(html, /quotePair\(quotes\.DOWN,sameWindow\)/);
  assert.match(html, /No intra-window selling/);
  const main = html.slice(html.indexOf('<main>'), html.indexOf('</main>'));
  assert.ok(main.trimEnd().endsWith('</details>'), 'the detailed dashboard is a collapsible last section');
  assert.match(main.slice(main.lastIndexOf('<section')), /Current window audit[\s\S]*id="audit"/);
  assert.doesNotMatch(html, /Coinbase|five-tick|same-color candle trigger|recovery tier|resting buy limit|LIMIT_PLACED/i);
  assert.doesNotThrow(() => new (require('node:vm').Script)(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('dashboard renderer displays a real signal, marker chart, and flip status', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/autonomous-model-dashboard.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const elements = new Map(ids.map((id) => [id, {
    id,
    textContent: '',
    innerHTML: '',
    className: '',
    hidden: false,
    style: {},
    attributes: {},
    dataset: {},
    listeners: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, handler) { this.listeners[name] = handler; },
  }]));
  const missingIds = [];
  const document = {
    getElementById(id) {
      const element = elements.get(id);
      if (!element) missingIds.push(id);
      return element;
    },
  };
  const now = Date.now();
  const candles = [
    { startAt: now - 30_000, endAt: now, open: 100, high: 101, low: 99, close: 100.5, atr: 1, supertrend: 98, trend: 'UP', marker: 'BUY', source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_30S' },
    { startAt: now, endAt: now + 30_000, open: 100.5, high: 102, low: 100, close: 101.5, atr: 1.1, supertrend: 98.2, trend: 'UP', marker: null, source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_30S' },
  ];
  const state = {
    status: 'RUNNING',
    mode: 'PAPER',
    now,
    accounts: {
      '5m': {
        settledBalance: 10_000, realizedPnl: 0, wins: 0, losses: 0,
        positions: [], history: [], totalClosed: 0, equity: 10_000, equityCurve: [],
      },
    },
    currentWindow: {
      title: 'BTC Up or Down',
      start: now - 30_000,
      end: now + 270_000,
      secondsElapsed: 30,
      secondsRemaining: 270,
      entriesOpen: true,
      status: 'Bought 333.33 UP shares for $150.00 all-in at or below $0.50 · holding to resolution.',
      signalAtOpen: 'UP',
      activeSignal: 'UP',
      entryCount: 1,
      audit: [{ type: 'SUPERTREND_ENTRY', at: now, side: 'UP', shares: 333.33, entryPrice: 0.45, fees: 0, totalSpend: 150 }],
      intraWindowFlip: false,
    },
    supertrend: {
      direction: 'UP', signal: 'BUY', line: 98.2, atr: 1.1, timeframe: '30s',
      atrLength: 10, factor: 3, feedFresh: true,
      latestClosedCandle: candles[1], candles,
      signals: [{
        signal: 'BUY', direction: 'UP', at: now, open: 100, high: 101, low: 99,
        close: 100.5, atr: 1, supertrend: 98, lowerBand: 98, upperBand: 102,
        timeframe: '30s', closed: true, decisionAt: now, feedUpdatedAt: now, source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_30S',
      }],
    },
    btcCandleFeed: { status: 'READY', currentPrice: 100_000, lastSuccessAt: now, latestClosedCandleAgeMs: 0 },
    ledgerReset: {
      mode: 'permanent_clear', clearedClosed: 202, clearedOpen: 0, initialCapital: 10_000,
    },
  };
  let quoteState = {
    now,
    windowStart: state.currentWindow.start,
    websocket: { status: 'CONNECTED', lastMessageAt: now, lastBookAt: now },
    quotes: {
      UP: { bestBid: 0.95, bestAsk: 0.96, updatedAt: now, exchangeAt: now },
      DOWN: { bestBid: 0.04, bestAsk: 0.05, updatedAt: now, exchangeAt: now },
    },
  };
  const fetch = async (url) => url.includes('dashboard-state')
    ? { ok: true, json: async () => state }
    : { ok: true, json: async () => quoteState };
  let refreshInterval;
  vm.runInNewContext(script, {
    document,
    fetch,
    setInterval(callback) { refreshInterval = callback; },
    Date, Math, Number, String, Array, Promise,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(missingIds, []);
  assert.equal(elements.get('signalMode').textContent, 'BUY · UP');
  assert.equal(elements.get('summaryTitle').textContent, 'ACTIVE PAPER ACCOUNT · 30s');
  assert.equal(elements.get('summarySignal').textContent, 'BUY · UP');
  assert.equal(elements.has('accountTabShadow'), false);
  assert.equal(elements.get('activeSignal').textContent, 'BUY → UP');
  assert.equal(elements.get('upMid').textContent, '$0.950 / $0.960');
  assert.equal(elements.get('downMid').textContent, '$0.040 / $0.050');
  assert.match(elements.get('upQuoteMeta').textContent, /Live/);
  assert.match(elements.get('supertrendChart').innerHTML, /BUY/);
  assert.match(elements.get('evaluations').innerHTML, /30s OHLC/);
  assert.match(elements.get('evaluations').innerHTML, /Decision/);
  assert.match(elements.get('audit').innerHTML, /SUPERTREND_ENTRY/);
  assert.match(elements.get('observationNote').textContent, /No additional buys or sells after a signal flip/);
  assert.match(elements.get('reset').textContent, /Permanently cleared 202 closed \/ 0 open active trades/);
  quoteState = {
    ...quoteState,
    now: now + 1_000,
    quotes: {
      UP: { bestBid: 0.93, bestAsk: 0.94, updatedAt: now + 1_000, exchangeAt: now + 1_000 },
      DOWN: { bestBid: 0.06, bestAsk: 0.07, updatedAt: now + 1_000, exchangeAt: now + 1_000 },
    },
  };
  await refreshInterval();
  assert.equal(elements.get('upMid').textContent, '$0.930 / $0.940');
  assert.equal(elements.get('downMid').textContent, '$0.060 / $0.070');
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
