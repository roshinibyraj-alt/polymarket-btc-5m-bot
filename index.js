'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const ClobDipStrategyBot = require('./clob-dip-strategy-bot');
const startServer = require('./server');

const STRATEGY = ClobDipStrategyBot.STRATEGY;
const RESET_REQUEST_ID = ClobDipStrategyBot.RESET_REQUEST_ID;
const PERMANENT_CLEAR_RESET_ID = ClobDipStrategyBot.PERMANENT_CLEAR_RESET_ID;
const PAPER_LEDGER_FILENAME = ClobDipStrategyBot.PAPER_LEDGER_FILENAME;
const PREVIOUS_PAPER_LEDGER_FILENAMES = [
  'btc-5m-tail-sweeper-paper-v1.json',
  'btc-5m-limit-martingale-paper-v2.json',
  'btc-5m-limit-martingale-paper-v1.json',
  'top-movers-paper-v5.json',
];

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

async function readArchiveCounts(stateDir, reset) {
  const archiveName = reset?.archiveFile;
  if (!archiveName || path.basename(archiveName) !== archiveName) return null;
  try {
    const saved = JSON.parse(await fs.promises.readFile(path.join(stateDir, archiveName), 'utf8'));
    const oldState = saved?.state || saved;
    return {
      archivedClosed: countArchivedClosedTrades(oldState),
      archivedOpen: countArchivedOpenPositions(oldState),
    };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Could not read archived paper history metadata: ${error.message || String(error)}`);
  }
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

async function resetFromArchive(resolvedBot, stateDir, ledgerPath) {
  const archived = await archivePreviousLedger(ledgerPath, RESET_REQUEST_ID);
  const previousTradeCount = archived.previousTradeCount || 0;
  const previousOpenPositionCount = archived.previousOpenPositionCount || 0;
  const ledgerForReset = archived.saved ? {
    strategyId: archived.previousStrategyId,
    accounts: {
      '5m': {
        history: Array(previousTradeCount).fill(null),
        positions: Array(previousOpenPositionCount).fill(null),
      },
    },
  } : null;
  resolvedBot.resetPaperHistory(ledgerForReset, archived.archivePath, RESET_REQUEST_ID);
  resolvedBot.ledgerReset = {
    ...resolvedBot.ledgerReset,
    archived: archived.archived,
    archiveFile: archived.archiveName,
    archivedClosed: previousTradeCount,
    archivedOpen: previousOpenPositionCount,
    previousCash: archived.previousCash,
  };
  await resolvedBot.flushLedger();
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

async function resetPermanently(resolvedBot, stateDir, ledgerPath) {
  resolvedBot.resetPaperHistory(null, null, RESET_REQUEST_ID);
  resolvedBot.ledgerReset = {
    ...resolvedBot.ledgerReset,
    archiveFile: null,
    archived: false,
    archivedClosed: 0,
    archivedOpen: 0,
    previousCash: null,
    permanentClear: true,
    reason: 'Prior paper history and ledger archives were permanently cleared.',
  };
  await resolvedBot.flushLedger();
  const removedFiles = await clearPreviousLedgerFiles(stateDir, ledgerPath);
  console.log(`[paper-state] Permanently cleared prior BTC paper ledgers; removed ${removedFiles} old ledger/archive file(s).`);
}

async function startApplication({
  env = process.env,
  port = Number(env.PORT || 8080),
  store = null,
  bot = null,
  marketData = null,
  priceFeed = null,
  indicator = null,
  listen = true,
} = {}) {
  if (String(env.LIVE_TRADING || '').toLowerCase() === 'true') {
    throw new Error('Safety stop: the BTC indicator strategy is paper-only; LIVE_TRADING must not be enabled.');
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
    btcFeed: priceFeed || undefined,
    indicator: indicator || undefined,
    ledgerStore: resolvedStore,
  });
  const savedLedger = resolvedStore.load?.() || null;
  if (savedLedger) {
    if (savedLedger.strategyId !== STRATEGY.id) {
      throw new Error(`Unexpected paper ledger ${savedLedger.strategyId || 'unknown'}; it was left untouched.`);
    }
    if (savedLedger.historyResetRequestId !== RESET_REQUEST_ID) {
      if (RESET_REQUEST_ID === PERMANENT_CLEAR_RESET_ID) {
        await resetPermanently(resolvedBot, stateDir, resolvedStore.filePath);
      } else {
        await resetFromArchive(resolvedBot, stateDir, resolvedStore.filePath);
      }
    } else {
      resolvedBot.restoreLedger(savedLedger);
      if (resolvedBot.ledgerReset?.permanentClear) {
        await clearPreviousLedgerFiles(stateDir, resolvedStore.filePath);
      } else {
        const archiveCounts = await readArchiveCounts(stateDir, resolvedBot.ledgerReset);
        if (archiveCounts && (
          archiveCounts.archivedClosed !== resolvedBot.ledgerReset?.archivedClosed
          || archiveCounts.archivedOpen !== resolvedBot.ledgerReset?.archivedOpen
        )) {
          resolvedBot.ledgerReset = { ...resolvedBot.ledgerReset, ...archiveCounts };
          resolvedBot.dirty = true;
          await resolvedBot.flushLedger();
        }
      }
    }
  } else {
    if (RESET_REQUEST_ID === PERMANENT_CLEAR_RESET_ID) {
      await resetPermanently(resolvedBot, stateDir, resolvedStore.filePath);
    } else {
      const previousLedgerPaths = PREVIOUS_PAPER_LEDGER_FILENAMES
        .map((filename) => path.join(stateDir, filename));
      const previousLedgerPath = previousLedgerPaths.find((candidate) => fs.existsSync(candidate))
        || previousLedgerPaths[previousLedgerPaths.length - 1];
      await resetFromArchive(resolvedBot, stateDir, previousLedgerPath);
    }
  }

  resolvedBot.start();
  const server = startServer(resolvedBot, port, { listen });

  console.log(`MODE: ${STRATEGY.mode} — ${STRATEGY.name}; no signing or real order placement.`);
  console.log(`[paper-state] using BTC indicator ledger ${resolvedStore.filePath}`);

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
