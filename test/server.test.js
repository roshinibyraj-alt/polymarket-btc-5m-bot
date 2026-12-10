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

test('dashboard explains the fixed-gap single-side strategy and displays the equity curve', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /BTC \$250 Strategy/);
  assert.match(html, /Equity curve/);
  assert.match(html, /renderCurve/);
  assert.match(html, /chart-start/);
  assert.match(html, /Maximum drawdown/);
  assert.match(html, /Current drawdown/);
  assert.match(html, /Largest reversal leg/);
  assert.match(html, /Deepest reversal chain/);
  assert.match(html, /id="riskPeriod"/);
  assert.match(html, /id="maxDrawdownTiming"/);
  assert.match(html, /strategyPeriodStart/);
  assert.match(html, /equityPointsForPeriod/);
  assert.match(html, /Fixed $250 strategy period/);
  assert.match(html, /chart-dd-line/);
  assert.match(html, /REVERSE_OPEN/);
  assert.match(html, /fixed \$250/i);
  assert.match(html, /Double and switch/);
  assert.match(html, /2× cost estimate/);
  assert.match(html, /2× cost estimate is advisory/i);
  assert.doesNotMatch(html, /new adds\/reversals are held|frozen target|Pause when costs dominate/);
  assert.match(html, /0\.25% of current gross BTC notional/);
  assert.match(html, /projected whole-round net/);
  assert.match(html, /close the old side, then open/i);
  assert.match(html, /Profit and recovery/);
  assert.match(html, /whole-round net reaches \+\$200/);
  assert.match(html, /Profit already harvested/);
  assert.match(html, /stuckExit/);
  assert.match(html, /Round net \/ required target/);
  assert.match(html, /New round sizing uses closed equity/i);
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
