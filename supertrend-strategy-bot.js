'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const {
  DEFAULT_ATR_LENGTH,
  DEFAULT_FACTOR,
  aggregateSecondCandlesTo30s,
  aggregateMinuteCandlesTo3m,
  calculateSupertrend,
} = require('./supertrend-indicator');

const STARTING_CAPITAL = 10_000;
const RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reset-20261226-v3';
const PREVIOUS_SUPERTREND_RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reset-20261226-v1';
const PREVIOUS_RESET_REQUEST_ID = 'polymarket-btc5m-momentum-overtake-reset-20261225-v1';
const PREVIOUS_STRATEGY_ID = 'btc5m-lagging-side-momentum-overtake-v1';
const CONFIRMED_RESET_COUNTS = Object.freeze({ closed: 202, open: 0 });
const CONFIRMED_SUPERTREND_RESET_COUNTS = Object.freeze({
  activeClosed: 123,
  activeOpen: 2,
  activeOpenPositions: Object.freeze([
    Object.freeze({ id: 'btc-supertrend-1798244400000-DOWN-124', side: 'DOWN', shares: 300 }),
    Object.freeze({ id: 'btc-supertrend-1798244700000-DOWN-125', side: 'DOWN', shares: 300 }),
  ]),
  shadowClosed: 1,
  shadowOpen: 2,
  shadowOpenPositions: Object.freeze([
    Object.freeze({ id: 'btc-supertrend-shadow-1798244400000-DOWN-2', side: 'DOWN', shares: 300 }),
    Object.freeze({ id: 'btc-supertrend-shadow-1798244700000-DOWN-3', side: 'DOWN', shares: 300 }),
  ]),
});
const PAPER_LEDGER_FILENAME = 'btc-5m-ask-drop-50sh-paper-v1.json';
const LEGACY_ONE_MINUTE_STRATEGY_ID = 'btc5m-binance-1m-supertrend-v1';
const LEGACY_THREE_MINUTE_STRATEGY_ID = 'btc5m-binance-3m-supertrend-v2';
const PREVIOUS_SUPERTREND_STRATEGY_ID = 'btc5m-binance-1m-supertrend-v3';
const STRATEGY_ID = 'btc5m-binance-30s-supertrend-v5';
const COMPATIBLE_SUPERTREND_STRATEGY_IDS = Object.freeze([
  STRATEGY_ID,
  'btc5m-binance-1m-supertrend-v4',
  PREVIOUS_SUPERTREND_STRATEGY_ID,
  LEGACY_ONE_MINUTE_STRATEGY_ID,
  LEGACY_THREE_MINUTE_STRATEGY_ID,
]);
const SHADOW_STRATEGY_ID = 'btc5m-binance-3m-supertrend-shadow-v1';
const ACTIVE_TIMEFRAME = '30s';
const ACTIVE_TIMEFRAME_MS = 30_000;
const SHADOW_LEDGER_VERSION = 1;
const SHADOW_STARTING_CAPITAL = 10_000;
const WINDOW_MS = 300_000;
const MAX_QUOTE_AGE_MS = 3_000;
const MAX_CANDLE_AGE_MS = 15_000;
const MAX_AUDIT_WINDOWS = 288;
const MAX_EVENTS = 600;
const TARGET_SHARES = 300;
const EPS = 1e-7;

const STRATEGY = Object.freeze({
  id: STRATEGY_ID,
  version: 5,
  name: 'BTC 5m · Binance 30s Supertrend',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  windowDurationMs: WINDOW_MS,
  chartTimeframe: ACTIVE_TIMEFRAME,
  indicator: 'TradingView-style Supertrend',
  atrLength: DEFAULT_ATR_LENGTH,
  factor: DEFAULT_FACTOR,
  targetShares: TARGET_SHARES,
  maxEntriesPerWindow: 1,
  maxQuoteAgeMs: MAX_QUOTE_AGE_MS,
  maxCandleAgeMs: MAX_CANDLE_AGE_MS,
  executionOrderType: 'PAPER_MARKET_FOK',
  exitOrderType: 'PAPER_MARKETABLE_SELL',
  btcSource: 'Binance BTCUSDT 1-second klines aggregated into complete UTC-aligned 30-second OHLC candles',
  tokenPriceSource: 'Polymarket CLOB asks and bids for paper fills only',
  entryRule: 'At each 5-minute market open, buy exactly 300 shares of the direction from the latest completed Binance BTCUSDT 30-second Supertrend candle (BUY means UP; SELL means DOWN). Require fresh quotes and full visible ask depth.',
  flipRule: 'If a completed 30-second candle prints the opposite Supertrend signal during the 5-minute window, immediately sell the open position using available bids and do not open the new direction until the next 5-minute window.',
  exitRule: 'Hold an unsold remainder to official market resolution. A flip exit may sell partial depth immediately and retries against later fresh bid updates until the remaining shares are sold.',
  shadow: Object.freeze({
    id: SHADOW_STRATEGY_ID,
    timeframe: '3m',
    startingCapital: SHADOW_STARTING_CAPITAL,
    targetShares: TARGET_SHARES,
    liveOrdersEnabled: false,
  }),
  warning: 'PAPER ONLY. Supertrend signals can whipsaw, Binance is not the Polymarket Chainlink settlement source, and paper results do not guarantee profit.',
});

function emptyAccount(initialCapital = STARTING_CAPITAL) {
  return {
    initialCapital,
    cash: initialCapital,
    positions: [],
    history: [],
    equityCurve: [],
  };
}

function feeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

function takerFee(shares, price, fees) {
  return Number((shares * fees.rate * Math.pow(price * (1 - price), fees.exponent)).toFixed(5));
}

function planFixedShareBuy({ quote: q, availableDepth, shares: targetShares, fees }) {
  if (!q || q.bestAsk == null || !Number.isFinite(targetShares) || targetShares <= 0) return null;
  let shares = 0;
  let cost = 0;
  let entryFees = 0;
  const fills = [];
  for (const level of q.asks || []) {
    const available = Number(availableDepth?.[level.price]?.available) || 0;
    if (available <= EPS) continue;
    const quantity = Math.min(targetShares - shares, available);
    if (quantity <= EPS) continue;
    const fee = takerFee(quantity, level.price, fees);
    fills.push({ price: level.price, shares: quantity, fee });
    shares += quantity;
    cost += quantity * level.price;
    entryFees += fee;
    if (targetShares - shares <= EPS) break;
  }
  if (targetShares - shares > EPS) return null;
  return {
    shares: targetShares,
    cost: Number(cost.toFixed(8)),
    fees: Number(entryFees.toFixed(5)),
    totalSpend: Number((cost + entryFees).toFixed(5)),
    entryPrice: cost / targetShares,
    fills,
  };
}

function normalizeTrend(value) {
  return value === 'BUY' ? 'UP' : value === 'SELL' ? 'DOWN' : value;
}

class SupertrendStrategyBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': emptyAccount() };
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = RESET_REQUEST_ID;
    this.resetHold = null;
    this.candleFeed = options.candleFeed || null;
    this.shadowCandleFeed = options.shadowCandleFeed || options.candleFeed || null;
    this.startedAt = this.now();
    this.firstEligibleWindowStart = options.firstEligibleWindowStart == null
      ? Math.ceil(this.startedAt / WINDOW_MS) * WINDOW_MS
      : Number(options.firstEligibleWindowStart);
    this.lastProcessedCandleEndAt = null;
    this.lastProcessedShadowCandleEndAt = null;
    this.threeMinuteShadowSignals = [];
    this.threeMinuteShadowAccount = emptyAccount(SHADOW_STARTING_CAPITAL);
    this.shadowLedgerStartedAt = this.startedAt;
    this.shadowSchedules = {};
    this.shadowTradeSequence = 0;
    this.shadowLedgerVersion = SHADOW_LEDGER_VERSION;
    this.shadowHold = null;
    this.shadowStatus = 'WAITING FOR FIRST ELIGIBLE WINDOW';
    this.resetShadowTickState(null);
    this.resetTickState(null);
  }

  holdForReset(details) {
    this.resetHold = { ...details };
    this.status = 'RUNNING_WITH_WARNINGS';
  }

  start() {
    if (this.resetHold) return;
    this.candleFeed?.start?.();
    if (this.shadowCandleFeed !== this.candleFeed) this.shadowCandleFeed?.start?.();
    super.start();
  }

  stop() {
    this.candleFeed?.stop?.();
    if (this.shadowCandleFeed !== this.candleFeed) this.shadowCandleFeed?.stop?.();
    super.stop();
  }

  resetTickState(windowStart) {
    this.tickState = { windowStart, depth: {} };
  }

  resetShadowTickState(windowStart) {
    this.shadowTickState = { windowStart, depth: {} };
  }

  scheduleFor(windowStart) {
    const key = String(windowStart);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(windowStart),
        windowEnd: Number(windowStart) + WINDOW_MS,
        entryAttempted: false,
        entryPositionId: null,
        initialSignal: null,
        initialSignalAt: null,
        initialized: false,
        intraWindowFlip: false,
        flipAt: null,
        flipSignal: null,
        exitPending: false,
        entryCount: 0,
        audit: [],
      };
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_AUDIT_WINDOWS)) delete this.windowSchedules[old];
    }
    const schedule = this.windowSchedules[key];
    schedule.windowEnd ||= Number(windowStart) + WINDOW_MS;
    schedule.entryAttempted = Boolean(schedule.entryAttempted);
    schedule.intraWindowFlip = Boolean(schedule.intraWindowFlip);
    schedule.exitPending = Boolean(schedule.exitPending);
    schedule.entryCount = Number(schedule.entryCount) || 0;
    schedule.audit ||= [];
    schedule.initialized = Boolean(schedule.initialized);
    return schedule;
  }

  shadowScheduleFor(windowStart) {
    const key = String(windowStart);
    if (!this.shadowSchedules[key]) {
      this.shadowSchedules[key] = {
        windowStart: Number(windowStart),
        windowEnd: Number(windowStart) + WINDOW_MS,
        entryPositionId: null,
        initialSignal: null,
        initialSignalAt: null,
        initialized: false,
        intraWindowFlip: false,
        flipAt: null,
        flipSignal: null,
        exitPending: false,
        entryAttempted: false,
        audit: [],
      };
      const keys = Object.keys(this.shadowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_AUDIT_WINDOWS)) delete this.shadowSchedules[old];
    }
    const schedule = this.shadowSchedules[key];
    schedule.windowEnd ||= Number(windowStart) + WINDOW_MS;
    schedule.intraWindowFlip = Boolean(schedule.intraWindowFlip);
    schedule.exitPending = Boolean(schedule.exitPending);
    schedule.audit ||= [];
    schedule.initialized = Boolean(schedule.initialized);
    return schedule;
  }

  shadowAudit(windowStart, event) {
    const schedule = this.shadowScheduleFor(windowStart);
    schedule.audit.push(event);
    schedule.audit = schedule.audit.slice(-200);
    this.dirty = true;
  }

  audit(windowStart, event) {
    const schedule = this.scheduleFor(windowStart);
    schedule.audit.push(event);
    schedule.audit = schedule.audit.slice(-200);
    this.events.unshift({
      at: Number(event.at) || this.now(),
      type: event.type,
      message: this.auditMessage(event),
    });
    this.events = this.events.slice(0, 100);
    this.dirty = true;
  }

  auditMessage(event) {
    if (event.type === 'SUPERTREND_SIGNAL') {
      return `${event.signal} printed on the completed ${event.timeframe || ACTIVE_TIMEFRAME} BTC candle.`;
    }
    if (event.type === 'SUPERTREND_ENTRY') {
      return `Bought ${event.shares} ${event.side} shares at the five-minute window open.`;
    }
    if (event.type === 'SUPERTREND_FLIP_EXIT') {
      return `Sold ${event.sharesSold} ${event.side} after the opposite Supertrend signal.`;
    }
    if (event.type === 'RESOLUTION') {
      return `${event.side} resolved ${event.winner}; paper P&L ${Number(event.pnl) >= 0 ? '+' : ''}$${Number(event.pnl).toFixed(2)}.`;
    }
    return `${event.side || 'BTC'} ${event.type}${event.reason ? `: ${event.reason}` : ''}.`;
  }

  indicatorRows(now) {
    const seconds = this.candleFeed?.feed?.closedCandles;
    const candles = Array.isArray(seconds)
      ? aggregateSecondCandlesTo30s(seconds)
      : (this.candleFeed?.candles || []).filter((candle) =>
        Number(candle.endAt) - Number(candle.startAt) === ACTIVE_TIMEFRAME_MS);
    return calculateSupertrend(candles, DEFAULT_ATR_LENGTH, DEFAULT_FACTOR)
      .filter((candle) => Number(candle.endAt) <= Number(now));
  }

  threeMinuteShadowRows(now) {
    const candles = aggregateMinuteCandlesTo3m(this.shadowCandleFeed?.candles || []);
    return calculateSupertrend(candles, DEFAULT_ATR_LENGTH, DEFAULT_FACTOR)
      .filter((candle) => Number(candle.endAt) <= Number(now));
  }

  feedFresh(now) {
    if (typeof this.candleFeed?.isFresh === 'function') return this.candleFeed.isFresh(now);
    const feed = this.candleFeed?.snapshot?.() || {};
    const at = Number(feed.lastSuccessAt || feed.updatedAt);
    return feed.dataFresh === true && Number.isFinite(at)
      && at <= now && now - at <= MAX_CANDLE_AGE_MS;
  }

  shadowFeedFresh(now) {
    if (typeof this.shadowCandleFeed?.isFresh === 'function') return this.shadowCandleFeed.isFresh(now);
    const feed = this.shadowCandleFeed?.snapshot?.() || {};
    const at = Number(feed.lastSuccessAt || feed.updatedAt);
    return feed.dataFresh === true && Number.isFinite(at)
      && at <= now && now - at <= MAX_CANDLE_AGE_MS;
  }

  signalWindowStart(candle) {
    return Math.floor(Number(candle.endAt) / WINDOW_MS) * WINDOW_MS;
  }

  processNewSignals(rows, now) {
    const eligible = rows.filter((candle) => Number(candle.endAt) <= now);
    if (this.lastProcessedCandleEndAt == null) {
      const baseline = eligible.filter((candle) => Number(candle.endAt) <= this.startedAt).at(-1);
      if (baseline) this.lastProcessedCandleEndAt = Number(baseline.endAt);
    }
    const unseen = eligible.filter((candle) => this.lastProcessedCandleEndAt == null
      ? Number(candle.endAt) > this.startedAt
      : Number(candle.endAt) > this.lastProcessedCandleEndAt);
    for (const candle of unseen) {
      if (candle.marker) this.recordSignal(candle, now);
      this.lastProcessedCandleEndAt = Math.max(
        Number(this.lastProcessedCandleEndAt) || 0,
        Number(candle.endAt),
      );
    }
    if (unseen.length) this.dirty = true;
  }

  processThreeMinuteShadowSignals(rows, now) {
    const eligible = rows.filter((candle) => Number(candle.endAt) <= now);
    if (this.lastProcessedShadowCandleEndAt == null) {
      const baseline = eligible.filter((candle) => Number(candle.endAt) <= this.startedAt).at(-1);
      if (baseline) this.lastProcessedShadowCandleEndAt = Number(baseline.endAt);
    }
    const unseen = eligible.filter((candle) => this.lastProcessedShadowCandleEndAt == null
      ? Number(candle.endAt) > this.startedAt
      : Number(candle.endAt) > this.lastProcessedShadowCandleEndAt);
    for (const candle of unseen) {
      if (candle.marker) {
        const event = {
          type: 'SUPERTREND_SHADOW_SIGNAL',
          timeframe: '3m',
          signal: candle.marker,
          direction: candle.trend,
          at: Number(candle.endAt),
          candleStartAt: Number(candle.startAt),
          candleEndAt: Number(candle.endAt),
          open: Number(candle.open),
          high: Number(candle.high),
          low: Number(candle.low),
          close: Number(candle.close),
          volume: Number(candle.volume) || 0,
          closed: true,
          atr: Number(candle.atr),
          atrLength: DEFAULT_ATR_LENGTH,
          factor: DEFAULT_FACTOR,
          upperBand: Number(candle.upperBand),
          lowerBand: Number(candle.lowerBand),
          supertrend: Number(candle.supertrend),
          sourceBars: (candle.sourceBars || []).map((bar) => ({ ...bar, closed: true })),
          source: candle.source,
          feedUpdatedAt: Number(this.shadowCandleFeed?.updatedAt ?? this.shadowCandleFeed?.lastSuccessAt) || null,
          decisionAt: Number(now),
        };
        this.threeMinuteShadowSignals.push(event);
        this.threeMinuteShadowSignals = this.threeMinuteShadowSignals.slice(-MAX_EVENTS);
        const windowStart = this.signalWindowStart(candle);
        const schedule = this.shadowScheduleFor(windowStart);
        schedule.audit.push(event);
        schedule.audit = schedule.audit.slice(-200);
        if (Number(candle.endAt) > windowStart && Number(candle.endAt) < schedule.windowEnd) {
          schedule.intraWindowFlip = true;
          schedule.flipAt ||= Number(candle.endAt);
          schedule.flipSignal ||= candle.marker;
          schedule.exitPending = true;
        }
      }
      this.lastProcessedShadowCandleEndAt = Math.max(
        Number(this.lastProcessedShadowCandleEndAt) || 0,
        Number(candle.endAt),
      );
    }
    if (unseen.length) this.dirty = true;
  }

  setShadowWindowInitialSignal(schedule, rows) {
    if (schedule.initialized) return;
    const candle = rows.filter((item) => Number(item.endAt) <= schedule.windowStart && item.trend).at(-1);
    schedule.initialSignal = candle?.trend || null;
    schedule.initialSignalAt = candle ? Number(candle.endAt) : null;
    schedule.initialized = true;
  }

  syncShadowDepth(side, q) {
    const depth = this.shadowTickState.depth[side] || { asks: {}, bids: {} };
    for (const book of ['asks', 'bids']) {
      const next = {};
      for (const level of q[book] || []) {
        const old = depth[book][level.price];
        next[level.price] = {
          seen: level.size,
          available: old
            ? Math.min(level.size, old.available + Math.max(0, level.size - old.seen))
            : level.size,
        };
      }
      depth[book] = next;
    }
    this.shadowTickState.depth[side] = depth;
  }

  considerThreeMinuteShadow(market, now, rows) {
    if (this.shadowHold || !this.threeMinuteShadowAccount) {
      this.shadowStatus = this.shadowHold?.reason || 'SHADOW LEDGER UNAVAILABLE';
      return;
    }
    if (this.shadowTickState.windowStart !== Number(market.start)) {
      this.resetShadowTickState(Number(market.start));
    }
    const schedule = this.shadowScheduleFor(market.start);
    for (const side of ['UP', 'DOWN']) {
      const q = this.records['5m'].quotes[side];
      if (this.isFresh(q, market, side, now)) this.syncShadowDepth(side, q);
    }
    this.setShadowWindowInitialSignal(schedule, rows);
    const latest = rows.at(-1) || null;
    const position = this.threeMinuteShadowAccount.positions.find((item) =>
      Number(item.windowStart) === Number(market.start));
    if (position) position.mark = this.mark(position, this.records['5m'].quotes[position.side], now);

    if (position && latest && Number(latest.endAt) > Number(market.start)
      && latest.trend !== position.side) {
      schedule.intraWindowFlip = true;
      schedule.flipAt ||= Number(latest.endAt);
      schedule.flipSignal ||= latest.trend === 'UP' ? 'BUY' : 'SELL';
      schedule.exitPending = true;
    }
    if (schedule.intraWindowFlip) {
      if (position) this.tryThreeMinuteShadowFlipExit(position, market, now, schedule);
      else if (schedule.entryPositionId || this.threeMinuteShadowAccount.history.some((item) =>
        Number(item.windowStart) === Number(market.start))) {
        this.shadowStatus = 'Shadow position closed on the flip; next entry waits for the next window.';
      } else {
        this.shadowStatus = 'Signal flipped before entry; waiting for next window.';
      }
      return;
    }
    if (position) {
      this.shadowStatus = `Holding ${position.side} · 300-share shadow position`;
      return;
    }
    if (schedule.entryPositionId || this.threeMinuteShadowAccount.history.some((item) =>
      Number(item.windowStart) === Number(market.start))) {
      this.shadowStatus = 'This window shadow entry is already closed.';
      return;
    }
    if (Number(market.start) < this.firstEligibleWindowStart) {
      this.shadowStatus = 'Waiting for the next full window to start shadow trading.';
      return;
    }
    if (!schedule.initialSignal) {
      this.shadowStatus = 'No 3-minute signal at this window open.';
      return;
    }
    if (!latest || !latest.trend || !this.shadowFeedFresh(now)) {
      this.shadowStatus = 'Waiting for fresh completed 3-minute candles.';
      return;
    }
    if (latest.trend !== schedule.initialSignal && Number(latest.endAt) > Number(market.start)) {
      schedule.intraWindowFlip = true;
      schedule.flipAt ||= Number(latest.endAt);
      schedule.flipSignal ||= latest.trend === 'UP' ? 'BUY' : 'SELL';
      this.shadowStatus = '3-minute direction changed before entry; waiting for next window.';
      return;
    }
    const side = schedule.initialSignal;
    const q = this.records['5m'].quotes[side];
    if (!this.isFresh(q, market, side, now)) {
      this.shadowStatus = `Waiting for fresh ${side} quotes to simulate shadow entry.`;
      return;
    }
    this.tryThreeMinuteShadowEntry(market, side, latest, now, schedule);
    schedule.entryAttempted = true;
  }

  tryThreeMinuteShadowEntry(market, side, indicator, now, schedule) {
    const account = this.threeMinuteShadowAccount;
    const q = this.records['5m'].quotes[side];
    const fees = feeSchedule(market);
    if (!fees) {
      this.shadowStatus = 'Waiting for the market fee schedule for shadow entry.';
      return;
    }
    const plan = planFixedShareBuy({
      quote: q,
      availableDepth: this.shadowTickState.depth[side]?.asks,
      shares: TARGET_SHARES,
      fees,
    });
    if (!plan) {
      this.shadowStatus = `Waiting for full visible ask depth for ${TARGET_SHARES} shadow shares.`;
      return;
    }
    if (plan.totalSpend > account.cash + EPS) {
      this.shadowStatus = 'Insufficient shadow cash for the full 300-share entry.';
      return;
    }
    for (const fill of plan.fills) this.shadowTickState.depth[side].asks[fill.price].available -= fill.shares;
    const position = {
      id: `btc-supertrend-shadow-${market.start}-${side}-${++this.shadowTradeSequence}`,
      strategyId: SHADOW_STRATEGY_ID,
      strategyVersion: 1,
      timeframe: '5m',
      signalTimeframe: '3m',
      simulationOnly: true,
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[side],
      side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      status: 'OPEN',
      shares: plan.shares,
      initialShares: plan.shares,
      cost: plan.cost,
      initialCost: plan.cost,
      entryPrice: plan.entryPrice,
      targetShares: TARGET_SHARES,
      totalSpend: plan.totalSpend,
      feeRate: fees.rate,
      feeExponent: fees.exponent,
      entryFees: plan.fees,
      exitFees: 0,
      fees: plan.fees,
      proceeds: 0,
      payout: 0,
      fills: plan.fills,
      sales: [],
      supertrend: {
        signal: side === 'UP' ? 'BUY' : 'SELL',
        direction: side,
        timeframe: '3m',
        candleStartAt: Number(indicator.startAt),
        candleEndAt: Number(indicator.endAt),
        closed: true,
        open: Number(indicator.open),
        high: Number(indicator.high),
        low: Number(indicator.low),
        close: Number(indicator.close),
        atr: Number(indicator.atr),
        atrLength: DEFAULT_ATR_LENGTH,
        factor: DEFAULT_FACTOR,
        line: Number(indicator.supertrend),
        source: indicator.source,
        sourceBars: (indicator.sourceBars || []).map((bar) => ({ ...bar, closed: true })),
        feedUpdatedAt: Number(this.shadowCandleFeed?.updatedAt ?? this.shadowCandleFeed?.lastSuccessAt) || null,
        decisionAt: Number(now),
      },
      entryTick: {
        at: now,
        side,
        bestAsk: q.bestAsk,
        bestBid: q.bestBid,
        exchangeAt: q.exchangeAt,
        feedUpdatedAt: Number(this.shadowCandleFeed?.updatedAt ?? this.shadowCandleFeed?.lastSuccessAt) || null,
        orderType: 'SHADOW_PAPER_MARKET_FOK',
        actualOrderPlaced: false,
      },
      openedAt: now,
      mark: null,
    };
    account.cash = Math.max(0, account.cash - plan.totalSpend);
    position.mark = this.mark(position, q, now);
    account.positions.unshift(position);
    schedule.entryPositionId = position.id;
    schedule.entryAttempted = true;
    this.shadowStatus = `Simulated 300 ${side} shares · no order placed.`;
    this.shadowAudit(market.start, {
      type: 'SHADOW_ENTRY',
      timeframe: '3m',
      at: now,
      side,
      shares: TARGET_SHARES,
      entryPrice: plan.entryPrice,
      totalSpend: plan.totalSpend,
      fees: plan.fees,
      fills: plan.fills,
      signal: side === 'UP' ? 'BUY' : 'SELL',
      signalCandle: position.supertrend,
      lotId: position.id,
      actualOrderPlaced: false,
    });
  }

  tryThreeMinuteShadowFlipExit(position, market, now, schedule) {
    const q = this.records['5m'].quotes[position.side];
    if (!this.isFresh(q, market, position.side, now)) {
      schedule.exitPending = true;
      position.exitPending = true;
      position.status = 'SHADOW_EXIT_PENDING_SUPERTREND_FLIP';
      this.shadowStatus = `Flip exit waiting for fresh ${position.side} bids.`;
      return;
    }
    const availableDepth = this.shadowTickState.depth[position.side]?.bids || {};
    const fills = [];
    for (const level of q.bids || []) {
      const depth = availableDepth[level.price];
      const available = Number(depth?.available) || 0;
      if (available <= EPS || position.shares <= EPS) continue;
      const shares = Math.min(position.shares, available);
      const fee = takerFee(shares, level.price, {
        rate: Number(position.feeRate) || 0,
        exponent: Number(position.feeExponent) || 1,
      });
      const proceeds = shares * level.price - fee;
      position.shares -= shares;
      depth.available -= shares;
      position.exitFees = Number((position.exitFees + fee).toFixed(5));
      position.fees = Number((position.fees + fee).toFixed(5));
      position.proceeds = Number((position.proceeds + proceeds).toFixed(8));
      this.threeMinuteShadowAccount.cash += proceeds;
      fills.push({ price: level.price, shares, fee, proceeds, at: now });
    }
    if (fills.length) {
      position.sales.push(...fills);
      position.exitTriggeredAt ||= schedule.flipAt || now;
      position.exitReason = 'SUPERTREND_FLIP';
      position.mark = this.mark(position, q, now);
      this.dirty = true;
    }
    if (position.shares <= EPS) {
      position.shares = 0;
      position.closedAt = now;
      position.pnl = position.proceeds - position.cost - position.entryFees;
      position.payout = position.proceeds;
      position.exitPrice = (position.proceeds + position.exitFees) / position.initialShares;
      position.status = 'CLOSED_ON_SUPERTREND_FLIP';
      position.shares = position.initialShares;
      position.mark = null;
      const account = this.threeMinuteShadowAccount;
      account.positions = account.positions.filter((item) => item.id !== position.id);
      account.history.unshift(position);
      schedule.exitPending = false;
      schedule.positionClosedAt = now;
      this.shadowStatus = `3-minute flip closed ${position.side} · ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)} net.`;
      this.shadowAudit(market.start, {
        type: 'SHADOW_FLIP_EXIT',
        timeframe: '3m',
        at: now,
        side: position.side,
        sharesSold: position.initialShares,
        signal: schedule.flipSignal,
        flipAt: schedule.flipAt,
        proceeds: position.proceeds,
        exitFees: position.exitFees,
        pnl: position.pnl,
        fills,
        lotId: position.id,
        actualOrderPlaced: false,
      });
      return;
    }
    schedule.exitPending = true;
    position.exitPending = true;
    position.status = 'SHADOW_EXIT_PENDING_SUPERTREND_FLIP';
    this.shadowStatus = `Flip sold ${position.initialShares - position.shares} shares; retrying the remaining ${position.shares.toFixed(2)}.`;
    if (fills.length) {
      this.shadowAudit(market.start, {
        type: 'SHADOW_FLIP_EXIT_PARTIAL',
        timeframe: '3m',
        at: now,
        side: position.side,
        sharesSold: fills.reduce((sum, fill) => sum + fill.shares, 0),
        remainingShares: position.shares,
        signal: schedule.flipSignal,
        flipAt: schedule.flipAt,
        proceeds: position.proceeds,
        exitFees: position.exitFees,
        fills,
        lotId: position.id,
        actualOrderPlaced: false,
      });
    }
  }

  recordSignal(candle, decisionAt = this.now()) {
    const windowStart = this.signalWindowStart(candle);
    const schedule = this.scheduleFor(windowStart);
    const signal = candle.marker;
    const event = {
      type: 'SUPERTREND_SIGNAL',
      timeframe: ACTIVE_TIMEFRAME,
      signal,
      side: normalizeTrend(signal),
      at: Number(candle.endAt),
      candleStartAt: Number(candle.startAt),
      candleEndAt: Number(candle.endAt),
      closed: true,
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      atr: Number(candle.atr),
      atrLength: DEFAULT_ATR_LENGTH,
      factor: DEFAULT_FACTOR,
      upperBand: Number(candle.upperBand),
      lowerBand: Number(candle.lowerBand),
      supertrend: Number(candle.supertrend),
      sourceBars: candle.sourceBars,
      source: candle.source,
      feedUpdatedAt: Number(this.candleFeed?.updatedAt ?? this.candleFeed?.lastSuccessAt) || null,
      decisionAt: Number(decisionAt),
    };
    schedule.intraWindowFlip ||= Number(candle.endAt) > windowStart
      && Number(candle.endAt) < Number(schedule.windowEnd);
    if (schedule.intraWindowFlip && schedule.flipAt == null) {
      schedule.flipAt = Number(candle.endAt);
      schedule.flipSignal = signal;
    }
    this.audit(windowStart, event);
  }

  syncDepth(side, q) {
    const depth = this.tickState.depth[side] || { asks: {}, bids: {} };
    for (const book of ['asks', 'bids']) {
      const next = {};
      for (const level of q[book] || []) {
        const old = depth[book][level.price];
        next[level.price] = {
          seen: level.size,
          available: old
            ? Math.min(level.size, old.available + Math.max(0, level.size - old.seen))
            : level.size,
        };
      }
      depth[book] = next;
    }
    this.tickState.depth[side] = depth;
  }

  isFresh(q, market, side, now) {
    return Boolean(q) && q.tokenId === market.tokens[side]
      && q.updatedAt <= now && now - q.updatedAt <= MAX_QUOTE_AGE_MS
      && q.exchangeAt <= now + 1_000 && now - q.exchangeAt <= MAX_QUOTE_AGE_MS;
  }

  currentPosition(windowStart) {
    return this.accounts['5m'].positions.find((position) =>
      Number(position.windowStart) === Number(windowStart));
  }

  setWindowInitialSignal(schedule, rows) {
    if (schedule.initialized) return;
    const rowAtOpen = rows.filter((candle) => Number(candle.endAt) <= schedule.windowStart
      && candle.trend).at(-1);
    schedule.initialSignal = rowAtOpen?.trend || null;
    schedule.initialSignalAt = rowAtOpen ? Number(rowAtOpen.endAt) : null;
    schedule.initialized = true;
  }

  consider(timeframe, now) {
    if (this.resetHold || timeframe !== '5m') return;
    const record = this.records['5m'];
    const market = record?.market;
    if (!market || now < Number(market.start) || now >= Number(market.end)
      || market.raw?.closed || market.raw?.acceptingOrders === false) {
      if (record) record.status = 'Waiting for the current open BTC five-minute market.';
      return;
    }
    if (this.tickState.windowStart !== Number(market.start)) {
      this.resetTickState(Number(market.start));
      this.resetShadowTickState(Number(market.start));
    }
    const schedule = this.scheduleFor(market.start);
    const elapsedMs = now - Number(market.start);
    for (const side of ['UP', 'DOWN']) {
      const q = record.quotes[side];
      if (this.isFresh(q, market, side, now)) this.syncDepth(side, q);
    }

    const rows = this.indicatorRows(now);
    const shadowRows = this.threeMinuteShadowRows(now);
    this.processNewSignals(rows, now);
    this.processThreeMinuteShadowSignals(shadowRows, now);
    this.considerThreeMinuteShadow(market, now, shadowRows);
    this.setWindowInitialSignal(schedule, rows);
    const latest = rows.at(-1) || null;
    const activeSignal = latest?.trend || null;
    const candleFresh = this.feedFresh(now);
    const position = this.currentPosition(market.start);

    const entryWindowEligible = Number(market.start) >= this.firstEligibleWindowStart;
    if (!entryWindowEligible && !position) {
      record.status = 'Waiting for the next full five-minute window after activation.';
      return;
    }
    if (!candleFresh || !latest || !activeSignal) {
      record.status = !candleFresh
        ? 'Waiting for the fresh Binance one-second source feed.'
        : `Waiting for ${DEFAULT_ATR_LENGTH} complete 30-second candles for Supertrend.`;
      return;
    }

    if (position && Number(latest.endAt) > Number(market.start)
      && activeSignal !== position.side) {
      schedule.intraWindowFlip = true;
      schedule.flipAt ||= Number(latest.endAt);
      schedule.flipSignal ||= activeSignal === 'UP' ? 'BUY' : 'SELL';
      schedule.exitPending = true;
    }

    if (schedule.intraWindowFlip) {
      if (position) this.tryFlipExit(position, market, now, schedule);
      else record.status = 'Supertrend flipped during this window; next entry waits for the next window.';
      return;
    }
    if (position) {
      record.status = `Holding ${position.side} · Supertrend ${activeSignal}; watching for a flip.`;
      return;
    }
    if (!entryWindowEligible) {
      record.status = 'Waiting for the next full five-minute window after activation.';
      return;
    }
    if (schedule.entryPositionId) {
      record.status = 'This window position is closed; next entry waits for the next window.';
      return;
    }
    if (!schedule.initialSignal) {
      record.status = 'No valid Supertrend signal at window open; waiting for the next window.';
      return;
    }
    if (activeSignal !== schedule.initialSignal && latest.endAt > market.start) {
      schedule.intraWindowFlip = true;
      record.status = 'Supertrend changed before entry; next entry waits for the next window.';
      return;
    }
    const side = schedule.initialSignal;
    const q = record.quotes[side];
    if (!this.isFresh(q, market, side, now)) {
      record.status = `Waiting for a fresh ${side} book to buy 300 shares.`;
      return;
    }
    this.tryEntry(market, side, latest, now, schedule);
    schedule.entryAttempted = true;
  }

  tryEntry(market, side, indicator, now, schedule) {
    const record = this.records['5m'];
    const account = this.accounts['5m'];
    const q = record.quotes[side];
    const fees = feeSchedule(market);
    if (!fees) {
      record.status = 'Waiting for the market fee schedule.';
      return;
    }
    const plan = planFixedShareBuy({
      quote: q,
      availableDepth: this.tickState.depth[side]?.asks,
      shares: TARGET_SHARES,
      fees,
    });
    if (!plan) {
      record.status = `Waiting for full visible ask depth for ${TARGET_SHARES} shares.`;
      return;
    }
    if (plan.totalSpend > account.cash + EPS) {
      record.status = 'Insufficient paper cash for the full 300-share entry.';
      return;
    }
    for (const fill of plan.fills) {
      this.tickState.depth[side].asks[fill.price].available -= fill.shares;
    }
    const position = {
      id: `btc-supertrend-${market.start}-${side}-${++this.tradeSequence}`,
      strategyId: STRATEGY_ID,
      strategyVersion: STRATEGY.version,
      timeframe: '5m',
      marketId: market.id,
      marketSlug: market.slug,
      title: market.title,
      tokenId: market.tokens[side],
      side,
      windowStart: Number(market.start),
      windowEnd: Number(market.end),
      status: 'OPEN',
      shares: plan.shares,
      initialShares: plan.shares,
      cost: plan.cost,
      initialCost: plan.cost,
      entryPrice: plan.entryPrice,
      targetShares: TARGET_SHARES,
      totalSpend: plan.totalSpend,
      feeRate: fees.rate,
      feeExponent: fees.exponent,
      entryFees: plan.fees,
      exitFees: 0,
      fees: plan.fees,
      proceeds: 0,
      payout: 0,
      fills: plan.fills,
      sales: [],
      supertrend: {
        signal: side === 'UP' ? 'BUY' : 'SELL',
        direction: side,
        timeframe: ACTIVE_TIMEFRAME,
        candleStartAt: Number(indicator.startAt),
        candleEndAt: Number(indicator.endAt),
        open: Number(indicator.open),
        high: Number(indicator.high),
        low: Number(indicator.low),
        close: Number(indicator.close),
        atr: Number(indicator.atr),
        atrLength: DEFAULT_ATR_LENGTH,
        factor: DEFAULT_FACTOR,
        line: Number(indicator.supertrend),
        source: indicator.source,
        sourceBars: indicator.sourceBars,
      },
      entryTick: {
        at: now,
        side,
        bestAsk: q.bestAsk,
        bestBid: q.bestBid,
        exchangeAt: q.exchangeAt,
        feedUpdatedAt: Number(this.candleFeed?.updatedAt ?? this.candleFeed?.lastSuccessAt) || null,
        orderType: STRATEGY.executionOrderType,
      },
      openedAt: now,
      mark: null,
    };
    account.cash = Math.max(0, account.cash - plan.totalSpend);
    position.mark = this.mark(position, q, now);
    account.positions.unshift(position);
    schedule.entryPositionId = position.id;
    schedule.entryCount = 1;
    schedule.entrySignal = side;
    schedule.entryAt = now;
    schedule.exitPending = false;
    record.status = `Bought 300 ${side} shares · holding until a Supertrend flip or resolution.`;
    this.audit(market.start, {
      type: 'SUPERTREND_ENTRY',
      timeframe: ACTIVE_TIMEFRAME,
      at: now,
      side,
      shares: TARGET_SHARES,
      entryPrice: plan.entryPrice,
      bestAsk: q.bestAsk,
      totalSpend: plan.totalSpend,
      fees: plan.fees,
      fills: plan.fills,
      signal: side === 'UP' ? 'BUY' : 'SELL',
      signalCandle: {
        startAt: Number(indicator.startAt),
        endAt: Number(indicator.endAt),
        closed: true,
        open: Number(indicator.open),
        high: Number(indicator.high),
        low: Number(indicator.low),
        close: Number(indicator.close),
        sourceBars: (indicator.sourceBars || []).map((bar) => ({ ...bar, closed: true })),
        timeframe: ACTIVE_TIMEFRAME,
        source: indicator.source,
        feedUpdatedAt: Number(this.candleFeed?.updatedAt ?? this.candleFeed?.lastSuccessAt) || null,
        decisionAt: Number(now),
      },
      signalCandleEndAt: Number(indicator.endAt),
      signalSourceBars: indicator.sourceBars,
      atr: Number(indicator.atr),
      supertrend: Number(indicator.supertrend),
      feedUpdatedAt: Number(this.candleFeed?.updatedAt ?? this.candleFeed?.lastSuccessAt) || null,
      lotId: position.id,
    });
    this.log(`Supertrend ${side === 'UP' ? 'BUY' : 'SELL'}: bought exactly ${TARGET_SHARES} ${side} shares in PAPER mode.`);
  }

  tryFlipExit(position, market, now, schedule) {
    const record = this.records['5m'];
    const q = record.quotes[position.side];
    if (!this.isFresh(q, market, position.side, now)) {
      schedule.exitPending = true;
      position.exitPending = true;
      position.status = 'EXIT_PENDING_SUPERTREND_FLIP';
      record.status = `Supertrend flip · waiting for a fresh ${position.side} bid book to sell remaining shares.`;
      return;
    }
    const availableDepth = this.tickState.depth[position.side]?.bids || {};
    const fills = [];
    let remaining = Number(position.shares);
    for (const level of q.bids || []) {
      const depth = availableDepth[level.price];
      const available = Number(depth?.available) || 0;
      if (available <= EPS || remaining <= EPS) continue;
      const shares = Math.min(remaining, available);
      const fee = takerFee(shares, level.price, {
        rate: Number(position.feeRate) || 0,
        exponent: Number(position.feeExponent) || 1,
      });
      const proceeds = shares * level.price - fee;
      position.shares -= shares;
      remaining -= shares;
      depth.available -= shares;
      position.exitFees = Number((position.exitFees + fee).toFixed(5));
      position.fees = Number((position.fees + fee).toFixed(5));
      position.proceeds = Number((position.proceeds + proceeds).toFixed(8));
      this.accounts['5m'].cash += proceeds;
      fills.push({ price: level.price, shares, fee, proceeds, at: now });
    }
    if (fills.length) {
      position.sales.push(...fills);
      position.exitTriggeredAt ||= schedule.flipAt || now;
      position.exitReason = 'SUPERTREND_FLIP';
      position.mark = this.mark(position, q, now);
      this.dirty = true;
    }
    if (position.shares <= EPS) {
      position.shares = 0;
      position.closedAt = now;
      position.pnl = position.proceeds - position.cost - position.entryFees;
      position.payout = position.proceeds;
      position.exitPrice = (position.proceeds + position.exitFees) / position.initialShares;
      position.status = 'CLOSED_ON_SUPERTREND_FLIP';
      position.shares = position.initialShares;
      position.mark = null;
      const account = this.accounts['5m'];
      account.positions = account.positions.filter((item) => item.id !== position.id);
      account.history.unshift(position);
      schedule.exitPending = false;
      schedule.positionClosedAt = now;
      record.status = `Sold ${position.initialShares} ${position.side} shares after the Supertrend flip.`;
      this.audit(market.start, {
        type: 'SUPERTREND_FLIP_EXIT',
        at: now,
        side: position.side,
        sharesSold: position.initialShares,
        remainingShares: 0,
        signal: schedule.flipSignal,
        flipAt: schedule.flipAt,
        proceeds: position.proceeds,
        exitFees: position.exitFees,
        pnl: position.pnl,
        fills,
        lotId: position.id,
      });
      this.log(`Supertrend flip sold ${position.initialShares} ${position.side} shares; paper net P&L $${position.pnl.toFixed(2)}.`);
      return;
    }
    schedule.exitPending = true;
    position.exitPending = true;
    position.status = 'EXIT_PENDING_SUPERTREND_FLIP';
    record.status = `Supertrend flip · sold ${position.initialShares - position.shares} shares; retrying the remaining ${position.shares.toFixed(2)}.`;
    if (fills.length) {
      this.audit(market.start, {
        type: 'SUPERTREND_FLIP_EXIT_PARTIAL',
        at: now,
        side: position.side,
        sharesSold: fills.reduce((sum, fill) => sum + fill.shares, 0),
        remainingShares: position.shares,
        signal: schedule.flipSignal,
        flipAt: schedule.flipAt,
        proceeds: position.proceeds,
        exitFees: position.exitFees,
        fills,
        lotId: position.id,
      });
    }
  }

  shadowAccountSnapshot(now) {
    const account = this.threeMinuteShadowAccount;
    if (this.shadowHold || !account || !Array.isArray(account.positions)) {
      return {
        status: 'ERROR',
        error: this.shadowHold?.reason || 'The shadow ledger is unavailable.',
        initialCapital: SHADOW_STARTING_CAPITAL,
        positions: [],
        history: [],
      };
    }
    let knownPositionValue = 0;
    let valuationComplete = true;
    const positions = account.positions.map((position) => {
      const mark = now < Number(position.windowEnd) && position.mark
        && now - Number(position.mark.at) <= 5_000 ? position.mark : null;
      if (mark?.value == null) valuationComplete = false;
      else knownPositionValue += Number(mark.value);
      const unrealizedPnl = mark?.value == null
        ? null
        : Number(mark.value) + Number(position.proceeds || 0)
          - Number(position.cost) - Number(position.entryFees || 0);
      return {
        ...position,
        status: now >= Number(position.windowEnd) ? 'AWAITING_RESOLUTION' : position.status,
        mark,
        unrealizedPnl,
      };
    });
    const realizedPnl = account.history.reduce((sum, position) => sum + Number(position.pnl || 0), 0);
    const fees = [...account.positions, ...account.history]
      .reduce((sum, position) => sum + Number(position.fees || 0), 0);
    return {
      status: this.shadowStatus,
      initialCapital: account.initialCapital,
      cash: account.cash,
      settledBalance: account.initialCapital + realizedPnl,
      realizedPnl,
      equity: valuationComplete ? account.cash + knownPositionValue : null,
      knownPositionValue,
      valuationComplete,
      unrealizedPnl: valuationComplete
        ? positions.reduce((sum, position) => sum + Number(position.unrealizedPnl || 0), 0)
        : null,
      fees,
      wins: account.history.filter((position) => Number(position.pnl) > 0).length,
      losses: account.history.filter((position) => Number(position.pnl) < 0).length,
      positions,
      history: account.history.slice(0, 100),
      totalClosed: account.history.length,
      equityCurve: account.equityCurve.slice(-2_000),
      startedAt: this.shadowLedgerStartedAt,
      ledgerVersion: this.shadowLedgerVersion,
      simulationOnly: true,
      liveOrdersPlaced: false,
    };
  }

  async tick() {
    const previousSampleAt = this.lastSample;
    await super.tick();
    if (this.lastSample === previousSampleAt || this.shadowHold || !this.threeMinuteShadowAccount) return;
    const now = this.now();
    const snapshot = this.shadowAccountSnapshot(now);
    this.threeMinuteShadowAccount.equityCurve.push({
      at: now,
      equity: snapshot.equity,
      settledBalance: snapshot.settledBalance,
    });
    this.threeMinuteShadowAccount.equityCurve =
      this.threeMinuteShadowAccount.equityCurve.slice(-6_000);
    this.dirty = true;
    try {
      await this.flushLedger();
      this.dirty = false;
    } catch (error) {
      this.dirty = true;
      this.shadowStatus = `Shadow save failed: ${error.message}`;
    }
  }

  async settle(now) {
    await super.settle(now);
    for (const lot of this.accounts['5m'].history) {
      if (lot.status !== 'RESOLVED' || lot.exitReason) continue;
      lot.exitReason = 'MARKET_RESOLUTION';
      this.audit(lot.windowStart, {
        type: 'RESOLUTION',
        at: lot.closedAt,
        side: lot.side,
        lotId: lot.id,
        winner: lot.winner,
        payout: lot.payout,
        pnl: lot.pnl,
        reason: 'MARKET_RESOLUTION',
      });
    }
    if (this.shadowHold || !this.threeMinuteShadowAccount
      || now - (this.lastShadowSettlement || 0) < 10_000) return;
    this.lastShadowSettlement = now;
    for (const position of [...this.threeMinuteShadowAccount.positions]) {
      if (now < Number(position.windowEnd)) continue;
      position.status = 'AWAITING_RESOLUTION';
      position.mark = null;
      try {
        const market = await this.data.getMarket(position.marketId);
        if (String(market?.id) !== String(position.marketId)) {
          throw new Error('Shadow resolution market mismatch');
        }
        const winner = this.data.resolvedWinner(market);
        if (!winner) continue;
        const settlementPayout = winner === position.side ? position.shares : 0;
        position.closedAt = this.now();
        position.winner = winner;
        position.settlementPrice = winner === position.side ? 1 : 0;
        position.payout = Number(position.proceeds || 0) + settlementPayout;
        position.pnl = position.payout - position.cost - position.entryFees;
        position.exitPrice = (position.payout + Number(position.exitFees || 0))
          / Number(position.initialShares || position.shares);
        position.status = 'RESOLVED';
        position.resolution = { winner, payout: settlementPayout, checkedAt: position.closedAt };
        position.shares = position.initialShares || position.shares;
        this.threeMinuteShadowAccount.cash += settlementPayout;
        this.threeMinuteShadowAccount.positions = this.threeMinuteShadowAccount.positions
          .filter((item) => item.id !== position.id);
        this.threeMinuteShadowAccount.history.unshift(position);
        this.shadowAudit(position.windowStart, {
          type: 'SHADOW_RESOLUTION',
          timeframe: '3m',
          at: position.closedAt,
          side: position.side,
          lotId: position.id,
          winner,
          payout: settlementPayout,
          pnl: position.pnl,
          actualOrderPlaced: false,
        });
        this.shadowStatus = `Resolved ${position.side} ${winner === position.side ? 'WIN' : 'LOSS'} · ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)} net.`;
      } catch (error) {
        this.shadowStatus = `Waiting for official shadow settlement: ${error.message}`;
      }
    }
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    const migratingTimeframe = saved?.strategyId !== STRATEGY_ID;
    if (!COMPATIBLE_SUPERTREND_STRATEGY_IDS.includes(saved?.strategyId)
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid Supertrend paper ledger; it was left untouched.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (!COMPATIBLE_SUPERTREND_STRATEGY_IDS.includes(trade?.strategyId)
        || !['UP', 'DOWN'].includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees))) {
        throw new Error('Invalid trade record in the Supertrend paper ledger.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.windowSchedules = saved.windowSchedules || {};
    this.lastProcessedCandleEndAt = migratingTimeframe
      ? null
      : Number(saved.lastProcessedCandleEndAt) || null;
    this.lastProcessedShadowCandleEndAt = migratingTimeframe
      ? null
      : Number(saved.lastProcessedShadowCandleEndAt) || null;
    this.threeMinuteShadowSignals = Array.isArray(saved.threeMinuteShadowSignals)
      ? saved.threeMinuteShadowSignals.slice(-MAX_EVENTS)
      : [];
    if (saved.shadowLedgerVersion == null) {
      this.threeMinuteShadowAccount = emptyAccount(SHADOW_STARTING_CAPITAL);
      this.shadowLedgerStartedAt = this.now();
      this.shadowSchedules = {};
      this.shadowTradeSequence = 0;
      this.shadowLedgerVersion = SHADOW_LEDGER_VERSION;
      this.shadowHold = null;
      this.shadowStatus = 'Waiting for the next full window to begin the $10,000 shadow ledger.';
      this.dirty = true;
      this.log('Started a separate $10,000 3-minute shadow ledger; the active paper account was preserved.');
    } else {
      const shadowAccount = saved.threeMinuteShadowAccount;
      const validShadowAccount = saved.shadowLedgerVersion === SHADOW_LEDGER_VERSION
        && shadowAccount
        && Number(shadowAccount.initialCapital) === SHADOW_STARTING_CAPITAL
        && Number.isFinite(Number(shadowAccount.cash)) && Number(shadowAccount.cash) >= -EPS
        && Array.isArray(shadowAccount.positions)
        && Array.isArray(shadowAccount.history)
        && Array.isArray(shadowAccount.equityCurve)
        && saved.shadowSchedules && typeof saved.shadowSchedules === 'object'
        && !Array.isArray(saved.shadowSchedules);
      this.threeMinuteShadowAccount = shadowAccount;
      this.shadowLedgerStartedAt = Number(saved.shadowLedgerStartedAt) || this.startedAt;
      this.shadowSchedules = saved.shadowSchedules;
      this.shadowTradeSequence = Number(saved.shadowTradeSequence) || 0;
      this.shadowLedgerVersion = saved.shadowLedgerVersion;
      if (!validShadowAccount) {
        this.shadowHold = { reason: 'Shadow ledger validation failed; shadow data was preserved without modification.' };
        this.shadowStatus = 'SHADOW LEDGER HOLD · active 30-second bot unaffected';
      } else {
        this.shadowHold = null;
        this.shadowStatus = 'Restored independent $10,000 shadow ledger.';
        for (const trade of [...shadowAccount.positions, ...shadowAccount.history]) {
          if (trade?.strategyId !== SHADOW_STRATEGY_ID || !['UP', 'DOWN'].includes(trade.side)
            || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
            || !Number.isFinite(Number(trade.entryFees))) {
            this.shadowHold = { reason: 'A shadow trade record failed validation; shadow data was preserved.' };
            this.shadowStatus = 'SHADOW LEDGER HOLD · active 30-second bot unaffected';
            break;
          }
        }
      }
    }
    if (migratingTimeframe) {
      this.dirty = true;
      this.log(`Updated the existing paper ledger to version ${STRATEGY.version} without resetting cash, trades, positions, or the reset marker.`);
    }
    this.resetShadowTickState(null);
    this.resetTickState(null);
  }

  startFreshLedger(details) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.lastProcessedCandleEndAt = null;
    this.lastProcessedShadowCandleEndAt = null;
    this.threeMinuteShadowSignals = [];
    this.historyResetRequestId = RESET_REQUEST_ID;
    if (details.resetShadow === true) {
      this.threeMinuteShadowAccount = emptyAccount(SHADOW_STARTING_CAPITAL);
      this.shadowLedgerStartedAt = this.now();
      this.shadowSchedules = {};
      this.shadowTradeSequence = 0;
      this.shadowLedgerVersion = SHADOW_LEDGER_VERSION;
      this.shadowHold = null;
      this.shadowStatus = 'Waiting for the next full window to start shadow trading.';
    }
    this.resetShadowTickState(null);
    this.resetTickState(null);
    this.ledgerReset = {
      requestId: RESET_REQUEST_ID,
      at: this.now(),
      toStrategyId: STRATEGY_ID,
      initialCapital: STARTING_CAPITAL,
      ...details,
    };
    this.dirty = true;
    this.log(`Started a fresh $${STARTING_CAPITAL.toFixed(2)} Supertrend paper ledger (${details.mode}).`);
  }

  async flushLedger() {
    if (!this.ledgerStore || this.resetHold) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY_ID,
      strategyVersion: STRATEGY.version,
      historyResetRequestId: RESET_REQUEST_ID,
      accounts: this.accounts,
      events: this.events,
      tradeSequence: this.tradeSequence,
      windowSchedules: this.windowSchedules,
      lastProcessedCandleEndAt: this.lastProcessedCandleEndAt,
      lastProcessedShadowCandleEndAt: this.lastProcessedShadowCandleEndAt,
      threeMinuteShadowSignals: this.threeMinuteShadowSignals,
      shadowLedgerVersion: this.shadowLedgerVersion,
      shadowLedgerStartedAt: this.shadowLedgerStartedAt,
      threeMinuteShadowAccount: this.threeMinuteShadowAccount,
      shadowSchedules: this.shadowSchedules,
      shadowTradeSequence: this.shadowTradeSequence,
      ledgerReset: this.ledgerReset,
      savedAt: this.now(),
    }));
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try {
      await write;
      this.lastSavedAt = this.now();
      this.persistenceError = null;
    } catch (error) {
      this.persistenceError = error.message;
      throw error;
    }
  }

  auditSnapshot() {
    return {
      strategyId: STRATEGY_ID,
      windows: Object.values(this.windowSchedules)
        .sort((a, b) => b.windowStart - a.windowStart),
      threeMinuteShadowSignals: this.threeMinuteShadowSignals.slice(-MAX_EVENTS),
      threeMinuteShadowWindows: Object.values(this.shadowSchedules)
        .sort((a, b) => b.windowStart - a.windowStart),
      threeMinuteShadowAccount: this.shadowAccountSnapshot(this.now()),
    };
  }

  snapshot() {
    const base = super.snapshot();
    const now = this.now();
    const record = this.records['5m'];
    const market = record.market;
    const rows = this.indicatorRows(now);
    const currentSignal = rows.at(-1) || null;
    const shadowRows = this.threeMinuteShadowRows(now);
    const shadowCurrentSignal = shadowRows.at(-1) || null;
    const activeSignalAuditByEndAt = new Map(
      Object.values(this.windowSchedules)
        .flatMap((schedule) => schedule.audit || [])
        .filter((event) => event.type === 'SUPERTREND_SIGNAL' && event.timeframe !== '3m'
          && !String(event.source || '').includes('_AGGREGATED_TO_3M'))
        .map((event) => [Number(event.candleEndAt), event]),
    );
    const shadowSignalAuditByEndAt = new Map(
      this.threeMinuteShadowSignals.map((event) => [Number(event.candleEndAt), event]),
    );
    const chartCandles = rows.slice(-30).map((candle) => ({
      startAt: candle.startAt,
      endAt: candle.endAt,
      closed: true,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      atr: candle.atr,
      upperBand: candle.upperBand,
      lowerBand: candle.lowerBand,
      supertrend: candle.supertrend,
      trend: candle.trend,
      marker: candle.marker,
      source: candle.source,
      sourceBars: candle.sourceBars,
    }));
    const signals = rows.filter((candle) => candle.marker).slice(-30).map((candle) => ({
      ...activeSignalAuditByEndAt.get(Number(candle.endAt)),
      signal: candle.marker,
      direction: candle.trend,
      at: candle.endAt,
      candleStartAt: candle.startAt,
      candleEndAt: candle.endAt,
      closed: true,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      atr: candle.atr,
      supertrend: candle.supertrend,
      upperBand: candle.upperBand,
      lowerBand: candle.lowerBand,
      source: candle.source,
      sourceBars: candle.sourceBars,
    }));
    const shadowCandles = shadowRows.slice(-30).map((candle) => ({
      startAt: candle.startAt,
      endAt: candle.endAt,
      closed: true,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
      atr: candle.atr,
      upperBand: candle.upperBand,
      lowerBand: candle.lowerBand,
      supertrend: candle.supertrend,
      trend: candle.trend,
      marker: candle.marker,
      source: candle.source,
      sourceBars: (candle.sourceBars || []).map((bar) => ({ ...bar, closed: true })),
    }));
    const shadowSignals = shadowRows.filter((candle) => candle.marker).slice(-30).map((candle) => ({
      ...shadowSignalAuditByEndAt.get(Number(candle.endAt)),
      signal: candle.marker,
      direction: candle.trend,
      at: candle.endAt,
      candleStartAt: candle.startAt,
      candleEndAt: candle.endAt,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
      closed: true,
      atr: candle.atr,
      supertrend: candle.supertrend,
      upperBand: candle.upperBand,
      lowerBand: candle.lowerBand,
      source: candle.source,
      sourceBars: (candle.sourceBars || []).map((bar) => ({ ...bar, closed: true })),
      affectsTrading: false,
    }));
    const schedule = market ? this.windowSchedules[String(market.start)] : null;
    const shadowSchedule = market ? this.shadowSchedules[String(market.start)] : null;
    const elapsedMs = market ? Math.max(0, now - Number(market.start)) : 0;
    const shadowAccount = this.shadowAccountSnapshot(now);
    const feed = {
      status: 'UNAVAILABLE',
      source: STRATEGY.btcSource,
      product: 'BTCUSDT',
      granularitySeconds: 30,
      candleCount: 0,
      latestClosedCandle: null,
      lastSuccessAt: null,
      currentPrice: null,
      error: 'Binance BTC feed is not configured.',
      ...(this.candleFeed?.snapshot?.() || {}),
    };
    return {
      ...base,
      status: this.resetHold ? 'RUNNING_WITH_WARNINGS' : base.status,
      mode: 'PAPER',
      liveTradingEnabled: false,
      strategy: STRATEGY,
      btcCandleFeed: feed,
      shadowBtcCandleFeed: this.shadowCandleFeed?.snapshot?.() || null,
      supertrend: {
        indicator: STRATEGY.indicator,
        timeframe: ACTIVE_TIMEFRAME,
        atrLength: DEFAULT_ATR_LENGTH,
        factor: DEFAULT_FACTOR,
        signal: currentSignal?.marker || null,
        direction: currentSignal?.trend || null,
        line: currentSignal?.supertrend ?? null,
        atr: currentSignal?.atr ?? null,
        latestClosedCandle: currentSignal,
        candles: chartCandles,
        signals,
        feedFresh: this.feedFresh(now),
      },
      threeMinuteShadow: {
        mode: 'SHADOW PAPER',
        affectsTrading: false,
        affectsActiveTrading: false,
        updatesShadowAccount: true,
        indicator: STRATEGY.indicator,
        timeframe: '3m',
        atrLength: DEFAULT_ATR_LENGTH,
        factor: DEFAULT_FACTOR,
        signal: shadowCurrentSignal?.marker || null,
        direction: shadowCurrentSignal?.trend || null,
        line: shadowCurrentSignal?.supertrend ?? null,
        atr: shadowCurrentSignal?.atr ?? null,
        latestClosedCandle: shadowCurrentSignal,
        candles: shadowCandles,
        signals: shadowSignals,
        persistedSignalCount: this.threeMinuteShadowSignals.length,
        feedFresh: this.shadowFeedFresh(now),
        account: shadowAccount,
        currentWindow: market ? {
          start: Number(market.start),
          end: Number(market.end),
          status: this.shadowStatus,
          signalAtOpen: shadowSchedule?.initialSignal || null,
          entryPositionId: shadowSchedule?.entryPositionId || null,
          entryAttempted: Boolean(shadowSchedule?.entryAttempted),
          flipAt: shadowSchedule?.flipAt || null,
          flipSignal: shadowSchedule?.flipSignal || null,
          exitPending: Boolean(shadowSchedule?.exitPending),
          audit: shadowSchedule?.audit?.slice(-50).reverse() || [],
        } : {
          status: this.shadowStatus,
          entryPositionId: null,
          audit: [],
        },
      },
      currentWindow: market ? {
        title: market.title,
        start: Number(market.start),
        end: Number(market.end),
        secondsElapsed: Math.floor(elapsedMs / 1000),
        secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
        entriesOpen: !this.resetHold && Number(market.start) >= this.firstEligibleWindowStart
          && now < Number(market.end),
        status: record.status,
        targetShares: TARGET_SHARES,
        signalAtOpen: schedule?.initialSignal || null,
        activeSignal: currentSignal?.trend || null,
        entryPositionId: schedule?.entryPositionId || null,
        entryCount: schedule?.entryCount || 0,
        flipAt: schedule?.flipAt || null,
        flipSignal: schedule?.flipSignal || null,
        exitPending: schedule?.exitPending || false,
        intraWindowFlip: schedule?.intraWindowFlip || false,
        signals: schedule?.audit?.filter((event) => event.type === 'SUPERTREND_SIGNAL').slice(-12).reverse() || [],
        audit: schedule?.audit?.slice(-100).reverse() || [],
      } : null,
      resetHold: this.resetHold,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: RESET_REQUEST_ID,
      risk: { availableCash: this.accounts['5m'].cash },
    };
  }
}

