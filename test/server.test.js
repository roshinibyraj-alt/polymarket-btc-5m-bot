'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const startServer = require('../server');

test('state endpoint returns the current paper strategy without caching', async (t) => {
  const expected = {
    mode: 'PAPER ONLY',
    strategy: { id: 'polymarket-btc-rolling-range-double-reversal-v1' },
    status: 'running',
  };
  const server = startServer({ snapshot: () => expected }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/state`);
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

test('dashboard explains the rolling-gap single-side strategy and displays the equity curve', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /BTC Rolling-Gap Desk/);
  assert.match(html, /Equity curve/);
  assert.match(html, /renderCurve/);
  assert.match(html, /chart-start/);
  assert.match(html, /refreshed every 5 minutes/);
  assert.match(html, /Adverse reversal/);
  assert.match(html, /2× cost estimate/);
  assert.match(html, /Cost estimates are advisory only/);
  assert.doesNotMatch(html, /new adds\/reversals are held|frozen target|Pause when costs dominate/);
  assert.match(html, /0\.25% of current gross BTC notional/);
  assert.match(html, /projected whole-round net/);
  assert.match(html, /Keep every earlier leg open/);
  assert.match(html, /Two-hour stuck-round exit/);
  assert.match(html, /whole-round net reaches \+\$200/);
  assert.match(html, /Green-leg net closed · all fees and funding/);
  assert.match(html, /stuckExit/);
  assert.match(html, /Combined round net \/ target/);
  assert.match(html, /closed net equity only/i);
  assert.match(html, /shared 50× cross margin/i);
  assert.match(html, /PAPER ONLY/);
  assert.match(html, /api\/state/);
  assert.doesNotMatch(html, /15m trend structure|swing rejection|Top gainers|BTC Edge Lab/);
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
