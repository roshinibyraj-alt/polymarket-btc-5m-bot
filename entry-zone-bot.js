'use strict';

// Paper-only BTC five-minute scheduled BTC-confirmed side strategy.
const { MarketBot } = require('./market-bot');

const FALLBACK_TAKER_FEE_RATE = 0.05;

function feeScheduleFor(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate ?? market?.takerFeeRate);
  const exponent = Number(market?.feeSchedule?.exponent ?? 1);
  return {
    rate: Number.isFinite(rate) && rate >= 0 ? rate : FALLBACK_TAKER_FEE_RATE,
    exponent: Number.isFinite(exponent) && exponent >= 0 ? exponent : 1,
  };
}

function takerFeePerShare(price, schedule) {
  return price > 0 && price < 1 ? schedule.rate * Math.pow(price * (1 - price), schedule.exponent) : 0;
}

const WINDOW_MS = 300_000;
const SHARES = 300;
const STARTING_CAPITAL = 10_000;
const ENTRY_MIN = 0.20;
const ENTRY_MAX = 0.40;
const ENTRY_DELAY_MS = 180_000;
const ENTRY_INTERVAL_MS = 15_000;
const EPS = 1e-8;
const SIDES = ['UP', 'DOWN'];
const MAX_TRADES = 5000;
const MAX_WINDOWS = 300;
const MAX_POSITIONS = 500;
const MAX_EQUITY_POINTS = MAX_TRADES + 1;
const MAX_FILLED_ENTRIES_PER_WINDOW = 3;
const ENTRY_SLOTS_PER_WINDOW = (WINDOW_MS - ENTRY_DELAY_MS) / ENTRY_INTERVAL_MS;
const BTC_MOMENTUM_WINDOW_MS = 120_000;
const BTC_MAX_SAMPLE_AGE_MS = 5000;
const BTC_MIN_CONFIRMATION_BPS = 5;
const BTC_CONFIRMATION_SLOTS = 2;
const OPEN_REFERENCE_CAPTURE_WINDOW_MS = 60_000;
const OPEN_REFERENCE_RETRY_MS = 5000;

const STRATEGY = Object.freeze({
  id: 'polymarket-btc5m-btc-confirmed-side-15s-paper-v3',
  name: 'BTC 5m · BTC-confirmed cheap-side entries',
  mode: 'PAPER ONLY',
  signalSource: 'Polymarket CLOB signal + BTC/USD reference and momentum',
  orderType: 'PAPER_TAKER_MARKET',
  shares: SHARES,
  startingCapital: STARTING_CAPITAL,
  entryMin: ENTRY_MIN,
  entryMax: ENTRY_MAX,
  entryDelayMs: ENTRY_DELAY_MS,
  entryIntervalMs: ENTRY_INTERVAL_MS,
  entrySlotsPerWindow: ENTRY_SLOTS_PER_WINDOW,
  maxFilledEntriesPerWindow: MAX_FILLED_ENTRIES_PER_WINDOW,
  btcPriceSource: 'Coinbase BTC-USD trades compared with Polymarket Chainlink opening reference',
  btcMomentumWindowMs: BTC_MOMENTUM_WINDOW_MS,
  btcMinimumConfirmationBps: BTC_MIN_CONFIRMATION_BPS,
  consecutiveConfirmationSlots: BTC_CONFIRMATION_SLOTS,
  entryRule: 'Starting at 3:00 elapsed, open a signal block every 15 seconds through 4:45. A cheaper UP/DOWN ask strictly between $0.20 and $0.40 arms the block. Buy 300 shares of the side indicated by BTC only when Coinbase BTC-USD is at least 5 bps from the official Chainlink opening reference and its rolling 120-second move is at least 5 bps in the same direction. Require the same BTC side on two consecutive 15-second signal blocks. If BTC confirms the cheap signal, buy the signalled side; if BTC confirms the opposite side, buy the opposite. Skip flat, conflicting, stale, or unconfirmed signals. Allow at most three filled entries per window.',
  exitRule: 'No take-profit or stop-loss. Hold filled shares to official market resolution, where a winning share pays $1 and a losing share pays $0. Estimated Polymarket taker fees apply to buys.',
  paperOnly: true,
  liveOrderSubmission: false,
});

const round = (value, places = 6) => {
  const scale = 10 ** places;
  return Math.round((Number(value) + Number.EPSILON) * scale) / scale;
};

function newAccount() {
  return {
    startingCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    realizedPnl: 0,
    fees: 0,
    entries: 0,
    wins: 0,
    losses: 0,
    stops: 0,
    settlements: 0,
  };
}

function createState(now) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    historyResetId: 'btc5m-btc-confirmed-side-reset-20270102-v1',
    createdAt: now,
    updatedAt: now,
    status: 'running',
    statusMessage: 'Waiting for the next BTC five-minute market.',
    account: newAccount(),
    currentWindowStart: null,
    windows: [],
    positions: [],
    trades: [],
    equityCurve: [{ at: now, equity: STARTING_CAPITAL }],
    peakEquity: STARTING_CAPITAL,
    maxDrawdown: 0,
    maxDrawdownPercent: 0,
    equityHistoryComplete: true,
    events: [],
    marketFeed: { status: 'WAITING', lastMessageAt: null, error: null },
    persistence: { enabled: false, error: null, lastSavedAt: null },
  };
}