SupertrendStrategyBot.STRATEGY = STRATEGY;
SupertrendStrategyBot.STARTING_CAPITAL = STARTING_CAPITAL;
SupertrendStrategyBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_SUPERTREND_RESET_REQUEST_ID = PREVIOUS_SUPERTREND_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
SupertrendStrategyBot.PREVIOUS_SUPERTREND_STRATEGY_ID = PREVIOUS_SUPERTREND_STRATEGY_ID;
SupertrendStrategyBot.LEGACY_ONE_MINUTE_STRATEGY_ID = LEGACY_ONE_MINUTE_STRATEGY_ID;
SupertrendStrategyBot.LEGACY_THREE_MINUTE_STRATEGY_ID = LEGACY_THREE_MINUTE_STRATEGY_ID;
SupertrendStrategyBot.CONFIRMED_RESET_COUNTS = CONFIRMED_RESET_COUNTS;
SupertrendStrategyBot.CONFIRMED_SUPERTREND_RESET_COUNTS = CONFIRMED_SUPERTREND_RESET_COUNTS;
SupertrendStrategyBot.RESET_MODE = 'permanent_clear';
SupertrendStrategyBot.PAPER_LEDGER_FILENAME = PAPER_LEDGER_FILENAME;
SupertrendStrategyBot.TARGET_SHARES = TARGET_SHARES;
SupertrendStrategyBot.WINDOW_MS = WINDOW_MS;
SupertrendStrategyBot.SHADOW_STARTING_CAPITAL = SHADOW_STARTING_CAPITAL;
SupertrendStrategyBot.SHADOW_STRATEGY_ID = SHADOW_STRATEGY_ID;
SupertrendStrategyBot.planFixedShareBuy = planFixedShareBuy;
SupertrendStrategyBot.feeSchedule = feeSchedule;
SupertrendStrategyBot.takerFee = takerFee;
SupertrendStrategyBot.quote = quote;
SupertrendStrategyBot.aggregateMinuteCandlesTo3m = aggregateMinuteCandlesTo3m;
SupertrendStrategyBot.calculateSupertrend = calculateSupertrend;

module.exports = SupertrendStrategyBot;
