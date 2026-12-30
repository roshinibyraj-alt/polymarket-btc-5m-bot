'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const STARTING_CAPITAL = 10_000;
const RESET_REQUEST_ID = 'polymarket-btc5m-history-reset-20261231-v1';
const PREVIOUS_SIZING_RESET_REQUEST_ID = 'polymarket-btc5m-independent-070-recovery-sizing-reset-20261230-v1';
const PEAK_SHARES_COUNTER_RESET_REQUEST_ID = 'polymarket-btc5m-peak-shares-counter-reset-20261230-v1';
const PREVIOUS_RECOVERY_RESET_REQUEST_ID = 'polymarket-btc5m-independent-070-recovery-0430-reset-20261230-v1';
const PREVIOUS_SUPERTREND_RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-flat300shares-reset-20261229-v9';
const PREVIOUS_SUPERTREND_STRATEGY_ID = 'btc5m-binance-10s-supertrend-v7';
const PREVIOUS_SUPERTREND_V3_STRATEGY_ID = 'btc5m-binance-1m-supertrend-v3';
const LEGACY_ONE_MINUTE_STRATEGY_ID = 'btc5m-binance-1m-supertrend-v1';
const LEGACY_THREE_MINUTE_STRATEGY_ID = 'btc5m-binance-3m-supertrend-v2';
const PREVIOUS_CURRENT_RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reverse-reset-20261229-v8';
const OLDER_CURRENT_RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reset-20261227-v5';
const PREVIOUS_RESET_REQUEST_ID = 'polymarket-btc5m-momentum-overtake-reset-20261225-v1';
const PREVIOUS_ACTIVE_RESET_REQUEST_ID = 'polymarket-btc5m-supertrend-reset-20261227-v4';
const PREVIOUS_STRATEGY_ID = 'btc5m-lagging-side-momentum-overtake-v1';
const CONFIRMED_RESET_COUNTS = Object.freeze({ closed: 28, open: 1 });
const PAPER_LEDGER_FILENAME = 'btc-5m-ask-drop-50sh-paper-v1.json';
const PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID = 'btc5m-binance-30s-supertrend-v6';
const STRATEGY_ID = 'btc5m-clob-independent-070-recovery-cutoff-v1';
const WINDOW_MS = 300_000;
const MAX_QUOTE_AGE_MS = 3_000;
const TAKE_PROFIT_RECONCILIATION_POLL_MS = 10_000;
const MAX_AUDIT_WINDOWS = 288;
const SHARES_PER_ENTRY = 50;
const ENTRY_PRICE_MIN = 0.70;
const ENTRY_PRICE_MAX = 0.72;
const STOP_LOSS_BID = 0.50;
const TAKE_PROFIT_BID = 0.99;
const TAKE_PROFIT_PAYOUT_PER_SHARE = 1;
const ENTRY_CUTOFF_MS = 270_000;
const CUTOFF_EXIT_BID = 0.90;
const RECOVERY_PROFIT_TARGET = 10;
const MAX_ENTRIES_PER_SIDE_PER_WINDOW = 1;
const EPS = 1e-7;

function formatShares(value) {
  const shares = Number(value);
  if (!Number.isFinite(shares)) return '0';
  return Math.abs(shares - Math.round(shares)) <= EPS
    ? String(Math.round(shares))
    : shares.toFixed(2);
}

const STRATEGY = Object.freeze({
  id: STRATEGY_ID,
  version: 4,
  name: 'BTC 5m · Independent UP/DOWN recovery',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  windowDurationMs: WINDOW_MS,
  entryPriceMin: ENTRY_PRICE_MIN,
  entryPriceMax: ENTRY_PRICE_MAX,
  baseSharesPerEntry: SHARES_PER_ENTRY,
  sharesPerEntry: SHARES_PER_ENTRY,
  stopLossBid: STOP_LOSS_BID,
  entryCutoffMs: ENTRY_CUTOFF_MS,
  cutoffExitBid: CUTOFF_EXIT_BID,
  recoveryProfitTargetUsd: RECOVERY_PROFIT_TARGET,
  takeProfitBid: TAKE_PROFIT_BID,
  takeProfitPayoutPerShare: TAKE_PROFIT_PAYOUT_PER_SHARE,
  recoverySizing: 'Size recovery entries so a winning $1.00-per-share result covers the side recovery deficit plus the $10 target, after estimated entry fees.',
  maxEntriesPerSidePerWindow: MAX_ENTRIES_PER_SIDE_PER_WINDOW,
  executionOrderType: 'PAPER_MARKET_FOK',
  exitOrderType: 'PAPER_MARKET_DEPTH',
  tokenPriceSource: 'Polymarket CLOB WebSocket best bids, asks, and visible depth',
  entryRule: 'Monitor UP and DOWN independently. Allow at most one filled entry per side per five-minute window. A side without an active recovery cycle buys exactly 50 shares when its fresh best ask is within $0.70–$0.72 inclusive. After a stop, do not enter that side again during the same window; in the next window, size its one eligible entry so a $1.00-per-share win is projected to recover the remaining stopped losses plus $10 net after estimated entry fees. Require full visible ask depth and enough paper cash for the entire order.',
  exitRule: 'When the side best bid reaches $0.99, record an immediate paper win at $1.00 per remaining share, queue that side’s recovery reset for the next window, and later reconcile against the official market result. Otherwise sell all available shares when the side best bid reaches or falls below $0.50. A stopped side cannot re-enter in that window; recovery sizing is eligible in its next window. At 4:30 elapsed, stop all new entries; from then until window end, sell any open position whose fresh best bid is below $0.90 regardless of P&L, while positions at or above $0.90 remain through official resolution.',
  warning: 'PAPER ONLY. CLOB price-band entries and simulated fills do not guarantee live execution or profit.',
});

