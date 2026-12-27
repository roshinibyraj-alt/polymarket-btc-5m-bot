'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const {
  DEFAULT_ATR_LENGTH,
  DEFAULT_FACTOR,
  aggregateSecondCandlesTo30s,
  calculateSupertrend,
} = require('./supertrend-indicator');

const STARTING_CAPITAL = 10_000;
const RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reset-20261226-v3';
const PREVIOUS_RESET_REQUEST_ID = 'polymarket-btc5m-momentum-overtake-reset-20261225-v1';
const PREVIOUS_STRATEGY_ID = 'btc5m-lagging-side-momentum-overtake-v1';
const CONFIRMED_RESET_COUNTS = Object.freeze({ closed: 202, open: 0 });
const PAPER_LEDGER_FILENAME = 'btc-5m-ask-drop-50sh-paper-v1.json';
const LEGACY_ONE_MINUTE_STRATEGY_ID = 'btc5m-binance-1m-supertrend-v1';
const LEGACY_THREE_MINUTE_STRATEGY_ID = 'btc5m-binance-3m-supertrend-v2';
const PREVIOUS_SUPERTREND_STRATEGY_ID = 'btc5m-binance-1m-supertrend-v3';
const PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID = 'btc5m-binance-30s-supertrend-v5';
const STRATEGY_ID = 'btc5m-binance-30s-supertrend-v6';
const COMPATIBLE_SUPERTREND_STRATEGY_IDS = Object.freeze([
  STRATEGY_ID,
  PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID,
  'btc5m-binance-1m-supertrend-v4',
  PREVIOUS_SUPERTREND_STRATEGY_ID,
  LEGACY_ONE_MINUTE_STRATEGY_ID,
  LEGACY_THREE_MINUTE_STRATEGY_ID,
]);
const ACTIVE_TIMEFRAME = '30s';
const ACTIVE_TIMEFRAME_MS = 30_000;
const WINDOW_MS = 300_000;
const MAX_QUOTE_AGE_MS = 3_000;
const MAX_CANDLE_AGE_MS = 15_000;
const MAX_AUDIT_WINDOWS = 288;
const TARGET_SHARES = 300;
const INITIAL_ENTRY_PRICE_CAP = 0.40;
const EPS = 1e-7;

