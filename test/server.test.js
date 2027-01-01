'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const startServer = require('../server');

test('state endpoint returns the current paper strategy without caching', async (t) => {
  const expected = { mode: 'PAPER ONLY', strategy: { id: 'btc5m-clob-independent-070-recovery-cutoff-v1' }, status: 'running' };
  const server = startServer({ snapshot: () => expected }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/state`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const dashboardResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard-state`);
  assert.deepEqual(await dashboardResponse.json(), expected);
});

test('live quote endpoint returns compact WebSocket-backed state without caching', async (t) => {
  const expected = { now: 123, windowStart: 0, websocket: { status: 'CONNECTED' }, quotes: { UP: { bestAsk: 0.71 }, DOWN: { bestAsk: 0.72 } } };
  const server = startServer({ snapshot: () => ({}), liveQuotesSnapshot: () => expected }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/live-quotes`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('health endpoint reports a running paper service without secrets', async (t) => {
  const server = startServer({ snapshot: () => ({ mode: 'PAPER ONLY', status: 'running', now: 123 }) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, mode: 'PAPER ONLY', status: 'running', now: 123 });
});

test('health endpoint reports a waiting strategy as unhealthy', async (t) => {
  const server = startServer({ snapshot: () => ({ mode: 'PAPER ONLY', status: 'waiting', now: 123 }) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, mode: 'PAPER ONLY', status: 'waiting', now: 123 });
});

test('dashboard states the five-minute BTC-confirmed side rules', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const html = await (await fetch(`http://127.0.0.1:${server.address().port}/`)).text();
  for (const text of [/BTC 5-minute BTC-confirmed bot/, /PAPER ONLY/, /3:00–4:45 in 15s blocks/,
    /Coinbase BTC-USD spot/, /official Chainlink opening reference/, /rolling 120-second move/,
    /at least 5 bps/, /two consecutive blocks/, /signalled side when they match/,
    /maximum 3 filled entries per window/, /partial fill/, /no take-profit or stop-loss/,
    /id="btcCheck"/,
    /Equity curve/, /Drawdown from peak/, /Settled balance/,
    /Open position/, /Recent trades/, /viewport/, /api\/state/]) assert.match(html, text);
  assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('dashboard renders settled equity history and drawdown from its peak', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'entry-zone-dashboard.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', className: '' });
      return elements.get(id);
    },
  };
  const state = {
    status: 'running',
    statusMessage: 'Waiting for next signal',
    currentWindow: {
      marketTitle: 'BTC 5m',
      secondsRemaining: 120,
      quotes: { UP: { bestBid: 0.4, bestAsk: 0.41 }, DOWN: { bestBid: 0.58, bestAsk: 0.59 } },
      openingReference: { price: 12_000 },
      btcCheck: {
        message: 'BTC UP confirmed; buying UP (signal side).',
        status: 'CONFIRMED',
        currentBtcPrice: 12_012,
        distanceFromReferenceBps: 10,
        momentum120sBps: 8,
        confirmationCount: 2,
        requiredConfirmations: 2,
      },
    },
    btcFeed: { status: 'CONNECTED', lastTradeAgeMs: 1200 },
    strategy: { maxFilledEntriesPerWindow: 3 },
    positions: [],
    trades: [],
    account: {
      equity: 12_228.61,
      settledBalance: 12_228.61,
      drawdownFromPeak: 75,
      drawdownPercent: 0.61,
      peakEquity: 12_303.61,
      maxDrawdown: 150,
      maxDrawdownPercent: 1.2,
      equityHistoryComplete: true,
      equityCurve: [
        { at: 1_800_000_000_000, equity: 10_000 },
        { at: 1_800_000_005_000, equity: 10_100 },
        { at: 1_800_000_010_000, equity: 10_050 },
      ],
      realizedPnl: 2228.61,
      floatingPnl: 0,
      wins: 2,
      losses: 1,
      winRate: 66.7,
      entries: 3,
      stops: 0,
      settlements: 3,
      fees: 5,
    },
  };
  vm.runInNewContext(script, {
    document,
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval: () => 0,
    Date, Intl, Number, Math, String, console,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const dashboard = elements.get('strategy').innerHTML;
  assert.match(elements.get('btcCheck').textContent, /BTC UP confirmed/);
  assert.match(elements.get('btcCheck').textContent, /120s \+8\.0 bps/);
  assert.match(elements.get('btcCheck').textContent, /Coinbase CONNECTED · last trade 2s ago/);
  assert.match(dashboard, /Drawdown from peak/);
  assert.match(dashboard, /\$75\.00/);
  assert.match(dashboard, /peak \$12,303\.61/);
  assert.match(dashboard, /class="curve-line"/);
  assert.match(dashboard, /Settled balance after each resolved trade/);
  assert.doesNotMatch(dashboard, /NaN|Infinity|undefined/);
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
