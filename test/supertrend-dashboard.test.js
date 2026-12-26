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

test('mobile dashboard clearly separates active and shadow account views', () => {
  assert.match(html, /BTC paper bot/);
  assert.match(html, /ACTIVE ACCOUNT · 30s/);
  assert.match(html, /SHADOW ACCOUNT · 3m/);
  assert.match(html, /aria-label="Account view"/);
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /30-second strategy/);
  assert.match(html, /3-minute simulation only/);
  assert.match(html, /id="summaryEquity"/);
  assert.match(html, /id="summaryPositions"/);
  assert.match(html, /id="quickUpQuote"/);
  assert.match(html, /id="quickDownQuote"/);
  assert.match(html, /\.accountTab\[aria-pressed="true"\]\[data-view="active"\]/);
  assert.match(html, /\.accountTab\[aria-pressed="true"\]\[data-view="shadow"\]/);
});

test('detailed charts and history stay collapsed until requested', () => {
  assert.match(html, /<details class="advanced">\s*<summary>Charts, history &amp; detailed diagnostics<\/summary>/);
  assert.doesNotMatch(html, /<details class="advanced" open>/);
  assert.match(html, /min-height:48px/);
  assert.match(html, /@media\(min-width:650px\)/);
});

test('dashboard script parses and every direct DOM reference exists', () => {
  assert.doesNotThrow(() => new vm.Script(script));
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const references = [...script.matchAll(/\$\('([^']+)'\)/g)].map((match) => match[1]);
  const missing = [...new Set(references)].filter((id) => !ids.has(id));
  assert.deepEqual(missing, []);
});