const STRATEGY = Object.freeze({
  id: STRATEGY_ID,
  version: 7,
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
  maxEntriesPerWindow: 10,
  initialEntryPriceCap: INITIAL_ENTRY_PRICE_CAP,
  recoverySizing: 'Size each opposite-signal entry so its net profit at resolution offsets the current window P&L deficit if that side wins; bounded by available paper cash and visible ask depth.',
  maxQuoteAgeMs: MAX_QUOTE_AGE_MS,
  maxCandleAgeMs: MAX_CANDLE_AGE_MS,
  executionOrderType: 'PAPER_MARKET_FOK',
  exitOrderType: 'OFFICIAL_MARKET_RESOLUTION',
  btcSource: 'Binance BTCUSDT 1-second klines aggregated into complete UTC-aligned 30-second OHLC candles',
  tokenPriceSource: 'Polymarket CLOB asks and bids for paper fills only',
  entryRule: 'For the first entry in each eligible 5-minute window, buy exactly 300 shares in the current completed 30-second Supertrend direction only when the entire visible ask-depth fill is at or below $0.40. If not, wait while the signal remains active.',
  flipRule: 'Do not sell on an intra-window signal change. When a new completed 30-second Supertrend signal changes direction after an entry, calculate a recovery buy on the newly signalled side without the $0.40 filter. Require fresh quotes and enough visible ask depth to fully size the recovery.',
  exitRule: 'Keep all positions open through the 5-minute window and settle them at official market resolution. Recovery size is calculated to offset the current window loss if the newly signalled side wins; no extra profit target is added.',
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

function planFixedShareBuy({ quote: q, availableDepth, shares: targetShares, fees, maxPrice = Infinity }) {
  if (!q || q.bestAsk == null || !Number.isFinite(targetShares) || targetShares <= 0) return null;
  let shares = 0;
  let cost = 0;
  let entryFees = 0;
  const fills = [];
  for (const level of q.asks || []) {
    if (Number(level.price) > maxPrice + EPS) break;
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

function planRecoveryBuy({ quote: q, availableDepth, requiredNetProfit, fees, maxSpend }) {
  if (!q || !Array.isArray(q.asks) || !Number.isFinite(requiredNetProfit)
    || requiredNetProfit <= EPS || !Number.isFinite(maxSpend) || maxSpend <= 0) return null;
  let shares = 0;
  let cost = 0;
  let entryFees = 0;
  let recoveredNet = 0;
  const fills = [];
  for (const level of q.asks) {
    const price = Number(level.price);
    if (!Number.isFinite(price) || price <= 0 || price >= 1) continue;
    const available = Number(availableDepth?.[level.price]?.available) || 0;
    if (available <= EPS) continue;
    const feePerShare = fees.rate * Math.pow(price * (1 - price), fees.exponent);
    const netProfitPerShare = 1 - price - feePerShare;
    if (netProfitPerShare <= EPS) continue;
    const remainingTarget = requiredNetProfit - recoveredNet;
    const needed = Math.ceil((remainingTarget / netProfitPerShare - 1e-10) * 10_000) / 10_000;
    const quantity = Math.min(available, needed);
    if (quantity <= EPS) continue;
    const fee = takerFee(quantity, price, fees);
    const nextCost = cost + quantity * price;
    const nextFees = entryFees + fee;
    if (nextCost + nextFees > maxSpend + EPS) return null;
    fills.push({ price, shares: quantity, fee });
    shares += quantity;
    cost = nextCost;
    entryFees = nextFees;
    recoveredNet += quantity - quantity * price - fee;
    if (recoveredNet + EPS >= requiredNetProfit) {
      return {
        shares,
        cost: Number(cost.toFixed(8)),
        fees: Number(entryFees.toFixed(5)),
        totalSpend: Number((cost + entryFees).toFixed(5)),
        entryPrice: cost / shares,
        fills,
        requiredNetProfit: Number(requiredNetProfit.toFixed(8)),
        projectedNetProfit: Number(recoveredNet.toFixed(8)),
      };
    }
  }
  return null;
}

function normalizeTrend(value) {
  return value === 'BUY' ? 'UP' : value === 'SELL' ? 'DOWN' : value;
}

const SHADOW_LEDGER_FIELDS = Object.freeze([
  'lastProcessedShadowCandleEndAt',
  'threeMinuteShadowSignals',
  'shadowLedgerVersion',
  'shadowLedgerStartedAt',
  'threeMinuteShadowAccount',
  'shadowSchedules',
  'shadowTradeSequence',
  'shadowComparison',
]);

function hasShadowLedgerData(saved) {
  return SHADOW_LEDGER_FIELDS.some((field) => Object.hasOwn(saved || {}, field))
    || Object.entries(saved?.ledgerReset || {}).some(([key, value]) =>
      /shadow/i.test(key) || value === 'active_and_shadow');
}

function cleanLedgerReset(reset) {
  if (!reset || typeof reset !== 'object') return reset || null;
  return Object.fromEntries(Object.entries(reset).filter(([key, value]) =>
    !/shadow/i.test(key) && value !== 'active_and_shadow'));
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
    this.startedAt = this.now();
    this.firstEligibleWindowStart = options.firstEligibleWindowStart == null
      ? Math.ceil(this.startedAt / WINDOW_MS) * WINDOW_MS
      : Number(options.firstEligibleWindowStart);
    this.lastProcessedCandleEndAt = null;
    this.resetTickState(null);
  }

  holdForReset(details) {
    this.resetHold = { ...details };
    this.status = 'RUNNING_WITH_WARNINGS';
  }

  start() {
    if (this.resetHold) return;
    this.candleFeed?.start?.();
    super.start();
  }

  stop() {
    this.candleFeed?.stop?.();
    super.stop();
  }

  resetTickState(windowStart) {
    this.tickState = { windowStart, depth: {} };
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
        recoveryCount: 0,
        lastEntrySignal: null,
        initialEntryPositionId: null,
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
    schedule.recoveryCount = Number(schedule.recoveryCount) || 0;
    schedule.lastEntrySignal ||= schedule.entrySignal || null;
    schedule.initialEntryPositionId ||= schedule.entryPositionId || null;
    schedule.audit ||= [];
    schedule.initialized = Boolean(schedule.initialized);
    return schedule;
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
      return event.entryType === 'RECOVERY'
        ? `Bought ${Number(event.shares).toFixed(2)} ${event.side} recovery shares; modeled target $${Number(event.requiredNetProfit || 0).toFixed(2)}.`
        : `Bought ${event.shares} ${event.side} initial shares under the $${INITIAL_ENTRY_PRICE_CAP.toFixed(2)} price cap.`;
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

  feedFresh(now) {
    if (typeof this.candleFeed?.isFresh === 'function') return this.candleFeed.isFresh(now);
    const feed = this.candleFeed?.snapshot?.() || {};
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

  currentPositions(windowStart) {
    return this.accounts['5m'].positions.filter((position) =>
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

  projectedWindowPnl(account, windowStart, winningSide) {
    let pnl = 0;
    for (const trade of account.history || []) {
      if (Number(trade.windowStart) === Number(windowStart)) {
        pnl += Number(trade.pnl) || 0;
      }
    }
    for (const position of account.positions || []) {
      if (Number(position.windowStart) !== Number(windowStart)) continue;
      const payout = position.side === winningSide ? Number(position.shares) : 0;
      pnl += payout
        + (Number(position.proceeds) || 0)
        - (Number(position.cost) || 0)
        - (Number(position.entryFees ?? position.fees) || 0);
    }
    return Number(pnl.toFixed(8));
  }

  latestWindowEntrySide(schedule, account, windowStart) {
    if (schedule.lastEntrySignal || schedule.entrySignal) {
      return schedule.lastEntrySignal || schedule.entrySignal;
    }
    const trades = [
      ...(account.history || []),
      ...(account.positions || []),
    ].filter((trade) => Number(trade.windowStart) === Number(windowStart))
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt));
    return trades.at(-1)?.side || null;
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
    }
    const schedule = this.scheduleFor(market.start);
    const elapsedMs = now - Number(market.start);
    for (const side of ['UP', 'DOWN']) {
      const q = record.quotes[side];
      if (this.isFresh(q, market, side, now)) this.syncDepth(side, q);
    }

    const rows = this.indicatorRows(now);
    this.processNewSignals(rows, now);
    this.setWindowInitialSignal(schedule, rows);
    const latest = rows.at(-1) || null;
    const activeSignal = latest?.trend || null;
    const candleFresh = this.feedFresh(now);
    const account = this.accounts['5m'];
    const positions = this.currentPositions(market.start);
    const lastEntrySignal = this.latestWindowEntrySide(schedule, account, market.start);
    const hasWindowEntry = Boolean(lastEntrySignal)
      || schedule.entryCount > 0
      || account.history.some((trade) => Number(trade.windowStart) === Number(market.start));

    const entryWindowEligible = Number(market.start) >= this.firstEligibleWindowStart;
    if (!entryWindowEligible && !hasWindowEntry) {
      record.status = 'Waiting for the next full five-minute window after activation.';
      return;
    }
    if (!candleFresh || !latest || !activeSignal) {
      record.status = !candleFresh
        ? 'Waiting for the fresh Binance one-second source feed.'
        : `Waiting for ${DEFAULT_ATR_LENGTH} complete 30-second candles for Supertrend.`;
      return;
    }

    if (hasWindowEntry) {
      if (!lastEntrySignal || activeSignal === lastEntrySignal) {
        record.status = positions.length
          ? `Holding ${positions.length} position(s) through resolution · waiting for a new Supertrend signal.`
          : `Window entry already resolved or closed · waiting for a new Supertrend signal.`;
        return;
      }
      const side = activeSignal;
      const q = record.quotes[side];
      if (!this.isFresh(q, market, side, now)) {
        record.status = `New ${side} signal · waiting for a fresh book to size the recovery bet.`;
        return;
      }
      const scenarioPnl = this.projectedWindowPnl(account, market.start, side);
      const requiredNetProfit = Math.max(0, -scenarioPnl);
      if (requiredNetProfit <= EPS) {
        schedule.lastRecoveryCheck = {
          at: now,
          signal: side,
          signalCandleEndAt: Number(latest.endAt),
          scenarioPnl,
          requiredNetProfit: 0,
          result: 'NO_RECOVERY_NEEDED',
        };
        record.status = `New ${side} signal · no recovery stake is needed if ${side} wins this window.`;
        return;
      }
      const fees = feeSchedule(market);
      if (!fees) {
        record.status = 'New signal · waiting for the market fee schedule before calculating recovery size.';
        return;
      }
      this.tryEntry(market, side, latest, now, schedule, {
        entryType: 'RECOVERY',
        requiredNetProfit,
        scenarioPnl,
      });
      return;
    }

    if (!entryWindowEligible) {
      record.status = 'Waiting for the next full five-minute window after activation.';
      return;
    }
    if (!schedule.initialSignal) {
      record.status = 'No valid Supertrend signal at window open; waiting for the next window.';
      return;
    }
    const side = activeSignal;
    const q = record.quotes[side];
    if (!this.isFresh(q, market, side, now)) {
      record.status = `Waiting for a fresh ${side} book before the initial entry.`;
      return;
    }
    if (Number(q.bestAsk) > INITIAL_ENTRY_PRICE_CAP + EPS) {
      record.status = `${side} ask ${Number(q.bestAsk).toFixed(2)} is above the $${INITIAL_ENTRY_PRICE_CAP.toFixed(2)} initial-entry cap; waiting for price to fall.`;
      return;
    }
    this.tryEntry(market, side, latest, now, schedule, { entryType: 'INITIAL' });
    schedule.entryAttempted = true;
  }

  tryEntry(market, side, indicator, now, schedule, {
    entryType = 'INITIAL',
    requiredNetProfit = 0,
    scenarioPnl = 0,
  } = {}) {
    const record = this.records['5m'];
    const account = this.accounts['5m'];
    const q = record.quotes[side];
    const fees = feeSchedule(market);
    if (!fees) {
      record.status = 'Waiting for the market fee schedule.';
      return false;
    }
    const plan = entryType === 'RECOVERY'
      ? planRecoveryBuy({
        quote: q,
        availableDepth: this.tickState.depth[side]?.asks,
        requiredNetProfit,
        fees,
        maxSpend: account.cash,
      })
      : planFixedShareBuy({
        quote: q,
        availableDepth: this.tickState.depth[side]?.asks,
        shares: TARGET_SHARES,
        fees,
        maxPrice: INITIAL_ENTRY_PRICE_CAP,
      });
    if (!plan) {
      record.status = entryType === 'RECOVERY'
        ? `Waiting for full visible ask depth and paper cash to cover the $${requiredNetProfit.toFixed(2)} recovery target.`
        : `Waiting for full visible ask depth for ${TARGET_SHARES} shares at or below $${INITIAL_ENTRY_PRICE_CAP.toFixed(2)}.`;
      return false;
    }
    if (plan.totalSpend > account.cash + EPS) {
      record.status = entryType === 'RECOVERY'
        ? 'Insufficient paper cash for the fully sized recovery bet.'
        : 'Insufficient paper cash for the full 300-share initial entry.';
      return false;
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
      entryType,
      shares: plan.shares,
      initialShares: plan.shares,
      cost: plan.cost,
      initialCost: plan.cost,
      entryPrice: plan.entryPrice,
      targetShares: entryType === 'INITIAL' ? TARGET_SHARES : plan.shares,
      recoveryTarget: entryType === 'RECOVERY' ? {
        requiredNetProfit: plan.requiredNetProfit,
        projectedNetProfit: plan.projectedNetProfit,
        scenarioPnlBefore: scenarioPnl,
        scenarioPnlAfter: Number((scenarioPnl + plan.projectedNetProfit).toFixed(8)),
        winningSide: side,
      } : null,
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
    schedule.entryPositionId ||= position.id;
    if (entryType === 'INITIAL') {
      schedule.initialEntryPositionId = position.id;
      schedule.entrySignal ||= side;
      schedule.entryAt ||= now;
    } else {
      schedule.recoveryCount += 1;
      schedule.lastRecoveryAt = now;
      schedule.lastRecoveryRequiredNetProfit = plan.requiredNetProfit;
      schedule.lastRecoveryScenarioPnl = scenarioPnl;
    }
    schedule.lastEntrySignal = side;
    schedule.lastEntryAt = now;
    schedule.entryCount += 1;
    schedule.exitPending = false;
    record.status = entryType === 'RECOVERY'
      ? `Placed ${plan.shares.toFixed(2)} ${side} recovery shares · no price cap · holding to resolution.`
      : `Bought 300 ${side} shares at or below $${INITIAL_ENTRY_PRICE_CAP.toFixed(2)} · holding to resolution.`;
    this.audit(market.start, {
      type: 'SUPERTREND_ENTRY',
      entryType,
      timeframe: ACTIVE_TIMEFRAME,
      at: now,
      side,
      shares: plan.shares,
      entryPrice: plan.entryPrice,
      bestAsk: q.bestAsk,
      totalSpend: plan.totalSpend,
      fees: plan.fees,
      fills: plan.fills,
      requiredNetProfit: plan.requiredNetProfit ?? null,
      projectedNetProfit: plan.projectedNetProfit ?? null,
      scenarioPnlBefore: entryType === 'RECOVERY' ? scenarioPnl : null,
      scenarioPnlAfter: entryType === 'RECOVERY'
        ? Number((scenarioPnl + plan.projectedNetProfit).toFixed(8))
        : null,
      priceCap: entryType === 'INITIAL' ? INITIAL_ENTRY_PRICE_CAP : null,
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
    this.dirty = true;
    this.log(entryType === 'RECOVERY'
      ? `Supertrend recovery ${side}: bought ${plan.shares.toFixed(2)} shares to cover a $${plan.requiredNetProfit.toFixed(2)} conditional recovery target in PAPER mode.`
      : `Supertrend initial ${side}: bought exactly ${TARGET_SHARES} shares at or below $${INITIAL_ENTRY_PRICE_CAP.toFixed(2)} in PAPER mode.`);
    return true;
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
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    const migratingTimeframe = saved?.strategyId !== STRATEGY_ID;
    const removingShadowData = hasShadowLedgerData(saved);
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
    this.ledgerReset = cleanLedgerReset(saved.ledgerReset);
    this.windowSchedules = saved.windowSchedules || {};
    this.lastProcessedCandleEndAt = migratingTimeframe
      ? null
      : Number(saved.lastProcessedCandleEndAt) || null;
    this.dirty = this.dirty || removingShadowData || migratingTimeframe
      || Number(saved?.strategyVersion) !== STRATEGY.version;
    if (removingShadowData) {
      this.log('Removed the retired shadow strategy data; the active paper ledger was preserved.');
    }
    if (migratingTimeframe) {
      this.log(`Updated the existing paper ledger to version ${STRATEGY.version} without resetting cash, trades, positions, or the reset marker.`);
    }
    this.resetTickState(null);
  }

  startFreshLedger(details) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.lastProcessedCandleEndAt = null;
    this.historyResetRequestId = RESET_REQUEST_ID;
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
    };
  }

  snapshot() {
    const base = super.snapshot();
    const now = this.now();
    const record = this.records['5m'];
    const market = record.market;
    const rows = this.indicatorRows(now);
    const currentSignal = rows.at(-1) || null;
    const activeSignalAuditByEndAt = new Map(
      Object.values(this.windowSchedules)
        .flatMap((schedule) => schedule.audit || [])
        .filter((event) => event.type === 'SUPERTREND_SIGNAL')
        .map((event) => [Number(event.candleEndAt), event]),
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
    const schedule = market ? this.windowSchedules[String(market.start)] : null;
    const windowEntries = (schedule?.audit || []).filter((event) =>
      event.type === 'SUPERTREND_ENTRY');
    const elapsedMs = market ? Math.max(0, now - Number(market.start)) : 0;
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
      currentWindow: market ? {
        title: market.title,
        start: Number(market.start),
        end: Number(market.end),
        secondsElapsed: Math.floor(elapsedMs / 1000),
        secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
        entriesOpen: !this.resetHold && now < Number(market.end)
          && (Number(market.start) >= this.firstEligibleWindowStart
            || Number(schedule?.entryCount) > 0),
        status: record.status,
        targetShares: TARGET_SHARES,
        initialEntryPriceCap: INITIAL_ENTRY_PRICE_CAP,
        signalAtOpen: schedule?.initialSignal || null,
        activeSignal: currentSignal?.trend || null,
        entryPositionId: schedule?.entryPositionId || null,
        entryCount: schedule?.entryCount || 0,
        totalEntryShares: Number(windowEntries.reduce((sum, event) =>
          sum + (Number(event.shares) || 0), 0).toFixed(4)),
        recoveryCount: schedule?.recoveryCount || 0,
        lastEntrySignal: schedule?.lastEntrySignal || schedule?.entrySignal || null,
        lastRecoveryCheck: schedule?.lastRecoveryCheck || null,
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
SupertrendStrategyBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
SupertrendStrategyBot.PREVIOUS_SUPERTREND_STRATEGY_ID = PREVIOUS_SUPERTREND_STRATEGY_ID;
SupertrendStrategyBot.LEGACY_ONE_MINUTE_STRATEGY_ID = LEGACY_ONE_MINUTE_STRATEGY_ID;
SupertrendStrategyBot.LEGACY_THREE_MINUTE_STRATEGY_ID = LEGACY_THREE_MINUTE_STRATEGY_ID;
SupertrendStrategyBot.CONFIRMED_RESET_COUNTS = CONFIRMED_RESET_COUNTS;
SupertrendStrategyBot.RESET_MODE = 'permanent_clear';
SupertrendStrategyBot.PAPER_LEDGER_FILENAME = PAPER_LEDGER_FILENAME;
SupertrendStrategyBot.TARGET_SHARES = TARGET_SHARES;
SupertrendStrategyBot.WINDOW_MS = WINDOW_MS;
SupertrendStrategyBot.planFixedShareBuy = planFixedShareBuy;
SupertrendStrategyBot.feeSchedule = feeSchedule;
SupertrendStrategyBot.takerFee = takerFee;
SupertrendStrategyBot.quote = quote;
SupertrendStrategyBot.calculateSupertrend = calculateSupertrend;

module.exports = SupertrendStrategyBot;
