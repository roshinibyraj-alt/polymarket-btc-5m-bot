'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const ClobDipStrategyBot = require('./clob-dip-strategy-bot');
const startServer = require('./server');

const STRATEGY = ClobDipStrategyBot.STRATEGY;
const RESET_REQUEST_ID = ClobDipStrategyBot.RESET_REQUEST_ID;
const PAPER_LEDGER_FILENAME = ClobDipStrategyBot.PAPER_LEDGER_FILENAME;
const PREVIOUS_PAPER_LEDGER_FILENAMES = [
  'btc-5m-directional-indicator-paper-v1.json',
  'btc-5m-tail-sweeper-paper-v1.json',
  'btc-5m-limit-martingale-paper-v2.json',
  'btc-5m-limit-martingale-paper-v1.json',
  'top-movers-paper-v5.json',
];
const RESET_APPROVALS = ['archive', 'clear'];

function countArchivedOpenPositions(oldState) {
  const account = oldState?.accounts?.['5m'] || oldState?.account || {};
  const positions = Array.isArray(account.positions) ? account.positions : oldState?.positions;
  if (!Array.isArray(positions)) return 0;
  return positions.filter((position) => {
    const status = String(position?.status || 'OPEN').toUpperCase();
    const remainingShares = Number(position?.remainingShares ?? position?.shares ?? 1);
    return ['OPEN', 'PENDING_RESOLUTION'].includes(status)
      && Number.isFinite(remainingShares) && remainingShares > 1e-7;
  }).length;
}

function countArchivedClosedTrades(oldState) {
  const account = oldState?.accounts?.['5m'] || oldState?.account || {};
  if (Array.isArray(account.history)) return account.history.length;
  if (Array.isArray(oldState?.trades)) return oldState.trades.length;
  return Number(account.totalTrades) || 0;
}

