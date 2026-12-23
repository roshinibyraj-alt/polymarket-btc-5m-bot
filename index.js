'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const ClobDipStrategyBot = require('./clob-dip-strategy-bot');
const startServer = require('./server');

const STRATEGY = ClobDipStrategyBot.STRATEGY;
const RESET_REQUEST_ID = ClobDipStrategyBot.RESET_REQUEST_ID;
const PREVIOUS_RESET_REQUEST_ID = ClobDipStrategyBot.PREVIOUS_RESET_REQUEST_ID;
const PAPER_LEDGER_FILENAME = ClobDipStrategyBot.PAPER_LEDGER_FILENAME;
// The older strategy's ledger (with its own archives and temp files).
const PREVIOUS_LEDGER_FILENAME = 'btc-5m-directional-indicator-paper-v1.json';
const PREVIOUS_STRATEGY_ID = 'invented-btc5m-btc-indicator-paper-v1';
// Deliberately specific to this reset, so a leftover variable cannot approve another one.
const CLEAR_APPROVAL = RESET_REQUEST_ID;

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

async function listPreviousLedgerFiles(stateDir) {
  let entries;
  try {
    entries = await fs.promises.readdir(stateDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && (entry.name === PREVIOUS_LEDGER_FILENAME
      || entry.name.startsWith(`${PREVIOUS_LEDGER_FILENAME}.`)))
    .map((entry) => entry.name);
}

async function clearPreviousLedgerFiles(stateDir) {
  const files = await listPreviousLedgerFiles(stateDir);
  for (const name of files) {
    try {
      await fs.promises.unlink(path.join(stateDir, name));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(`Could not permanently clear the old paper ledger: ${error.message || String(error)}`);
      }
    }
  }
  return files.length;
}

// Archives and temp files of the current ledger. The ledger itself is replaced in
// place by the atomic save of the fresh one.
async function clearLedgerSideFiles(ledgerPath) {
  const directory = path.dirname(ledgerPath);
  const prefix = `${path.basename(ledgerPath)}.`;
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
    try {
      await fs.promises.unlink(path.join(directory, entry.name));
      removed += 1;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(`Could not permanently clear the old paper ledger: ${error.message || String(error)}`);
      }
    }
  }
  return removed;
}

// Deletes the old files, then durably records that the reset is done. A crash in
// between leaves clearPending set, so the next start finishes before any scan.
async function completeClear(bot, store, stateDir) {
  let removed = await clearLedgerSideFiles(store.filePath);
  if (bot.ledgerReset.clearLegacy) removed += await clearPreviousLedgerFiles(stateDir);
  bot.ledgerReset = { ...bot.ledgerReset, clearPending: false, clearCompletedAt: bot.now() };
  await bot.flushLedger();
  console.log(`[paper-state] Permanently cleared the previous paper history (${removed} extra file(s) removed).`);
}

// The marker is written first: if that fails, nothing has been deleted.
async function clearAndStartFresh(bot, store, stateDir, details) {
  bot.startFreshLedger({ mode: 'clear', permanentClear: true, clearPending: true, ...details });
  await bot.flushLedger();
  await completeClear(bot, store, stateDir);
}

// The only existing ledger this reset may overwrite.
function isClearableLedger(saved) {
  const account = saved?.accounts?.['5m'];
  return saved?.strategyId === STRATEGY.id
    && saved.historyResetRequestId === PREVIOUS_RESET_REQUEST_ID
    && Array.isArray(account?.positions) && Array.isArray(account?.history);
}

// Runs to completion before the bot starts. Existing history is cleared only with
// the exact PAPER_RESET_APPROVAL value; otherwise the bot holds and writes nothing.
async function initializeLedger(bot, store, stateDir, approval) {
  const approved = approval === CLEAR_APPROVAL;
  const paused = `Paused until the permanent clear is approved (PAPER_RESET_APPROVAL=${CLEAR_APPROVAL}). The previous ledger is untouched and its open positions are not being managed.`;
  const unrecognized = 'Paused: the saved ledger is not the expected one, so nothing was deleted or changed.';

  let saved;
  try {
    saved = store.load();
  } catch (error) {
    bot.holdForReset({ previousClosed: null, previousOpen: null, reason: `${unrecognized} ${error.message}` });
    return;
  }

  if (saved) {
    // Once written, the marker prevents this reset from ever clearing again.
    if (saved.historyResetRequestId === RESET_REQUEST_ID) {
      try {
        bot.restoreLedger(saved);
      } catch (error) {
        bot.holdForReset({ previousClosed: null, previousOpen: null, reason: `${unrecognized} ${error.message}` });
        return;
      }
      if (bot.ledgerReset?.clearPending) await completeClear(bot, store, stateDir);
      return;
    }
    const account = saved.accounts?.['5m'];
    const counts = {
      previousClosed: Array.isArray(account?.history) ? account.history.length : null,
      previousOpen: Array.isArray(account?.positions) ? account.positions.length : null,
    };
    const recognized = isClearableLedger(saved);
    if (!approved || !recognized) {
      bot.holdForReset({ ...counts, reason: recognized ? paused : unrecognized });
      return;
    }
    await clearAndStartFresh(bot, store, stateDir, {
      previousRequestId: PREVIOUS_RESET_REQUEST_ID,
      clearedClosed: counts.previousClosed,
      clearedOpen: counts.previousOpen,
      // An unfinished earlier clear still owes the older files their deletion.
      clearLegacy: Boolean(saved.ledgerReset?.clearPending),
    });
    return;
  }

  const previousFiles = await listPreviousLedgerFiles(stateDir);
  if (!previousFiles.length) {
    bot.startFreshLedger({ mode: 'fresh', permanentClear: false });
    await bot.flushLedger();
    return;
  }

  let previous = null;
  if (previousFiles.includes(PREVIOUS_LEDGER_FILENAME)) {
    try {
      previous = JSON.parse(await fs.promises.readFile(path.join(stateDir, PREVIOUS_LEDGER_FILENAME), 'utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const recognized = previous?.strategyId === PREVIOUS_STRATEGY_ID && Boolean(previous.accounts?.['5m']);
  const counts = {
    previousClosed: previous ? countArchivedClosedTrades(previous) : null,
    previousOpen: previous ? countArchivedOpenPositions(previous) : null,
  };
  if (!approved || !recognized) {
    bot.holdForReset({ ...counts, reason: approved ? unrecognized : paused });
    return;
  }
  await clearAndStartFresh(bot, store, stateDir, {
    clearedClosed: counts.previousClosed,
    clearedOpen: counts.previousOpen,
    clearLegacy: true,
  });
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
  const approval = String(env.PAPER_RESET_APPROVAL || '').trim();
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
  PREVIOUS_LEDGER_FILENAME,
  CLEAR_APPROVAL,
};
