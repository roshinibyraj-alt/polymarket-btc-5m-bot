'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const EntryZoneBot = require('./entry-zone-bot');
const startServer = require('./server');

const LEDGER_FILENAME = 'btc-15m-entry-zone-paper-v1.json';
// Files of the retired five-minute strategy. The owner approved deleting them for good.
const RETIRED_FILES = /^(btc-5m-|paper-ledger-archive-polymarket-btc5m-)/;

async function deleteRetiredHistory(stateDir) {
  const removed = [];
  for (const entry of await fs.promises.readdir(stateDir, { withFileTypes: true })) {
    if (!entry.isFile() || !RETIRED_FILES.test(entry.name)) continue;
    await fs.promises.unlink(path.join(stateDir, entry.name));
    removed.push(entry.name);
  }
  return removed;
}

async function startApplication({
  env = process.env,
  port = Number(env.PORT || 8080),
  marketData = undefined,
  listen = true,
} = {}) {
  if (String(env.LIVE_TRADING || '').toLowerCase() === 'true') {
    throw new Error('Safety stop: paper-only; LIVE_TRADING must not be enabled.');
  }
  const railway = Boolean(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID);
  const stateDir = railway ? '/data' : (env.BOT_STATE_DIR || path.join(__dirname, '.data'));
  if (railway && !fs.existsSync(stateDir)) throw new Error(`Paper-history storage is unavailable at ${stateDir}.`);
  await fs.promises.mkdir(stateDir, { recursive: true });

  const store = new PaperLedgerStore(path.join(stateDir, LEDGER_FILENAME));
  const bot = new EntryZoneBot({ marketData, store });
  await bot.initialize();
  const removed = await deleteRetiredHistory(stateDir);
  console.log(`[paper-state] retired history files deleted: ${removed.length} ${JSON.stringify(removed)}`);
  console.log(`[paper-state] files now stored: ${JSON.stringify(await fs.promises.readdir(stateDir))}`);

  bot.start();
  const server = startServer(bot, port, { listen });
  console.log(`MODE: PAPER ONLY — ${EntryZoneBot.STRATEGY.name}; no live order submission.`);

  const shutdown = async () => {
    try {
      await bot.stopAndFlush();
    } catch (error) {
      console.error(`[paper-state] final save failed: ${error.message || String(error)}`);
    }
    if (server.listening) server.close(() => process.exit(0));
    else process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return { bot, server };
}

if (require.main === module) {
  startApplication().catch((error) => {
    console.error('Fatal startup error:', error);
    process.exit(1);
  });
}

module.exports = { startApplication, deleteRetiredHistory, LEDGER_FILENAME };
