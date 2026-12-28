'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const {
  DEFAULT_ATR_LENGTH,
  DEFAULT_FACTOR,
  aggregateSecondCandlesTo10s,
  calculateSupertrend,
} = require('./supertrend-indicator');

const STARTING_CAPITAL = 10_000;
const RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reset-20261228-v7';
const PREVIOUS_CURRENT_RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reset-20261227-v6';
const OLDER_CURRENT_RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reset-20261227-v5';
const PREVIOUS_RESET_REQUEST_ID = 'polymarket-btc5m-momentum-overtake-reset-20261225-v1';
const PREVIOUS_ACTIVE_RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reset-20261227-v4';
const PREVIOUS_STRATEGY_ID = 'btc5m-lagging-side-momentum-overtake-v1';
const CONFIRMED_RESET_COUNTS = Object.freeze({ closed: 28, open: 1 });
const PAPER_LEDGER_FILENAME = 'btc-5m-ask-drop-50sh-paper-v1.json';
const LEGACY_ONE_MINUTE_STRATEGY_ID = 'btc5m-binance-1m-supertrend-v1';
const LEGACY_THREE_MINUTE_STRATEGY_ID = 'btc5m-binance-3m-supertrend-v2';
const PREVIOUS_SUPERTREND_STRATEGY_ID = 'btc5m-binance-1m-supertrend-v3';
const PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID = 'btc5m-binance-30s-supertrend-v6';
const STRATEGY_ID = 'btc5m-binance-10s-supertrend-v7';
const COMPATIBLE_SUPERTREND_STRATEGY_IDS = Object.freeze([
  STRATEGY_ID,
  PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID,
  'btc5m-binance-30s-supertrend-v5',
  'btc5m-binance-1m-supertrend-v4',
  PREVIOUS_SUPERTREND_STRATEGY_ID,
  LEGACY_ONE_MINUTE_STRATEGY_ID,
  LEGACY_THREE_MINUTE_STRATEGY_ID,
]);
const ACTIVE_TIMEFRAME = '10s';
const ACTIVE_TIMEFRAME_MS = 10_000;
const WINDOW_MS = 300_000;
const MAX_QUOTE_AGE_MS = 3_000;
const MAX_CANDLE_AGE_MS = 10_000;
const MAX_AUDIT_WINDOWS = 288;
const INITIAL_ENTRY_BUDGET_USD = 150;
const DRAWDOWN_ENTRY_BUDGET_USD = 300;
const DRAWDOWN_TRIGGER_USD = 400;
const INITIAL_ENTRY_DELAY_MS = 5_000;
const SIGNAL_SIDE_TRIGGER_PRICE = 0.35;
const MAX_ENTRY_ASK = 0.70;
const STOP_LOSS_BID = 0.30;
const BUDGET_SPEND_TOLERANCE_USD = 0.01;
const EPS = 1e-7;

const STRATEGY = Object.freeze({
  id: STRATEGY_ID,
  version: 17,
  name: 'BTC 5m · Binance 10s Supertrend',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  windowDurationMs: WINDOW_MS,
  chartTimeframe: ACTIVE_TIMEFRAME,
  indicator: 'TradingView-style Supertrend',
  atrLength: DEFAULT_ATR_LENGTH,
  factor: DEFAULT_FACTOR,
  maxEntriesPerWindow: 1,
  initialEntryBudgetUsd: INITIAL_ENTRY_BUDGET_USD,
  drawdownEntryBudgetUsd: DRAWDOWN_ENTRY_BUDGET_USD,
  drawdownTriggerUsd: DRAWDOWN_TRIGGER_USD,
  initialEntryDelayMs: INITIAL_ENTRY_DELAY_MS,
  signalSideTriggerPrice: SIGNAL_SIDE_TRIGGER_PRICE,
  initialEntryPriceCap: MAX_ENTRY_ASK,
  maxEntryAsk: MAX_ENTRY_ASK,
  stopLossBid: STOP_LOSS_BID,
  maxQuoteAgeMs: MAX_QUOTE_AGE_MS,
  maxCandleAgeMs: MAX_CANDLE_AGE_MS,
  executionOrderType: 'PAPER_MARKET_FOK',
  exitOrderType: 'PAPER_MARKET_DEPTH',
  btcSource: 'Binance BTCUSDT 1-second klines aggregated into complete UTC-aligned 10-second OHLC candles',
  tokenPriceSource: 'Polymarket CLOB asks and bids for paper fills only',
  entryRule: 'Use a $150 all-in entry budget by default. Track the realized paper balance high-water mark; when the balance is at least $400 below that peak, use $300 all-in per entry until the balance recovers to the peak, then return to $150. Wait at least 5 seconds after each eligible 5-minute window opens. When the active completed 10-second Supertrend signal side has a fresh best ask at or below $0.35, arm the opposite side (BUY signal means DOWN entry and SELL signal means UP entry). Keep that side armed until its fresh best ask reaches $0.70 or lower; if Supertrend changes direction before entry, cancel the pending side and require the new signal side to qualify again. Buy only using asks at or below $0.70, require full visible depth for the selected all-in budget including fees, do not partially fill, and keep waiting for updated qualifying books if the price, depth, or cash is insufficient.',
  signalSideRule: 'OPPOSITE',
  flipRule: 'Do not sell or add positions after an intra-window Supertrend signal change. The original position remains subject to its $0.30 stop-loss and official market resolution.',
  exitRule: 'Sell the position at available paper-market bids when its best bid reaches or falls below $0.30. If the stop is not triggered, settle at official market resolution. No recovery entry or extra profit target is used.',
  warning: 'PAPER ONLY. Supertrend signals can whipsaw, Binance is not the Polymarket Chainlink settlement source, and paper results do not guarantee profit.',
});

