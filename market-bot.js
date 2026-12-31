'use strict';

// Polymarket BTC window discovery, order books, resolution and persistence.
const defaultMarketData = require('./wick-market-data');

const STRATEGY = Object.freeze({ quoteMaxAgeMs: 10_000, bookRefreshMs: 5000, resolutionPollMs: 5000 });
const EPSILON = 1e-8;
const MAX_EVENTS = 120;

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

class MarketBot {
  constructor({
    marketData = defaultMarketData,
    store = null,
    now = Date.now,
    pollIntervalMs = 500,
    windowMs,
  } = {}) {
    this.marketData = marketData;
    this.store = store;
    this.now = now;
    this.pollIntervalMs = pollIntervalMs;
    this.windowMs = Number(windowMs);
    this.market = null;
    this.books = { UP: null, DOWN: null };
    this.quotes = { UP: null, DOWN: null };
    this.marketStream = null;
    this.streamMarketId = null;
    this.nextMarketDiscoveryAt = 0;
    this.marketDiscoveryFailures = 0;
    this.nextBookRefreshAt = 0;
    this.resolutionAttempts = new Map();
    this.resolutionInFlight = new Set();
    this.running = false;
    this.busy = false;
    this.timer = null;
    this.saveChain = Promise.resolve();
    this.persistenceError = null;
  }

  get currentWindow() {
    const start = Number(this.state.currentWindowStart);
    return this.state.windows.find((window) => Number(window.start) === start) || null;
  }

  log(type, detail = {}) {
    const event = { at: this.now(), type, ...detail };
    this.state.events.unshift(event);
    this.state.events.length = Math.min(this.state.events.length, MAX_EVENTS);
    console.log(`[btc-paper] ${JSON.stringify(event)}`);
    return event;
  }

  freshQuote(side, now = this.now()) {
    const quote = this.quotes[side];
    if (!quote || quote.status !== 'LIVE' || !Number.isFinite(Number(quote.updatedAt))) return null;
    const age = now - Number(quote.updatedAt);
    return age >= 0 && age <= STRATEGY.quoteMaxAgeMs ? quote : null;
  }

  async discoverMarket(window, now) {
    if (window.marketId && this.market?.start === window.start) return;
    if (now < this.nextMarketDiscoveryAt) return;
    this.nextMarketDiscoveryAt = now + 2000;
    try {
      const market = await this.marketData.getBtcMarket(window.start, this.windowMs);
      if (!market) {
        window.status = 'WAITING_FOR_MARKET';
        return;
      }
      this.market = market;
      window.marketId = String(market.id || market.conditionId || market.slug);
      window.marketSlug = market.slug || null;
      window.marketTitle = market.title || market.question || market.slug || 'BTC Up/Down';
      window.status = 'MARKET_READY';
      this.nextMarketDiscoveryAt = 0;
      this.marketDiscoveryFailures = 0;
      await this.attachMarket(market, now);
      this.log('MARKET_READY', { marketId: window.marketId, marketSlug: window.marketSlug });
    } catch (error) {
      window.status = 'WAITING_FOR_MARKET';
      window.marketError = error?.message || 'Could not load the BTC window market.';
      this.state.marketFeed.error = window.marketError;
      if (Number(error?.status) === 429) {
        this.marketDiscoveryFailures = Math.min(this.marketDiscoveryFailures + 1, 6);
        const backoffMs = Math.min(60_000, 2_000 * (2 ** (this.marketDiscoveryFailures - 1)));
        this.nextMarketDiscoveryAt = now + Math.max(backoffMs, Number(error?.retryAfterMs) || 0);
      } else {
        this.marketDiscoveryFailures = 0;
        this.nextMarketDiscoveryAt = now + 2_000;
      }
    }
  }

  async attachMarket(market, now) {
    this.closeMarketStream();
    this.books = { UP: null, DOWN: null };
    this.quotes = { UP: null, DOWN: null };
    this.streamMarketId = String(market.id || market.conditionId || market.slug);
    const sides = ['UP', 'DOWN'];
    const snapshots = await Promise.allSettled(sides.map((side) =>
      this.marketData.getBook(market.tokens[side])));
    for (let index = 0; index < sides.length; index += 1) {
      const side = sides[index];
      const result = snapshots[index];
      if (result.status === 'fulfilled') {
        this.applyBook(side, result.value, now);
      } else {
        this.state.marketFeed.error = result.reason?.message || `Could not load ${side} order book.`;
      }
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
              ...status,
              connectedAt: status.status === 'CONNECTED' ? this.now() : this.state.marketFeed.connectedAt,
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
    this.streamMarketId = null;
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
    this.state.marketFeed.lastMessageAt = now;
    this.state.marketFeed.error = null;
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
      return;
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
  }

  async refreshBooks(now) {
    if (!this.market || now < this.nextBookRefreshAt) return;
    this.nextBookRefreshAt = now + STRATEGY.bookRefreshMs;
    const sides = ['UP', 'DOWN'];
    const results = await Promise.allSettled(sides.map((side) =>
      this.marketData.getBook(this.market.tokens[side])));
    for (let index = 0; index < sides.length; index += 1) {
      const side = sides[index];
      const result = results[index];
      if (result.status === 'fulfilled') {
        this.applyBook(side, result.value, now);
      } else {
        this.state.marketFeed.error = result.reason?.message || `Could not refresh ${side} order book.`;
      }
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
          this.finalizePositionResolution(position, winner, now);
        }
        this.resolutionAttempts.delete(marketId);
      } catch (error) {
        this.state.marketFeed.error = error?.message || 'Could not read official market resolution.';
      } finally {
        this.resolutionInFlight.delete(marketId);
      }
    }));
  }

  async persist() {
    if (!this.store) return;
    this.state.persistence.enabled = true;
    this.state.persistence.error = null;
    const payload = JSON.parse(JSON.stringify(this.state));
    const write = this.saveChain.then(() => this.store.save(payload));
    this.saveChain = write.catch(() => {});
    try {
      await write;
      this.persistenceError = null;
      this.state.persistence.error = null;
      this.state.persistence.lastSavedAt = this.now();
    } catch (error) {
      this.persistenceError = error?.message || 'Paper ledger save failed.';
      this.state.persistence.error = this.persistenceError;
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = `Paper ledger save failed: ${this.persistenceError}`;
      throw error;
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      await this.tick(this.now());
      if (this.running) {
        this.timer = setTimeout(loop, this.pollIntervalMs);
        this.timer.unref?.();
      }
    };
    void loop();
  }

  async stopAndFlush() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.closeMarketStream();
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 10));
    await this.persist();
  }

}

module.exports = { MarketBot };
