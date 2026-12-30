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

test('dashboard explains independent CLOB entry, stop, recovery, and 4:30 cutoff', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  for (const text of [
    /independent UP\/DOWN CLOB entries/,
    /one filled entry per side per five-minute window/i,
    /\$0\.70–\$0\.72 ask · 50 shares · loss \+ \$10/,
    /best bid reaches \$0\.50 or lower/,
    /deferred to the next window/i,
    /remaining stopped losses plus \$10 net/i,
    /within \$0\.70–\$0\.72/i,
    /take-profit and recovery reset/i,
    /reconciliation does not delay the next-window reset/i,
    /peak-share card was reset without clearing the ledger/i,
    /largest combined UP and DOWN filled-share total/i,
    /At 4 minutes 30 seconds after window open, block new entries/,
    /below \$0\.90, regardless of profit or loss/,
    /\/api\/audit/,
    /\/api\/dashboard-state/,
    /\/api\/live-quotes/,
  ]) assert.match(html, text);
  assert.doesNotMatch(html, /Supertrend|Binance|signal-side ask|opposite side|300 shares/);
  assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('dashboard renderer shows per-side quotes, recovery, cutoff, and paper positions', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/autonomous-model-dashboard.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'dashboard IDs are unique');
  const elements = new Map(ids.map((id) => [id, {
    id, textContent: '', innerHTML: '', className: '', hidden: false, style: {}, attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
  }]));
  const missingIds = [];
  const document = { getElementById(id) { const item = elements.get(id); if (!item) missingIds.push(id); return item; } };
  const now = Date.now(), windowStart = now - 30_000;
  const state = {
    status: 'RUNNING',
    mode: 'PAPER',
    now,
    strategy: { liveTradingEnabled: false, sharesPerEntry: 50 },
    accounts: { '5m': {
      cash: 9_960, settledBalance: 10_000, realizedPnl: 0, unrealizedPnl: -1,
      wins: 1, losses: 0, totalClosed: 1, equity: 9_999, valuationComplete: true,
      positions: [{ id: 'open-down', side: 'DOWN', status: 'OPEN', shares: 50, initialShares: 50, entryPrice: 0.71, openedAt: now, windowStart, unrealizedPnl: -1, mark: { bid: 0.69 } }],
      history: [{
        id: 'tp-up', side: 'UP', status: 'TAKE_PROFIT', exitReason: 'TAKE_PROFIT_099',
        initialShares: 50, shares: 50, entryPrice: 0.71, exitPrice: 1, pnl: 14.5, closedAt: now,
        resolutionReconciliationStatus: 'PENDING',
      }],
      entryPriceStats: { UP: { shares: 0, cost: 0, entries: 0 }, DOWN: { shares: 50, cost: 35.5, entries: 1 } },
      recoveryBySide: {
        UP: { active: false, netPnl: 0, targetNetPnl: 10, stopCount: 0 },
        DOWN: { active: true, netPnl: -10, targetNetPnl: 10, remainingToTarget: 20, stopCount: 1 },
      },
      equityCurve: [],
    } },
    currentWindow: {
      title: 'BTC Up or Down', start: windowStart, end: windowStart + 300_000,
      secondsElapsed: 30, secondsRemaining: 270, entriesOpen: true, cutoffReached: false,
      secondsUntilCutoff: 240, entriesBySide: { UP: 0, DOWN: 1 },
      totalEntryShares: 80, highestSharesInWindow: { shares: 125, entries: 2, windowStart },
      sideStates: {
        UP: { status: 'ENTRY BAND QUALIFIED', bestBid: 0.69, bestAsk: 0.71, quoteFresh: true, entriesThisWindow: 0, recovery: { active: false } },
        DOWN: { status: 'POSITION OPEN · STOP $0.50', bestBid: 0.69, bestAsk: 0.71, quoteFresh: true, entriesThisWindow: 1, recovery: { active: true, remainingToTarget: 20 }, nextEntryShares: 68, nextEntrySizingStatus: 'Recovery size ready' },
      },
      recoveryBySide: {
        UP: { active: false }, DOWN: { active: true, netPnl: -10, remainingToTarget: 20 },
      },
      audit: [{ at: now, side: 'DOWN', type: 'BAND_ENTRY', message: 'Bought 50 DOWN shares.' }],
    },
    ledgerReset: { mode: 'archive_reset', archivedClosed: 2, archivedOpen: 1, initialCapital: 10_000, archiveName: 'paper-history-archive.json' },
  };
  const quoteState = {
    now, windowStart, quotes: {
      UP: { bestBid: 0.69, bestAsk: 0.71, updatedAt: now },
      DOWN: { bestBid: 0.69, bestAsk: 0.71, updatedAt: now },
    },
  };
  const fetch = async (url) => url.includes('dashboard-state')
    ? { ok: true, json: async () => state }
    : { ok: true, json: async () => quoteState };
  vm.runInNewContext(script, { document, fetch, setInterval() {}, Date, Math, Number, String, Array, Promise });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(missingIds, []);
  assert.equal(elements.get('quickUpQuote').textContent, '$0.690 / $0.710');
  assert.equal(elements.get('upSideStatus').textContent.includes('ENTRY BAND QUALIFIED'), true);
  assert.equal(elements.get('downSideEntries').textContent, '1');
  assert.equal(elements.get('downRecovery').textContent, '$-10.00 net · $20.00 to target');
  assert.equal(elements.get('downNextEntrySize').textContent, 'Recovery deferred to next window');
  assert.equal(elements.get('windowSharePeak').textContent, '80 · 125');
  assert.match(elements.get('positions').innerHTML, /50 shares · entry \$0\.710/);
  assert.match(elements.get('history').innerHTML, /recovery reset next window · official result pending/);
  assert.match(elements.get('audit').innerHTML, /Bought 50 DOWN shares/);
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
