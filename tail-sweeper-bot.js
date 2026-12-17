'use strict';

const defaultMarketData = require('./wick-market-data');
const CoinbaseTwapFeed = require('./coinbase-twap-feed');

const STRATEGY = Object.freeze({
  id: 'polymarket-btc-5m-tail-sweeper-v1',
  name: 'BTC 5-minute Tail Sweeper',
  mode: 'PAPER ONLY',
  startingCapital: 1000,
  windowMs: 5 * 60_000,
  checkpointsSecondsLeft: [120, 60, 30],
  checkpointPriceCaps: Object.freeze({ 120: 0.50, 60: 0.60, 30: 0.70 }),
  stakePerEntry: 25,
  twapWindowMs: 60_000,
  feeRateFallback: 0.05,
  feeFormula: 'shares × fee rate × price × (1 - price)',
  pollingMs: 1000,
  bookRefreshMs: 5000,
  quoteMaxAgeMs: 10_000,
  signalMaxAgeMs: 5000,
  resolutionPollMs: 10_000,
  equitySampleMs: 30_000,
});

const EPSILON = 1e-9;
const CHECKPOINT_BUSY_RETRY_MS = 25;
const MAX_EVENTS = 160;
const MAX_TRADES = 5000;
const MAX_ORDERS = 5000;
const MAX_POSITIONS = 5000;
const MAX_WINDOWS = 2000;
const MAX_EQUITY_POINTS = 5000;
const PAPER_LEDGER_FILENAME = 'btc-5m-tail-sweeper-paper-v1.json';
const HISTORY_RESET_REQUEST_ID = 'polymarket-btc-5m-tail-sweeper-reset-20261216-v1';
const PREVIOUS_PAPER_LEDGER_FILENAMES = [
  'btc-5m-limit-martingale-paper-v2.json',
  'btc-5m-limit-martingale-paper-v1.json',
  'top-movers-paper-v5.json',
];

function roundShares(value) {
  return Math.floor((Number(value) + Number.EPSILON) * 100) / 100;
}

function initialWindow(start) {
  return {
    start,
    end: start + STRATEGY.windowMs,
    marketId: null,
    marketSlug: null,
    marketTitle: null,
    status: 'WAITING_FOR_MARKET',
    openingTwap: null,
    openingTwapAt: null,
    openingTwapSource: null,
    checkpoints: STRATEGY.checkpointsSecondsLeft.map((secondsLeft) => ({
      secondsLeft,
      dueAt: start + STRATEGY.windowMs - secondsLeft * 1000,
      status: 'WAITING',
      side: null,
      signalTwap: null,
      priceThreshold: null,
      orderId: null,
      positionId: null,
      entryAt: null,
      reason: null,
    })),
    closedAt: null,
    winner: null,
  };
}

function initialState(now = Date.now(), historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'running',
    statusMessage: 'Waiting for the next BTC 5-minute market.',
    account: {
      startingCapital: STRATEGY.startingCapital,
      cash: STRATEGY.startingCapital,
      realizedPnl: 0,
      entryCost: 0,
      totalFees: 0,
    },
    currentWindowStart: null,
    windows: [],
    positions: [],
    orders: [],
    trades: [],
    tradeCounter: 0,
    lossStreak: { current: 0, highest: 0 },
    events: [],
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital }],
    lastEquitySampleAt: now,
    marketFeed: {
      status: 'WAITING',
      connectedAt: null,
      reconnectCount: 0,
      lastTradeAt: null,
      lastTradeAgeMs: null,
      error: null,
    },
    historyReset: historyReset || {
      requestId: HISTORY_RESET_REQUEST_ID,
      archived: false,
      archiveName: null,
      previousStrategyId: null,
      previousTradeCount: 0,
      previousOpenPositionCount: 0,
      previousCash: null,
      at: now,
    },
    persistence: { enabled: false, error: null, lastSavedAt: null },
  };
}

function feeRateForMarket(market) {
  if (market?.feesEnabled === false) return 0;
  const candidate = Number(market?.feeSchedule?.rate ?? market?.takerFeeRate);
  return Number.isFinite(candidate) && candidate >= 0 ? candidate : STRATEGY.feeRateFallback;
}

function normalizeLevels(levels, side) {
  return (Array.isArray(levels) ? levels : [])
    .map((level) => ({
      price: Number(level?.price),
      size: Number(level?.size ?? level?.amount ?? level?.quantity),
      availableSize: Number(level?.size ?? level?.amount ?? level?.quantity),
    }))
    .filter((level) => Number.isFinite(level.price)
      && level.price > 0 && level.price < 1
      && Number.isFinite(level.size) && level.size > 0)
    .sort((a, b) => side === 'asks' ? a.price - b.price : b.price - a.price);
}

function quoteFromBook(book, updatedAt) {
  const bids = normalizeLevels(book?.bids, 'bids');
  const asks = normalizeLevels(book?.asks, 'asks');
  const bid = bids[0] || null;
  const ask = asks[0] || null;
  return {
    status: bid || ask ? 'LIVE' : 'EMPTY',
    bestBid: bid?.price ?? null,
    bidSize: bid?.availableSize ?? 0,
    bestAsk: ask?.price ?? null,
    askSize: ask?.availableSize ?? 0,
    bidLevels: bids,
    askLevels: asks,
    updatedAt,
  };
}

