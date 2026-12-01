'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PerpsPublicApi } = require('./perps-public-api');
const { PerpsPaperStore } = require('./perps-paper-store');
const { HyperliquidReferenceApi } = require('./hyperliquid-reference-api');
const { PerpsMoverBot, HISTORY_RESET_REQUEST_ID } = require('./movers-bot');
const startServer = require('./server');

async function archivePreviousLedger(legacyPath) {
  try {
    const contents = await fs.promises.readFile(legacyPath, 'utf8');
    const saved = JSON.parse(contents);
    const archivePath = `${legacyPath}.archive-${HISTORY_RESET_REQUEST_ID}`;
    try {
      await fs.promises.copyFile(legacyPath, archivePath, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return {
      requestId: HISTORY_RESET_REQUEST_ID,
      archived: true,
      archiveName: path.basename(archivePath),
      previousTradeCount: Array.isArray(saved?.state?.trades) ? saved.state.trades.length : 0,
      previousTradeCounter: Number(saved?.state?.tradeCounter) || 0,
      previousOpenPositionCount: Array.isArray(saved?.state?.positions) ? saved.state.positions.length : 0,
      at: Date.now(),
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {
        requestId: HISTORY_RESET_REQUEST_ID,
        archived: false,
        archiveName: null,
        previousTradeCount: 0,
        previousTradeCounter: 0,
        previousOpenPositionCount: 0,
        at: Date.now(),
        note: 'No legacy ledger was present at reset time.',
      };
    }
    throw new Error(`Could not archive the previous paper ledger: ${error.message || String(error)}`);
  }
}

async function startApplication({
  env = process.env,
  port = Number(env.PORT || 8080),
  api = null,
  store = null,
  bot = null,
  listen = true,
} = {}) {
  if (String(env.LIVE_TRADING || '').toLowerCase() === 'true') {
    throw new Error('Safety stop: this strategy is paper-only; LIVE_TRADING must not be enabled.');
  }

  const railwayRuntime = Boolean(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID);
  const configuredPath = env.PAPER_LEDGER_PATH || env.PERPS_COPY_LEDGER_PATH;
  const stateDir = railwayRuntime
    ? '/data'
    : (configuredPath ? path.dirname(configuredPath) : (env.BOT_STATE_DIR || path.join(__dirname, '.data')));
  const resolvedStore = store || new PerpsPaperStore(path.join(stateDir, 'top-movers-paper-v2.json'));
  const legacyPath = path.join(stateDir, 'top-movers-paper-v1.json');
  let resetMetadata = null;
  if (!store && !fs.existsSync(resolvedStore.filePath)) {
    resetMetadata = await archivePreviousLedger(legacyPath);
  }
  if (railwayRuntime && !fs.existsSync(path.dirname(resolvedStore.filePath))) {
    throw new Error(`Perps paper-history storage is unavailable at ${path.dirname(resolvedStore.filePath)}.`);
  }

  const resolvedBot = bot || new PerpsMoverBot({
    api: api || new PerpsPublicApi(),
    referenceApi: new HyperliquidReferenceApi(),
    store: resolvedStore,
    historyReset: resetMetadata,
  });
  await resolvedBot.initialize();
  resolvedBot.start();
  const server = startServer(resolvedBot, port, { listen });

  console.log('MODE: PAPER ONLY — top-crypto-movers strategy; no signing or real order placement.');
  console.log(`[paper-state] using separate ledger ${resolvedStore.filePath}`);

  const shutdown = async () => {
    try {
      await resolvedBot.stopAndFlush();
    } catch (error) {
      console.error(`[paper-state] final save failed: ${error.message || String(error)}`);
    }
    if (server.listening) server.close(() => process.exit(0));
    else process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return { bot: resolvedBot, server };
}

if (require.main === module) {
  startApplication().catch((error) => {
    console.error('Fatal startup error:', error);
    process.exit(1);
  });
}

module.exports = { startApplication, archivePreviousLedger };
