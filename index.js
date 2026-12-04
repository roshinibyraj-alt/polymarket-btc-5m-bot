'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PerpsPublicApi } = require('./perps-public-api');
const { PerpsPaperStore } = require('./perps-paper-store');
const { HyperliquidReferenceApi } = require('./hyperliquid-reference-api');
const { PerpsTrendBot, STRATEGY, HISTORY_RESET_REQUEST_ID } = require('./trend-bot');
const startServer = require('./server');

async function archivePreviousLedger(previousPath) {
  try {
    const contents = await fs.promises.readFile(previousPath, 'utf8');
    const saved = JSON.parse(contents);
    const oldState = saved?.state || saved;
    const archivePath = `${previousPath}.archive-${HISTORY_RESET_REQUEST_ID}`;
    try {
      await fs.promises.copyFile(previousPath, archivePath, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return {
      requestId: HISTORY_RESET_REQUEST_ID,
      archived: true,
      archiveName: path.basename(archivePath),
      previousStrategyId: oldState?.strategyId || null,
      previousTradeCount: Array.isArray(oldState?.trades) ? oldState.trades.length : 0,
      previousTradeCounter: Number(oldState?.tradeCounter) || 0,
      previousOpenPositionCount: Array.isArray(oldState?.positions) ? oldState.positions.length : 0,
      previousCash: Number(oldState?.account?.cash) || 0,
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
        previousCash: null,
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
  referenceApi = null,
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
  const resolvedStore = store || new PerpsPaperStore(path.join(stateDir, 'top-movers-paper-v5.json'));
  const priorLedgerPaths = [
    path.join(stateDir, 'top-movers-paper-v4.json'),
    path.join(stateDir, 'top-movers-paper-v3.json'),
    path.join(stateDir, 'top-movers-paper-v2.json'),
    path.join(stateDir, 'top-movers-paper-v1.json'),
  ];
  let resetMetadata = null;
  let resetLedger = false;
  if (!store && fs.existsSync(resolvedStore.filePath)) {
    const saved = JSON.parse(fs.readFileSync(resolvedStore.filePath, 'utf8'));
    const savedState = saved?.state || saved;
    if (savedState?.historyReset?.requestId !== HISTORY_RESET_REQUEST_ID) {
      resetMetadata = await archivePreviousLedger(resolvedStore.filePath);
      resetLedger = true;
    }
  } else if (!store) {
    const priorPath = priorLedgerPaths.find((filePath) => fs.existsSync(filePath));
    resetMetadata = await archivePreviousLedger(
      priorPath || priorLedgerPaths[0],
    );
  }
  if (railwayRuntime && !fs.existsSync(path.dirname(resolvedStore.filePath))) {
    throw new Error(`Perps paper-history storage is unavailable at ${path.dirname(resolvedStore.filePath)}.`);
  }

  const resolvedBot = bot || new PerpsTrendBot({
    api: api || new PerpsPublicApi(),
    referenceApi: referenceApi || new HyperliquidReferenceApi(),
    store: resolvedStore,
    historyReset: resetMetadata,
    resetLedger,
  });
  await resolvedBot.initialize();
  resolvedBot.start();
  const server = startServer(resolvedBot, port, { listen });

  console.log(`MODE: ${STRATEGY.mode} — ${STRATEGY.name}; no signing or real order placement.`);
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