function emptyAccount(initialCapital = STARTING_CAPITAL) {
  return {
    initialCapital,
    cash: initialCapital,
    positions: [],
    history: [],
    equityCurve: [],
    entryPriceStats: emptyEntryPriceStats(),
    stakeSizing: {
      highWaterMark: initialCapital,
      recoveryActive: false,
      recoveryTarget: null,
      updatedAt: null,
    },
  };
}

function realizedBalance(account) {
  return Number(account?.initialCapital || STARTING_CAPITAL)
    + (account?.history || []).reduce((sum, trade) => sum + (Number(trade?.pnl) || 0), 0);
}

function historicalRealizedHighWaterMark(account) {
  const initialCapital = Number(account?.initialCapital) || STARTING_CAPITAL;
  let balance = initialCapital;
  let peak = initialCapital;
  const history = (account?.history || [])
    .filter((trade) => Number.isFinite(Number(trade?.pnl)))
    .slice()
    .sort((a, b) => (Number(a.closedAt) || 0) - (Number(b.closedAt) || 0));
  for (const trade of history) {
    balance += Number(trade.pnl);
    peak = Math.max(peak, balance);
  }
  for (const point of account?.equityCurve || []) {
    const settledBalance = Number(point?.settledBalance);
    if (Number.isFinite(settledBalance)) peak = Math.max(peak, settledBalance);
  }
  return peak;
}

function calculateStakeSizing(account, now = null) {
  const currentBalance = realizedBalance(account);
  const previous = account?.stakeSizing || {};
  const highWaterMark = Math.max(
    Number(account?.initialCapital) || STARTING_CAPITAL,
    historicalRealizedHighWaterMark(account),
    Number(previous.highWaterMark) || 0,
  );
  let recoveryActive = Boolean(previous.recoveryActive);
  if (currentBalance >= highWaterMark - EPS) {
    recoveryActive = false;
  } else if (highWaterMark - currentBalance >= DRAWDOWN_TRIGGER_USD - EPS) {
    recoveryActive = true;
  }
  const recoveryTarget = recoveryActive ? highWaterMark : null;
  const updated = !Number.isFinite(Number(previous.highWaterMark))
    || Math.abs(Number(previous.highWaterMark) - highWaterMark) > EPS
    || Boolean(previous.recoveryActive) !== recoveryActive
    || (recoveryActive && Math.abs(Number(previous.recoveryTarget) - recoveryTarget) > EPS)
    || (!recoveryActive && previous.recoveryTarget != null);
  return {
    highWaterMark,
    recoveryActive,
    recoveryTarget,
    updatedAt: updated ? Number(now) || null : previous.updatedAt || null,
  };
}

function stakeSizingSnapshot(account) {
  const state = account?.stakeSizing || calculateStakeSizing(account);
  const currentRealizedBalance = realizedBalance(account);
  return {
    ...state,
    currentRealizedBalance,
    drawdownFromPeak: Math.max(0, state.highWaterMark - currentRealizedBalance),
    currentEntryBudgetUsd: state.recoveryActive
      ? DRAWDOWN_ENTRY_BUDGET_USD
      : INITIAL_ENTRY_BUDGET_USD,
    baseEntryBudgetUsd: INITIAL_ENTRY_BUDGET_USD,
    drawdownEntryBudgetUsd: DRAWDOWN_ENTRY_BUDGET_USD,
    drawdownTriggerUsd: DRAWDOWN_TRIGGER_USD,
  };
}

