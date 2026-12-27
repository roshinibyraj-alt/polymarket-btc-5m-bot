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

test('mobile dashboard clearly identifies the single active 30-second account', () => {
  assert.match(html, /BTC paper bot/);
  assert.match(html, /ACTIVE PAPER ACCOUNT · 30s/);
  assert.match(html, /Active 30-second Supertrend chart/);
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

test('dashboard explains the initial cap and fixed-size signal flips without recovery sizing', () => {
  assert.match(html, /entire visible ask-depth fill is at or below \$0\.40/);
  assert.match(html, /add exactly 300 shares on that side without the initial \$0\.40 price cap/);
  assert.match(html, /Never sell positions intra-window/);
  assert.match(html, /size never changes to offset earlier losses/);
  assert.match(html, /No recovery target/);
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
