'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const dashboard = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'btc-hedge-dashboard.html'),
  'utf8',
);

test('BTC dashboard distinguishes the latest candidate from the active gap', () => {
  assert.match(dashboard, /Latest 15-minute gap candidate/);
  assert.match(dashboard, /Active gap in use/);
  assert.match(dashboard, /id="candidateGap"/);
  assert.match(dashboard, /id="activeGap"/);
  assert.match(dashboard, /m\.latestRange/);
  assert.match(dashboard, /num\(latestRange\.gapUsd\)\?latestRange\.gapUsd:r\.candidateGapUsd/);
  assert.match(dashboard, /r\.candidateGapUsd/);
  assert.match(dashboard, /time\(r\.gapAsOf\)/);
  assert.match(dashboard, /below 2× cost benchmark · advisory only/);
  assert.match(dashboard, /Cost estimates are advisory only/);
  assert.doesNotMatch(dashboard, /blocked by cost gate|frozen target|Pause when costs dominate/);
  assert.doesNotMatch(dashboard, /referenceRange/);
});

test('BTC dashboard shows the active gap and advisory cost warning without blocking it', async () => {
  const elements = new Map(
    [...dashboard.matchAll(/\bid="([^"]+)"/g)]
      .map((match) => [match[1], { textContent: '', innerHTML: '', className: '' }]),
  );
  const state = {
    mode: 'PAPER ONLY',
    status: 'running',
    statusMessage: 'btc-round-test · DIRECTIONAL',
    now: 2000,
    updatedAt: 2000,
    account: { startingCapital: 5000, equity: 5000, closedNetEquity: 5000 },
    strategy: { executionSource: 'test' },
    market: {
      mark: 48000,
      markAt: 2000,
      latestRange: { gapUsd: 200, high: 47900, low: 47500, rawRangeUsd: 400, asOf: 2000 },
    },
    round: {
      id: 'btc-round-test',
      status: 'ACTIVE',
      phase: 'DIRECTIONAL',
      anchorPrice: 48000,
      gapUsd: 200,
      gapAsOf: 1000,
      gapUpdatedAt: 2000,
      upperTrigger: 48200,
      lowerTrigger: 47800,
      activeDirection: 'LONG',
      activeUnits: 2,
      targetPrice: 48200,
      reversalPrice: 47800,
      tradingPaused: false,
      candidateGapUsd: null,
      costCheck: { viable: false, grossTargetPnl: 1.32, estimatedCosts: 9.73 },
      liveNetPnl: -5,
      requiredNetProfit: 100,
      fees: 1,
      fundingPnl: 0,
      lastDecision: 'Gap refreshed to $200; cost estimate is advisory only.',
    },
    positions: [],
    trades: [],
    events: [],
  };
  const script = dashboard.match(/<script>([\s\S]*?)<\/script>/)[1];

  runInNewContext(script, {
    document: { getElementById: (id) => elements.get(id) || null },
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval: () => 0,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(elements.get('candidateGap').textContent, '$200.00');
  assert.equal(elements.get('activeGap').textContent, '$200.00 · IN USE');
  assert.match(elements.get('candidateGapMeta').textContent, /below 2× cost benchmark · advisory only/);
  assert.match(elements.get('roundReason').textContent, /Cost estimates are advisory only/);
});
