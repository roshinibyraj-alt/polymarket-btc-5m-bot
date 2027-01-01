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

test('dashboard states the five-minute scheduled cheap-side rules', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const html = await (await fetch(`http://127.0.0.1:${server.address().port}/`)).text();
  for (const text of [/BTC 5-minute opposite-side bot/, /PAPER ONLY/, /3:00/, /15s blocks through 4:45/,
    /each 15-second signal block stays active until the next block begins/,
    /strictly above \$0\.20 and below \$0\.40/, /maximum 3 filled entries per window/,
    /A window allows at most 3 filled entries/, /missed signals do not count/, /opposite side/,
    /partial fill/, /no take-profit or stop-loss/,
    /Open position/, /Recent trades/, /viewport/, /api\/state/]) assert.match(html, text);
  assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
