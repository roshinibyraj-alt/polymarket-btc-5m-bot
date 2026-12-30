'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../public/autonomous-model-dashboard.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] || '';

test('mobile dashboard identifies the independent-side CLOB paper strategy', () => {
  assert.match(html, /BTC paper bot/);
  assert.match(html, /independent UP\/DOWN CLOB entries/);
  assert.match(html, /id="summaryEquity"/);
  assert.match(html, /id="summaryPositions"/);
  assert.match(html, /id="quickUpQuote"/);
  assert.match(html, /id="quickDownQuote"/);
  assert.match(html, /id="upSideStatus"/);
  assert.match(html, /id="downSideStatus"/);
  assert.match(html, /@media\(min-width:650px\)/);
  assert.doesNotMatch(html, /Supertrend|Binance|threeMinuteShadow|shadowChart/);
});

test('dashboard explains base entries, recovery shares, and the 4:30 cutoff', () => {
  assert.match(html, /best ask is within \$0\.70–\$0\.72/);
  assert.match(html, /at most one filled entry per side per five-minute window/i);
  assert.match(html, /A side without an active recovery cycle buys 50 shares/);
  assert.match(html, /size its next-window order to target the remaining stopped losses plus \$10 net/i);
  assert.match(html, /best bid reaches \$0\.50 or lower/);
  assert.match(html, /remaining stopped losses plus \$10 net/);
  assert.match(html, /best bid at \$0\.99 or higher records an immediate paper win credited at \$1\.00 per remaining share/i);
  assert.match(html, /when the next window opens/i);
  assert.match(html, /windowSharePeak/);
  assert.match(html, /peak since reset/i);
  assert.match(html, /deferred to the next window/i);
  assert.match(html, /existing trades and balances remain unchanged/i);
  assert.match(html, /At 4 minutes 30 seconds after window open/);
  assert.match(html, /regardless of profit or loss/);
  assert.match(html, /fall below \$0\.90/);
  assert.match(html, /live orders disabled/);
});

test('dashboard script parses and all direct DOM references exist', () => {
  assert.doesNotThrow(() => new vm.Script(script));
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const references = [...script.matchAll(/\$\('([^']+)'\)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(references)].filter((id) => !ids.has(id)), []);
});