function emptyRecoveryState() {
  return {
    UP: {
      active: false,
      netPnl: 0,
      targetNetPnl: RECOVERY_PROFIT_TARGET,
      stopCount: 0,
      startedAt: null,
      completedAt: null,
      lastCompletedNetPnl: null,
      pendingResetAtWindowStart: null,
      resetAppliedAt: null,
    },
    DOWN: {
      active: false,
      netPnl: 0,
      targetNetPnl: RECOVERY_PROFIT_TARGET,
      stopCount: 0,
      startedAt: null,
      completedAt: null,
      lastCompletedNetPnl: null,
      pendingResetAtWindowStart: null,
      resetAppliedAt: null,
    },
  };
}

function emptyAccount(initialCapital = STARTING_CAPITAL) {
  return {
    initialCapital,
    cash: initialCapital,
    positions: [],
    history: [],
    equityCurve: [],
    entryPriceStats: emptyEntryPriceStats(),
    recoveryBySide: emptyRecoveryState(),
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

function planFixedShareBuy({
  quote: q,
  availableDepth,
  targetShares,
  fees,
  maxPrice = Infinity,
  maxPriceExclusive = false,
}) {
  if (!q || !Array.isArray(q.asks) || !Number.isFinite(targetShares) || targetShares <= 0) return null;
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
    const remainingShares = targetShares - shares;
    let quantity = Math.min(available, remainingShares);
    quantity = Math.floor((quantity + 1e-10) * 10_000) / 10_000;
    if (quantity <= EPS) continue;
    const fee = takerFee(quantity, price, fees);
    if (quantity <= EPS) continue;
    fills.push({ price, shares: quantity, fee });
    shares += quantity;
    cost += quantity * price;
    entryFees += fee;
    if (shares >= targetShares - EPS) break;
  }
  if (shares < targetShares - EPS) return null;
  const totalSpend = Number((cost + entryFees).toFixed(5));
  return {
    shares: Number(targetShares.toFixed(4)),
    cost: Number(cost.toFixed(8)),
    fees: Number(entryFees.toFixed(5)),
    totalSpend,
    targetShares,
    entryPrice: cost / targetShares,
    fills,
  };
}

function ceilShares(value) {
  return Number((Math.ceil((value - EPS) * 10_000) / 10_000).toFixed(4));
}

function floorShares(value) {
  return Math.floor((value + 1e-10) * 10_000) / 10_000;
}

function recoverySharesForSettlement({
  quote: q,
  availableDepth,
  targetProfit,
  fees,
  maxPrice,
}) {
  if (!q || !Array.isArray(q.asks) || !Number.isFinite(targetProfit) || targetProfit <= EPS) {
    return null;
  }
  let shares = 0;
  let projectedProfit = 0;
  for (const level of q.asks) {
    const price = Number(level.price);
    if (!Number.isFinite(price) || price <= 0 || price >= 1) continue;
    if (price > maxPrice + EPS) break;
    const available = floorShares(Number(availableDepth?.[level.price]?.available) || 0);
    if (available <= EPS) continue;
    const netProfitPerShare = 1 - price
      - fees.rate * Math.pow(price * (1 - price), fees.exponent);
    if (netProfitPerShare <= EPS) continue;
    const remaining = targetProfit - projectedProfit;
    let quantity = Math.min(available, ceilShares(remaining / netProfitPerShare));
    if (quantity <= EPS) continue;
    let fee = takerFee(quantity, price, fees);
    let levelProfit = quantity * (1 - price) - fee;
    for (let attempt = 0; projectedProfit + levelProfit < targetProfit - EPS
      && quantity < available - EPS && attempt < 10; attempt += 1) {
      quantity = Math.min(available, ceilShares(quantity + 0.0001));
      fee = takerFee(quantity, price, fees);
      levelProfit = quantity * (1 - price) - fee;
    }
    if (projectedProfit + levelProfit >= targetProfit - EPS) {
      return Number((shares + quantity).toFixed(4));
    }
    shares += quantity;
    projectedProfit += levelProfit;
  }
  return null;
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
    this.peakSharesCounterResetAt = null;
    this.peakSharesCounterResetRequestId = null;
    this.historyResetRequestId = RESET_REQUEST_ID;
    this.resetHold = null;
    this.lastProcessedCandleEndAt = null;
    this.takeProfitResolutionChecks = new Map();
    this.resetTickState(null);
  }

  holdForReset(details) {
    this.resetHold = { ...details };
    this.status = 'RUNNING_WITH_WARNINGS';
  }

  start() {
    if (this.resetHold) return;
    super.start();
  }

  stop() {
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
        cutoffReached: false,
        cutoffReachedAt: null,
        entryCount: 0,
        entriesBySide: { UP: 0, DOWN: 0 },
        audit: [],
      };
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_AUDIT_WINDOWS)) delete this.windowSchedules[old];
    }
    const schedule = this.windowSchedules[key];
    schedule.windowEnd ||= Number(windowStart) + WINDOW_MS;
    schedule.cutoffReached = Boolean(schedule.cutoffReached);
    schedule.entryCount = Number(schedule.entryCount) || 0;
    schedule.entriesBySide ||= { UP: 0, DOWN: 0 };
    schedule.entriesBySide.UP = Number(schedule.entriesBySide.UP) || 0;
    schedule.entriesBySide.DOWN = Number(schedule.entriesBySide.DOWN) || 0;
    schedule.audit ||= [];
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
    if (event.type === 'BAND_ENTRY') {
      const recovery = event.entryType === 'RECOVERY'
        ? ` Recovery sizing targets +$${Number(event.recoveryTargetProfit).toFixed(2)} settlement profit.`
        : '';
      return `Bought ${formatShares(event.shares)} ${event.side} ${event.entryType === 'RECOVERY' ? 'recovery ' : ''}shares at an average $${Number(event.entryPrice).toFixed(3)} within the $0.70–$0.72 ask band.${recovery}`;
    }
    if (event.type === 'TAKE_PROFIT_099') {
      return `${event.side} take-profit triggered at a $0.99 best bid; credited $1.00 per remaining share and queued recovery reset for the next window. Official resolution reconciliation is pending.`;
    }
    if (event.type === 'TP_RESOLUTION_RECONCILIATION') {
      return `${event.side} take-profit reconciliation: official result ${event.winner}; ${event.matchesTakeProfit ? 'matches' : 'does not match'} the $0.99-triggered paper win.`;
    }
    if (event.type === 'POSITION_EXIT') {
      return `Sold ${formatShares(event.shares)} ${event.side} shares (${event.reason}) at an average ${Number(event.exitPrice).toFixed(3)}; net P&L ${Number(event.pnl) >= 0 ? '+' : ''}$${Number(event.pnl).toFixed(2)}.`;
    }
    if (event.type === 'RECOVERY_PROGRESS') {
      return `${event.side} recovery P&L is ${Number(event.netPnl) >= 0 ? '+' : ''}$${Number(event.netPnl).toFixed(2)} toward +$${RECOVERY_PROFIT_TARGET.toFixed(2)}.`;
    }
    if (event.type === 'RESOLUTION') {
      return `${event.side} resolved ${event.winner}; paper P&L ${Number(event.pnl) >= 0 ? '+' : ''}$${Number(event.pnl).toFixed(2)}.`;
    }
    return `${event.side || 'BTC'} ${event.type}${event.reason ? `: ${event.reason}` : ''}.`;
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
    this.applyPendingRecoveryResets(market, now);
    const schedule = this.scheduleFor(market.start);
    const elapsedMs = now - Number(market.start);
    for (const side of ['UP', 'DOWN']) {
      const q = record.quotes[side];
      if (this.isFresh(q, market, side, now)) this.syncDepth(side, q);
    }

    const cutoffReached = elapsedMs >= ENTRY_CUTOFF_MS;
    schedule.cutoffReached ||= cutoffReached;
    schedule.cutoffReachedAt ||= cutoffReached ? Number(market.start) + ENTRY_CUTOFF_MS : null;
    const positions = this.currentPositions(market.start);
    for (const position of positions) {
      const q = record.quotes[position.side];
      if (position.exitTriggeredAt) {
        this.managePositionExit(position, market, now, position.exitReasonPending);
        continue;
      }
      if (!this.isFresh(q, market, position.side, now) || q.bestBid == null) continue;
      if (q.bestBid >= TAKE_PROFIT_BID - EPS) {
        this.takeProfitPosition(position, market, now, q.bestBid);
      } else if (q.bestBid <= STOP_LOSS_BID + EPS) {
        this.managePositionExit(position, market, now, 'STOP_LOSS');
      } else if (cutoffReached && q.bestBid < CUTOFF_EXIT_BID - EPS) {
        this.managePositionExit(position, market, now, 'WINDOW_CUTOFF');
      }
    }

    if (cutoffReached) {
      const remaining = this.currentPositions(market.start);
      const waitingForQuote = remaining.some((position) =>
        !this.isFresh(record.quotes[position.side], market, position.side, now));
      record.status = waitingForQuote
        ? 'Entry cutoff passed at 4:30 · waiting for fresh side prices to apply the $0.90 exit rule.'
        : remaining.length
          ? `Entry cutoff passed at 4:30 · ${remaining.length} position(s) remain at or above $0.90 bid and will be checked until window end.`
          : 'Entry cutoff passed at 4:30 · no positions remain in this window.';
      this.dirty = true;
      return;
    }

    const account = this.accounts['5m'];
    const openSides = new Set(this.currentPositions(market.start).map((position) => position.side));
    const waiting = [];
    for (const side of ['UP', 'DOWN']) {
      if (openSides.has(side)) continue;
      if (Number(schedule.entriesBySide[side]) >= MAX_ENTRIES_PER_SIDE_PER_WINDOW) {
        waiting.push(account.recoveryBySide?.[side]?.active
          ? `${side} already entered this window; recovery is deferred to the next window`
          : `${side} already entered this window`);
        continue;
      }
      const q = record.quotes[side];
      if (!this.isFresh(q, market, side, now)) {
        waiting.push(`fresh ${side} book`);
        continue;
      }
      if (q.bestAsk == null || q.bestAsk < ENTRY_PRICE_MIN - EPS
        || q.bestAsk > ENTRY_PRICE_MAX + EPS) continue;
      if (this.tryEntry(market, side, now, schedule)) continue;
      waiting.push(record.status || `${side} full entry-size depth/cash`);
    }
    if (waiting.length) {
      record.status = `Side status: ${waiting.join(' · ')}.`;
    } else {
      record.status = `Monitoring UP and DOWN independently · enter at $${ENTRY_PRICE_MIN.toFixed(2)}–$${ENTRY_PRICE_MAX.toFixed(2)} ask · 50 shares each · entries close at 4:30.`;
    }
  }

  tryEntry(market, side, now, schedule) {
    const record = this.records['5m'];
    const account = this.accounts['5m'];
    if (Number(schedule.entriesBySide[side]) >= MAX_ENTRIES_PER_SIDE_PER_WINDOW) {
      record.status = account.recoveryBySide?.[side]?.active
        ? `${side} already entered this window; recovery is deferred to the next window.`
        : `${side} already entered this window.`;
      return false;
    }
    const q = record.quotes[side];
    const fees = feeSchedule(market);
    if (!fees) {
      record.status = 'Waiting for the market fee schedule.';
      return false;
    }
    const recovery = account.recoveryBySide?.[side];
    const recoveryTargetProfit = recovery?.active
      ? Math.max(0, Number(recovery.targetNetPnl) - Number(recovery.netPnl))
      : 0;
    let targetShares = SHARES_PER_ENTRY;
    if (recovery?.active) {
      targetShares = recoverySharesForSettlement({
        quote: q,
        availableDepth: this.tickState.depth[side]?.asks,
        targetProfit: recoveryTargetProfit,
        fees,
        maxPrice: ENTRY_PRICE_MAX,
      });
      if (!Number.isFinite(targetShares) || targetShares <= EPS) {
        record.status = `Recovery needs ${recoveryTargetProfit.toFixed(2)} net profit at settlement; waiting for enough visible ask depth within the entry band.`;
        return false;
      }
    }
    let plan = planFixedShareBuy({
      quote: q,
      availableDepth: this.tickState.depth[side]?.asks,
      targetShares,
      fees,
      maxPrice: ENTRY_PRICE_MAX,
    });
    if (plan && recovery?.active) {
      let projectedSettlementProfit = plan.shares - plan.cost - plan.fees;
      for (let attempt = 0; projectedSettlementProfit < recoveryTargetProfit - EPS
        && attempt < 10; attempt += 1) {
        targetShares = ceilShares(targetShares + 0.0001);
        plan = planFixedShareBuy({
          quote: q,
          availableDepth: this.tickState.depth[side]?.asks,
          targetShares,
          fees,
          maxPrice: ENTRY_PRICE_MAX,
        });
        if (!plan) break;
        projectedSettlementProfit = plan.shares - plan.cost - plan.fees;
      }
      if (plan && projectedSettlementProfit < recoveryTargetProfit - EPS) plan = null;
    }
    if (!plan) {
      record.status = recovery?.active
        ? `Waiting for full visible ask depth to buy ${targetShares.toFixed(2)} recovery ${side} shares within the entry band.`
        : `Waiting for full visible ask depth to buy exactly ${SHARES_PER_ENTRY} ${side} shares within $${ENTRY_PRICE_MIN.toFixed(2)}–$${ENTRY_PRICE_MAX.toFixed(2)}.`;
      return false;
    }
    if (plan.totalSpend > account.cash + EPS) {
      record.status = `Insufficient paper cash for ${plan.shares.toFixed(2)} ${recovery?.active ? 'recovery ' : ''}${side} shares including fees.`;
      return false;
    }
    for (const fill of plan.fills) {
      this.tickState.depth[side].asks[fill.price].available -= fill.shares;
    }
    const position = {
      id: `btc-band-${market.start}-${side}-${++this.tradeSequence}`,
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
      entryType: recovery?.active ? 'RECOVERY' : 'BAND_TRIGGER',
      requestedShares: targetShares,
      shares: plan.shares,
      initialShares: plan.shares,
      cost: plan.cost,
      initialCost: plan.cost,
      entryPrice: plan.entryPrice,
      stakeMode: recovery?.active ? 'RECOVERY_SHARES' : 'FLAT_SHARES',
      recoveryTargetProfit: recovery?.active ? recoveryTargetProfit : null,
      projectedSettlementProfit: recovery?.active
        ? Number((plan.shares - plan.cost - plan.fees).toFixed(8))
        : null,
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
      entryTick: {
        at: now,
        side,
        requestedShares: targetShares,
        stakeMode: recovery?.active ? 'RECOVERY_SHARES' : 'FLAT_SHARES',
        bestAsk: q.bestAsk,
        bestBid: q.bestBid,
        exchangeAt: q.exchangeAt,
        orderType: STRATEGY.executionOrderType,
      },
      openedAt: now,
      mark: null,
    };
    account.cash = Math.max(0, account.cash - plan.totalSpend);
    recordEntryPriceStats(account, side, plan.shares, plan.cost);
    position.mark = this.mark(position, q, now);
    account.positions.unshift(position);
    schedule.entryPositionId = position.id;
    schedule.entryAt = now;
    schedule.entryCount += 1;
    schedule.entriesBySide[side] = Number(schedule.entriesBySide[side] || 0) + 1;
    schedule.lastEntrySide = side;
    schedule.lastEntryAt = now;
    record.status = `Bought ${plan.shares.toFixed(2)} ${recovery?.active ? 'recovery ' : ''}${side} shares at average $${plan.entryPrice.toFixed(3)} · $${plan.totalSpend.toFixed(2)} including fees.`;
    this.audit(market.start, {
      type: 'BAND_ENTRY',
      entryType: position.entryType,
      at: now,
      side,
      shares: plan.shares,
      requestedShares: targetShares,
      entryPrice: plan.entryPrice,
      bestAsk: q.bestAsk,
      totalSpend: plan.totalSpend,
      stakeMode: position.stakeMode,
      recoveryTargetProfit: position.recoveryTargetProfit,
      projectedSettlementProfit: position.projectedSettlementProfit,
      fees: plan.fees,
      fills: plan.fills,
      entryBand: [ENTRY_PRICE_MIN, ENTRY_PRICE_MAX],
      lotId: position.id,
    });
    this.dirty = true;
    this.log(`CLOB ${side} ask entered the $${ENTRY_PRICE_MIN.toFixed(2)}–$${ENTRY_PRICE_MAX.toFixed(2)} band: bought ${plan.shares.toFixed(2)} ${recovery?.active ? 'recovery ' : ''}shares for $${plan.totalSpend.toFixed(2)} including fees in PAPER mode.`);
    return true;
  }

  takeProfitPosition(position, market, now, triggerBid) {
    const account = this.accounts['5m'];
    const shares = Number(position.shares) || 0;
    if (shares <= EPS) return;

    const payout = Number((shares * TAKE_PROFIT_PAYOUT_PER_SHARE).toFixed(8));
    position.closedAt = now;
    position.exitPrice = TAKE_PROFIT_PAYOUT_PER_SHARE;
    position.exitTriggerBid = triggerBid;
    position.exitReason = 'TAKE_PROFIT_099';
    position.exitType = 'PAPER_TAKE_PROFIT';
    position.exitReasonPending = null;
    position.payout = Number(((Number(position.proceeds) || 0) + payout).toFixed(8));
    position.pnl = Number((position.payout - position.cost - position.entryFees).toFixed(8));
    position.status = 'TAKE_PROFIT';
    position.shares = Number(position.initialShares || shares);
    position.mark = null;
    position.resolutionReconciliationStatus = 'PENDING';
    position.resolutionReconciliationWinner = null;
    position.resolutionReconciliationMatches = null;
    position.resolutionReconciliationCheckedAt = null;
    position.resolutionReconciliationError = null;

    account.cash = Number((account.cash + payout).toFixed(8));
    account.positions = account.positions.filter((item) => item.id !== position.id);
    account.history.unshift(position);
    this.applyRecoveryOutcome(position, now, 'TAKE_PROFIT_099');
    this.audit(market.start, {
      type: 'TAKE_PROFIT_099',
      at: now,
      side: position.side,
      bid: triggerBid,
      shares,
      payoutPerShare: TAKE_PROFIT_PAYOUT_PER_SHARE,
      pnl: position.pnl,
      lotId: position.id,
      reconciliationStatus: 'PENDING',
    });
    this.records['5m'].status = `${position.side} take-profit hit at $0.99 · credited $1/share · recovery reset next window; official result reconciliation pending.`;
    this.log(`${position.side} take-profit triggered at $${triggerBid.toFixed(3)}: credited ${formatShares(shares)} shares at $1.00 each; recovery reset queued for the next window and official resolution reconciliation queued.`);
    this.dirty = true;
  }

  applyRecoveryOutcome(position, now, reason) {
    const account = this.accounts['5m'];
    account.recoveryBySide ||= emptyRecoveryState();
    const recovery = account.recoveryBySide[position.side]
      ||= emptyRecoveryState()[position.side];
    const pnl = Number(position.pnl) || 0;
    if (!recovery.active && reason === 'STOP_LOSS') {
      recovery.active = true;
      recovery.startedAt = Number(position.closedAt) || now;
      recovery.netPnl = pnl;
      recovery.stopCount = 1;
    } else if (recovery.active
      && Number(position.openedAt) >= Number(recovery.startedAt)) {
      recovery.netPnl = Number((recovery.netPnl + pnl).toFixed(8));
      if (reason === 'STOP_LOSS') recovery.stopCount += 1;
    } else if (reason === 'TAKE_PROFIT_099') {
      return;
    } else {
      return;
    }
    recovery.targetNetPnl = RECOVERY_PROFIT_TARGET;
    recovery.updatedAt = now;
    this.audit(position.windowStart, {
      type: 'RECOVERY_PROGRESS',
      at: now,
      side: position.side,
      netPnl: recovery.netPnl,
      targetNetPnl: recovery.targetNetPnl,
      stopCount: recovery.stopCount,
      reason,
      lotId: position.id,
    });
    if (reason === 'TAKE_PROFIT_099') {
      recovery.pendingResetAtWindowStart = Number(position.windowEnd) || null;
      recovery.resetAppliedAt = null;
      this.log(`${position.side} $0.99 take-profit confirmed a $1/share paper win; recovery reset is queued for the next window while official resolution reconciliation remains pending.`);
    } else if (recovery.netPnl >= RECOVERY_PROFIT_TARGET - EPS) {
      recovery.active = false;
      recovery.completedAt = now;
      recovery.lastCompletedNetPnl = recovery.netPnl;
      recovery.resetReason = 'RECOVERY_TARGET_REACHED';
      this.log(`${position.side} recovery cycle reached +$${recovery.netPnl.toFixed(2)} net; recovery tracking cleared.`);
    }
    this.dirty = true;
  }

  applyPendingRecoveryResets(market, now) {
    const recoveries = this.accounts['5m'].recoveryBySide || {};
    for (const side of ['UP', 'DOWN']) {
      const recovery = recoveries[side];
      if (!recovery || recovery.pendingResetAtWindowStart == null) continue;
      const effectiveWindowStart = Number(recovery?.pendingResetAtWindowStart);
      if (!Number.isFinite(effectiveWindowStart) || Number(market.start) < effectiveWindowStart) continue;

      const completedNetPnl = Number(recovery.netPnl) || 0;
      recovery.active = false;
      recovery.netPnl = 0;
      recovery.targetNetPnl = RECOVERY_PROFIT_TARGET;
      recovery.stopCount = 0;
      recovery.startedAt = null;
      recovery.completedAt = now;
      recovery.lastCompletedNetPnl = completedNetPnl;
      recovery.resetReason = 'TAKE_PROFIT_099';
      recovery.resetAppliedAt = now;
      recovery.pendingResetAtWindowStart = null;
      recovery.updatedAt = now;
      this.audit(market.start, {
        type: 'RECOVERY_RESET_NEXT_WINDOW',
        at: now,
        side,
        previousNetPnl: completedNetPnl,
        source: 'TAKE_PROFIT_099',
      });
      this.log(`${side} recovery state reset to base sizing at the next five-minute window after its $0.99 take-profit.`);
      this.dirty = true;
    }
  }

  managePositionExit(position, market, now, requestedReason) {
    const record = this.records['5m'];
    const account = this.accounts['5m'];
    const q = record.quotes[position.side];
    if (!this.isFresh(q, market, position.side, now)) {
      record.status = `${position.side} exit pending · waiting for a fresh CLOB bid.`;
      return;
    }

    if (!position.exitTriggeredAt) {
      if (q.bestBid == null) return;
      position.exitTriggeredAt = now;
      position.exitTriggerBid = q.bestBid;
      position.exitReasonPending = requestedReason;
      position.exitBookAt = q.updatedAt;
      position.exitThreshold = requestedReason === 'STOP_LOSS'
        ? STOP_LOSS_BID : CUTOFF_EXIT_BID;
      position.status = 'EXIT_PENDING';
      this.audit(market.start, {
        type: 'POSITION_EXIT_TRIGGER',
        at: now,
        side: position.side,
        bid: q.bestBid,
        threshold: position.exitThreshold,
        reason: requestedReason,
        lotId: position.id,
      });
      this.log(`${position.side} ${requestedReason} exit triggered at $${q.bestBid.toFixed(3)} best bid; selling available depth.`);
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
      position.exitBookAt = q.updatedAt;
      position.mark = this.mark(position, q, now);
      this.audit(market.start, {
        type: 'POSITION_EXIT_FILL',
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
      const reason = position.exitReasonPending;
      position.status = reason === 'STOP_LOSS' ? 'STOPPED' : 'CLOSED';
      position.exitReason = reason;
      position.mark = null;
      account.positions = account.positions.filter((item) => item.id !== position.id);
      account.history.unshift(position);
      this.applyRecoveryOutcome(position, now, reason);
      record.status = `Closed ${position.side} position (${reason}) · net P&L ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)}.`;
      this.audit(market.start, {
        type: 'POSITION_EXIT',
        at: now,
        side: position.side,
        reason,
        shares: position.initialShares,
        exitPrice: position.exitPrice,
        pnl: position.pnl,
        lotId: position.id,
      });
      this.log(`${position.side} position exited (${reason}) for ${formatShares(position.initialShares)} shares: ${position.pnl >= 0 ? '+' : ''}$${position.pnl.toFixed(2)} net.`);
    } else {
      record.status = `${position.exitReasonPending} exit pending · ${position.shares.toFixed(2)} shares remain for fresh bid depth.`;
    }
  }

  async settle(now) {
    await super.settle(now);
    await this.reconcileTakeProfitResolutions(now);
    for (const lot of this.accounts['5m'].history) {
      if (lot.status !== 'RESOLVED') continue;
      if (!lot.exitReason) {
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
      if (!lot.recoveryAppliedAt) {
        this.applyRecoveryOutcome(lot, now, lot.exitReason);
        lot.recoveryAppliedAt = now;
        this.dirty = true;
      }
    }
  }

  async reconcileTakeProfitResolutions(now) {
    for (const position of this.accounts['5m'].history) {
      if (position.exitReason !== 'TAKE_PROFIT_099'
        || position.resolutionReconciliationStatus === 'RECONCILED'
        || now < Number(position.windowEnd)
        || !position.marketId) continue;
      const lastCheck = Number(this.takeProfitResolutionChecks.get(position.id)) || 0;
      if (now - lastCheck < TAKE_PROFIT_RECONCILIATION_POLL_MS) continue;
      this.takeProfitResolutionChecks.set(position.id, now);
      try {
        const market = await this.data.getMarket(position.marketId);
        if (String(market?.id) !== String(position.marketId)) {
          throw new Error('Resolution market mismatch');
        }
        const winner = this.data.resolvedWinner(market);
        if (!winner) continue;
        position.resolutionReconciliationStatus = 'RECONCILED';
        position.resolutionReconciliationWinner = winner;
        position.resolutionReconciliationMatches = winner === position.side;
        position.resolutionReconciliationCheckedAt = now;
        position.resolutionReconciliationError = null;
        this.audit(position.windowStart, {
          type: 'TP_RESOLUTION_RECONCILIATION',
          at: now,
          side: position.side,
          winner,
          matchesTakeProfit: position.resolutionReconciliationMatches,
          lotId: position.id,
        });
        this.log(position.resolutionReconciliationMatches
          ? `${position.side} take-profit win matched the official ${winner} market resolution.`
          : `${position.side} take-profit win did not match the official ${winner} resolution; the $1/share paper TP and recovery reset remain recorded for reconciliation.`);
        this.dirty = true;
      } catch (error) {
        position.resolutionReconciliationError = String(error?.message || error).slice(0, 180);
        this.dirty = true;
      }
    }
  }

  highestSharesInOneWindow() {
    const totals = new Map();
    const account = this.accounts['5m'];
    const resetAt = this.peakSharesCounterResetAt == null
      ? Number.NaN : Number(this.peakSharesCounterResetAt);
    for (const position of [...account.positions, ...account.history]) {
      const windowStart = Number(position.windowStart);
      const shares = Number(position.initialShares ?? position.shares);
      if (!Number.isFinite(windowStart) || !Number.isFinite(shares) || shares <= 0) continue;
      if (Number.isFinite(resetAt) && windowStart < resetAt) continue;
      const total = totals.get(windowStart) || { shares: 0, entries: 0 };
      total.shares += shares;
      total.entries += 1;
      totals.set(windowStart, total);
    }
    let peak = { shares: 0, entries: 0, windowStart: null };
    for (const [windowStart, total] of totals) {
      if (total.shares > peak.shares) {
        peak = {
          windowStart,
          shares: Number(total.shares.toFixed(4)),
          entries: total.entries,
        };
      }
    }
    return peak;
  }

  resetPeakSharesCounter(requestId = PEAK_SHARES_COUNTER_RESET_REQUEST_ID) {
    this.peakSharesCounterResetAt = this.now();
    this.peakSharesCounterResetRequestId = requestId;
    this.dirty = true;
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    const removingShadowData = hasShadowLedgerData(saved);
    if (saved?.strategyId !== STRATEGY_ID
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid independent-side paper ledger; it was left untouched.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (trade?.strategyId !== STRATEGY_ID
        || !['UP', 'DOWN'].includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees))) {
        throw new Error('Invalid trade record in the independent-side paper ledger.');
      }
    }
    const rebuildingEntryPriceStats = !validEntryPriceStats(account.entryPriceStats);
    if (rebuildingEntryPriceStats) account.entryPriceStats = buildEntryPriceStats(account);
    if (!account.recoveryBySide
      || !['UP', 'DOWN'].every((side) => account.recoveryBySide?.[side]
        && Number.isFinite(Number(account.recoveryBySide[side].netPnl))
        && Number.isFinite(Number(account.recoveryBySide[side].targetNetPnl)))) {
      account.recoveryBySide = emptyRecoveryState();
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = cleanLedgerReset(saved.ledgerReset);
    this.windowSchedules = saved.windowSchedules || {};
    const savedPeakResetAt = Number(saved.peakSharesCounterResetAt);
    this.peakSharesCounterResetAt = saved.peakSharesCounterResetAt == null
      || !Number.isFinite(savedPeakResetAt) ? null : savedPeakResetAt;
    this.peakSharesCounterResetRequestId = saved.peakSharesCounterResetRequestId || null;
    this.lastProcessedCandleEndAt = Number(saved.lastProcessedCandleEndAt) || null;
    this.dirty = this.dirty || removingShadowData || rebuildingEntryPriceStats
      || Number(saved?.strategyVersion) !== STRATEGY.version;
    if (removingShadowData) {
      this.log('Removed the retired shadow strategy data; the active paper ledger was preserved.');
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
    this.peakSharesCounterResetAt = this.now();
    this.peakSharesCounterResetRequestId = PEAK_SHARES_COUNTER_RESET_REQUEST_ID;
    this.resetTickState(null);
    this.ledgerReset = {
      requestId: RESET_REQUEST_ID,
      at: this.now(),
      toStrategyId: STRATEGY_ID,
      initialCapital: STARTING_CAPITAL,
      ...details,
    };
    this.dirty = true;
    this.log(`Started a fresh $${STARTING_CAPITAL.toFixed(2)} independent-side paper ledger (${details.mode}).`);
  }

  async flushLedger() {
    if (!this.ledgerStore || this.resetHold) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY_ID,
      strategyVersion: STRATEGY.version,
      historyResetRequestId: RESET_REQUEST_ID,
      peakSharesCounterResetAt: this.peakSharesCounterResetAt,
      peakSharesCounterResetRequestId: this.peakSharesCounterResetRequestId,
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
        recoveryBySide: this.accounts['5m'].recoveryBySide,
      };
    }
    const market = record.market;
    const schedule = market ? this.windowSchedules[String(market.start)] : null;
    const elapsedMs = market ? Math.max(0, now - Number(market.start)) : 0;
    const cutoffReached = Boolean(market && elapsedMs >= ENTRY_CUTOFF_MS);
    const recoveryBySide = Object.fromEntries(['UP', 'DOWN'].map((side) => {
      const state = this.accounts['5m'].recoveryBySide?.[side] || emptyRecoveryState()[side];
      return [side, {
        ...state,
        resetPending: state.pendingResetAtWindowStart != null
          && Number.isFinite(Number(state.pendingResetAtWindowStart)),
        remainingToTarget: state.active
          ? Math.max(0, Number(state.targetNetPnl) - Number(state.netPnl))
          : 0,
      }];
    }));
    const positions = this.accounts['5m'].positions;
    const highestSharesInWindow = this.highestSharesInOneWindow();
    const sideStates = Object.fromEntries(['UP', 'DOWN'].map((side) => {
      const quote = record.quotes[side];
      const fresh = Boolean(market) && this.isFresh(quote, market, side, now);
      const position = positions.find((item) =>
        Number(item.windowStart) === Number(market?.start) && item.side === side) || null;
      const recovery = recoveryBySide[side];
      const entriesThisWindow = Number(schedule?.entriesBySide?.[side]) || 0;
      const entryAlreadyUsed = entriesThisWindow >= MAX_ENTRIES_PER_SIDE_PER_WINDOW;
      let nextEntryShares = SHARES_PER_ENTRY;
      let nextEntrySizingStatus = 'Base entry size';
      if (recovery.active) {
        nextEntryShares = null;
        if (entryAlreadyUsed) {
          nextEntrySizingStatus = 'Recovery deferred to next window';
        } else if (position) {
          nextEntrySizingStatus = 'Recalculated after this position closes';
        } else if (!fresh || quote.bestAsk == null) {
          nextEntrySizingStatus = 'Waiting for a fresh CLOB quote';
        } else if (quote.bestAsk < ENTRY_PRICE_MIN - EPS
          || quote.bestAsk > ENTRY_PRICE_MAX + EPS) {
          nextEntrySizingStatus = 'Calculated when ask enters the band';
        } else {
          const fees = feeSchedule(market);
          nextEntryShares = fees ? recoverySharesForSettlement({
            quote,
            availableDepth: this.tickState.depth[side]?.asks,
            targetProfit: recovery.remainingToTarget,
            fees,
            maxPrice: ENTRY_PRICE_MAX,
          }) : null;
          nextEntrySizingStatus = !fees
            ? 'Waiting for the fee schedule'
            : nextEntryShares
              ? 'Recovery size ready'
              : 'Waiting for enough visible depth';
        }
      }
      let status = 'MONITORING PRICE BAND';
      if (position?.exitTriggeredAt) status = `${position.exitReasonPending} EXIT PENDING`;
      else if (position && cutoffReached && fresh && quote.bestBid >= CUTOFF_EXIT_BID - EPS) {
        status = 'HOLD TO SETTLEMENT';
      } else if (position && cutoffReached) status = 'CUTOFF EXIT IF BID < $0.90';
      else if (position && fresh && quote.bestBid <= STOP_LOSS_BID + EPS) status = 'STOP TRIGGERED';
      else if (position) status = 'POSITION OPEN · STOP $0.50';
      else if (cutoffReached) status = 'ENTRY CUTOFF PASSED';
      else if (entryAlreadyUsed) status = recovery.active
        ? 'ENTRY USED · RECOVERY NEXT WINDOW' : 'ENTRY USED THIS WINDOW';
      else if (fresh && quote.bestAsk != null
        && quote.bestAsk >= ENTRY_PRICE_MIN - EPS
        && quote.bestAsk <= ENTRY_PRICE_MAX + EPS) status = 'ENTRY BAND QUALIFIED';
      return [side, {
        side,
        status,
        bestBid: fresh ? quote.bestBid : null,
        bestAsk: fresh ? quote.bestAsk : null,
        quoteFresh: fresh,
        entriesThisWindow,
        openPositionId: position?.id || null,
        recovery,
        nextEntryShares,
        nextEntrySizingStatus,
      }];
    }));
    const windowEntries = (schedule?.audit || []).filter((event) => event.type === 'BAND_ENTRY');
    return {
      ...base,
      accounts,
      status: this.resetHold ? 'RUNNING_WITH_WARNINGS' : base.status,
      mode: 'PAPER',
      liveTradingEnabled: false,
      strategy: STRATEGY,
      currentWindow: market ? {
        title: market.title,
        start: Number(market.start),
        end: Number(market.end),
        secondsElapsed: Math.floor(elapsedMs / 1000),
        secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
        entriesOpen: !this.resetHold && now < Number(market.end)
          && elapsedMs < ENTRY_CUTOFF_MS,
        cutoffReached,
        entryCutoffMs: ENTRY_CUTOFF_MS,
        secondsUntilCutoff: Math.max(0, Math.ceil((ENTRY_CUTOFF_MS - elapsedMs) / 1000)),
        status: record.status,
        baseSharesPerEntry: SHARES_PER_ENTRY,
        sharesPerEntry: SHARES_PER_ENTRY,
        entryPriceMin: ENTRY_PRICE_MIN,
        entryPriceMax: ENTRY_PRICE_MAX,
        takeProfitBid: TAKE_PROFIT_BID,
        takeProfitPayoutPerShare: TAKE_PROFIT_PAYOUT_PER_SHARE,
        stopLossBid: STOP_LOSS_BID,
        cutoffExitBid: CUTOFF_EXIT_BID,
        recoveryProfitTargetUsd: RECOVERY_PROFIT_TARGET,
        entryCount: schedule?.entryCount || 0,
        totalEntryShares: Number((positions.concat(this.accounts['5m'].history)
          .filter((position) => Number(position.windowStart) === Number(market.start))
          .reduce((sum, position) => sum + (Number(position.initialShares ?? position.shares) || 0), 0))
          .toFixed(4)),
        highestSharesInWindow,
        entriesBySide: {
          UP: Number(schedule?.entriesBySide?.UP) || 0,
          DOWN: Number(schedule?.entriesBySide?.DOWN) || 0,
        },
        recoveryBySide,
        sideStates,
        audit: schedule?.audit?.slice(-100).reverse() || [],
      } : null,
      resetHold: this.resetHold,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: RESET_REQUEST_ID,
      peakSharesCounterResetAt: this.peakSharesCounterResetAt,
      peakSharesCounterResetRequestId: this.peakSharesCounterResetRequestId,
      risk: { availableCash: this.accounts['5m'].cash },
    };
  }
}

