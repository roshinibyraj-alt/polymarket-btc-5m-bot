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

test('dashboard explains the Binance mean strategy and excludes stale forecast rules', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  for (const text of [/BTC momentum paper bot/, /30-second warm-up/, /5-tick/,
    /latest five distinct Binance BTCUSDT spot updates/,
    /Rising mean selects UP; falling mean selects DOWN/,
    /best ask is below \$0\.50/, /\$100 all-in/, /Multiple \$100 all-in paper FOK entries/,
    /condition breaks and later qualifies again/,
    /No recovery ladder, take-profit, or stop-loss/, /Binance BTCUSDT/, /official market resolution/,
    /Binance tick timestamps, five-tick means/, /PAPER ONLY/, /api\/audit/,
    /api\/dashboard-state/, /api\/live-quotes/, /Ledger not loaded/,
    /prior ledger is preserved but not loaded/]) assert.match(html, text);
  for (const text of [/lagging side below \$0\.40/, /leader above \$0\.60/,
    /60-second half-life/, /forecast to overtake/, /projected crossover/,
    /Forward shadow comparison/, /api\/shadow-audit/, /hard stop/,
    /No trade before 2:00/, /first-2m samples/]) assert.doesNotMatch(html, text);
  assert.match(html, /No trade before 0:30/);
  assert.match(html, /UP · LIVE BID \/ ASK/);
  assert.match(html, /DOWN · LIVE BID \/ ASK/);
  assert.match(html, /Entries this window · UP \/ DOWN/);
  assert.match(html, /quotePair\(quotes\.UP,sameWindow\)/);
  assert.match(html, /quotePair\(quotes\.DOWN,sameWindow\)/);
  assert.match(html, /OPEN · SCANNING/);
  assert.match(html, /scanning; this side must leave its qualifying state/);
  assert.doesNotMatch(html, /\$\('upMid'\)\.textContent=price\(m\.upMid\)/);
  assert.doesNotMatch(html, /\$\('downMid'\)\.textContent=price\(m\.downMid\)/);
  const main = html.slice(html.indexOf('<main>'), html.indexOf('</main>'));
  assert.ok(main.trimEnd().endsWith('</section>'), 'a card is the last dashboard content');
  assert.match(main.slice(main.lastIndexOf('<section')), /Current window audit[\s\S]*id="audit"/);
  assert.doesNotMatch(html, /Coinbase|same-color candle trigger|recovery tier|resting buy limit|LIMIT_PLACED/i);
  assert.doesNotThrow(() => new (require('node:vm').Script)(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