class TailSweeperBot {
  constructor({
    marketData = defaultMarketData,
    priceFeed = new CoinbaseTwapFeed(),
    store = null,
    now = Date.now,
    pollIntervalMs = STRATEGY.pollingMs,
    checkpointSetTimeout = setTimeout,
    checkpointClearTimeout = clearTimeout,
    historyReset = null,
  } = {}) {
    this.marketData = marketData;
    this.priceFeed = priceFeed;
    this.store = store;
    this.now = now;
    this.pollIntervalMs = pollIntervalMs;
    this.checkpointSetTimeout = checkpointSetTimeout;
    this.checkpointClearTimeout = checkpointClearTimeout;
    this.state = initialState(now(), historyReset);
    this.market = null;
    this.books = { UP: null, DOWN: null };
    this.quotes = { UP: null, DOWN: null };
    this.marketStream = null;
    this.nextMarketDiscoveryAt = 0;
    this.nextBookRefreshAt = 0;
    this.resolutionAttempts = new Map();
    this.resolutionInFlight = new Set();
    this.running = false;
    this.busy = false;
    this.timer = null;
    this.checkpointTimers = new Map();
    this.persistenceError = null;
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id) {
        throw new Error('The saved tail-sweeper paper ledger does not match the active strategy.');
      }
      this.state = saved;
    }
    this.state.status = 'running';
    this.state.persistence.enabled = Boolean(this.store);
    this.state.persistence.error = null;
    await this.persist();
    return this;
  }

  get currentWindow() {
    const start = Number(this.state.currentWindowStart);
    return this.state.windows.find((window) => Number(window.start) === start) || null;
  }

  log(type, detail = {}) {
    const event = { at: this.now(), type, ...detail };
    this.state.events.unshift(event);
    this.state.events.length = Math.min(this.state.events.length, MAX_EVENTS);
    console.log(`[tail-sweeper] ${JSON.stringify(event)}`);
    return event;
  }

  freshQuote(side, now = this.now()) {
    const quote = this.quotes[side];
    if (!quote || quote.status !== 'LIVE' || !Number.isFinite(Number(quote.updatedAt))) return null;
    const age = now - Number(quote.updatedAt);
    return age >= 0 && age <= STRATEGY.quoteMaxAgeMs ? quote : null;
  }

  async tick(now = this.now()) {
    if (this.busy) return this.snapshot(now);
    this.busy = true;
    try {
      await this.finishExpiredWindows(now);
      const start = Math.floor(now / STRATEGY.windowMs) * STRATEGY.windowMs;
      let window = this.getOrCreateWindow(start);
      await this.discoverMarket(window, now);
      window = this.currentWindow || window;
      await this.refreshBooks(now);
      this.captureOpeningTwap(window);
      this.evaluateDueCheckpoints(window, now);
      this.scheduleCheckpointTimers(window, now);
      await this.resolvePendingPositions(now);
      this.updateEquityCurve(now);
      this.updateMarketFeedSnapshot();
      this.state.updatedAt = now;
      this.state.status = 'running';
      this.state.statusMessage = this.statusMessage(window, now);
      await this.persist();
    } catch (error) {
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = error?.message || 'The paper bot encountered an update error.';
      this.log('BOT_UPDATE_ERROR', { message: this.state.statusMessage });
      await this.persist();
    } finally {
      this.busy = false;
    }
    return this.snapshot(now);
  }

  getOrCreateWindow(start) {
    let window = this.state.windows.find((item) => Number(item.start) === Number(start));
    if (!window) {
      window = initialWindow(start);
      this.state.windows.push(window);
      this.state.windows = this.state.windows.slice(-MAX_WINDOWS);
      this.log('WINDOW_STARTED', { windowStart: start, windowEnd: window.end });
    }
    this.state.currentWindowStart = start;
    return window;
  }

  async discoverMarket(window, now) {
    if (window.marketId && this.market?.start === window.start) return;
    if (now < this.nextMarketDiscoveryAt) return;
    if (this.market?.start !== window.start) {
      this.closeMarketStream();
      this.market = null;
      this.books = { UP: null, DOWN: null };
      this.quotes = { UP: null, DOWN: null };
      this.nextBookRefreshAt = 0;
    }
    this.nextMarketDiscoveryAt = now + 2000;
    try {
      const market = await this.marketData.getBtcMarket(window.start, STRATEGY.windowMs);
      if (!market) {
        window.status = 'WAITING_FOR_MARKET';
        return;
      }
      const description = String(market.raw?.description || '');
      const resolutionSource = String(market.raw?.resolutionSource || market.raw?.resolution_source || '');
      if (!/chainlink/i.test(description)
        || !/TWAP|time.weighted/i.test(description)
        || !/60s|60.seconds|60-second/i.test(resolutionSource)) {
        window.status = 'UNSUPPORTED_MARKET_RULES';
        window.marketError = 'This strategy requires a BTC market resolved by Chainlink 60-second TWAP.';
        return;
      }
      this.market = market;
      window.marketId = String(market.id || market.conditionId || market.slug);
      window.marketSlug = market.slug || null;
      window.marketTitle = market.title || market.question || market.slug || 'BTC Up/Down';
      window.status = 'MONITORING';
      this.nextMarketDiscoveryAt = 0;
      await this.attachMarket(market, now);
      this.log('MARKET_READY', { marketId: window.marketId, marketSlug: window.marketSlug });
    } catch (error) {
      window.status = 'WAITING_FOR_MARKET';
      window.marketError = error?.message || 'Could not load the BTC window market.';
      this.state.marketFeed.error = window.marketError;
    }
  }

  async attachMarket(market, now) {
    this.closeMarketStream();
    this.books = { UP: null, DOWN: null };
    this.quotes = { UP: null, DOWN: null };
    const sides = ['UP', 'DOWN'];
    const snapshots = await Promise.allSettled(sides.map((side) =>
      this.marketData.getBook(market.tokens[side])));
    for (let index = 0; index < sides.length; index += 1) {
      const result = snapshots[index];
      if (result.status === 'fulfilled') this.applyBook(sides[index], result.value, now);
      else this.state.marketFeed.error = result.reason?.message || `Could not load ${sides[index]} order book.`;
    }
    this.nextBookRefreshAt = now + STRATEGY.bookRefreshMs;
    if (typeof this.marketData.connectMarketStream === 'function') {
      this.marketStream = this.marketData.connectMarketStream(
        sides.map((side) => market.tokens[side]),
        {
          heartbeatMs: 10_000,
          reconnectMinMs: 1000,
          reconnectMaxMs: 15_000,
          onStatus: (status) => {
            this.state.marketFeed = {
              ...this.state.marketFeed,
              clobStatus: status.status,
              clobReconnectCount: status.reconnectCount,
              clobError: status.error || null,
            };
          },
          onMessage: (event) => this.handleMarketMessage(event),
        },
      );
    }
  }

  closeMarketStream() {
    this.marketStream?.close?.();
    this.marketStream = null;
  }

  sideForToken(tokenId) {
    const tokens = this.market?.tokens || {};
    return Object.entries(tokens).find(([, id]) => String(id) === String(tokenId))?.[0] || null;
  }

  applyBook(side, source, now) {
    const book = {
      bids: normalizeLevels(source?.bids, 'bids'),
      asks: normalizeLevels(source?.asks, 'asks'),
      updatedAt: now,
    };
    this.books[side] = book;
    this.quotes[side] = quoteFromBook(book, now);
    this.markPositions(side, now);
    this.requestPendingCheckpointCheck(side, now);
  }

  handleMarketMessage(event) {
    if (Array.isArray(event)) {
      for (const item of event) this.handleMarketMessage(item);
      return;
    }
    if (!event || typeof event !== 'object') return;
    const type = event.event_type || event.eventType;
    if (!type || type === 'PONG') return;
    const now = this.now();
    if (type === 'book') {
      const side = this.sideForToken(event.asset_id || event.assetId);
      if (side) this.applyBook(side, event, now);
      return;
    }
    if (type === 'price_change') {
      const changes = Array.isArray(event.price_changes)
        ? event.price_changes
        : Array.isArray(event.priceChanges) ? event.priceChanges : [];
      for (const change of changes) this.applyPriceChange(change, now);
      return;
    }
    if (type === 'best_bid_ask') {
      const side = this.sideForToken(event.asset_id || event.assetId);
      const quote = side && this.quotes[side];
      if (!quote) return;
      const bestBid = Number(event.best_bid ?? event.bestBid);
      const bestAsk = Number(event.best_ask ?? event.bestAsk);
      if (Number.isFinite(bestBid) && bestBid > 0 && bestBid < 1) quote.bestBid = bestBid;
      if (Number.isFinite(bestAsk) && bestAsk > 0 && bestAsk < 1) quote.bestAsk = bestAsk;
      quote.updatedAt = now;
      this.markPositions(side, now);
      this.requestPendingCheckpointCheck(side, now);
    }
  }

  applyPriceChange(change, now) {
    const side = this.sideForToken(change?.asset_id || change?.assetId);
    const book = side && this.books[side];
    if (!book) return;
    const price = Number(change.price);
    const size = Number(change.size);
    if (!(price > 0 && price < 1) || !Number.isFinite(size)) return;
    const direction = String(change.side || '').toUpperCase();
    const isAsk = ['SELL', 'ASK', 'ASKS'].includes(direction);
    const isBid = ['BUY', 'BID', 'BIDS'].includes(direction);
    const levels = isAsk ? book.asks : isBid ? book.bids : null;
    if (!levels) return;
    const existing = levels.find((level) => Math.abs(level.price - price) < EPSILON);
    if (size <= 0) {
      if (existing) levels.splice(levels.indexOf(existing), 1);
    } else if (existing) {
      existing.size = size;
      existing.availableSize = size;
    } else {
      levels.push({ price, size, availableSize: size });
    }
    levels.sort((a, b) => isAsk ? a.price - b.price : b.price - a.price);
    book.updatedAt = now;
    this.quotes[side] = quoteFromBook(book, now);
    this.markPositions(side, now);
    this.requestPendingCheckpointCheck(side, now);
  }

  recomputeQuote(side, now) {
    const book = this.books[side];
    if (!book) return;
    this.quotes[side] = quoteFromBook(book, now);
    this.markPositions(side, now);
  }

  async refreshBooks(now) {
    if (!this.market || now < this.nextBookRefreshAt) return;
    this.nextBookRefreshAt = now + STRATEGY.bookRefreshMs;
    const sides = ['UP', 'DOWN'];
    const results = await Promise.allSettled(sides.map((side) =>
      this.marketData.getBook(this.market.tokens[side])));
    for (let index = 0; index < sides.length; index += 1) {
      const result = results[index];
      if (result.status === 'fulfilled') this.applyBook(sides[index], result.value, now);
      else this.state.marketFeed.error = result.reason?.message || `Could not refresh ${sides[index]} order book.`;
    }
  }

  captureOpeningTwap(window) {
    if (!window || window.openingTwap != null || !this.market) return;
    const reference = this.priceFeed.twapAt(window.start, STRATEGY.twapWindowMs);
    if (!reference || !Number.isFinite(Number(reference.price))) return;
    window.openingTwap = Number(reference.price);
    window.openingTwapAt = Number(reference.at);
    window.openingTwapSource = reference.source || 'COINBASE_BTC_USD_60S_TWAP_PROXY';
    this.log('OPENING_TWAP_CAPTURED', {
      windowStart: window.start,
      openingTwap: window.openingTwap,
      source: window.openingTwapSource,
    });
  }

  evaluateDueCheckpoints(window, now) {
    if (!window || now >= window.end) return;
    for (const checkpoint of window.checkpoints) {
      if (checkpoint.status === 'WAITING' && now >= checkpoint.dueAt) {
        this.clearCheckpointTimer(window.start, checkpoint.secondsLeft);
        this.executeCheckpoint(window, checkpoint, now);
      } else if (checkpoint.status === 'WAITING_FOR_PRICE') {
        this.tryExecutePendingCheckpoint(window, checkpoint, now);
      }
    }
  }

  requestPendingCheckpointCheck(side, now) {
    if (!this.running) return;
    const window = this.currentWindow;
    if (!window || now >= window.end
      || !window.checkpoints.some((checkpoint) =>
        checkpoint.status === 'WAITING_FOR_PRICE' && checkpoint.side === side)) return;
    void this.evaluatePendingCheckpointSignals(side, now);
  }

  async evaluatePendingCheckpointSignals(side, now) {
    const window = this.currentWindow;
    if (!window || now >= window.end) return;
    const pending = window.checkpoints.filter((checkpoint) =>
      checkpoint.status === 'WAITING_FOR_PRICE' && checkpoint.side === side);
    if (!pending.length) return;

    const ownsLock = !this.busy;
    if (ownsLock) this.busy = true;
    let changed = false;
    try {
      for (const checkpoint of pending) {
        const previousStatus = checkpoint.status;
        const entered = this.tryExecutePendingCheckpoint(window, checkpoint, now);
        changed ||= entered || checkpoint.status !== previousStatus;
      }
      if (changed && ownsLock) {
        this.updateMarketFeedSnapshot();
        this.state.updatedAt = now;
        this.state.status = 'running';
        this.state.statusMessage = this.statusMessage(window, now);
        await this.persist();
      }
    } catch (error) {
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = error?.message || 'A pending price-filtered entry could not be evaluated.';
      this.log('BOT_UPDATE_ERROR', { message: this.state.statusMessage });
      if (ownsLock) await this.persist();
    } finally {
      if (ownsLock) this.busy = false;
    }
  }

  checkpointTimerKey(windowStart, secondsLeft) {
    return `${windowStart}:${secondsLeft}`;
  }

  clearCheckpointTimer(windowStart, secondsLeft) {
    const key = this.checkpointTimerKey(windowStart, secondsLeft);
    const timer = this.checkpointTimers.get(key);
    if (!timer) return;
    this.checkpointClearTimeout(timer);
    this.checkpointTimers.delete(key);
  }

  clearCheckpointTimersForWindow(windowStart) {
    for (const checkpoint of STRATEGY.checkpointsSecondsLeft) {
      this.clearCheckpointTimer(windowStart, checkpoint);
    }
  }

  clearAllCheckpointTimers() {
    for (const timer of this.checkpointTimers.values()) {
      this.checkpointClearTimeout(timer);
    }
    this.checkpointTimers.clear();
  }

  scheduleCheckpointTimer(window, checkpoint, delayMs) {
    const key = this.checkpointTimerKey(window.start, checkpoint.secondsLeft);
    if (this.checkpointTimers.has(key)) return;
    const timer = this.checkpointSetTimeout(
      () => this.runScheduledCheckpoint(window.start, checkpoint.secondsLeft),
      Math.max(0, delayMs),
    );
    timer?.unref?.();
    this.checkpointTimers.set(key, timer);
  }

  scheduleCheckpointTimers(window, now = this.now()) {
    if (!this.running || !window?.marketId || this.market?.start !== window.start
      || !Number.isFinite(Number(window.openingTwap))) return;
    for (const checkpoint of window.checkpoints) {
      if (checkpoint.status !== 'WAITING') {
        this.clearCheckpointTimer(window.start, checkpoint.secondsLeft);
        continue;
      }
      const key = this.checkpointTimerKey(window.start, checkpoint.secondsLeft);
      if (this.checkpointTimers.has(key)) continue;
      this.scheduleCheckpointTimer(window, checkpoint, checkpoint.dueAt - now);
    }
  }

  async runScheduledCheckpoint(windowStart, secondsLeft) {
    const key = this.checkpointTimerKey(windowStart, secondsLeft);
    this.checkpointTimers.delete(key);
    if (!this.running) return;

    const window = this.state.windows.find((item) => Number(item.start) === Number(windowStart));
    const checkpoint = window?.checkpoints.find((item) => item.secondsLeft === secondsLeft);
    if (!window || window.closedAt || !checkpoint || checkpoint.status !== 'WAITING') return;

    const now = this.now();
    if (now >= window.end) return;
    if (now < checkpoint.dueAt) {
      this.scheduleCheckpointTimer(window, checkpoint, checkpoint.dueAt - now);
      return;
    }
    if (this.busy) {
      this.scheduleCheckpointTimer(window, checkpoint, CHECKPOINT_BUSY_RETRY_MS);
      return;
    }

    this.busy = true;
    try {
      this.executeCheckpoint(window, checkpoint, now);
      this.updateMarketFeedSnapshot();
      this.state.updatedAt = now;
      this.state.status = 'running';
      this.state.statusMessage = this.statusMessage(window, now);
      await this.persist();
    } catch (error) {
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = error?.message || 'The scheduled checkpoint could not be evaluated.';
      this.log('BOT_UPDATE_ERROR', { message: this.state.statusMessage });
      await this.persist();
    } finally {
      this.busy = false;
    }
  }

  executeCheckpoint(window, checkpoint, now) {
    checkpoint.evaluatedAt = now;
    checkpoint.secondsRemainingAtDecision = Math.max(0, (window.end - now) / 1000);
    if (!window.marketId || !this.market) {
      this.skipCheckpoint(window, checkpoint, 'SKIPPED_NO_MARKET', 'The BTC market was unavailable at this checkpoint.');
      return;
    }
    if (!Number.isFinite(Number(window.openingTwap))) {
      this.skipCheckpoint(window, checkpoint, 'SKIPPED_NO_OPENING_TWAP', 'No valid 60-second Coinbase TWAP was captured at window open.');
      return;
    }
    const currentTwap = this.priceFeed.twapAt(now, STRATEGY.twapWindowMs);
    if (!currentTwap || !Number.isFinite(Number(currentTwap.price))) {
      this.skipCheckpoint(window, checkpoint, 'SKIPPED_NO_CURRENT_TWAP', 'Current 60-second Coinbase TWAP is missing or stale.');
      return;
    }
    checkpoint.signalTwap = Number(currentTwap.price);
    checkpoint.signalAt = Number(currentTwap.at);
    checkpoint.signalSource = currentTwap.source || 'COINBASE_BTC_USD_60S_TWAP_PROXY';
    checkpoint.openingTwap = window.openingTwap;
    checkpoint.side = checkpoint.signalTwap >= window.openingTwap ? 'UP' : 'DOWN';
    checkpoint.priceThreshold = STRATEGY.checkpointPriceCaps[checkpoint.secondsLeft];
    checkpoint.status = 'WAITING_FOR_PRICE';
    checkpoint.reason = `Waiting for ${checkpoint.side} best ask below $${checkpoint.priceThreshold.toFixed(2)}.`;
    this.log('CHECKPOINT_SIGNAL_CAPTURED', {
      windowStart: window.start,
      secondsLeft: checkpoint.secondsLeft,
      side: checkpoint.side,
      signalTwap: checkpoint.signalTwap,
      priceThreshold: checkpoint.priceThreshold,
    });
    this.tryExecutePendingCheckpoint(window, checkpoint, now);
  }

  tryExecutePendingCheckpoint(window, checkpoint, now) {
    if (!window || now >= window.end || checkpoint.status !== 'WAITING_FOR_PRICE') return false;
    const threshold = Number(checkpoint.priceThreshold
      ?? STRATEGY.checkpointPriceCaps[checkpoint.secondsLeft]);
    const quote = this.freshQuote(checkpoint.side, now);
    if (!quote || !Number.isFinite(Number(quote.bestAsk))) {
      checkpoint.reason = `Waiting for a fresh ${checkpoint.side} best ask below $${threshold.toFixed(2)}.`;
      return false;
    }
    if (!(Number(quote.bestAsk) < threshold)) {
      checkpoint.reason = `Waiting for ${checkpoint.side} best ask below $${threshold.toFixed(2)} (now $${Number(quote.bestAsk).toFixed(2)}).`;
      return false;
    }
    const book = this.books[checkpoint.side];
    if (!book || now - Number(book.updatedAt) > STRATEGY.quoteMaxAgeMs) {
      checkpoint.reason = `Price qualifies; waiting for fresh ${checkpoint.side} ask depth at or below $${threshold.toFixed(2)}.`;
      return false;
    }
    const topAsk = book.asks[0];
    if (!topAsk || Math.abs(Number(topAsk.price) - Number(quote.bestAsk)) > EPSILON) {
      checkpoint.reason = 'Price qualifies; waiting for executable depth to match the best ask.';
      return false;
    }
    if (!book.asks.some((level) =>
      Number(level.price) <= threshold && Number(level.availableSize ?? level.size) > EPSILON)) {
      checkpoint.reason = `Price qualifies; waiting for visible ask depth at or below $${threshold.toFixed(2)}.`;
      return false;
    }
    const budget = Math.min(STRATEGY.stakePerEntry, Math.max(0, Number(this.state.account.cash) || 0));
    if (!(budget > EPSILON)) {
      this.skipCheckpoint(window, checkpoint, 'SKIPPED_NO_CASH', 'No demo cash remained for this $25 entry.');
      return true;
    }
    const order = this.sweepAsks(window, checkpoint, book, budget, now, threshold);
    this.recomputeQuote(checkpoint.side, now);
    if (order.filledShares <= EPSILON) {
      checkpoint.reason = `No executable ask size was available at or below $${threshold.toFixed(2)}; signal remains pending.`;
      return false;
    }
    this.state.orders.unshift(order);
    this.state.orders.length = Math.min(this.state.orders.length, MAX_ORDERS);
    checkpoint.orderId = order.id;
    checkpoint.status = order.status === 'FILLED' ? 'FILLED' : order.status;
    checkpoint.entryAt = now;
    checkpoint.reason = order.status === 'PARTIALLY_FILLED'
      ? `Partially filled at or below $${threshold.toFixed(2)}; remaining size was unavailable under the cap.`
      : null;
    const totalCost = order.grossCost + order.fees;
    const position = {
      id: `tail-position-${window.start}-${checkpoint.secondsLeft}`,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side: checkpoint.side,
      checkpointSecondsLeft: checkpoint.secondsLeft,
      status: 'OPEN',
      shares: order.filledShares,
      remainingShares: order.filledShares,
      grossEntryCost: order.grossCost,
      entryFees: order.fees,
      totalCost,
      remainingCostBasis: totalCost,
      averageEntryPrice: order.grossCost / order.filledShares,
      effectiveAverageCost: totalCost / order.filledShares,
      openedAt: now,
      updatedAt: now,
      fills: order.fills.map((fill) => ({ ...fill })),
      markBid: quote.bestBid ?? null,
      markUpdatedAt: quote.updatedAt,
      resolutionWinner: null,
      realizedPnl: 0,
      settledAt: null,
    };
    this.state.positions.unshift(position);
    checkpoint.positionId = position.id;
    order.positionId = position.id;
    this.state.account.cash -= totalCost;
    this.state.account.entryCost += order.grossCost;
    this.state.account.totalFees += order.fees;
    this.markPositions(checkpoint.side, now);
    this.log('TAKER_ENTRY_FILLED', {
      orderId: order.id,
      positionId: position.id,
      windowStart: window.start,
      secondsLeft: checkpoint.secondsLeft,
      side: checkpoint.side,
      priceCap: threshold,
      shares: order.filledShares,
      averageAsk: order.grossCost / order.filledShares,
      grossCost: order.grossCost,
      fees: order.fees,
      allInCost: totalCost,
      openingTwap: window.openingTwap,
      currentTwap: checkpoint.signalTwap,
    });
    return true;
  }

  skipCheckpoint(window, checkpoint, status, reason) {
    checkpoint.status = status;
    checkpoint.reason = reason;
    this.log('CHECKPOINT_SKIPPED', {
      windowStart: window.start,
      secondsLeft: checkpoint.secondsLeft,
      status,
      reason,
    });
  }

  sweepAsks(window, checkpoint, book, budget, now, maxPrice = Infinity) {
    const id = `tail-order-${window.start}-${checkpoint.secondsLeft}`;
    const feeRate = feeRateForMarket(this.market);
    let remainingBudget = budget;
    let filledShares = 0;
    let grossCost = 0;
    let fees = 0;
    const fills = [];
    for (const level of book.asks) {
      if (remainingBudget <= EPSILON) break;
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      if (price > maxPrice) break;
      if (!(price > 0 && price < 1) || !(available > EPSILON)) continue;
      const feePerShare = feeRate * price * (1 - price);
      const allInPerShare = price + feePerShare;
      const shares = roundShares(Math.min(available, remainingBudget / allInPerShare));
      if (!(shares > EPSILON)) continue;
      const levelGross = shares * price;
      const levelFee = shares * feePerShare;
      const fillCost = levelGross + levelFee;
      fills.push({ price, shares, grossCost: levelGross, fees: levelFee, at: now });
      filledShares += shares;
      grossCost += levelGross;
      fees += levelFee;
      remainingBudget -= fillCost;
      level.availableSize = Math.max(0, available - shares);
      level.size = Math.max(0, Number(level.size) - shares);
    }
    return {
      id,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      checkpointSecondsLeft: checkpoint.secondsLeft,
      side: checkpoint.side,
      maxFillPrice: Number.isFinite(maxPrice) ? maxPrice : null,
      type: 'TAKER_SWEEP',
      status: filledShares <= EPSILON ? 'NO_FILL'
        : remainingBudget > 0.01 ? 'PARTIALLY_FILLED' : 'FILLED',
      requestedStake: budget,
      feeRate,
      requestedShares: filledShares,
      filledShares,
      averageFillPrice: filledShares > EPSILON ? grossCost / filledShares : null,
      grossCost,
      fees,
      totalCost: grossCost + fees,
      remainingBudget: Math.max(0, remainingBudget),
      fills,
      createdAt: now,
      lastFillAt: filledShares > EPSILON ? now : null,
    };
  }

  async finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (window.closedAt || now < window.end) continue;
      this.clearCheckpointTimersForWindow(window.start);
      for (const position of this.state.positions.filter((item) =>
        item.windowStart === window.start && item.status === 'OPEN')) {
        position.status = 'PENDING_RESOLUTION';
        position.pendingResolutionSince = now;
        position.markBid = null;
        position.markUpdatedAt = null;
        position.updatedAt = now;
        this.log('POSITION_HELD_TO_RESOLUTION', {
          positionId: position.id,
          side: position.side,
          shares: position.remainingShares,
          windowStart: window.start,
        });
      }
      for (const checkpoint of window.checkpoints) {
        if (['WAITING', 'WAITING_FOR_PRICE'].includes(checkpoint.status)) {
          checkpoint.status = 'MISSED_WINDOW_END';
          checkpoint.reason = 'The 5-minute market closed before this checkpoint could enter.';
        }
      }
      window.closedAt = now;
      const hasPositions = this.state.positions.some((position) => position.windowStart === window.start);
      window.status = hasPositions ? 'WAITING_FOR_RESOLUTION' : 'WINDOW_ENDED';
    }
  }

  async resolvePendingPositions(now) {
    const due = this.state.positions.filter((position) =>
      position.status === 'PENDING_RESOLUTION'
      && position.marketId
      && !this.resolutionInFlight.has(position.marketId)
      && now - (this.resolutionAttempts.get(position.marketId) || 0) >= STRATEGY.resolutionPollMs);
    const marketIds = [...new Set(due.map((position) => position.marketId))];
    for (const marketId of marketIds) {
      this.resolutionAttempts.set(marketId, now);
      this.resolutionInFlight.add(marketId);
    }
    await Promise.all(marketIds.map(async (marketId) => {
      try {
        const market = await this.marketData.getMarket(marketId);
        const winner = this.marketData.resolvedWinner(market);
        if (!winner) return;
        for (const position of this.state.positions.filter((item) =>
          item.status === 'PENDING_RESOLUTION' && item.marketId === marketId)) {
          this.finalizePosition(position, winner, now);
        }
        this.resolutionAttempts.delete(marketId);
      } catch (error) {
        this.state.marketFeed.error = error?.message || 'Could not read official market resolution.';
      } finally {
        this.resolutionInFlight.delete(marketId);
      }
    }));
  }

  finalizePosition(position, winner, now) {
    const won = position.side === winner;
    const payout = won ? Number(position.remainingShares) : 0;
    const pnl = payout - Number(position.remainingCostBasis);
    position.resolutionWinner = winner;
    position.settledAt = now;
    position.updatedAt = now;
    position.realizedPnl += pnl;
    position.settlementProceeds = payout;
    position.status = won ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
    position.remainingShares = 0;
    position.remainingCostBasis = 0;
    this.state.account.cash += payout;
    this.state.account.realizedPnl += pnl;
    this.state.tradeCounter += 1;
    const trade = {
      id: `tail-trade-${this.state.tradeCounter}`,
      positionId: position.id,
      orderId: this.state.orders.find((order) => order.positionId === position.id)?.id || null,
      windowStart: position.windowStart,
      marketId: position.marketId,
      marketSlug: position.marketSlug,
      checkpointSecondsLeft: position.checkpointSecondsLeft,
      side: position.side,
      winner,
      outcome: won ? 'WIN' : 'LOSS',
      shares: position.shares,
      averageEntryPrice: position.averageEntryPrice,
      grossEntryCost: position.grossEntryCost,
      fees: position.entryFees,
      totalCost: position.totalCost,
      payout,
      realizedPnl: pnl,
      openedAt: position.openedAt,
      closedAt: now,
    };
    this.state.trades.unshift(trade);
    this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);
    const window = this.state.windows.find((item) => item.start === position.windowStart);
    if (window) {
      window.winner = winner;
      if (this.state.positions.every((item) => item.windowStart !== window.start
        || !['OPEN', 'PENDING_RESOLUTION'].includes(item.status))) {
        window.status = 'SETTLED';
      }
    }
    this.updateLossStreak(pnl);
    this.trimClosedPositions();
    this.log(won ? 'POSITION_RESOLVED_WIN' : 'POSITION_RESOLVED_LOSS', {
      positionId: position.id,
      side: position.side,
      winner,
      shares: trade.shares,
      payout,
      fees: trade.fees,
      realizedPnl: pnl,
    });
  }

  updateLossStreak(realizedPnl) {
    const current = Number(this.state.lossStreak?.current) || 0;
    const highest = Number(this.state.lossStreak?.highest) || 0;
    if (Number(realizedPnl) < -EPSILON) {
      this.state.lossStreak = { current: current + 1, highest: Math.max(highest, current + 1) };
    } else {
      this.state.lossStreak = { current: 0, highest };
    }
  }

  trimClosedPositions() {
    if (this.state.positions.length <= MAX_POSITIONS) return;
    const active = this.state.positions.filter((position) =>
      ['OPEN', 'PENDING_RESOLUTION'].includes(position.status));
    const closed = this.state.positions.filter((position) =>
      !['OPEN', 'PENDING_RESOLUTION'].includes(position.status));
    this.state.positions = [...active, ...closed.slice(0, Math.max(0, MAX_POSITIONS - active.length))];
  }

  markPositions(side, now) {
    const quote = this.quotes[side];
    if (!quote) return;
    for (const position of this.state.positions) {
      if (position.side !== side || position.windowStart !== this.market?.start || position.status !== 'OPEN') continue;
      position.markBid = quote.bestBid;
      position.markUpdatedAt = now;
      position.updatedAt = now;
    }
  }

  updateEquityCurve(now) {
    if (now - Number(this.state.lastEquitySampleAt || 0) < STRATEGY.equitySampleMs
      && this.state.equityCurve.length > 0) return;
    this.state.equityCurve.push({
      at: now,
      equity: STRATEGY.startingCapital + Number(this.state.account.realizedPnl || 0),
    });
    this.state.equityCurve = this.state.equityCurve.slice(-MAX_EQUITY_POINTS);
    this.state.lastEquitySampleAt = now;
  }

  updateMarketFeedSnapshot() {
    const feed = this.priceFeed.snapshot?.() || {};
    this.state.marketFeed = {
      ...this.state.marketFeed,
      status: feed.status || 'WAITING',
      source: feed.source || 'Coinbase BTC-USD trades (proxy, not Chainlink)',
      connectedAt: feed.connectedAt ?? null,
      reconnectCount: feed.reconnectCount ?? 0,
      sampleCount: feed.sampleCount ?? 0,
      lastTradeAt: feed.lastTradeAt ?? null,
      lastTradeAgeMs: feed.lastTradeAgeMs ?? null,
      lastPrice: feed.lastPrice ?? null,
      error: feed.error || this.state.marketFeed.error || null,
    };
  }

  statusMessage(window, now) {
    if (!window?.marketId) return 'Waiting for Polymarket to publish this BTC 5-minute market.';
    if (this.priceFeed.snapshot?.().status !== 'CONNECTED') {
      return 'Waiting for the Coinbase BTC-USD proxy stream; entries require a fresh 60-second TWAP.';
    }
    const waitingForPrice = window.checkpoints.filter((checkpoint) => checkpoint.status === 'WAITING_FOR_PRICE');
    if (waitingForPrice.length) {
      const checkpoint = waitingForPrice[0];
      return `${waitingForPrice.length} signalled checkpoint(s) remain valid while waiting for the ${checkpoint.side} ask to fall below $${Number(checkpoint.priceThreshold).toFixed(2)}.`;
    }
    const waiting = window.checkpoints.filter((checkpoint) => checkpoint.status === 'WAITING');
    if (waiting.length) {
      const next = waiting[0];
      return `Monitoring the 60-second TWAP. Next independent $25 entry check is ${next.secondsLeft} seconds before window end.`;
    }
    return `All checkpoints for this window were evaluated. ${Math.max(0, Math.ceil((window.end - now) / 1000))} seconds remain.`;
  }

  async persist() {
    if (!this.store) return;
    try {
      this.state.persistence.enabled = true;
      this.state.persistence.error = null;
      await this.store.save(this.state);
      this.state.persistence.lastSavedAt = this.now();
      this.persistenceError = null;
    } catch (error) {
      this.persistenceError = error?.message || 'Paper ledger could not be saved.';
      this.state.persistence.error = this.persistenceError;
      this.log('PERSISTENCE_ERROR', { message: this.persistenceError });
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.priceFeed.start?.();
    const loop = async () => {
      if (!this.running) return;
      const startedAt = this.now();
      await this.tick(startedAt);
      if (this.running) {
        const delay = Math.max(100, this.pollIntervalMs - (this.now() - startedAt));
        this.timer = setTimeout(() => void loop(), delay);
        this.timer.unref?.();
      }
    };
    void loop();
  }

  async stopAndFlush() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.clearAllCheckpointTimers();
    this.closeMarketStream();
    this.priceFeed.stop?.();
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 10));
    await this.persist();
  }

  snapshot(now = this.now()) {
    const currentWindow = this.currentWindow;
    const activePositions = this.state.positions.filter((position) =>
      ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
      && Number(position.remainingShares) > EPSILON);
    const floatingPnl = activePositions.reduce((sum, position) => {
      const quote = position.windowStart === currentWindow?.start
        ? this.freshQuote(position.side, now) : null;
      const bid = Number(quote?.bestBid);
      if (position.status !== 'OPEN' || !Number.isFinite(bid)) return sum;
      return sum + bid * position.remainingShares - position.remainingCostBasis;
    }, 0);
    const unmarkedPositions = activePositions.filter((position) =>
      position.status !== 'OPEN'
      || position.windowStart !== currentWindow?.start
      || !this.freshQuote(position.side, now));
    const quotes = Object.fromEntries(['UP', 'DOWN'].map((side) => {
      const quote = this.freshQuote(side, now);
      return [side, quote ? {
        status: quote.status,
        bestBid: quote.bestBid,
        bidSize: quote.bidSize,
        bestAsk: quote.bestAsk,
        askSize: quote.askSize,
        updatedAt: quote.updatedAt,
        ageMs: Math.max(0, now - quote.updatedAt),
      } : { status: 'STALE_OR_MISSING', bestBid: null, bestAsk: null, updatedAt: null, ageMs: null }];
    }));
    const currentTwap = currentWindow ? this.priceFeed.twapAt(now, STRATEGY.twapWindowMs) : null;
    const closedCapital = STRATEGY.startingCapital + Number(this.state.account.realizedPnl || 0);
    return {
      now,
      mode: 'PAPER ONLY',
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.persistenceError,
      strategy: {
        ...STRATEGY,
        signalSource: 'Coinbase BTC-USD 60-second time-weighted average (proxy; not Chainlink)',
        execution: 'Paper taker sweep of visible Polymarket asks; no live orders.',
      checkpointBehavior: 'At 120/60/30 seconds left, the signalled side waits for its best ask below $0.50/$0.60/$0.70; each $25 taker sweep is capped at that checkpoint price.',
        settlement: 'Positions are held to the Polymarket market resolution; no take-profit or stop-loss.',
        feeModel: `Gamma market fee schedule when available; ${STRATEGY.feeFormula}.`,
      },
      account: {
        startingCapital: STRATEGY.startingCapital,
        cash: this.state.account.cash,
        closedCapital,
        realizedPnl: this.state.account.realizedPnl,
        floatingPnl,
        estimatedEquity: unmarkedPositions.length ? null : this.state.account.cash
          + activePositions.reduce((sum, position) => {
            if (position.status !== 'OPEN') return sum;
            const quote = position.windowStart === currentWindow?.start
              ? this.freshQuote(position.side, now) : null;
            return sum + (Number(quote?.bestBid) || 0) * position.remainingShares;
          }, 0),
        equityKnown: unmarkedPositions.length === 0,
        unmarkedPositions: unmarkedPositions.length,
        openPositions: activePositions.length,
        totalTrades: this.state.trades.length,
        wins: this.state.trades.filter((trade) => Number(trade.realizedPnl) > 0).length,
        losses: this.state.trades.filter((trade) => Number(trade.realizedPnl) < 0).length,
        totalFees: this.state.account.totalFees,
      },
      lossStreak: { ...this.state.lossStreak },
      currentWindow: currentWindow ? {
        ...currentWindow,
        elapsedMs: Math.max(0, now - currentWindow.start),
        secondsRemaining: Math.max(0, Math.ceil((currentWindow.end - now) / 1000)),
        currentTwap: currentTwap?.price ?? null,
        currentTwapAt: currentTwap?.at ?? null,
        currentTwapSource: currentTwap?.source ?? null,
        predictedSide: currentWindow.openingTwap != null && currentTwap
          ? (currentTwap.price >= currentWindow.openingTwap ? 'UP' : 'DOWN') : null,
        quotes,
      } : null,
      marketFeed: { ...this.state.marketFeed },
      positions: activePositions.map((position) => ({ ...position })),
      orders: this.state.orders.slice(0, 100),
      trades: this.state.trades.slice(0, 100),
      equityCurve: this.state.equityCurve.slice(-500),
      historyReset: { ...this.state.historyReset },
      persistence: {
        enabled: Boolean(this.store),
        error: this.persistenceError,
        lastSavedAt: this.state.persistence.lastSavedAt,
      },
      events: this.state.events.slice(0, 30),
    };
  }
}

module.exports = {
  TailSweeperBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAMES,
  initialState,
  feeRateForMarket,
  quoteFromBook,
  normalizeLevels,
  roundShares,
};