SupertrendStrategyBot.STRATEGY = STRATEGY;
SupertrendStrategyBot.STARTING_CAPITAL = STARTING_CAPITAL;
SupertrendStrategyBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_SIZING_RESET_REQUEST_ID = PREVIOUS_SIZING_RESET_REQUEST_ID;
SupertrendStrategyBot.PEAK_SHARES_COUNTER_RESET_REQUEST_ID = PEAK_SHARES_COUNTER_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_RECOVERY_RESET_REQUEST_ID = PREVIOUS_RECOVERY_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_SUPERTREND_RESET_REQUEST_ID = PREVIOUS_SUPERTREND_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_SUPERTREND_STRATEGY_ID = PREVIOUS_SUPERTREND_STRATEGY_ID;
SupertrendStrategyBot.PREVIOUS_CURRENT_RESET_REQUEST_ID = PREVIOUS_CURRENT_RESET_REQUEST_ID;
SupertrendStrategyBot.OLDER_CURRENT_RESET_REQUEST_ID = OLDER_CURRENT_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_ACTIVE_RESET_REQUEST_ID = PREVIOUS_ACTIVE_RESET_REQUEST_ID;
SupertrendStrategyBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
SupertrendStrategyBot.PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID = PREVIOUS_ACTIVE_SUPERTREND_STRATEGY_ID;
SupertrendStrategyBot.PREVIOUS_SUPERTREND_V3_STRATEGY_ID = PREVIOUS_SUPERTREND_V3_STRATEGY_ID;
SupertrendStrategyBot.LEGACY_ONE_MINUTE_STRATEGY_ID = LEGACY_ONE_MINUTE_STRATEGY_ID;
SupertrendStrategyBot.LEGACY_THREE_MINUTE_STRATEGY_ID = LEGACY_THREE_MINUTE_STRATEGY_ID;
SupertrendStrategyBot.CONFIRMED_RESET_COUNTS = CONFIRMED_RESET_COUNTS;
SupertrendStrategyBot.RESET_MODE = 'archive_reset';
SupertrendStrategyBot.PAPER_LEDGER_FILENAME = PAPER_LEDGER_FILENAME;
SupertrendStrategyBot.SHARES_PER_ENTRY = SHARES_PER_ENTRY;
SupertrendStrategyBot.ENTRY_PRICE_MIN = ENTRY_PRICE_MIN;
SupertrendStrategyBot.ENTRY_PRICE_MAX = ENTRY_PRICE_MAX;
SupertrendStrategyBot.STOP_LOSS_BID = STOP_LOSS_BID;
SupertrendStrategyBot.ENTRY_CUTOFF_MS = ENTRY_CUTOFF_MS;
SupertrendStrategyBot.CUTOFF_EXIT_BID = CUTOFF_EXIT_BID;
SupertrendStrategyBot.RECOVERY_PROFIT_TARGET = RECOVERY_PROFIT_TARGET;
SupertrendStrategyBot.planFixedShareBuy = planFixedShareBuy;
SupertrendStrategyBot.WINDOW_MS = WINDOW_MS;
SupertrendStrategyBot.feeSchedule = feeSchedule;
SupertrendStrategyBot.takerFee = takerFee;
SupertrendStrategyBot.quote = quote;

module.exports = SupertrendStrategyBot;
