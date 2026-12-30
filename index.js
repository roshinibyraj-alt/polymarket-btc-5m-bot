'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const SupertrendStrategyBot = require('./supertrend-strategy-bot');
const startServer = require('./server');

const STRATEGY = SupertrendStrategyBot.STRATEGY;
const RESET_REQUEST_ID = SupertrendStrategyBot.RESET_REQUEST_ID;
const PEAK_SHARES_COUNTER_RESET_REQUEST_ID = SupertrendStrategyBot.PEAK_SHARES_COUNTER_RESET_REQUEST_ID;
const PREVIOUS_CURRENT_RESET_REQUEST_ID = SupertrendStrategyBot.PREVIOUS_CURRENT_RESET_REQUEST_ID;
const OLDER_CURRENT_RESET_REQUEST_ID = SupertrendStrategyBot.OLDER_CURRENT_RESET_REQUEST_ID;
const PREVIOUS_RESET_REQUEST_ID = SupertrendStrategyBot.PREVIOUS_RESET_REQUEST_ID;
const PREVIOUS_ACTIVE_RESET_REQUEST_ID = SupertrendStrategyBot.PREVIOUS_ACTIVE_RESET_REQUEST_ID;
const PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID = SupertrendStrategyBot.PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID;
const PREVIOUS_SUPERTREND_RESET_REQUEST_ID = SupertrendStrategyBot.PREVIOUS_SUPERTREND_RESET_REQUEST_ID;
const PREVIOUS_SUPERTREND_STRATEGY_ID = SupertrendStrategyBot.PREVIOUS_SUPERTREND_STRATEGY_ID;
const PAPER_LEDGER_FILENAME = SupertrendStrategyBot.PAPER_LEDGER_FILENAME;
const CONFIRMED_RESET_COUNTS = SupertrendStrategyBot.CONFIRMED_RESET_COUNTS;
const RESET_MODE = SupertrendStrategyBot.RESET_MODE;
const PREVIOUS_RECOVERY_RESET_REQUEST_ID = SupertrendStrategyBot.PREVIOUS_RECOVERY_RESET_REQUEST_ID;
const PREVIOUS_SIZING_RESET_REQUEST_ID = SupertrendStrategyBot.PREVIOUS_SIZING_RESET_REQUEST_ID;
// The older strategy's ledger (with its own archives and temp files).
const PREVIOUS_LEDGER_FILENAME = 'btc-5m-directional-indicator-paper-v1.json';
// Deliberately specific to this reset, so a leftover variable cannot approve another one.
const CLEAR_APPROVAL = RESET_REQUEST_ID;
const PEAK_SHARES_RESET_FILENAME = 'btc-5m-peak-shares-counter-reset.json';

function countArchivedOpenPositions(oldState) {
  const account = oldState?.accounts?.['5m'] || oldState?.account || {};
  const positions = Array.isArray(account.positions) ? account.positions : oldState?.positions;
  if (!Array.isArray(positions)) return 0;
  return positions.filter((position) => {
    const status = String(position?.status || 'OPEN').toUpperCase();
    const remainingShares = Number(position?.remainingShares ?? position?.shares ?? 1);
    return ['OPEN', 'PENDING_RESOLUTION', 'AWAITING_RESOLUTION'].includes(status)
      && Number.isFinite(remainingShares) && remainingShares > 1e-7;
  }).length;
}

function countArchivedClosedTrades(oldState) {
  const account = oldState?.accounts?.['5m'] || oldState?.account || {};
  if (Array.isArray(account.history)) return account.history.length;
  if (Array.isArray(oldState?.trades)) return oldState.trades.length;
  return Number(account.totalTrades) || 0;
}

function countCurrentOpenPositions(account) {
  if (!Array.isArray(account?.positions)) return null;
  return account.positions.filter((position) => {
    const shares = Number(position?.remainingShares ?? position?.shares ?? 0);
    return Number.isFinite(shares) && shares > 1e-7;
  }).length;
}

