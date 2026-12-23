'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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

test('dashboard shows the BTC indicator rules, paper mode, and mobile-first trading state', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /BTC direction paper bot/);
  assert.match(html, /Settled balance/);
  assert.match(html, /Paper equity/);
  assert.match(html, /Adaptive indicator weights/);
  assert.match(html, /Polymarket price to beat/);
  assert.match(html, /Chainlink price-to-beat reference/);
  assert.match(html, /Flat \$50 · both sides/);
  assert.match(html, /Every eligible UP or DOWN entry targets the full share quantity affordable under a \$50 all-in cap/i);
  assert.match(html, /Paper market · FOK all-or-none/);
  assert.match(html, /complete target share quantity or skip the entire entry/i);
  assert.match(html, /same flat \$50 total-cost cap/i);
  assert.doesNotMatch(html, /Coinbase .*sizing|previous closed Coinbase/i);
  assert.match(html, /UP \/ DOWN entry cap/);
  assert.match(html, /5 UP \+ 5 DOWN \/ window/);
  assert.match(html, /All 5 per side from window start/i);
  assert.match(html, /All five entry slots per side are available from the start/i);
  assert.doesNotMatch(html, /reserved until|slots unlocked/i);
  assert.match(html, /one entry per fresh directional signal/i);
  assert.match(html, /no separate \$0\.10 entry-price floor/i);
  assert.match(html, /modeled probability above 55%/i);
  assert.match(html, /Adaptive directional score/i);
  assert.match(html, /Adaptive weight regime/i);
  assert.match(html, /hold positions to official market resolution/i);
  assert.match(html, /Open positions/);
  assert.match(html, /PAPER ONLY/);
  assert.match(html, /api\/dashboard-state/);
  assert.match(html, /api\/live-quotes/);
  assert.match(html, /setInterval\(refreshLiveQuotes,250\)/);
  assert.match(html, /viewport-fit=cover/);
  assert.doesNotMatch(html, /Tail Sweeper|Resting \$0\.70 entry|anti-martingale|take-profit limit/i);
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