function emptyEntryPriceStats() {
  return {
    UP: { shares: 0, cost: 0, entries: 0 },
    DOWN: { shares: 0, cost: 0, entries: 0 },
  };
}

function buildEntryPriceStats(account) {
  const stats = emptyEntryPriceStats();
  for (const position of [...(account?.positions || []), ...(account?.history || [])]) {
    const side = position?.side;
    const shares = Number(position?.initialShares ?? position?.shares ?? position?.remainingShares);
    const entryPrice = Number(position?.entryPrice);
    if (!stats[side] || !Number.isFinite(shares) || shares <= EPS
      || !Number.isFinite(entryPrice) || entryPrice <= 0 || entryPrice >= 1) continue;
    stats[side].shares += shares;
    stats[side].cost += shares * entryPrice;
    stats[side].entries += 1;
  }
  for (const side of ['UP', 'DOWN']) {
    stats[side].shares = Number(stats[side].shares.toFixed(4));
    stats[side].cost = Number(stats[side].cost.toFixed(8));
  }
  return stats;
}

function validEntryPriceStats(stats) {
  return ['UP', 'DOWN'].every((side) => Number.isFinite(Number(stats?.[side]?.shares))
    && Number(stats[side].shares) >= 0
    && Number.isFinite(Number(stats?.[side]?.cost))
    && Number(stats[side].cost) >= 0
    && Number.isFinite(Number(stats?.[side]?.entries))
    && Number(stats[side].entries) >= 0);
}

