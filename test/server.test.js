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

test('shadow audit endpoint exposes the isolated paper comparison without caching', async (t) => {
  const expected = { testId: 'btc-ask-drop-shadow-100w-v1', status: 'COLLECTING', windows: [] };
  const server = startServer({
    snapshot: () => ({}),
    shadowAuditSnapshot: () => expected,
  }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/shadow-audit`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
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

test('dashboard explains the ask-drop rules without old indicator labels', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  for (const text of [/BTC ask-drop paper bot/, /Best ask ≥ \$0\.05 below 1–3 seconds earlier/, /Best ask ≥ \$0\.60/, /50 shares/,
    /First 30 seconds blocked/, /Bid ≥ \$0\.99 · paper credit \$1\/share/, /Bid ≤ \$0\.40 · then 10s global entry cooldown/,
    /4:00 after open/, /PAPER ONLY/, /api\/audit/,
    /api\/dashboard-state/, /api\/live-quotes/]) assert.match(html, text);
  for (const text of [/Forward shadow comparison/, /100 full windows/, /TP credited at \$0\.99\/share/,
    /api\/shadow-audit/, /no live orders or impact on the active ledger/]) assert.match(html, text);
  const main = html.slice(html.indexOf('<main>'), html.indexOf('</main>'));
  assert.ok(main.trimEnd().endsWith('</section>'), 'a card is the last dashboard content');
  assert.match(main.slice(main.lastIndexOf('<section')), /This window audit[\s\S]*id="audit"/);
  assert.doesNotMatch(html, /indicator|probability|Chainlink|Binance|Flat \$50|FOK all-or-none|5 UP/i);
  assert.doesNotThrow(() => new (require('node:vm').Script)(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