function currentOpenPositionSignatures(account) {
  if (!Array.isArray(account?.positions)) return null;
  return account.positions
    .filter((position) => Number(position?.remainingShares ?? position?.shares ?? 0) > 1e-7)
    .map((position) => ({
      id: String(position.id),
      side: String(position.side),
      shares: Number(position.remainingShares ?? position.shares),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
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

async function clearBotLedgerArchives(stateDir) {
  let entries;
  try {
    entries = await fs.promises.readdir(stateDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  const prefix = 'paper-ledger-archive-polymarket-btc5m-';
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.json')) continue;
    try {
      await fs.promises.unlink(path.join(stateDir, entry.name));
      removed += 1;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(`Could not permanently clear archived BTC paper history: ${error.message || String(error)}`);
      }
    }
  }
  return removed;
}

async function archiveActiveLedger(store, requestId) {
  const directory = path.dirname(store.filePath);
  const archiveName = `paper-ledger-archive-${requestId}.json`;
  const archivePath = path.join(directory, archiveName);
  try {
    await fs.promises.copyFile(store.filePath, archivePath, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw new Error(`Could not preserve the previous paper ledger: ${error.message || String(error)}`);
    }
  }
  return archiveName;
}

// Deletes the old files, then durably records that the reset is done. A crash in
// between leaves clearPending set, so the next start finishes before any scan.
async function completeClear(bot, store) {
  const removed = await clearLedgerSideFiles(store.filePath);
  const removedArchives = bot.ledgerReset?.permanentClear
    ? await clearBotLedgerArchives(path.dirname(store.filePath))
    : 0;
  bot.ledgerReset = { ...bot.ledgerReset, clearPending: false, clearCompletedAt: bot.now() };
  await bot.flushLedger();
  if (bot.ledgerReset?.permanentClear) {
    console.log(`[paper-state] Permanently cleared the confirmed BTC paper ledger and its archives (${removed} side file(s), ${removedArchives} archive(s) removed).`);
  } else {
    console.log(`[paper-state] Archived the previous ledger and cleared its side files (${removed} extra file(s) removed).`);
  }
}

async function ensurePeakSharesCounterReset(bot, stateDir) {
  const markerPath = path.join(stateDir, PEAK_SHARES_RESET_FILENAME);
  let savedMarker = null;
  try {
    savedMarker = JSON.parse(await fs.promises.readFile(markerPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error(`Could not read the peak-share counter reset marker: ${error.message || String(error)}`);
    }
  }

  const savedAt = Number(savedMarker?.at);
  if (savedMarker?.requestId === PEAK_SHARES_COUNTER_RESET_REQUEST_ID
    && Number.isFinite(savedAt)) {
    const markerChanged = bot.peakSharesCounterResetRequestId !== savedMarker.requestId
      || Number(bot.peakSharesCounterResetAt) !== savedAt;
    bot.peakSharesCounterResetAt = savedAt;
    bot.peakSharesCounterResetRequestId = PEAK_SHARES_COUNTER_RESET_REQUEST_ID;
    if (markerChanged) bot.dirty = true;
    return;
  }

  if (bot.peakSharesCounterResetRequestId !== PEAK_SHARES_COUNTER_RESET_REQUEST_ID
    || bot.peakSharesCounterResetAt == null
    || !Number.isFinite(Number(bot.peakSharesCounterResetAt))) {
    bot.resetPeakSharesCounter(PEAK_SHARES_COUNTER_RESET_REQUEST_ID);
  }
  const marker = {
    requestId: PEAK_SHARES_COUNTER_RESET_REQUEST_ID,
    at: Number(bot.peakSharesCounterResetAt),
  };
  await fs.promises.mkdir(stateDir, { recursive: true });
  const tempPath = `${markerPath}.${process.pid}.tmp`;
  await fs.promises.writeFile(tempPath, JSON.stringify(marker), { mode: 0o600 });
  await fs.promises.rename(tempPath, markerPath);
}

// Preserve a recoverable copy before writing the fresh ledger and reset marker.
async function archiveAndStartFresh(bot, store, details) {
  const archiveName = await archiveActiveLedger(store, RESET_REQUEST_ID);
  bot.startFreshLedger({
    mode: 'archive_reset',
    permanentClear: false,
    archiveName,
    clearPending: true,
    ...details,
  });
  await bot.flushLedger();
  await completeClear(bot, store);
}

async function permanentlyClearAndStartFresh(bot, store, details) {
  bot.startFreshLedger({
    mode: 'permanent_clear',
    permanentClear: true,
    clearPending: true,
    ...details,
  });
  await bot.flushLedger();
  await completeClear(bot, store);
}

// The only existing ledger this reset may overwrite.
function isClearableLedger(saved) {
  const account = saved?.accounts?.['5m'];
  const previousSupertrendLedger = saved?.strategyId === PREVIOUS_SUPERTREND_STRATEGY_ID
    && saved.historyResetRequestId === PREVIOUS_SUPERTREND_RESET_REQUEST_ID;
  const previousCurrentLedger = saved?.strategyId === PREVIOUS_SUPERTREND_STRATEGY_ID
    && saved.historyResetRequestId === PREVIOUS_CURRENT_RESET_REQUEST_ID;
  const olderCurrentLedger = saved?.strategyId === PREVIOUS_SUPERTREND_STRATEGY_ID
    && saved.historyResetRequestId === OLDER_CURRENT_RESET_REQUEST_ID;
  const previousStrategyLedger = saved?.strategyId === SupertrendStrategyBot.PREVIOUS_STRATEGY_ID
    && saved.historyResetRequestId === PREVIOUS_RESET_REQUEST_ID;
  const previousActiveSupertrendLedger = saved?.strategyId === PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID
    && saved.historyResetRequestId === PREVIOUS_ACTIVE_RESET_REQUEST_ID;
  const previousRecoveryLedger = saved?.strategyId === STRATEGY.id
    && [PREVIOUS_RECOVERY_RESET_REQUEST_ID, PREVIOUS_SIZING_RESET_REQUEST_ID]
      .includes(saved.historyResetRequestId);
  const ledgerShapeIsValid = Number(account?.initialCapital) === STRATEGY.startingCapital
    && Number.isFinite(Number(account?.cash)) && Number(account.cash) >= 0
    && Array.isArray(account?.positions)
    && Array.isArray(account?.history)
    && Array.isArray(account?.equityCurve);
  return (previousSupertrendLedger || previousCurrentLedger || olderCurrentLedger
    || previousStrategyLedger || previousActiveSupertrendLedger || previousRecoveryLedger)
    && ledgerShapeIsValid;
}

// Runs to completion before the bot starts. Existing history is reset only with
// the exact PAPER_RESET_APPROVAL value; otherwise the bot holds and writes nothing.
async function initializeLedger(bot, store, stateDir, approval) {
  const approved = approval === CLEAR_APPROVAL;
  const paused = `Paused until this ledger reset is approved (PAPER_RESET_APPROVAL=${CLEAR_APPROVAL}). The previous ledger is untouched and its open positions are not being managed.`;
  const unrecognized = 'Paused: the saved ledger is not the expected one, so nothing was deleted or changed.';

  let saved;
  try {
    saved = store.load();
  } catch (error) {
    bot.holdForReset({ previousClosed: null, previousOpen: null, reason: `${unrecognized} ${error.message}` });
    return;
  }

  // A file holding e.g. "null" loads as empty but is not an absent ledger.
  if (saved || fs.existsSync(store.filePath)) {
    // Once written, the marker prevents this reset from ever clearing again.
    if (saved?.historyResetRequestId === RESET_REQUEST_ID) {
      try {
        bot.restoreLedger(saved);
      } catch (error) {
        bot.holdForReset({ previousClosed: null, previousOpen: null, reason: `${unrecognized} ${error.message}` });
        return;
      }
      await ensurePeakSharesCounterReset(bot, stateDir);
      if (bot.dirty) await bot.flushLedger();
      if (bot.ledgerReset?.clearPending) await completeClear(bot, store);
      return;
    }
    const account = saved?.accounts?.['5m'];
    const counts = {
      previousClosed: Array.isArray(account?.history) ? account.history.length : null,
      previousOpen: Array.isArray(account?.positions) ? countArchivedOpenPositions(saved) : null,
    };
    const recognized = isClearableLedger(saved);
    if (!approved || !recognized) {
      bot.holdForReset({ ...counts, reason: recognized ? paused : unrecognized });
      return;
    }
    if (RESET_MODE === 'permanent_clear'
      && (counts.previousClosed !== CONFIRMED_RESET_COUNTS.closed
      || counts.previousOpen !== CONFIRMED_RESET_COUNTS.open)) {
      bot.holdForReset({
        ...counts,
        reason: `Paused because reset approval covered ${CONFIRMED_RESET_COUNTS.closed} closed trades and ${CONFIRMED_RESET_COUNTS.open} open positions, but the active ledger now has ${counts.previousClosed} closed trades and ${counts.previousOpen} open positions. Nothing was archived or reset.`,
      });
      return;
    }
    const resetDetails = {
      previousRequestId: saved.historyResetRequestId,
      previousStrategyId: saved.strategyId,
      clearedClosed: counts.previousClosed,
      clearedOpen: counts.previousOpen,
    };
    if (SupertrendStrategyBot.RESET_MODE === 'permanent_clear') {
      await permanentlyClearAndStartFresh(bot, store, resetDetails);
    } else {
      await archiveAndStartFresh(bot, store, {
        ...resetDetails,
        archivedClosed: counts.previousClosed,
        archivedOpen: counts.previousOpen,
      });
    }
    await ensurePeakSharesCounterReset(bot, stateDir);
    await bot.flushLedger();
    return;
  }

  // An older strategy's files with no current ledger is not a state this reset knows.
  if ((await listPreviousLedgerFiles(stateDir)).length) {
    bot.holdForReset({ previousClosed: null, previousOpen: null, reason: unrecognized });
    return;
  }
  bot.startFreshLedger({ mode: 'fresh', permanentClear: false });
  await ensurePeakSharesCounterReset(bot, stateDir);
  await bot.flushLedger();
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
    throw new Error('Safety stop: this BTC strategy is paper-only; LIVE_TRADING must not be enabled.');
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

  const resolvedBot = bot || new SupertrendStrategyBot({
    marketData: marketData || undefined,
    ledgerStore: resolvedStore,
  });
  const approval = String(env.PAPER_RESET_APPROVAL || '').trim();
  await initializeLedger(resolvedBot, resolvedStore, stateDir, approval);
  if (resolvedBot.resetHold) console.warn(`[paper-state] ${resolvedBot.resetHold.reason}`);

  resolvedBot.start();
  const server = startServer(resolvedBot, port, { listen });

  console.log(`MODE: ${STRATEGY.mode} — ${STRATEGY.name}; no signing or real order placement.`);
  console.log(`[paper-state] using BTC independent-side paper ledger ${resolvedStore.filePath}`);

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
  STRATEGY,
  PEAK_SHARES_COUNTER_RESET_REQUEST_ID,
  PREVIOUS_CURRENT_RESET_REQUEST_ID,
  OLDER_CURRENT_RESET_REQUEST_ID,
  PREVIOUS_SUPERTREND_RESET_REQUEST_ID,
  PREVIOUS_SUPERTREND_STRATEGY_ID,
  PREVIOUS_RECOVERY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_LEDGER_FILENAME,
  PREVIOUS_RESET_REQUEST_ID,
  PREVIOUS_ACTIVE_RESET_REQUEST_ID,
  PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID,
  CONFIRMED_RESET_COUNTS,
  RESET_MODE,
  countCurrentOpenPositions,
  PREVIOUS_STRATEGY_ID: SupertrendStrategyBot.PREVIOUS_STRATEGY_ID,
  CLEAR_APPROVAL,
};