function recordEntryPriceStats(account, side, shares, cost) {
  if (!validEntryPriceStats(account.entryPriceStats)) {
    account.entryPriceStats = buildEntryPriceStats(account);
  }
  const stats = account.entryPriceStats[side];
  stats.shares = Number((Number(stats.shares) + shares).toFixed(4));
  stats.cost = Number((Number(stats.cost) + cost).toFixed(8));
  stats.entries = Number(stats.entries) + 1;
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

function planBudgetBuy({
  quote: q,
  availableDepth,
  budgetUsd,
  fees,
  maxPrice = Infinity,
  maxPriceExclusive = false,
}) {
  if (!q || !Array.isArray(q.asks) || !Number.isFinite(budgetUsd) || budgetUsd <= 0) return null;
  let shares = 0;
  let cost = 0;
  let entryFees = 0;
  const fills = [];
  for (const level of q.asks) {
    const price = Number(level.price);
    if (!Number.isFinite(price) || price <= 0 || price >= 1) continue;
    if (maxPriceExclusive ? price >= maxPrice - EPS : price > maxPrice + EPS) break;
    const available = Number(availableDepth?.[level.price]?.available) || 0;
    if (available <= EPS) continue;
    const remainingBudget = budgetUsd - cost - entryFees;
    if (remainingBudget <= EPS) break;
    const feePerShare = fees.rate * Math.pow(price * (1 - price), fees.exponent);
    let quantity = Math.min(available, remainingBudget / (price + feePerShare));
    quantity = Math.floor((quantity + 1e-10) * 10_000) / 10_000;
    if (quantity <= EPS) continue;
    let fee = takerFee(quantity, price, fees);
    while (quantity > EPS && quantity * price + fee > remainingBudget + EPS) {
      quantity = Number((quantity - 0.0001).toFixed(4));
      fee = takerFee(quantity, price, fees);
    }
    if (quantity <= EPS) continue;
    fills.push({ price, shares: quantity, fee });
    shares += quantity;
    cost += quantity * price;
    entryFees += fee;
    if (budgetUsd - cost - entryFees <= BUDGET_SPEND_TOLERANCE_USD) break;
  }
  const totalSpend = Number((cost + entryFees).toFixed(5));
  if (shares <= EPS || budgetUsd - totalSpend > BUDGET_SPEND_TOLERANCE_USD + EPS) return null;
  return {
    shares: Number(shares.toFixed(4)),
    cost: Number(cost.toFixed(8)),
    fees: Number(entryFees.toFixed(5)),
    totalSpend,
    budgetUsd,
    entryPrice: cost / shares,
    fills,
  };
}

function normalizeTrend(value) {
  return value === 'BUY' ? 'UP' : value === 'SELL' ? 'DOWN' : value;
}

function oppositeSide(value) {
  const direction = normalizeTrend(value);
  return direction === 'UP' ? 'DOWN' : direction === 'DOWN' ? 'UP' : null;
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

  refreshStakeSizing(account = this.accounts['5m'], now = this.now()) {
    const previous = account.stakeSizing;
    const next = calculateStakeSizing(account, now);
    const changed = !previous
      || Math.abs((Number(previous.highWaterMark) || 0) - next.highWaterMark) > EPS
      || Boolean(previous.recoveryActive) !== next.recoveryActive
      || (next.recoveryActive
        && Math.abs((Number(previous.recoveryTarget) || 0) - next.recoveryTarget) > EPS)
      || (!next.recoveryActive && previous.recoveryTarget != null);
    account.stakeSizing = next;
    if (changed) {
      this.dirty = true;
      const current = realizedBalance(account);
      const drawdown = Math.max(0, next.highWaterMark - current);
      if (next.recoveryActive) {
        this.log(`Drawdown stake active: realized balance is $${drawdown.toFixed(2)} below its $${next.highWaterMark.toFixed(2)} high-water mark; the next entry budget is $${DRAWDOWN_ENTRY_BUDGET_USD.toFixed(2)} all-in.`);
      } else if (previous?.recoveryActive) {
        this.log(`Realized balance recovered to its $${next.highWaterMark.toFixed(2)} high-water mark; the next entry budget returned to $${INITIAL_ENTRY_BUDGET_USD.toFixed(2)} all-in.`);
      }
    }
    return stakeSizingSnapshot(account);
  }

  scheduleFor(windowStart) {
    const key = String(windowStart);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(windowStart),
        windowEnd: Number(windowStart) + WINDOW_MS,
        entryAttempted: false,
        entryPositionId: null,
        armedSignalDirection: null,
        armedSignalAt: null,
        armedSignalSideAsk: null,
        initialSignal: null,
        initialSignalAt: null,
        initialized: false,
        intraWindowFlip: false,
        flipAt: null,
        flipSignal: null,
        exitPending: false,
        entryCount: 0,
        lastEntrySignal: null,
        entrySignalDirection: null,
        lastEntrySignalDirection: null,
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
    schedule.lastEntrySignal ||= schedule.entrySignal || null;
    schedule.entrySignalDirection ||= null;
    schedule.lastEntrySignalDirection ||= null;
    schedule.initialEntryPositionId ||= schedule.entryPositionId || null;
    schedule.armedSignalDirection ||= null;
    schedule.armedSignalAt ||= null;
    schedule.armedSignalSideAsk ||= null;
    schedule.audit ||= [];
    schedule.initialized = Boolean(schedule.initialized);
    delete schedule.recoveryCount;
    delete schedule.lastRecoveryCheck;
    delete schedule.lastRecoveryAt;
    delete schedule.lastRecoveryRequiredNetProfit;
    delete schedule.lastRecoveryScenarioPnl;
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
      return `${event.signal} printed on the completed ${event.timeframe || ACTIVE_TIMEFRAME} BTC candle; entry side ${event.entrySide} is opposite.`;
    }
    if (event.type === 'SUPERTREND_ENTRY_ARMED') {
      return `${event.signalDirection} signal reached the $${SIGNAL_SIDE_TRIGGER_PRICE.toFixed(2)} trigger; waiting for ${event.entrySide} asks at or below $${MAX_ENTRY_ASK.toFixed(2)}.`;
    }
    if (event.type === 'SUPERTREND_ENTRY_ARM_CANCELLED') {
      return `Cancelled the pending ${event.entrySide} entry because Supertrend changed from ${event.signalDirection} to ${event.nextSignalDirection}.`;
    }
    if (event.type === 'SUPERTREND_ENTRY') {
      return `Bought ${Number(event.shares).toFixed(2)} ${event.side} initial shares against the ${event.signal} signal for $${Number(event.totalSpend || 0).toFixed(2)} all-in after the 5-second wait.`;
    }
    if (event.type === 'RESOLUTION') {
      return `${event.side} resolved ${event.winner}; paper P&L ${Number(event.pnl) >= 0 ? '+' : ''}$${Number(event.pnl).toFixed(2)}.`;
    }
    return `${event.side || 'BTC'} ${event.type}${event.reason ? `: ${event.reason}` : ''}.`;
  }

  indicatorRows(now) {
    const seconds = this.candleFeed?.feed?.closedCandles;
    const candles = Array.isArray(seconds)
      ? aggregateSecondCandlesTo10s(seconds)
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
      entrySide: oppositeSide(signal),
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
    if (positions.length) {
      this.manageStopLoss(positions[0], market, now);
      return;
    }
    const lastEntrySignal = this.latestWindowEntrySide(schedule, account, market.start);
    const lastEntrySignalDirection = schedule.lastEntrySignalDirection
      || schedule.entrySignalDirection
      || lastEntrySignal;
    const hasWindowEntry = Boolean(lastEntrySignal)
      || schedule.entryCount > 0
      || account.history.some((trade) => Number(trade.windowStart) === Number(market.start));

    const entryWindowEligible = Number(market.start) >= this.firstEligibleWindowStart;
    if (!entryWindowEligible && !hasWindowEntry) {
      record.status = 'Waiting for the next full five-minute window after activation.';
      return;
    }
    if (!hasWindowEntry && elapsedMs < INITIAL_ENTRY_DELAY_MS) {
      record.status = `Waiting until 5 seconds after the window opens before the initial entry.`;
      return;
    }
    if (!candleFresh || !latest || !activeSignal) {
      record.status = !candleFresh
        ? 'Waiting for the fresh Binance one-second source feed.'
        : `Waiting for ${DEFAULT_ATR_LENGTH} complete 10-second candles for Supertrend.`;
      return;
    }

    if (hasWindowEntry) {
      const signalChanged = Boolean(lastEntrySignalDirection)
        && activeSignal !== lastEntrySignalDirection;
      record.status = signalChanged
        ? `Supertrend changed to ${activeSignal} · no selling or additional entry; holding through resolution.`
        : positions.length
          ? `Holding ${positions.length} position(s) through official resolution · no additional entries this window.`
          : 'The initial entry has already resolved · no additional entries this window.';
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
    if (schedule.armedSignalDirection && schedule.armedSignalDirection !== activeSignal) {
      const previousSignal = schedule.armedSignalDirection;
      this.audit(market.start, {
        type: 'SUPERTREND_ENTRY_ARM_CANCELLED',
        at: now,
        signalDirection: previousSignal,
        entrySide: oppositeSide(previousSignal),
        nextSignalDirection: activeSignal,
      });
      schedule.armedSignalDirection = null;
      schedule.armedSignalAt = null;
      schedule.armedSignalSideAsk = null;
    }
    if (!schedule.armedSignalDirection) {
      const signalQuote = record.quotes[activeSignal];
      if (!this.isFresh(signalQuote, market, activeSignal, now)) {
        record.status = `Waiting for a fresh ${activeSignal} signal-side book at or below $${SIGNAL_SIDE_TRIGGER_PRICE.toFixed(2)}.`;
        return;
      }
      if (signalQuote.bestAsk == null || signalQuote.bestAsk > SIGNAL_SIDE_TRIGGER_PRICE + EPS) {
        record.status = `Waiting for the ${activeSignal} signal side to reach an ask at or below $${SIGNAL_SIDE_TRIGGER_PRICE.toFixed(2)}.`;
        return;
      }
      schedule.armedSignalDirection = activeSignal;
      schedule.armedSignalAt = now;
      schedule.armedSignalSideAsk = signalQuote.bestAsk;
      this.audit(market.start, {
        type: 'SUPERTREND_ENTRY_ARMED',
        at: now,
        signalDirection: activeSignal,
        signalSideAsk: signalQuote.bestAsk,
        entrySide: oppositeSide(activeSignal),
        maxEntryAsk: MAX_ENTRY_ASK,
      });
    }
    const signalDirection = schedule.armedSignalDirection;
    const side = oppositeSide(signalDirection);
    const q = record.quotes[side];
    if (!this.isFresh(q, market, side, now)) {
      record.status = `Waiting for a fresh ${side} book against the ${signalDirection} Supertrend signal.`;
      return;
    }
    if (q.bestAsk == null || q.bestAsk > MAX_ENTRY_ASK + EPS) {
      record.status = `The ${signalDirection} signal is at or below $${SIGNAL_SIDE_TRIGGER_PRICE.toFixed(2)}; waiting for the opposite ${side} ask to reach $${MAX_ENTRY_ASK.toFixed(2)} or lower.`;
      return;
    }
    this.tryEntry(
      market,
      side,
      latest,
      now,
      schedule,
      signalDirection,
      schedule.armedSignalSideAsk,
    );
    schedule.entryAttempted = true;
  }

  tryEntry(market, side, indicator, now, schedule, signalDirection = oppositeSide(side), signalSideAsk) {
    const record = this.records['5m'];
    const account = this.accounts['5m'];
    const q = record.quotes[side];
    const fees = feeSchedule(market);
    if (!fees) {
      record.status = 'Waiting for the market fee schedule.';
      return false;
    }
    const stakeSizing = this.refreshStakeSizing(account, now);
    const entryBudgetUsd = stakeSizing.currentEntryBudgetUsd;
    const plan = planBudgetBuy({
      quote: q,
      availableDepth: this.tickState.depth[side]?.asks,
      budgetUsd: entryBudgetUsd,
      fees,
      maxPrice: MAX_ENTRY_ASK,
    });
    if (!plan) {
      record.status = `The ${signalDirection} signal is at or below $${SIGNAL_SIDE_TRIGGER_PRICE.toFixed(2)}; waiting for enough fresh ${side} ask depth at or below $${MAX_ENTRY_ASK.toFixed(2)} to fill the full $${entryBudgetUsd.toFixed(2)} all-in budget.`;
      return false;
    }
    if (plan.totalSpend > account.cash + EPS) {
      record.status = `Insufficient paper cash for the $${entryBudgetUsd.toFixed(2)} all-in initial entry.`;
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
      entryType: 'INITIAL',
      shares: plan.shares,
      initialShares: plan.shares,
      cost: plan.cost,
      initialCost: plan.cost,
      entryPrice: plan.entryPrice,
      entryBudgetUsd,
      stakeMode: stakeSizing.recoveryActive ? 'DRAWDOWN_RECOVERY' : 'BASE',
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
        signal: signalDirection === 'UP' ? 'BUY' : 'SELL',
        direction: signalDirection,
        entrySide: side,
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
        signalSide: signalDirection,
        signalSideAsk,
        maxEntryAsk: MAX_ENTRY_ASK,
        entryBudgetUsd,
        stakeMode: stakeSizing.recoveryActive ? 'DRAWDOWN_RECOVERY' : 'BASE',
        highWaterMark: stakeSizing.highWaterMark,
        drawdownFromPeak: stakeSizing.drawdownFromPeak,
        recoveryTarget: stakeSizing.recoveryTarget,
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
    recordEntryPriceStats(account, side, plan.shares, plan.cost);
    position.mark = this.mark(position, q, now);
    account.positions.unshift(position);
    schedule.entryPositionId ||= position.id;
    schedule.initialEntryPositionId = position.id;
    schedule.entrySignal ||= side;
    schedule.entryAt ||= now;
    schedule.lastEntrySignal = side;
    schedule.lastEntryAt = now;
    schedule.entryCount += 1;
    schedule.entrySignalDirection ||= signalDirection;
    schedule.lastEntrySignalDirection = signalDirection;
    schedule.exitPending = false;
    record.status = `Bought ${plan.shares.toFixed(2)} ${side} shares with a $${entryBudgetUsd.toFixed(2)} all-in ${stakeSizing.recoveryActive ? 'drawdown' : 'base'} budget · stop at $${STOP_LOSS_BID.toFixed(2)} bid or hold to resolution.`;
    this.audit(market.start, {
      type: 'SUPERTREND_ENTRY',
      entryType: 'INITIAL',
      timeframe: ACTIVE_TIMEFRAME,
      at: now,
      side,
      shares: plan.shares,
      entryPrice: plan.entryPrice,
      bestAsk: q.bestAsk,
      totalSpend: plan.totalSpend,
      entryBudgetUsd,
      stakeMode: stakeSizing.recoveryActive ? 'DRAWDOWN_RECOVERY' : 'BASE',
      highWaterMark: stakeSizing.highWaterMark,
      drawdownFromPeak: stakeSizing.drawdownFromPeak,
      recoveryTarget: stakeSizing.recoveryTarget,
      fees: plan.fees,
      fills: plan.fills,
      signal: signalDirection === 'UP' ? 'BUY' : 'SELL',
      signalDirection,
      signalSideAsk,
      maxEntryAsk: MAX_ENTRY_ASK,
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
    this.log(`Supertrend ${signalDirection} signal at $${Number(signalSideAsk).toFixed(2)}: bought opposite ${side} ${plan.shares.toFixed(2)} shares for $${plan.totalSpend.toFixed(2)} all-in in PAPER mode.`);
    return true;
  }

  manageStopLoss(position, market, now) {
    const record = this.records['5m'];
    const account = this.accounts['5m'];
    const q = record.quotes[position.side];
    if (!this.isFresh(q, market, position.side, now)) {
      record.status = `Position open · waiting for a fresh ${position.side} bid to manage the $${STOP_LOSS_BID.toFixed(2)} stop.`;
      return;
    }

    if (!position.stopTriggeredAt) {
      if (q.bestBid == null || q.bestBid > STOP_LOSS_BID + EPS) {
        record.status = `Holding ${position.side} · stop-loss at or below $${STOP_LOSS_BID.toFixed(2)} bid; otherwise official resolution.`;
        return;
      }
      position.stopTriggeredAt = now;
      position.stopTriggerBid = q.bestBid;
      position.stopBookAt = q.updatedAt;
      position.stopLossPrice = STOP_LOSS_BID;
      position.status = 'STOP_PENDING';
      this.audit(market.start, {
        type: 'SUPERTREND_STOP_TRIGGER',
        at: now,
        side: position.side,
        bid: q.bestBid,
        threshold: STOP_LOSS_BID,
        lotId: position.id,
      });
      this.log(`Supertrend ${position.side} stop triggered at $${q.bestBid.toFixed(2)} bid; selling against available bids.`);
      this.dirty = true;
    }

    const levels = this.tickState.depth[position.side]?.bids || {};
    const fills = [];
    for (const level of q.bids || []) {
      const depth = levels[level.price];
      const available = Number(depth?.available) || 0;
      const shares = Math.min(position.shares, available);
      if (shares <= EPS) continue;
      const fee = takerFee(shares, level.price, {
        rate: Number(position.feeRate) || 0,
        exponent: Number(position.feeExponent) || 1,
      });
      const grossProceeds = shares * level.price;
      const netProceeds = Number((grossProceeds - fee).toFixed(8));
      position.shares = Number((position.shares - shares).toFixed(4));
      depth.available = Math.max(0, available - shares);
      position.exitFees = Number(((Number(position.exitFees) || 0) + fee).toFixed(5));
      position.fees = Number(((Number(position.fees) || 0) + fee).toFixed(5));
      position.proceeds = Number(((Number(position.proceeds) || 0) + netProceeds).toFixed(8));
      account.cash = Number((account.cash + netProceeds).toFixed(8));
      fills.push({ price: level.price, shares, fee, at: now });
    }

    if (fills.length) {
      position.sales = [...(position.sales || []), ...fills];
      position.stopBookAt = q.updatedAt;
      position.mark = this.mark(position, q, now);
      this.audit(market.start, {
        type: 'SUPERTREND_STOP_FILL',
        at: now,
        side: position.side,
        fills,
        remainingShares: position.shares,
        lotId: position.id,
      });
      this.dirty = true;
    }

    if (position.shares <= EPS) {
      position.shares = position.initialShares;
      position.closedAt = now;
      position.exitPrice = Number(((position.proceeds + position.exitFees) / position.initialShares).toFixed(8));
      position.pnl = Number((position.proceeds - position.cost - position.entryFees).toFixed(8));
      position.payout = position.proceeds;
      position.status = 'STOPPED';
      position.exitReason = 'STOP_LOSS';
      position.mark = null;
      account.positions = account.positions.filter((item) => item.id !== position.id);
      account.history.unshift(position);
      this.refreshStakeSizing(account, now);
      record.status = `Stopped ${position.side} at the $${STOP_LOSS_BID.toFixed(2)} threshold · this window's entry is complete.`;
      this.audit(market.start, {
        type: 'SUPERTREND_STOPPED',
        at: now,
        side: position.side,
        exitPrice: position.exitPrice,
        pnl: position.pnl,
        lotId: position.id,
      });
      this.log(`Supertrend ${position.side} stop completed: ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)} net.`);
    } else {
      record.status = `Stop triggered · sold ${fills.reduce((sum, fill) => sum + fill.shares, 0).toFixed(2)} shares; ${position.shares.toFixed(2)} remain for available bid depth.`;
    }
  }

  async settle(now) {
    await super.settle(now);
    this.refreshStakeSizing(this.accounts['5m'], now);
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
    const rebuildingEntryPriceStats = !validEntryPriceStats(account.entryPriceStats);
    if (rebuildingEntryPriceStats) account.entryPriceStats = buildEntryPriceStats(account);
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = cleanLedgerReset(saved.ledgerReset);
    this.windowSchedules = saved.windowSchedules || {};
    this.refreshStakeSizing(this.accounts['5m'], this.now());
    this.lastProcessedCandleEndAt = migratingTimeframe
      ? null
      : Number(saved.lastProcessedCandleEndAt) || null;
    this.dirty = this.dirty || removingShadowData || migratingTimeframe
      || rebuildingEntryPriceStats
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
    const accounts = { ...(base.accounts || {}) };
    if (accounts['5m']) {
      accounts['5m'] = {
        ...accounts['5m'],
        entryPriceStats: this.accounts['5m'].entryPriceStats,
        stakeSizing: stakeSizingSnapshot(this.accounts['5m']),
      };
    }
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
      accounts,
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
        initialEntryBudgetUsd: INITIAL_ENTRY_BUDGET_USD,
        entryBudgetUsd: stakeSizingSnapshot(this.accounts['5m']).currentEntryBudgetUsd,
        stakeSizing: stakeSizingSnapshot(this.accounts['5m']),
        initialEntryDelayMs: INITIAL_ENTRY_DELAY_MS,
        signalSideTriggerPrice: SIGNAL_SIDE_TRIGGER_PRICE,
        maxEntryAsk: MAX_ENTRY_ASK,
        stopLossBid: STOP_LOSS_BID,
        signalAtOpen: schedule?.initialSignal || null,
        entrySideAtOpen: oppositeSide(schedule?.initialSignal),
        activeSignal: currentSignal?.trend || null,
        activeEntrySide: oppositeSide(currentSignal?.trend),
        entryPositionId: schedule?.entryPositionId || null,
        armedSignalDirection: schedule?.armedSignalDirection || null,
        armedEntrySide: schedule?.armedSignalDirection
          ? oppositeSide(schedule.armedSignalDirection)
          : null,
        armedAt: schedule?.armedSignalAt || null,
        armedSignalSideAsk: schedule?.armedSignalSideAsk ?? null,
        entryCount: schedule?.entryCount || 0,
        totalEntryShares: Number(windowEntries.reduce((sum, event) =>
          sum + (Number(event.shares) || 0), 0).toFixed(4)),
        lastEntrySignal: schedule?.lastEntrySignal || schedule?.entrySignal || null,
        entrySignalDirection: schedule?.entrySignalDirection || null,
        lastEntrySignalDirection: schedule?.lastEntrySignalDirection || null,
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
SupertrendStrategyBot.PREVIOUS_CURRENT_RESET_REQUEST_ID = PREVIOUS_CURRENT_RESET_REQUEST_ID;
SupertrendStrategyBot.OLDER_CURRENT_RESET_REQUEST_ID = OLDER_CURRENT_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_ACTIVE_RESET_REQUEST_ID = PREVIOUS_ACTIVE_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
SupertrendStrategyBot.PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID = PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID;
SupertrendStrategyBot.PREVIOUS_SUPERTREND_STRATEGY_ID = PREVIOUS_SUPERTREND_STRATEGY_ID;
SupertrendStrategyBot.LEGACY_ONE_MINUTE_STRATEGY_ID = LEGACY_ONE_MINUTE_STRATEGY_ID;
SupertrendStrategyBot.LEGACY_THREE_MINUTE_STRATEGY_ID = LEGACY_THREE_MINUTE_STRATEGY_ID;
SupertrendStrategyBot.CONFIRMED_RESET_COUNTS = CONFIRMED_RESET_COUNTS;
SupertrendStrategyBot.RESET_MODE = 'archive_reset';
SupertrendStrategyBot.PAPER_LEDGER_FILENAME = PAPER_LEDGER_FILENAME;
SupertrendStrategyBot.INITIAL_ENTRY_BUDGET_USD = INITIAL_ENTRY_BUDGET_USD;
SupertrendStrategyBot.DRAWDOWN_ENTRY_BUDGET_USD = DRAWDOWN_ENTRY_BUDGET_USD;
SupertrendStrategyBot.DRAWDOWN_TRIGGER_USD = DRAWDOWN_TRIGGER_USD;
SupertrendStrategyBot.INITIAL_ENTRY_DELAY_MS = INITIAL_ENTRY_DELAY_MS;
SupertrendStrategyBot.SIGNAL_SIDE_TRIGGER_PRICE = SIGNAL_SIDE_TRIGGER_PRICE;
SupertrendStrategyBot.STOP_LOSS_BID = STOP_LOSS_BID;
SupertrendStrategyBot.planBudgetBuy = planBudgetBuy;
SupertrendStrategyBot.WINDOW_MS = WINDOW_MS;
SupertrendStrategyBot.feeSchedule = feeSchedule;
SupertrendStrategyBot.takerFee = takerFee;
SupertrendStrategyBot.realizedBalance = realizedBalance;
SupertrendStrategyBot.historicalRealizedHighWaterMark = historicalRealizedHighWaterMark;
SupertrendStrategyBot.calculateStakeSizing = calculateStakeSizing;
SupertrendStrategyBot.quote = quote;
SupertrendStrategyBot.calculateSupertrend = calculateSupertrend;

module.exports = SupertrendStrategyBot;