async function archivePreviousLedger(previousPath, requestId = RESET_REQUEST_ID) {
  try {
    const contents = await fs.promises.readFile(previousPath, 'utf8');
    const saved = JSON.parse(contents);
    const oldState = saved?.state || saved;
    const archivePath = `${previousPath}.archive-${requestId}`;
    try {
      await fs.promises.copyFile(previousPath, archivePath, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return {
      saved: oldState,
      archivePath,
      requestId,
      archived: true,
      archiveName: path.basename(archivePath),
      previousStrategyId: oldState?.strategyId || null,
      previousTradeCount: countArchivedClosedTrades(oldState),
      previousTradeCounter: Number(oldState?.tradeCounter) || 0,
      previousOpenPositionCount: countArchivedOpenPositions(oldState),
      previousCash: Number(oldState?.accounts?.['5m']?.cash ?? oldState?.account?.cash) || 0,
      at: Date.now(),
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {
        saved: null,
        archivePath: null,
        requestId,
        archived: false,
        archiveName: null,
        previousStrategyId: null,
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

async function clearPreviousLedgerFiles(stateDir, activeLedgerPath) {
  const knownLedgerNames = [PAPER_LEDGER_FILENAME, ...PREVIOUS_PAPER_LEDGER_FILENAMES];
  const activePath = path.resolve(activeLedgerPath);
  const entries = await fs.promises.readdir(stateDir, { withFileTypes: true });
  const staleFiles = entries.filter((entry) => entry.isFile()
    && path.resolve(stateDir, entry.name) !== activePath
    && knownLedgerNames.some((name) => entry.name === name
      || entry.name.startsWith(`${name}.archive-`)));

  for (const entry of staleFiles) {
    try {
      await fs.promises.unlink(path.join(stateDir, entry.name));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(`Could not permanently clear an old paper ledger file: ${error.message || String(error)}`);
      }
    }
  }
  return staleFiles.length;
}

async function listPreviousLedgerFiles(stateDir) {
  let entries;
  try {
    entries = await fs.promises.readdir(stateDir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter((entry) => PREVIOUS_PAPER_LEDGER_FILENAMES
    .some((name) => entry === name || entry.startsWith(`${name}.archive-`)));
}

// The previous strategy's ledger is only archived or deleted after an explicit
// PAPER_RESET_APPROVAL. Without one the bot holds: no trading and no writes.
async function initializeLedger(bot, store, stateDir, approval) {
  const saved = store.load?.() || null;
  if (saved) {
    bot.restoreLedger(saved);
    if (bot.ledgerReset?.permanentClear) await clearPreviousLedgerFiles(stateDir, store.filePath);
    return;
  }

  const previousFiles = await listPreviousLedgerFiles(stateDir);
  if (!previousFiles.length) {
    bot.startFreshLedger({ mode: 'fresh', permanentClear: false });
    await bot.flushLedger();
    return;
  }

  const activeName = PREVIOUS_PAPER_LEDGER_FILENAMES.find((name) => previousFiles.includes(name));
  if (!RESET_APPROVALS.includes(approval)) {
    let counts = { closed: null, open: null };
    if (activeName) {
      const contents = JSON.parse(await fs.promises.readFile(path.join(stateDir, activeName), 'utf8'));
      const oldState = contents?.state || contents;
      counts = { closed: countArchivedClosedTrades(oldState), open: countArchivedOpenPositions(oldState) };
    }
    bot.holdForReset({
      previousClosed: counts.closed,
      previousOpen: counts.open,
      reason: 'Paused until a paper-history reset is approved (PAPER_RESET_APPROVAL=archive or clear). The previous ledger is untouched and its open positions are not being managed.',
    });
    return;
  }

  if (approval === 'archive') {
    const archived = await archivePreviousLedger(path.join(stateDir, activeName || previousFiles[0]));
    bot.startFreshLedger({
      mode: 'archive',
      permanentClear: false,
      archiveFile: archived.archiveName,
      archivedClosed: archived.previousTradeCount,
      archivedOpen: archived.previousOpenPositionCount,
    });
    await bot.flushLedger();
    return;
  }

  bot.startFreshLedger({ mode: 'clear', permanentClear: true });
  await bot.flushLedger();
  const removed = await clearPreviousLedgerFiles(stateDir, store.filePath);
  console.log(`[paper-state] Permanently cleared ${removed} previous ledger/archive file(s).`);
}

async function startApplication({
  env = process.env,
  port = Number(env.PORT || 8080),
  store = null,
  bot = null,
  marketData = null,
  listen = true,
} = {}) {
  if (String(env.LIVE_TRADING || '').toLowerCase() === 'true') {
    throw new Error('Safety stop: the BTC ask-drop strategy is paper-only; LIVE_TRADING must not be enabled.');
  }

  const railwayRuntime = Boolean(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID);
  const configuredPath = env.PAPER_LEDGER_PATH || env.PERPS_COPY_LEDGER_PATH;
  const stateDir = railwayRuntime
    ? '/data'
    : (configuredPath ? path.dirname(configuredPath) : (env.BOT_STATE_DIR || path.join(__dirname, '.data')));
  const resolvedStore = store || new PaperLedgerStore(
    path.join(stateDir, PAPER_LEDGER_FILENAME),
  );
  if (railwayRuntime && !fs.existsSync(stateDir)) {
    throw new Error(`BTC paper-history storage is unavailable at ${stateDir}.`);
  }

  const resolvedBot = bot || new ClobDipStrategyBot({
    marketData: marketData || undefined,
    ledgerStore: resolvedStore,
  });
  const approval = String(env.PAPER_RESET_APPROVAL || '').trim().toLowerCase();
  await initializeLedger(resolvedBot, resolvedStore, stateDir, approval);
  if (resolvedBot.resetHold) console.warn(`[paper-state] ${resolvedBot.resetHold.reason}`);

  resolvedBot.start();
  const server = startServer(resolvedBot, port, { listen });

  console.log(`MODE: ${STRATEGY.mode} — ${STRATEGY.name}; no signing or real order placement.`);
  console.log(`[paper-state] using BTC ask-drop ledger ${resolvedStore.filePath}`);

  const shutdown = async () => {
    try {
      resolvedBot.stop();
      await resolvedBot.flushLedger();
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

module.exports = {
  startApplication,
  archivePreviousLedger,
  countArchivedOpenPositions,
  countArchivedClosedTrades,
  clearPreviousLedgerFiles,
  STRATEGY,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAMES,
};