class BtcEntryZoneBot extends MarketBot {
  constructor(options = {}) {
    super({ ...options, windowMs: WINDOW_MS, pollIntervalMs: options.pollIntervalMs || 500 });
    this.state = createState(this.now());
    this.btcFeed = options.btcFeed || null;
    this.dirty = true;
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
        || !Number.isFinite(Number(saved.account?.cash))) {
        throw new Error('The saved ledger does not match the entry-zone strategy; it was left untouched.');
      }
      this.state = saved;
    }
    this.state.status = 'running';
    this.state.persistence = { ...this.state.persistence, enabled: Boolean(this.store), error: null };
    this.ensureEquityHistory();
    await this.persist();
    return this;
  }

  async discoverMarket(window, now) {
    await super.discoverMarket(window, now);
    if (!window.marketId || Number(this.market?.start) !== Number(window.start)
      || window.openingReference
      || window.openingReferenceStatus === 'UNAVAILABLE') return;

    if (now > Number(window.start) + OPEN_REFERENCE_CAPTURE_WINDOW_MS) {
      if (window.openingReferenceStatus !== 'UNAVAILABLE') {
        window.openingReferenceStatus = 'UNAVAILABLE';
        window.openingReferenceError = 'The official BTC opening reference was not captured within the first minute.';
        window.sideConfirmation = null;
        this.dirty = true;
      }
      return;
    }
    if (now < Number(window.nextOpeningReferenceAttemptAt || 0)) return;
    window.nextOpeningReferenceAttemptAt = now + OPEN_REFERENCE_RETRY_MS;

    if (typeof this.marketData.getBtcPriceToBeat !== 'function') {
      window.openingReferenceStatus = 'UNAVAILABLE';
      window.openingReferenceError = 'The market data source does not provide an official BTC opening reference.';
      window.sideConfirmation = null;
      this.dirty = true;
      return;
    }
    try {
      const reference = await this.marketData.getBtcPriceToBeat(this.market, now);
      const price = Number(reference?.price);
      const referenceTimestamp = Number(reference?.referenceTimestamp);
      if (!(price > 0) || !Number.isFinite(referenceTimestamp)
        || referenceTimestamp !== Number(window.start)) {
        throw new Error('The returned BTC reference does not match this market window.');
      }
      window.openingReference = {
        price,
        at: Number(reference.at) || now,
        referenceTimestamp,
        source: reference.source || 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
      };
      window.openingReferenceStatus = 'READY';
      window.openingReferenceError = null;
      this.dirty = true;
      this.log('BTC_REFERENCE_CAPTURED', {
        windowStart: window.start,
        price,
        source: window.openingReference.source,
      });
    } catch (error) {
      window.openingReferenceStatus = 'WAITING';
      window.openingReferenceError = error?.message || 'Could not capture the official BTC opening reference.';
      this.dirty = true;
    }
  }

  ensureEquityHistory() {
    const account = this.state.account;
    const startingCapital = Number.isFinite(Number(account.startingCapital))
      ? Number(account.startingCapital) : STARTING_CAPITAL;
    let curve = Array.isArray(this.state.equityCurve)
      ? this.state.equityCurve.filter((point) => point
        && Number.isFinite(Number(point.at))
        && Number.isFinite(Number(point.equity)))
        .map((point) => ({ at: Number(point.at), equity: Number(point.equity) }))
        .sort((left, right) => left.at - right.at)
      : [];

    if (!curve.length) {
      const trades = (Array.isArray(this.state.trades) ? this.state.trades : [])
        .filter((trade) => Number.isFinite(Number(trade.closedAt))
          && Number.isFinite(Number(trade.pnl)))
        .map((trade) => ({ at: Number(trade.closedAt), pnl: Number(trade.pnl) }));
      const closedCount = Math.max(0, Number(account.settlements) || 0)
        + Math.max(0, Number(account.stops) || 0);
      const historyComplete = trades.length >= closedCount;
      const knownPnl = trades.reduce((total, trade) => total + trade.pnl, 0);
      let equity = historyComplete
        ? startingCapital
        : startingCapital + (Number(account.realizedPnl) || 0) - knownPnl;
      const firstTradeAt = trades.length ? Math.min(...trades.map((trade) => trade.at)) : null;
      const createdAt = Number(this.state.createdAt);
      const firstAt = firstTradeAt == null
        ? (Number.isFinite(createdAt) ? createdAt : Number(this.now()))
        : Math.min(Number.isFinite(createdAt) ? createdAt : firstTradeAt - 1, firstTradeAt - 1);
      curve = [{ at: firstAt, equity: round(equity, 6) }];

      const pnlByTime = new Map();
      for (const trade of trades) {
        pnlByTime.set(trade.at, (pnlByTime.get(trade.at) || 0) + trade.pnl);
      }
      for (const [at, pnl] of [...pnlByTime.entries()].sort((left, right) => left[0] - right[0])) {
        equity = round(equity + pnl, 6);
        curve.push({ at, equity });
      }

      const settledBalance = round(startingCapital + (Number(account.realizedPnl) || 0), 6);
      if (Math.abs(curve.at(-1).equity - settledBalance) > 0.01) {
        curve.push({ at: Math.max(Number(this.now()), curve.at(-1).at + 1), equity: settledBalance });
      }
      this.state.equityHistoryComplete = historyComplete;
      this.state.equityCurve = curve.slice(-MAX_EQUITY_POINTS);
      this.dirty = true;
    } else {
      this.state.equityCurve = curve.slice(-MAX_EQUITY_POINTS);
      if (typeof this.state.equityHistoryComplete !== 'boolean') {
        const closedCount = Math.max(0, Number(account.settlements) || 0)
          + Math.max(0, Number(account.stops) || 0);
        this.state.equityHistoryComplete = (Array.isArray(this.state.trades) ? this.state.trades.length : 0)
          >= closedCount;
      }
    }
    this.recalculateEquityDrawdown();
  }

  recalculateEquityDrawdown() {
    const curve = this.state.equityCurve || [];
    let peak = curve[0]?.equity ?? Number(this.state.account.startingCapital) ?? STARTING_CAPITAL;
    let maximum = 0;
    let maximumPercent = 0;
    let peakAt = curve[0]?.at ?? Number(this.state.createdAt) ?? Number(this.now());
    for (const point of curve) {
      if (point.equity > peak) {
        peak = point.equity;
        peakAt = point.at;
      }
      const drawdown = Math.max(0, peak - point.equity);
      maximum = Math.max(maximum, drawdown);
      if (peak > 0) maximumPercent = Math.max(maximumPercent, drawdown / peak * 100);
    }
    this.state.peakEquity = round(peak, 6);
    this.state.peakEquityAt = peakAt;
    this.state.maxDrawdown = round(maximum, 6);
    this.state.maxDrawdownPercent = round(maximumPercent, 6);
  }

  recordSettledEquity(at) {
    const account = this.state.account;
    const equity = round(account.startingCapital + account.realizedPnl, 6);
    const curve = this.state.equityCurve || (this.state.equityCurve = []);
    const last = curve.at(-1);
    if (last && Number(last.at) === Number(at)) last.equity = equity;
    else curve.push({ at: Number(at), equity });
    if (curve.length > MAX_EQUITY_POINTS) curve.splice(0, curve.length - MAX_EQUITY_POINTS);
    this.recalculateEquityDrawdown();
    this.dirty = true;
  }

  log(type, detail = {}) {
    this.dirty = true;
    return super.log(type, detail);
  }

  async persist() {
    this.dirty = false;
    try {
      await super.persist();
    } catch (error) {
      this.dirty = true;
      throw error;
    }
  }

  getOrCreateWindow(start) {
    let window = this.state.windows.find((item) => Number(item.start) === Number(start));
    if (!window) {
      window = {
        start,
        end: start + WINDOW_MS,
        marketId: null,
        marketSlug: null,
        marketTitle: null,
        status: 'WAITING_FOR_MARKET',
        closedAt: null,
        lastEntrySlotIndex: -1,
        entrySlotSemanticsVersion: 2,
        activeEntrySlotIndex: null,
        activeEntrySlotStatus: null,
        activeEntrySlotReason: null,
        entryCount: 0,
        entries: [],
        openingReference: null,
        openingReferenceStatus: 'WAITING',
        openingReferenceError: null,
        nextOpeningReferenceAttemptAt: 0,
        sideConfirmation: null,
        btcCheck: null,
      };
      this.state.windows.push(window);
      this.state.windows = this.state.windows.slice(-MAX_WINDOWS);
      this.log('WINDOW_STARTED', { windowStart: start });
    }
    this.state.currentWindowStart = start;
    return window;
  }

  windowHasLiveMarket(window) {
    return Boolean(window?.marketId && this.market && this.market.start === window.start
      && this.streamMarketId === window.marketId);
  }

  // A crossed book is a half-applied update, so it cannot confirm anything.
  usableQuote(side, now) {
    const quote = this.freshQuote(side, now);
    if (!quote) return null;
    if (quote.bestBid != null && quote.bestAsk != null && quote.bestBid >= quote.bestAsk) return null;
    return quote;
  }

  handleMarketMessage(event) {
    super.handleMarketMessage(event);
    if (!Array.isArray(event)) this.evaluate(this.now());
  }

  evaluate(now) {
    const window = this.currentWindow;
    if (!window || window.closedAt || now >= window.end) return;
    if (!this.windowHasLiveMarket(window)) return;
    this.tryScheduledEntry(window, now);
  }

  entrySlotAt(now, window) {
    const elapsed = now - window.start;
    if (elapsed < ENTRY_DELAY_MS || elapsed >= WINDOW_MS) return null;
    const index = Math.floor((elapsed - ENTRY_DELAY_MS) / ENTRY_INTERVAL_MS);
    const triggerAt = window.start + ENTRY_DELAY_MS + index * ENTRY_INTERVAL_MS;
    return index >= 0 && index < ENTRY_SLOTS_PER_WINDOW ? { index, triggerAt } : null;
  }

  filledEntryCount(window) {
    const count = Number(window?.entryCount);
    const savedEntries = Array.isArray(window?.entries) ? window.entries.length : 0;
    return Math.max(
      Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0,
      savedEntries,
    );
  }

  selectCheapSideSignal(now) {
    const up = this.usableQuote('UP', now);
    const down = this.usableQuote('DOWN', now);
    if (up?.bestAsk == null || down?.bestAsk == null) {
      return { reason: 'Both fresh CLOB best asks are required.' };
    }
    if (Math.abs(up.bestAsk - down.bestAsk) <= EPS) {
      return { reason: 'The UP and DOWN best asks are tied.' };
    }
    const signalSide = up.bestAsk < down.bestAsk ? 'UP' : 'DOWN';
    const signalAsk = signalSide === 'UP' ? up.bestAsk : down.bestAsk;
    if (!(signalAsk > ENTRY_MIN && signalAsk < ENTRY_MAX)) {
      return {
        signalSide,
        signalAsk,
        reason: `The cheaper best ask is outside the strict $${ENTRY_MIN.toFixed(2)}–$${ENTRY_MAX.toFixed(2)} signal band.`,
      };
    }
    return { signalSide, signalAsk };
  }

  assessBtcSide(window, now) {
    const openingReference = Number(window.openingReference?.price);
    if (!(openingReference > 0)) {
      return {
        status: 'WAITING_FOR_REFERENCE',
        reason: 'Waiting for the official BTC opening reference; entries are blocked.',
      };
    }
    if (typeof this.btcFeed?.priceAtOrBefore !== 'function') {
      return {
        status: 'WAITING_FOR_BTC',
        reason: 'Waiting for the live Coinbase BTC-USD price feed.',
      };
    }
    const current = this.btcFeed.priceAtOrBefore(now, BTC_MAX_SAMPLE_AGE_MS);
    const previous = this.btcFeed.priceAtOrBefore(
      now - BTC_MOMENTUM_WINDOW_MS,
      BTC_MAX_SAMPLE_AGE_MS,
    );
    if (!current || !previous
      || !(Number(current.price) > 0) || !(Number(previous.price) > 0)) {
      return {
        status: 'WAITING_FOR_BTC_HISTORY',
        reason: 'Waiting for fresh BTC prices spanning the rolling two-minute window.',
      };
    }
    const sampleSpanMs = Number(current.at) - Number(previous.at);
    if (sampleSpanMs < BTC_MOMENTUM_WINDOW_MS - 10_000
      || sampleSpanMs > BTC_MOMENTUM_WINDOW_MS + 10_000) {
      return {
        status: 'WAITING_FOR_BTC_HISTORY',
        reason: 'The BTC price samples do not cover a reliable two-minute interval.',
      };
    }
    const distanceFromReferenceBps = (Number(current.price) / openingReference - 1) * 10_000;
    const momentum120sBps = (Number(current.price) / Number(previous.price) - 1) * 10_000;
    const shared = {
      openingReferencePrice: openingReference,
      currentBtcPrice: Number(current.price),
      distanceFromReferenceBps: round(distanceFromReferenceBps, 3),
      momentum120sBps: round(momentum120sBps, 3),
      currentSampleAt: Number(current.at),
      momentumSampleAt: Number(previous.at),
      momentumSampleSpanMs: sampleSpanMs,
      source: 'COINBASE_BTC_USD_PROXY',
    };
    if (Math.abs(distanceFromReferenceBps) < BTC_MIN_CONFIRMATION_BPS
      || Math.abs(momentum120sBps) < BTC_MIN_CONFIRMATION_BPS) {
      return {
        ...shared,
        status: 'NEUTRAL',
        reason: `BTC needs at least ${BTC_MIN_CONFIRMATION_BPS} bps of reference distance and two-minute momentum.`,
      };
    }
    const referenceSide = distanceFromReferenceBps > 0 ? 'UP' : 'DOWN';
    const momentumSide = momentum120sBps > 0 ? 'UP' : 'DOWN';
    if (referenceSide !== momentumSide) {
      return {
        ...shared,
        status: 'CONFLICT',
        reason: 'BTC momentum conflicts with its position versus the official opening reference.',
      };
    }
    return {
      ...shared,
      status: 'CONFIRMING',
      side: referenceSide,
      reason: `BTC confirms ${referenceSide} at least ${BTC_MIN_CONFIRMATION_BPS} bps from the opening reference with matching two-minute momentum.`,
    };
  }

  confirmBtcSide(window, side, signalSide, slot, now, assessment) {
    const prior = window.sideConfirmation;
    const priorCount = Number(prior?.count) || 0;
    let count = 1;
    if (prior?.side === side) {
      if (Number(prior.lastSlotIndex) === slot.index) {
        count = Number(prior.count) || 1;
      } else if (Number(prior.lastSlotIndex) === slot.index - 1) {
        count = (Number(prior.count) || 1) + 1;
      }
    }
    window.sideConfirmation = {
      side,
      signalSide,
      lastSlotIndex: slot.index,
      count,
      checkedAt: now,
    };
    window.btcCheck = {
      ...assessment,
      status: count >= BTC_CONFIRMATION_SLOTS ? 'CONFIRMED' : 'CONFIRMING',
      signalSide,
      selectedSide: side,
      confirmationCount: count,
      requiredConfirmations: BTC_CONFIRMATION_SLOTS,
      message: count >= BTC_CONFIRMATION_SLOTS
        ? `BTC ${side} confirmed; buying ${side} (${side === signalSide ? 'signal side' : 'opposite side'}).`
        : `BTC points ${side}; waiting for the next 15-second confirmation (${count}/${BTC_CONFIRMATION_SLOTS}).`,
    };
    this.dirty = true;
    if (count >= BTC_CONFIRMATION_SLOTS && priorCount < BTC_CONFIRMATION_SLOTS) {
      this.log('BTC_SIDE_CONFIRMED', {
        side,
        signalSide,
        selection: side === signalSide ? 'SIGNAL_SIDE' : 'OPPOSITE_SIDE',
        slotIndex: slot.index,
        distanceFromReferenceBps: assessment.distanceFromReferenceBps,
        momentum120sBps: assessment.momentum120sBps,
      });
    }
    return count;
  }

  planMarketBuy(side, bestAsk, now) {
    const book = this.books[side];
    if (!book || now - Number(book.updatedAt) < 0 || now - Number(book.updatedAt) > 10_000) {
      return { reason: 'The ask depth is stale or unavailable.' };
    }
    const asks = (book.asks || []).filter((level) => Number(level.size) > EPS)
      .sort((a, b) => a.price - b.price);
    if (!asks.length || Math.abs(asks[0].price - bestAsk) > EPS) {
      return { reason: 'The current best ask does not match the visible ask depth.' };
    }
    const schedule = feeScheduleFor(this.market);
    let remaining = SHARES;
    let gross = 0;
    let fee = 0;
    const fills = [];
    for (const level of asks) {
      if (remaining <= EPS) break;
      const shares = Math.min(remaining, Number(level.size));
      if (!(shares > EPS)) continue;
      const levelFee = shares * takerFeePerShare(level.price, schedule);
      gross += shares * level.price;
      fee += levelFee;
      fills.push({ price: level.price, shares, fee: round(levelFee, 5) });
      remaining -= shares;
    }
    const shares = SHARES - remaining;
    if (!(shares > EPS)) return { reason: 'No shares were available to buy at the asks.' };
    return {
      shares: round(shares),
      requestedShares: SHARES,
      price: round(gross / shares),
      gross: round(gross),
      fee: round(fee, 5),
      fills,
      unfilledShares: round(remaining),
    };
  }

  consumeAskDepth(side, fills, now) {
    const book = this.books[side];
    for (const fill of fills) {
      let remaining = fill.shares;
      for (const level of (book?.asks || []).filter((item) => Math.abs(item.price - fill.price) <= EPS)) {
        if (remaining <= EPS) break;
        const consumed = Math.min(remaining, Number(level.size));
        level.size = Math.max(0, Number(level.size) - consumed);
        level.availableSize = level.size;
        remaining -= consumed;
      }
    }
    if (!book) return;
    book.asks = book.asks.filter((level) => level.size > EPS);
    book.updatedAt = now;
    const next = book.asks[0] || null;
    const quote = this.quotes[side];
    if (quote) {
      quote.bestAsk = next?.price ?? null;
      quote.askSize = next?.size ?? 0;
      quote.askLevels = book.asks.map((level) => ({ ...level, availableSize: level.size }));
      quote.updatedAt = now;
    }
  }

  tryScheduledEntry(window, now) {
    if (this.filledEntryCount(window) >= MAX_FILLED_ENTRIES_PER_WINDOW) return;
    const slot = this.entrySlotAt(now, window);
    if (!slot) return;

    const slotHasPosition = (index) => this.state.positions.some((position) =>
      Number(position.windowStart) === Number(window.start) && Number(position.triggerSlotIndex) === index);
    let activeIndex = Number.isInteger(window.activeEntrySlotIndex) ? window.activeEntrySlotIndex : null;
    const lastCompleted = Number(window.lastEntrySlotIndex ?? -1);

    if (activeIndex !== null && activeIndex < slot.index) {
      if (window.activeEntrySlotStatus === 'WAITING') {
        this.log('ENTRY_SLOT_EXPIRED', {
          slotIndex: activeIndex,
          expiresAt: window.start + ENTRY_DELAY_MS + (activeIndex + 1) * ENTRY_INTERVAL_MS,
          reason: window.activeEntrySlotReason || 'The cheaper best ask did not enter the price band before this block ended.',
        });
      }
      window.lastEntrySlotIndex = Math.max(lastCompleted, activeIndex);
      window.activeEntrySlotIndex = null;
      window.activeEntrySlotStatus = null;
      window.activeEntrySlotReason = null;
      this.dirty = true;
      activeIndex = null;
    }

    if (activeIndex === null) {
      const last = Number(window.lastEntrySlotIndex ?? -1);
      const legacyOpenCurrentSlot = window.entrySlotSemanticsVersion !== 2
        && slot.index === last && !slotHasPosition(slot.index);
      if (slot.index < last || (slot.index === last && !legacyOpenCurrentSlot)) return;

      window.entrySlotSemanticsVersion = 2;
      window.activeEntrySlotIndex = slot.index;
      window.activeEntrySlotStatus = slotHasPosition(slot.index) ? 'FILLED' : 'WAITING';
      window.activeEntrySlotReason = null;
      this.dirty = true;
      if (window.activeEntrySlotStatus === 'FILLED') {
        window.lastEntrySlotIndex = Math.max(last, slot.index);
        return;
      }
      this.log('ENTRY_SLOT_ARMED', {
        slotIndex: slot.index,
        startsAt: slot.triggerAt,
        expiresAt: slot.triggerAt + ENTRY_INTERVAL_MS,
      });
    }

    if (window.activeEntrySlotIndex !== slot.index || window.activeEntrySlotStatus !== 'WAITING') return;
    const waitForNextQuote = (reason, detail = {}) => {
      if (window.activeEntrySlotReason === reason) return;
      window.activeEntrySlotReason = reason;
      this.log('ENTRY_SLOT_WAITING', { slotIndex: slot.index, reason, ...detail });
    };

    const selection = this.selectCheapSideSignal(now);
    if (selection.reason) {
      if (window.sideConfirmation) {
        window.sideConfirmation = null;
        this.dirty = true;
      }
      window.btcCheck = {
        status: 'WAITING_FOR_SIGNAL',
        signalSide: selection.signalSide || null,
        signalAsk: selection.signalAsk ?? null,
        confirmationCount: 0,
        requiredConfirmations: BTC_CONFIRMATION_SLOTS,
        message: selection.reason,
      };
      waitForNextQuote(selection.reason, {
        signalSide: selection.signalSide,
        observedSignalAsk: selection.signalAsk,
      });
      return;
    }
    const { signalSide, signalAsk } = selection;
    const assessment = this.assessBtcSide(window, now);
    if (!assessment.side) {
      if (window.sideConfirmation) {
        window.sideConfirmation = null;
        this.dirty = true;
      }
      window.btcCheck = {
        ...assessment,
        signalSide,
        signalAsk,
        confirmationCount: 0,
        requiredConfirmations: BTC_CONFIRMATION_SLOTS,
        message: assessment.reason,
      };
      waitForNextQuote(assessment.reason, {
        signalSide,
        observedSignalAsk: signalAsk,
        distanceFromReferenceBps: assessment.distanceFromReferenceBps,
        momentum120sBps: assessment.momentum120sBps,
      });
      return;
    }
    const side = assessment.side;
    const confirmationCount = this.confirmBtcSide(window, side, signalSide, slot, now, assessment);
    if (confirmationCount < BTC_CONFIRMATION_SLOTS) {
      waitForNextQuote(window.btcCheck.message, {
        signalSide,
        selectedSide: side,
        distanceFromReferenceBps: assessment.distanceFromReferenceBps,
        momentum120sBps: assessment.momentum120sBps,
      });
      return;
    }
    const ask = side === 'UP' ? this.usableQuote('UP', now)?.bestAsk : this.usableQuote('DOWN', now)?.bestAsk;
    if (ask == null) return;
    const execution = this.planMarketBuy(side, ask, now);
    if (execution.reason) {
      waitForNextQuote(execution.reason, {
        side, observedAsk: ask, signalSide, observedSignalAsk: signalAsk,
      });
      return;
    }
    const account = this.state.account;
    if (account.cash + EPS < execution.gross + execution.fee) {
      waitForNextQuote('Paper cash could not cover the visible market buy and fees.', {
        side, observedAsk: ask, signalSide, observedSignalAsk: signalAsk,
      });
      return;
    }
    const positionId = `${window.start}-${slot.index}-${side}`;
    window.lastEntrySlotIndex = Math.max(Number(window.lastEntrySlotIndex ?? -1), slot.index);
    window.activeEntrySlotStatus = 'FILLED';
    window.activeEntrySlotReason = null;
    this.dirty = true;
    window.entries.push(positionId);
    window.entryCount = window.entries.length;
    account.cash = round(account.cash - execution.gross - execution.fee);
    account.entries += 1;
    this.consumeAskDepth(side, execution.fills, now);
    this.state.positions.unshift({
      id: positionId,
      side,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      status: 'OPEN',
      orderType: STRATEGY.orderType,
      signalSide,
      signalAsk,
      btcBiasSide: side,
      sideSelection: side === signalSide ? 'SIGNAL_SIDE' : 'OPPOSITE_SIDE',
      openingReferencePrice: assessment.openingReferencePrice,
      btcPriceAtEntry: assessment.currentBtcPrice,
      btcDistanceFromReferenceBps: assessment.distanceFromReferenceBps,
      btcMomentum120sBps: assessment.momentum120sBps,
      btcConfirmationCount: confirmationCount,
      triggerSlotIndex: slot.index,
      triggerAt: slot.triggerAt,
      requestedShares: SHARES,
      shares: execution.shares,
      remainingShares: execution.shares,
      unfilledShares: execution.unfilledShares,
      entryPrice: execution.price,
      proceeds: 0,
      fees: execution.fee,
      entryFills: execution.fills,
      openedAt: now,
    });
    this.state.positions.length = Math.min(this.state.positions.length, MAX_POSITIONS);
    this.log('BUY_FILLED', {
      side,
      signalSide,
      orderType: STRATEGY.orderType,
      price: execution.price,
      fee: execution.fee,
      shares: execution.shares,
      requestedShares: SHARES,
      unfilledShares: execution.unfilledShares,
      observedAsk: ask,
      observedSignalAsk: signalAsk,
      slotIndex: slot.index,
      sideSelection: side === signalSide ? 'SIGNAL_SIDE' : 'OPPOSITE_SIDE',
      btcDistanceFromReferenceBps: assessment.distanceFromReferenceBps,
      btcMomentum120sBps: assessment.momentum120sBps,
      fills: execution.fills,
    });
  }

  closePosition(position, reason, now, winner = null) {
    const account = this.state.account;
    const pnl = round(position.proceeds - position.fees - position.shares * position.entryPrice);
    const exitPrice = round(position.proceeds / position.shares);
    Object.assign(position, { status: 'CLOSED', remainingShares: 0 });
    account.realizedPnl = round(account.realizedPnl + pnl);
    account.fees = round(account.fees + position.fees, 5);
    if (pnl > EPS) account.wins += 1;
    else if (pnl < -EPS) account.losses += 1;
    account.settlements += 1;
    this.state.trades.unshift({
      id: position.id,
      side: position.side,
      windowStart: position.windowStart,
      shares: position.shares,
      entryPrice: position.entryPrice,
      exitPrice,
      reason,
      winner,
      signalSide: position.signalSide,
      sideSelection: position.sideSelection,
      btcBiasSide: position.btcBiasSide,
      openingReferencePrice: position.openingReferencePrice,
      btcPriceAtEntry: position.btcPriceAtEntry,
      btcDistanceFromReferenceBps: position.btcDistanceFromReferenceBps,
      btcMomentum120sBps: position.btcMomentum120sBps,
      btcConfirmationCount: position.btcConfirmationCount,
      fees: position.fees,
      pnl,
      openedAt: position.openedAt,
      closedAt: now,
    });
    this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);
    this.recordSettledEquity(now);
    this.log('POSITION_CLOSED', { side: position.side, reason, exitPrice, pnl });
  }

  finalizePositionResolution(position, winner, now) {
    const won = position.side === winner;
    const payout = won ? position.remainingShares : 0;
    const account = this.state.account;
    account.cash = round(account.cash + payout);
    position.proceeds = round(position.proceeds + payout);
    this.closePosition(position, won ? 'SETTLEMENT_WIN' : 'SETTLEMENT_LOSS', now, winner);
  }

  finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (window.closedAt || now < window.end) continue;
      if (window.activeEntrySlotStatus === 'WAITING') {
        this.log('ENTRY_SLOT_EXPIRED', {
          slotIndex: window.activeEntrySlotIndex,
          expiresAt: window.end,
          reason: window.activeEntrySlotReason || 'The cheaper best ask did not enter the price band before the window ended.',
        });
        window.lastEntrySlotIndex = Math.max(
          Number(window.lastEntrySlotIndex ?? -1),
          Number(window.activeEntrySlotIndex ?? -1),
        );
        window.activeEntrySlotStatus = 'EXPIRED';
        window.activeEntrySlotReason = null;
      }
      for (const position of this.state.positions) {
        if (position.windowStart === window.start && position.status === 'OPEN') {
          position.status = 'PENDING_RESOLUTION';
        }
      }
      window.closedAt = now;
      this.dirty = true;
    }
    // Closed positions live on in the trade history.
    if (this.state.positions.length > MAX_POSITIONS) {
      this.state.positions = this.state.positions.filter((item, index) =>
        item.status !== 'CLOSED' || index < MAX_POSITIONS);
    }
  }

  async tick(now = this.now()) {
    if (this.busy) return this.snapshot(now);
    this.busy = true;
    try {
      this.finishExpiredWindows(now);
      const window = this.getOrCreateWindow(Math.floor(now / WINDOW_MS) * WINDOW_MS);
      await this.discoverMarket(window, now);
      await this.refreshBooks(now);
      this.evaluate(this.now());
      await this.resolvePendingPositions(now);
      this.state.updatedAt = now;
      this.state.status = 'running';
      this.state.statusMessage = this.statusMessage(window, now);
      if (this.dirty || now - Number(this.state.persistence.lastSavedAt || 0) >= 10_000) {
        await this.persist();
      }
    } catch (error) {
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = error?.message || 'The paper bot encountered an update error.';
      this.log('BOT_UPDATE_ERROR', { message: this.state.statusMessage });
      await this.persist().catch(() => {});
    } finally {
      this.busy = false;
    }
    return this.snapshot(now);
  }

  statusMessage(window, now) {
    if (!this.windowHasLiveMarket(window)) {
      return window.marketError || 'Waiting for the current BTC five-minute market.';
    }
    if (now >= window.end) return 'Entry window ended; open positions wait for market resolution.';
    const entryCount = this.filledEntryCount(window);
    if (entryCount >= MAX_FILLED_ENTRIES_PER_WINDOW) {
      return `${entryCount}-trade cap reached; open positions wait for market resolution.`;
    }
    if (!window.openingReference) {
      return 'Waiting for the official BTC opening reference; entries are blocked.';
    }
    if (now < window.start + ENTRY_DELAY_MS) {
      return `First BTC-confirmed signal block opens in ${Math.ceil((window.start + ENTRY_DELAY_MS - now) / 1000)}s.`;
    }
    const slot = this.entrySlotAt(now, window);
    if (!slot) {
      return `${entryCount} entries this window; no more entry blocks before resolution.`;
    }
    const expiresAt = slot.triggerAt + ENTRY_INTERVAL_MS;
    const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
    if (window.activeEntrySlotIndex === slot.index && window.activeEntrySlotStatus === 'WAITING') {
      const decision = window.btcCheck?.message;
      return `${entryCount} entries this window; ${decision || `this signal stays active for ${remaining}s.`}`;
    }
    return `${entryCount} entries this window; next signal block in ${remaining}s.`;
  }

  snapshot(now = this.now()) {
    const window = this.currentWindow;
    const quotes = Object.fromEntries(SIDES.map((side) => {
      const quote = this.windowHasLiveMarket(window) ? this.freshQuote(side, now) : null;
      return [side, { bestBid: quote?.bestBid ?? null, bestAsk: quote?.bestAsk ?? null }];
    }));
    const account = this.state.account;
    let floatingPnl = 0;
    let openValue = 0;
    let unpriced = 0;
    const positions = this.state.positions
      .filter((item) => item.status !== 'CLOSED')
      .map((position) => {
        const bid = position.windowStart === window?.start && position.status === 'OPEN'
          ? quotes[position.side].bestBid : null;
        const cost = position.remainingShares * position.entryPrice;
        const pnl = bid == null ? null : round(position.remainingShares * bid - cost, 2);
        if (pnl == null) {
          unpriced += 1;
          openValue += cost;
        } else {
          floatingPnl += pnl;
          openValue += cost + pnl;
        }
        return { ...position, markBid: bid, floatingPnl: pnl };
      });
    const closed = account.stops + account.settlements;
    const settledBalance = round(account.startingCapital + account.realizedPnl, 2);
    const peakEquity = Number(this.state.peakEquity) || Number(account.startingCapital) || STARTING_CAPITAL;
    const drawdownFromPeak = round(Math.max(0, peakEquity - settledBalance), 2);
    return {
      now,
      mode: STRATEGY.mode,
      liveOrderSubmission: false,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.persistenceError || null,
      strategy: STRATEGY,
      historyResetId: this.state.historyResetId,
      priceSource: 'POLYMARKET_CLOB',
      marketFeed: { ...this.state.marketFeed },
      btcFeed: this.btcFeed?.snapshot?.() ?? null,
      currentWindow: window ? {
        start: window.start,
        end: window.end,
        marketTitle: window.marketTitle,
        secondsElapsed: Math.max(0, Math.floor((now - window.start) / 1000)),
        secondsRemaining: Math.max(0, Math.ceil((window.end - now) / 1000)),
        entryCount: this.filledEntryCount(window),
        maxFilledEntries: MAX_FILLED_ENTRIES_PER_WINDOW,
        entryCapReached: this.filledEntryCount(window) >= MAX_FILLED_ENTRIES_PER_WINDOW,
        lastEntrySlotIndex: window.lastEntrySlotIndex ?? -1,
        openingReference: window.openingReference ?? null,
        openingReferenceStatus: window.openingReferenceStatus ?? 'WAITING',
        btcCheck: window.btcCheck ?? null,
        quotes,
      } : null,
      account: {
        ...account,
        settledBalance,
        peakEquity,
        peakEquityAt: this.state.peakEquityAt ?? null,
        drawdownFromPeak,
        drawdownPercent: peakEquity > 0 ? round(drawdownFromPeak / peakEquity * 100, 2) : 0,
        maxDrawdown: Number(this.state.maxDrawdown) || 0,
        maxDrawdownPercent: Number(this.state.maxDrawdownPercent) || 0,
        equityHistoryComplete: this.state.equityHistoryComplete !== false,
        equityCurve: (this.state.equityCurve || []).slice(-500),
        floatingPnl: round(floatingPnl, 2),
        unpricedPositions: unpriced,
        equity: round(account.cash + openValue, 2),
        closedTrades: closed,
        winRate: closed ? round(account.wins / closed * 100, 1) : null,
      },
      positions,
      trades: this.state.trades.slice(0, 50),
      persistence: { ...this.state.persistence },
      events: this.state.events.slice(0, 30),
    };
  }
}

BtcEntryZoneBot.STRATEGY = STRATEGY;

module.exports = BtcEntryZoneBot;
