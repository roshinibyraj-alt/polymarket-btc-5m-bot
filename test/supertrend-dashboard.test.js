'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(
  path.join(__dirname, '../public/autonomous-model-dashboard.html'),
  'utf8',
);
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] || '';

test('mobile dashboard clearly identifies the single active 10-second account', () => {
  assert.match(html, /BTC paper bot/);
  assert.match(html, /ACTIVE PAPER ACCOUNT · 10s/);
  assert.match(html, /Active 10-second Supertrend chart/);
  assert.match(html, /complete UTC-aligned 10-second Binance BTCUSDT candles aggregated from 10 closed 1-second bars/);
  assert.doesNotMatch(html, /SHADOW|3-minute|threeMinuteShadow|shadowChart/);
  assert.match(html, /id="summaryEquity"/);
  assert.match(html, /id="summaryPositions"/);
  assert.match(html, /id="quickUpQuote"/);
  assert.match(html, /id="quickDownQuote"/);
  assert.doesNotMatch(html, /accountTabActive|accountTabShadow/);
});

test('detailed charts and history stay collapsed until requested', () => {
  assert.match(html, /<details class="advanced">\s*<summary>Charts, history &amp; detailed diagnostics<\/summary>/);
  assert.doesNotMatch(html, /<details class="advanced" open>/);
  assert.match(html, /@media\(min-width:650px\)/);
});

test('dashboard explains the signal trigger, $0.70 opposite cap, stop, and no flip trades', () => {
  assert.match(html, /Wait 5 seconds after the 5-minute window opens/);
  assert.match(html, /\$150 all-in including fees/);
  assert.match(html, /If the balance is \$400 or more below that peak, use \$300 all-in per entry until the realized balance returns to the peak/);
  assert.match(html, /id="summaryStake"/);
  assert.match(html, /id="summaryDrawdown"/);
  assert.match(html, /id="summaryRecoveryTarget"/);
  assert.match(html, /id="entryBudget"/);
  assert.match(html, /id="entryExecution"/);
  assert.match(html, /When the active signal side’s ask is at or below \$0\.35, arm the opposite side and wait for its ask to reach \$0\.70 or below/);
  assert.match(html, /BUY signal means DOWN entry; SELL signal means UP entry/);
  assert.match(html, /signal side’s ask is at or below \$0\.35/);
  assert.match(html, /opposite ask ≤\$0\.70/);
  assert.match(html, /Use only asks at or below \$0\.70/);
  assert.match(html, /pending side and require the new signal side to qualify again/);
  assert.match(html, /best bid reaches or falls below \$0\.30/);
  assert.match(html, /Do not add entries or sell solely/);
  assert.match(html, /No recovery entries/);
  assert.match(html, /UP average entry/);
  assert.match(html, /DOWN average entry/);
  assert.match(html, /shares\+=amount;cost\+=amount\*entry/);
  assert.doesNotMatch(html, /at or below \$0\.50/);
  assert.match(html, /legacy recovery bet/);
  assert.doesNotMatch(html, /sell only when full exit is net profitable|flip closes only at positive net P&amp;L/);
});

test('dashboard script parses and every direct DOM reference exists', () => {
  assert.doesNotThrow(() => new vm.Script(script));
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const references = [...script.matchAll(/\$\('([^']+)'\)/g)].map((match) => match[1]);
  const missing = [...new Set(references)].filter((id) => !ids.has(id));
  assert.deepEqual(missing, []);
});
