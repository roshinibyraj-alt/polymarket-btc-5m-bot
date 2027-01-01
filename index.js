'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const EntryZoneBot = require('./entry-zone-bot');
const CoinbaseTwapFeed = require('./coinbase-twap-feed');
const startServer = require('./server');

const LEDGER_FILENAME = 'btc-5m-btc-confirmed-side-15s-paper-v3.json';

async function startApplication({
  env = process.env,
  port = Number(env.PORT || 8080),
  marketData = undefined,
  btcFeed = undefined,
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
  const activeBtcFeed = btcFeed || new CoinbaseTwapFeed();
  const bot = new EntryZoneBot({ marketData, btcFeed: activeBtcFeed, store });
  await bot.initialize();
  console.log(`[paper-state] active ledger reset: ${LEDGER_FILENAME}; reset id: ${bot.state.historyResetId}`);
  console.log('[paper-state] prior ledgers are left untouched and are not loaded by this strategy.');

  activeBtcFeed.start?.();
  bot.start();
  const server = startServer(bot, port, { listen });
  console.log(`MODE: PAPER ONLY — ${EntryZoneBot.STRATEGY.name}; no live order submission.`);

  const shutdown = async () => {
    try {
      await bot.stopAndFlush();
    } catch (error) {
      console.error(`[paper-state] final save failed: ${error.message || String(error)}`);
    }
    activeBtcFeed.stop?.();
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

module.exports = { startApplication, LEDGER_FILENAME };
