'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { archivePreviousLedger, startApplication } = require('../index');

test('first movers startup archives prior paper history without changing its source file', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'movers-index-'));
  try {
    const legacyPath = path.join(directory, 'top-movers-paper-v1.json');
    const previous = JSON.stringify({
      state: {
        trades: [{ id: 'one' }, { id: 'two' }],
        tradeCounter: 17,
        positions: [{ id: 'open-one' }],
      },
    });
    await fs.writeFile(legacyPath, previous);
    const marker = await archivePreviousLedger(legacyPath);
    assert.equal(marker.archived, true);
    assert.equal(marker.previousTradeCount, 2);
    assert.equal(marker.previousTradeCounter, 17);
    assert.equal(marker.previousOpenPositionCount, 1);
    assert.equal(await fs.readFile(legacyPath, 'utf8'), previous);
    assert.equal(await fs.readFile(path.join(directory, marker.archiveName), 'utf8'), previous);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('startup refuses live trading mode before creating a service', async () => {
  await assert.rejects(
    startApplication({ env: { LIVE_TRADING: 'true' }, listen: false }),
    /paper-only; LIVE_TRADING must not be enabled/,
  );
});
