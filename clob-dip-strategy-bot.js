'use strict';

// Paper-only BTC 5-minute candle-pattern strategy. It never signs or submits
// orders; entries are simulated against visible Polymarket CLOB depth.
const { CalibratedBot, quote } = require('./calibrated-bot');

const STARTING_CAPITAL = 10_000;
const RESET_REQUEST_ID = 'polymarket-btc5m-binance-1m-samecolor-first-second-200-allin-reset-20261224-v1';
const PREVIOUS_RESET_REQUEST_ID = 'polymarket-btc5m-binance-1m-countercolor-first-second-200-allin-reset-20261224-v1';
const PREVIOUS_STRATEGY_ID = 'invented-btc5m-binance-1m-countercolor-first-second-200-allin-v1';
const CONFIRMED_RESET_COUNTS = Object.freeze({ closed: 46, open: 2 });
const PAPER_LEDGER_FILENAME = 'btc-5m-ask-drop-50sh-paper-v1.json';
const RECOVERY_PLAN_ID = 'btc5m-window-tp-recovery-v1';
const SIDES = Object.freeze(['UP', 'DOWN']);
const CANDLE_MS = 60_000;
const MAX_SIGNAL_CANDLE_AGE_MS = 90_000;
const TAKE_PROFIT_PRICE = 0.99;
const TAKE_PROFIT_CREDIT_PER_SHARE = 1;
const BASE_STAKE_ALL_IN = 100;
const RECOVERY_STAKE_ALL_IN = 200;
const HIGH_LOSS_STAKE_ALL_IN = 500;
const HIGH_LOSS_THRESHOLD = 700;
const RECOVERY_PROFIT_TARGET = 100;
const HIGH_LOSS_PROFIT_TARGET = 200;
const EPS = 1e-7;
const PRICE_EPS = 1e-9;
const MAX_QUOTE_AGE_MS = 3000;
const MAX_AUDIT_WINDOWS = 288;
const MAX_WINDOW_SIGNALS = 100;
const MIN_BUDGET_REMAINDER = 0.01;

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-binance-1m-samecolor-first-second-200-allin-v2',
  version: 11,
  name: 'BTC 5m · Binance 1m · TP recovery · $100/$200/$500 all-in',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  windowDurationMs: 300_000,
  entryBudgetAllIn: BASE_STAKE_ALL_IN,
  baseStakeAllIn: BASE_STAKE_ALL_IN,
  recoveryStakeAllIn: RECOVERY_STAKE_ALL_IN,
  highLossStakeAllIn: HIGH_LOSS_STAKE_ALL_IN,
  highLossThreshold: HIGH_LOSS_THRESHOLD,
  recoveryProfitTarget: RECOVERY_PROFIT_TARGET,
  highLossProfitTarget: HIGH_LOSS_PROFIT_TARGET,
  takeProfitPrice: TAKE_PROFIT_PRICE,
  takeProfitCreditPerShare: TAKE_PROFIT_CREDIT_PER_SHARE,
  maxSignalCandleAgeMs: MAX_SIGNAL_CANDLE_AGE_MS,
  candleSource: 'Binance BTCUSDT 1-minute kline WebSocket',
  triggerCandles: Object.freeze([1, 2]),
  sideByCandleColor: Object.freeze({ GREEN: 'UP', RED: 'DOWN' }),
  executionOrderType: 'PAPER_MARKET_FOK',
  entryRule: 'In each BTC 5-minute Polymarket window, evaluate only the first and second closed Binance BTCUSDT 1-minute candles. Each close independently triggers the same-direction side: GREEN triggers UP and RED triggers DOWN; a doji does not trigger. There is no Polymarket entry-price filter. Block any trigger when its source candle is more than 90 seconds old. Each eligible close can create one independent trigger.',
  execution: 'Each eligible candle trigger uses one all-in budget per trigger: $100 base, $200 during recovery, or $500 after cumulative recovery loss reaches $700. Paper market FOK sweeps visible asks and fills only if the full selected budget is available, including modeled fees. No live orders.',
  exitRule: 'Take profit when a fresh best bid reaches $0.99; account it as a synthetic $1 per share. If TP does not hit by window close, use $0 provisional payout for recovery sizing while keeping the position pending official resolution. Replace the provisional outcome when the market resolves.',
  warning: 'Paper only. The $0.99 take-profit uses a synthetic $1-per-share accounting credit and assumes a full paper fill at the bid threshold; it does not guarantee a live fill. Binance BTCUSDT may differ from Polymarket’s Chainlink settlement source.',
});

function emptyAccount() {
  return {
    initialCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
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

function color(candle) {
  const value = String(candle?.color || '').toUpperCase();
  if (value === 'GREEN' || value === 'RED') return value;
  const open = Number(candle?.open);
  const close = Number(candle?.close);
  if (!Number.isFinite(open) || !Number.isFinite(close) || open === close) return 'DOJI';
  return close > open ? 'GREEN' : 'RED';
}

function signalsFor(candles, index, windowStart) {
  const candle = candles[index];
  if (!candle) return [];
  const candleNumber = Math.round((Number(candle.endAt) - Number(windowStart)) / CANDLE_MS);
  if (!STRATEGY.triggerCandles.includes(candleNumber)) return [];
  const candleColor = color(candle);
  const side = STRATEGY.sideByCandleColor[candleColor];
  if (!side) return [];
  return [{
    side,
    candleNumber,
    candleColor,
    pattern: `WINDOW_CANDLE_${candleNumber}_${candleColor}`,
  }];
}

function planAllInBuy({ quote: q, availableDepth, budget, fees }) {
  if (!q || q.bestAsk == null || !Number.isFinite(budget) || budget <= 0) return null;
  let spend = 0;
  let cost = 0;
  let entryFees = 0;
  let shares = 0;
  const fills = [];
  for (const level of q.asks || []) {
    const available = Number(availableDepth?.[level.price]?.available) || 0;
    if (available <= EPS) continue;
    const unitFee = fees.rate * Math.pow(level.price * (1 - level.price), fees.exponent);
    const maxAffordable = Math.floor(Math.max(0, budget - spend - 0.00002)
      / (level.price + unitFee) * 1_000_000) / 1_000_000;
    let quantity = Math.min(available, maxAffordable);
    if (quantity <= EPS) continue;
    let fee = takerFee(quantity, level.price, fees);
    while (quantity > EPS && spend + quantity * level.price + fee > budget + PRICE_EPS) {
      quantity = Math.max(0, quantity - 0.000001);
      fee = takerFee(quantity, level.price, fees);
    }
    if (quantity <= EPS) continue;
    const levelCost = quantity * level.price;
    fills.push({ price: level.price, shares: quantity, fee });
    cost += levelCost;
    entryFees += fee;
    shares += quantity;
    spend = cost + entryFees;
    if (budget - spend <= MIN_BUDGET_REMAINDER) break;
  }
  if (shares <= EPS || budget - spend > MIN_BUDGET_REMAINDER) return null;
  return {
    shares,
    cost: Number(cost.toFixed(8)),
    fees: Number(entryFees.toFixed(5)),
    totalSpend: Number(spend.toFixed(5)),
    budget,
    fills,
    entryPrice: cost / shares,
  };
}

function calculateRecoveryState(trades = []) {
  const outcomes = trades
    .filter((trade) => trade?.recoveryPlanId === RECOVERY_PLAN_ID
      && trade.recoveryOutcomePnl != null
      && Number.isFinite(Number(trade.recoveryOutcomePnl)))
    .map((trade) => ({
      id: String(trade.id || ''),
      at: Number(trade.recoveryOutcomeAt || trade.windowEnd || trade.closedAt || trade.openedAt) || 0,
      pnl: Number(trade.recoveryOutcomePnl),
      provisional: trade.recoveryProvisional === true,
    }))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

  let cycle = null;
  let completedCycles = 0;
  for (const outcome of outcomes) {
    if (!cycle) {
      if (outcome.pnl >= -EPS) continue;
      cycle = {
        startedWithTradeId: outcome.id,
        netPnl: outcome.pnl,
        escalated: false,
        profitTarget: RECOVERY_PROFIT_TARGET,
        stakeAllIn: RECOVERY_STAKE_ALL_IN,
      };
    } else {
      cycle.netPnl += outcome.pnl;
    }

    if (cycle.netPnl <= -HIGH_LOSS_THRESHOLD) {
      cycle.escalated = true;
      cycle.profitTarget = HIGH_LOSS_PROFIT_TARGET;
      cycle.stakeAllIn = HIGH_LOSS_STAKE_ALL_IN;
    }
    if (cycle.netPnl >= cycle.profitTarget) {
      cycle = null;
      completedCycles += 1;
    }
  }

  return {
    planId: RECOVERY_PLAN_ID,
    mode: cycle ? (cycle.escalated ? 'HIGH_LOSS_RECOVERY' : 'RECOVERY') : 'BASE',
    nextStakeAllIn: cycle?.stakeAllIn ?? BASE_STAKE_ALL_IN,
    cycleNetPnl: cycle ? Number(cycle.netPnl.toFixed(5)) : 0,
    targetNetPnl: cycle?.profitTarget ?? 0,
    remainingToTarget: cycle
      ? Number(Math.max(0, cycle.profitTarget - cycle.netPnl).toFixed(5))
      : 0,
    escalated: cycle?.escalated ?? false,
    startedWithTradeId: cycle?.startedWithTradeId ?? null,
    completedCycles,
    outcomeCount: outcomes.length,
    provisionalOutcomeCount: outcomes.filter((outcome) => outcome.provisional).length,
  };
}

class ClobDipStrategyBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': emptyAccount() };
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = RESET_REQUEST_ID;
    this.resetHold = null;
    this.candleFeed = options.candleFeed || null;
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
    this.tickState = { windowStart, depth: {}, disconnectedAt: -Infinity };
  }

  onStreamStatus(update) {
    if (update?.status !== 'DISCONNECTED') return;
    this.tickState.depth = {};
    this.tickState.disconnectedAt = this.now();
  }

  scheduleFor(windowStart) {
    const key = String(windowStart);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(windowStart),
        windowEnd: Number(windowStart) + STRATEGY.windowDurationMs,
        entryCountsBySide: { UP: 0, DOWN: 0 },
        lastProcessedCandleEndAt: Number(windowStart) - CANDLE_MS,
        candleChecks: [],
        signals: [],
        audit: [],
      };
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_AUDIT_WINDOWS)) delete this.windowSchedules[old];
    }
    const schedule = this.windowSchedules[key];
    schedule.windowEnd ||= Number(windowStart) + STRATEGY.windowDurationMs;
    schedule.entryCountsBySide ||= { UP: 0, DOWN: 0 };
    schedule.candleChecks ||= [];
    schedule.signals ||= [];
    schedule.audit ||= [];
    if (!Number.isFinite(Number(schedule.lastProcessedCandleEndAt))) {
      schedule.lastProcessedCandleEndAt = Number(windowStart) - CANDLE_MS;
    }
    return schedule;
  }

  audit(windowStart, entry) {
    const schedule = this.scheduleFor(windowStart);
    schedule.audit.push(entry);
    schedule.audit = schedule.audit.slice(-500);
    this.events.unshift({ at: Number(entry.at) || this.now(), type: entry.type, message: this.auditMessage(entry) });
    this.events = this.events.slice(0, 100);
    this.dirty = true;
  }

  auditMessage(entry) {
    if (entry.type === 'ENTRY') {
      return `${entry.side} filled ${Number(entry.shares).toFixed(4)} paper shares for $${Number(entry.totalSpend).toFixed(2)} all-in.`;
    }
    if (entry.type === 'CANDLE_SIGNAL') return `${entry.pattern} signaled ${entry.side}.`;
    if (entry.type === 'TAKE_PROFIT') {
      return `${entry.side} reached the $${Number(entry.takeProfitPrice).toFixed(2)} TP; recovery credited $1 per share.`;
    }
    return `${entry.side || 'BTC'} ${entry.type}${entry.reason ? `: ${entry.reason}` : ''}.`;
  }

  isFresh(q, market, side, now) {
    return Boolean(q) && q.tokenId === market.tokens[side]
      && q.updatedAt <= now && now - q.updatedAt <= MAX_QUOTE_AGE_MS
      && q.exchangeAt <= now + 1000 && now - q.exchangeAt <= MAX_QUOTE_AGE_MS;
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

  candleFeedFresh(now) {
    if (!this.candleFeed) return false;
    if (typeof this.candleFeed.isFresh === 'function') return this.candleFeed.isFresh(now);
    const updatedAt = Number(this.candleFeed.lastSuccessAt || this.candleFeed.updatedAt);
    return Number.isFinite(updatedAt) && now - updatedAt <= 20_000
      && Array.isArray(this.candleFeed.candles) && this.candleFeed.candles.length > 0;
  }

  processClosedCandles(market, now, schedule) {
    const allClosedCandles = (this.candleFeed?.candles || [])
      .filter((candle) => Number(candle.endAt) <= now)
      .sort((a, b) => Number(a.endAt) - Number(b.endAt));
    if (!this.candleFeedFresh(now)) return;
    const candles = allClosedCandles.filter((candle) => Number(candle.endAt) >= Number(market.start)
      && Number(candle.endAt) <= Number(market.end));
    let changed = false;
    for (let index = 0; index < candles.length; index += 1) {
      const candle = candles[index];
      const endAt = Number(candle.endAt);
      if (endAt <= Number(schedule.lastProcessedCandleEndAt)) continue;
      schedule.lastProcessedCandleEndAt = endAt;
      const candleIndex = allClosedCandles.findIndex((item) => Number(item.endAt) === endAt);
      const matchedSignals = signalsFor(allClosedCandles, candleIndex, Number(market.start));
      const candleAgeMs = Math.max(0, now - endAt);
      const delayed = candleAgeMs > MAX_SIGNAL_CANDLE_AGE_MS;
      const candleNumber = Math.round((endAt - Number(market.start)) / CANDLE_MS);
      const check = {
        candleStartAt: Number(candle.startAt),
        candleEndAt: endAt,
        candleNumber,
        candleAgeMs,
        status: delayed ? 'BLOCKED_STALE_CANDLE' : matchedSignals.length ? 'CHECKED_MATCH' : 'CHECKED_NO_MATCH',
        reason: delayed ? 'CANDLE_OLDER_THAN_90_SECONDS'
          : !STRATEGY.triggerCandles.includes(candleNumber) ? 'OUTSIDE_TRIGGER_CANDLES'
            : color(candle) === 'DOJI' ? 'DOJI' : null,
        color: color(candle),
        checkedAt: now,
        side: matchedSignals[0]?.side || null,
        pattern: matchedSignals.map((signal) => signal.pattern).join(' + ') || null,
        matchedSignals: matchedSignals.map(({ side, pattern, candleNumber: number }) => ({ side, pattern, candleNumber: number })),
      };
      schedule.candleChecks.push(check);
      schedule.candleChecks = schedule.candleChecks.slice(-30);
      changed = true;
      if (delayed) {
        this.audit(market.start, {
          type: 'CANDLE_BLOCKED_STALE',
          at: now,
          candleEndAt: endAt,
          candleAgeMs,
          maxAgeMs: MAX_SIGNAL_CANDLE_AGE_MS,
          matchedPatterns: matchedSignals.map(({ side, pattern }) => ({ side, pattern })),
          reason: 'CANDLE_OLDER_THAN_90_SECONDS',
        });
        continue;
      }
      for (const matched of matchedSignals) {
        const sourceCandle = {
          startAt: Number(candle.startAt),
          endAt,
          open: Number(candle.open),
          high: Number(candle.high),
          low: Number(candle.low),
          close: Number(candle.close),
          color: color(candle),
          source: candle.source || 'BINANCE_BTCUSDT_1M',
        };
        const feedMessageAt = Number(this.candleFeed.lastSuccessAt || this.candleFeed.updatedAt) || null;
        const signal = {
          id: `${market.start}-${endAt}-${matched.side}-${matched.pattern.replaceAll('→', '-')}`,
          side: matched.side,
          pattern: matched.pattern,
          candleNumber: matched.candleNumber,
          candleColor: matched.candleColor,
          sourceCandle,
          feedMessageAt,
          candleEndAt: endAt,
          createdAt: now,
          expiresAt: Math.min(Number(market.end), endAt + CANDLE_MS),
          executionVersion: STRATEGY.version,
          status: 'WAITING_FOR_BOOK',
          waitReason: 'WAITING_FOR_FRESH_ASK_BOOK',
        };
        schedule.signals.push(signal);
        this.audit(market.start, {
          type: 'CANDLE_SIGNAL',
          at: now,
          side: signal.side,
          pattern: signal.pattern,
          candleEndAt: signal.candleEndAt,
          sourceCandle: signal.sourceCandle,
          candleAgeMs,
          feedMessageAt: signal.feedMessageAt,
          signalId: signal.id,
        });
      }
    }
    if (changed) {
      schedule.signals = schedule.signals
        .filter((signal) => signal.status === 'WAITING_FOR_BOOK'
          || now - signal.createdAt < 30 * CANDLE_MS)
        .slice(-MAX_WINDOW_SIGNALS);
      this.dirty = true;
    }
  }

  expireSignals(market, now, schedule) {
    const windowEnd = Number(schedule.windowEnd)
      || Number(schedule.windowStart) + STRATEGY.windowDurationMs;
    for (const signal of schedule.signals) {
      if (signal.status !== 'WAITING_FOR_BOOK') continue;
      if (now < Number(signal.expiresAt) && now < Number(market?.end || windowEnd)) continue;
      signal.status = 'EXPIRED';
      signal.closedAt = now;
      signal.waitReason = 'CANDLE_TRIGGER_EXPIRED';
      this.audit(schedule.windowStart, {
        type: 'SIGNAL_EXPIRED',
        at: now,
        side: signal.side,
        pattern: signal.pattern,
        signalId: signal.id,
        reason: 'CANDLE_TRIGGER_EXPIRED',
      });
    }
  }

  consider(timeframe, now) {
    if (this.resetHold || timeframe !== '5m') return;
    this.markWindowCloseLosses(now);
    const record = this.records['5m'];
    const market = record?.market;
    if (!market || now < Number(market.start) || now >= Number(market.end)
      || market.raw?.closed || market.raw?.acceptingOrders === false) {
      if (record) record.status = 'Waiting for the current open BTC five-minute market.';
      return;
    }
    if (this.tickState.windowStart !== Number(market.start)) this.resetTickState(Number(market.start));
    const schedule = this.scheduleFor(market.start);
    this.processClosedCandles(market, now, schedule);
    this.expireSignals(market, now, schedule);
    const feedSnapshot = this.candleFeed?.snapshot?.() || {};
    record.status = !this.candleFeedFresh(now)
      ? `Waiting for fresh Binance 1-minute candles (${feedSnapshot.status || 'unavailable'})`
      : feedSnapshot.triggerCandleFresh === false
        ? 'Waiting for a Binance candle within the 90-second trigger limit'
        : schedule.signals.some((signal) => signal.status === 'WAITING_FOR_BOOK')
          ? 'Waiting for a fresh ask book to fill an all-in FOK trigger'
          : `Watching Binance window candles 2 and 3 · next stake $${this.recoveryState(now).nextStakeAllIn}`;

    for (const side of SIDES) {
      const q = record.quotes[side];
      if (!this.isFresh(q, market, side, now)) continue;
      this.syncDepth(side, q);
      this.tryTakeProfit(market, side, q, now);
      this.trySignals(market, side, q, now, schedule);
    }
  }

  trySignals(market, side, q, now, schedule) {
    const pending = schedule.signals.filter((signal) =>
      signal.side === side && signal.status === 'WAITING_FOR_BOOK');
    for (const signal of pending) {
      if (now >= Number(signal.expiresAt) || now >= Number(market.end)) {
        this.expireSignals(market, now, schedule);
        continue;
      }
      if (signal.status === 'WAITING_FOR_BOOK' && signal.executionVersion !== STRATEGY.version) {
        signal.status = 'CANCELLED_STRATEGY_UPDATE';
        signal.closedAt = now;
        signal.waitReason = 'SIGNAL_CREATED_BEFORE_RECOVERY_UPDATE';
        this.audit(market.start, {
          type: 'SIGNAL_CANCELLED',
          at: now,
          side,
          pattern: signal.pattern,
          signalId: signal.id,
          reason: signal.waitReason,
        });
        continue;
      }
      if (signal.status === 'WAITING_FOR_BOOK' && !this.candleFeedFresh(now)) {
        signal.waitReason = 'WAITING_FOR_FRESH_CANDLE_FEED';
        continue;
      }
      if (signal.status === 'WAITING_FOR_BOOK'
        && now - Number(signal.candleEndAt) > MAX_SIGNAL_CANDLE_AGE_MS) {
        signal.status = 'SKIPPED';
        signal.closedAt = now;
        signal.waitReason = 'CANDLE_OLDER_THAN_90_SECONDS';
        this.audit(market.start, {
          type: 'CANDLE_BLOCKED_STALE',
          at: now,
          side,
          pattern: signal.pattern,
          signalId: signal.id,
          candleEndAt: signal.candleEndAt,
          candleAgeMs: now - Number(signal.candleEndAt),
          maxAgeMs: MAX_SIGNAL_CANDLE_AGE_MS,
          reason: 'CANDLE_OLDER_THAN_90_SECONDS',
        });
        continue;
      }
      if (q.bestAsk == null) {
        signal.waitReason = 'NO_EXECUTABLE_ASK';
        continue;
      }
      const account = this.accounts['5m'];
      const recovery = this.recoveryState(now);
      const budget = recovery.nextStakeAllIn;
      if (account.cash + PRICE_EPS < budget) {
        signal.status = 'SKIPPED';
        signal.closedAt = now;
        signal.waitReason = 'INSUFFICIENT_PAPER_CASH';
        this.audit(market.start, {
          type: 'SIGNAL_SKIPPED', at: now, side, pattern: signal.pattern, signalId: signal.id,
          ask: q.bestAsk, budget, reason: 'INSUFFICIENT_PAPER_CASH',
        });
        continue;
      }
      const fees = feeSchedule(market);
      if (!fees) {
        signal.status = 'SKIPPED';
        signal.closedAt = now;
        signal.waitReason = 'FEE_SCHEDULE_UNAVAILABLE';
        this.audit(market.start, {
          type: 'SIGNAL_SKIPPED', at: now, side, pattern: signal.pattern, signalId: signal.id,
          ask: q.bestAsk, budget, reason: 'FEE_SCHEDULE_UNAVAILABLE',
        });
        continue;
      }
      const plan = planAllInBuy({
        quote: q,
        availableDepth: this.tickState.depth[side].asks,
        budget,
        fees,
      });
      if (!plan) {
        signal.waitReason = 'INSUFFICIENT_ASK_DEPTH_FOR_FULL_BUDGET';
        continue;
      }
      if (plan.totalSpend > account.cash + PRICE_EPS) {
        signal.status = 'SKIPPED';
        signal.closedAt = now;
        signal.waitReason = 'INSUFFICIENT_PAPER_CASH';
        this.audit(market.start, {
          type: 'SIGNAL_SKIPPED', at: now, side, pattern: signal.pattern, signalId: signal.id,
          ask: q.bestAsk, budget, reason: 'INSUFFICIENT_PAPER_CASH',
        });
        continue;
      }
      for (const fill of plan.fills) this.tickState.depth[side].asks[fill.price].available -= fill.shares;
      const position = {
        id: `binance-countercolor-${market.start}-${side}-${++this.tradeSequence}`,
        strategyId: STRATEGY.id,
        strategyVersion: STRATEGY.version,
        recoveryPlanId: RECOVERY_PLAN_ID,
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
        orderBudget: plan.budget,
        stakeTier: recovery.mode,
        recoveryCycleNetPnlAtEntry: recovery.cycleNetPnl,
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
        signal: {
          id: signal.id,
          pattern: signal.pattern,
          candleNumber: signal.candleNumber,
          candleColor: signal.candleColor,
          sourceCandle: signal.sourceCandle,
          feedMessageAt: signal.feedMessageAt,
          candleEndAt: signal.candleEndAt,
        },
        entryTick: {
          at: now,
          side,
          bestAsk: q.bestAsk,
          bestBid: q.bestBid,
          exchangeAt: q.exchangeAt,
          orderType: STRATEGY.executionOrderType,
        },
        openedAt: now,
        mark: null,
      };
      account.cash = Math.max(0, account.cash - plan.totalSpend);
      position.mark = this.mark(position, q, now);
      account.positions.unshift(position);
      schedule.entryCountsBySide[side] += 1;
      signal.status = 'FILLED';
      signal.closedAt = now;
      signal.fillConfirmedAt = now;
      signal.fillConfirmedAsk = q.bestAsk;
      signal.waitReason = null;
      this.audit(market.start, {
        type: 'ENTRY',
        at: now,
        side,
        pattern: signal.pattern,
        signalId: signal.id,
        candleEndAt: signal.candleEndAt,
        sourceCandle: signal.sourceCandle,
        feedMessageAt: signal.feedMessageAt,
        candleAgeMs: now - signal.candleEndAt,
        feedMessageAt: Number(this.candleFeed.lastSuccessAt || this.candleFeed.updatedAt) || null,
        ask: q.bestAsk,
        shares: plan.shares,
        price: plan.entryPrice,
        cost: plan.cost,
        fee: plan.fees,
        totalSpend: plan.totalSpend,
        budget: plan.budget,
        stakeTier: recovery.mode,
        fills: plan.fills,
        lotId: position.id,
      });
      this.log(`${side}: paper FOK filled ${plan.shares.toFixed(4)} shares at $${plan.entryPrice.toFixed(4)}; $${plan.totalSpend.toFixed(2)} all-in from the $${budget} ${recovery.mode.toLowerCase()} tier (${signal.pattern}).`);
    }
  }

  tryTakeProfit(market, side, q, now) {
    if (q.bestBid == null || Number(q.bestBid) + PRICE_EPS < TAKE_PROFIT_PRICE) return;
    const account = this.accounts['5m'];
    for (const position of [...account.positions]) {
      if (position.marketId !== market.id || position.side !== side
        || position.recoveryPlanId !== RECOVERY_PLAN_ID
        || now >= Number(position.windowEnd)) continue;
      const shares = Number(position.shares);
      const syntheticPayout = Number((shares * TAKE_PROFIT_CREDIT_PER_SHARE).toFixed(8));
      const previousStatus = position.status;
      position.closedAt = now;
      position.status = 'TAKE_PROFIT';
      position.exitReason = 'TAKE_PROFIT_99_CENT';
      position.exitPrice = TAKE_PROFIT_PRICE;
      position.takeProfitPrice = TAKE_PROFIT_PRICE;
      position.takeProfitBidAtFill = Number(q.bestBid);
      position.takeProfitCreditPerShare = TAKE_PROFIT_CREDIT_PER_SHARE;
      position.takeProfitSyntheticCredit = true;
      position.payout = syntheticPayout;
      position.proceeds = syntheticPayout;
      position.pnl = Number((syntheticPayout - position.cost - position.entryFees).toFixed(8));
      position.recoveryOutcomePnl = position.pnl;
      position.recoveryOutcomeAt = now;
      position.recoveryProvisional = false;
      position.shares = position.initialShares || position.shares;
      position.mark = null;
      account.cash += syntheticPayout;
      account.positions = account.positions.filter((item) => item.id !== position.id);
      account.history.unshift(position);
      this.audit(market.start, {
        type: 'TAKE_PROFIT',
        at: now,
        side,
        lotId: position.id,
        shares,
        takeProfitPrice: TAKE_PROFIT_PRICE,
        bestBid: Number(q.bestBid),
        creditPerShare: TAKE_PROFIT_CREDIT_PER_SHARE,
        syntheticPayout,
        pnl: position.pnl,
        previousStatus,
        reason: 'BEST_BID_REACHED_TAKE_PROFIT',
      });
      this.log(`${side}: paper TP reached at $${Number(q.bestBid).toFixed(3)}; credited $1.00 per share ($${syntheticPayout.toFixed(2)} synthetic payout).`);
    }
  }

  markWindowCloseLosses(now) {
    const account = this.accounts['5m'];
    for (const position of account.positions) {
      if (position.recoveryPlanId !== RECOVERY_PLAN_ID
        || now < Number(position.windowEnd)
        || (position.recoveryOutcomePnl != null
          && Number.isFinite(Number(position.recoveryOutcomePnl)))) continue;
      const totalSpend = Number(position.totalSpend ?? (position.cost + position.entryFees));
      if (!Number.isFinite(totalSpend) || totalSpend <= 0) continue;
      position.provisionalPayout = 0;
      position.recoveryOutcomePnl = Number((-totalSpend).toFixed(8));
      position.recoveryOutcomeAt = Number(position.windowEnd);
      position.recoveryProvisional = true;
      position.recoveryProvisionalAt = now;
      this.audit(position.windowStart, {
        type: 'PROVISIONAL_WINDOW_LOSS',
        at: now,
        side: position.side,
        lotId: position.id,
        provisionalPayout: 0,
        lossAmount: totalSpend,
        recoveryOutcomePnl: position.recoveryOutcomePnl,
        reason: 'TAKE_PROFIT_NOT_REACHED_BY_WINDOW_CLOSE',
      });
      this.log(`${position.side}: no TP before window close; recorded $0 provisional payout and kept the position pending resolution.`);
    }
  }

  recoveryState(now = this.now()) {
    const account = this.accounts['5m'];
    const trades = [...account.positions, ...account.history].map((trade) => {
      if (trade.recoveryPlanId !== RECOVERY_PLAN_ID
        || (trade.recoveryOutcomePnl != null
          && Number.isFinite(Number(trade.recoveryOutcomePnl)))) return trade;
      if (account.positions.includes(trade) && now >= Number(trade.windowEnd)) {
        const spend = Number(trade.totalSpend ?? (trade.cost + trade.entryFees));
        if (Number.isFinite(spend) && spend > 0) {
          return {
            ...trade,
            recoveryPlanId: RECOVERY_PLAN_ID,
            recoveryOutcomePnl: -spend,
            recoveryOutcomeAt: Number(trade.windowEnd),
            recoveryProvisional: true,
          };
        }
      }
      return trade;
    });
    return calculateRecoveryState(trades);
  }

  reconcileRecoveryOutcomes() {
    const account = this.accounts['5m'];
    for (const position of account.history) {
      if (position.recoveryPlanId !== RECOVERY_PLAN_ID
        || position.status !== 'RESOLVED'
        || position.recoveryProvisional !== true
        || position.pnl == null
        || !Number.isFinite(Number(position.pnl))) continue;
      const provisionalPnl = Number(position.recoveryOutcomePnl);
      position.recoveryOutcomePnl = Number(position.pnl);
      position.recoveryOutcomeAt = Number(position.windowEnd);
      position.recoveryProvisional = false;
      position.recoveryReconciledAt = this.now();
      this.audit(position.windowStart, {
        type: 'RECOVERY_RECONCILED',
        at: this.now(),
        side: position.side,
        lotId: position.id,
        provisionalPnl,
        settlementPnl: Number(position.pnl),
        adjustment: Number((position.pnl - provisionalPnl).toFixed(8)),
        winner: position.winner,
        reason: 'OFFICIAL_MARKET_RESOLUTION',
      });
    }
  }

  async settle(now) {
    if (this.resetHold) return;
    this.markWindowCloseLosses(now);
    await super.settle(now);
    this.reconcileRecoveryOutcomes();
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
        reason: lot.exitReason,
      });
    }
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid Binance candle-pattern paper ledger; it was left untouched.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (trade?.strategyId !== STRATEGY.id || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees))) {
        throw new Error('Invalid trade record in the Binance candle-pattern paper ledger.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.windowSchedules = saved.windowSchedules || {};
    this.resetTickState(null);
    let migrated = false;
    for (const savedSchedule of Object.values(this.windowSchedules)) {
      const schedule = this.scheduleFor(savedSchedule.windowStart);
      for (const signal of schedule.signals || []) {
        if (!['WAITING_FOR_BOOK', 'RESTING_LIMIT'].includes(signal.status)
          || signal.executionVersion === STRATEGY.version) continue;
        signal.status = 'CANCELLED_STRATEGY_UPDATE';
        signal.closedAt = this.now();
        signal.waitReason = 'SIGNAL_CREATED_BEFORE_RECOVERY_UPDATE';
        this.audit(savedSchedule.windowStart, {
          type: 'SIGNAL_CANCELLED',
          at: signal.closedAt,
          side: signal.side,
          pattern: signal.pattern,
          signalId: signal.id,
          reason: signal.waitReason,
        });
        migrated = true;
      }
    }
    if (migrated) {
      this.dirty = true;
      this.log('Canceled unfilled signals from the previous entry rules; existing positions and history were preserved.');
    }
  }

  startFreshLedger(details) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.resetTickState(null);
    this.ledgerReset = {
      requestId: RESET_REQUEST_ID,
      at: this.now(),
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      ...details,
    };
    this.dirty = true;
    this.log(`Started a fresh $${STARTING_CAPITAL.toFixed(2)} paper ledger (${details.mode}).`);
  }

  async flushLedger() {
    if (!this.ledgerStore || this.resetHold) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      strategyVersion: STRATEGY.version,
      historyResetRequestId: this.historyResetRequestId,
      accounts: this.accounts,
      events: this.events,
      tradeSequence: this.tradeSequence,
      windowSchedules: this.windowSchedules,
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
      strategyId: STRATEGY.id,
      windows: Object.values(this.windowSchedules).sort((a, b) => b.windowStart - a.windowStart),
    };
  }

  snapshot() {
    const base = super.snapshot();
    const now = this.now();
    const record = this.records['5m'];
    const market = record.market;
    const schedule = market ? this.windowSchedules[String(market.start)] : null;
    const elapsed = market ? Math.max(0, now - Number(market.start)) : 0;
    const feed = {
      status: 'UNAVAILABLE',
      source: 'Binance BTCUSDT 1-minute kline WebSocket',
      granularitySeconds: 60,
      candleCount: 0,
      latestCandles: [],
      lastSuccessAt: null,
      error: 'Binance candle feed is not configured.',
      ...(this.candleFeed?.snapshot?.() || {}),
    };
    const latest = this.candleFeed?.candles || [];
    const latestClosedCandle = latest.filter((candle) => Number(candle.endAt) <= now).at(-1) || null;
    const latestClosedCandleAgeMs = latestClosedCandle
      ? Math.max(0, now - Number(latestClosedCandle.endAt))
      : null;
    feed.latestClosedCandleAgeMs = latestClosedCandleAgeMs;
    feed.maxSignalCandleAgeMs = MAX_SIGNAL_CANDLE_AGE_MS;
    feed.triggerCandleFresh = feed.dataFresh === true
      && latestClosedCandleAgeMs != null
      && latestClosedCandleAgeMs <= MAX_SIGNAL_CANDLE_AGE_MS;
    const currentWindow = market ? {
      title: market.title,
      start: Number(market.start),
      end: Number(market.end),
      secondsElapsed: Math.floor(elapsed / 1000),
      secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
      entriesOpen: !this.resetHold && elapsed >= 0 && now < Number(market.end),
      status: record.status,
      entriesBySide: schedule?.entryCountsBySide || { UP: 0, DOWN: 0 },
      latestCandles: latest.filter((candle) => Number(candle.endAt) <= now).slice(-6),
      candleChecks: schedule?.candleChecks.slice(-6) || [],
      signals: schedule?.signals.slice(-12).reverse() || [],
      audit: schedule?.audit.slice(-200) || [],
    } : null;
    return {
      ...base,
      status: this.resetHold ? 'RUNNING_WITH_WARNINGS' : base.status,
      mode: 'PAPER',
      strategy: STRATEGY,
      recovery: this.recoveryState(now),
      feed: { source: 'Polymarket CLOB market WebSocket books' },
      btcCandleFeed: feed,
      currentWindow,
      resetHold: this.resetHold,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      risk: { availableCash: this.accounts['5m'].cash },
    };
  }
}

ClobDipStrategyBot.STRATEGY = STRATEGY;
ClobDipStrategyBot.STARTING_CAPITAL = STARTING_CAPITAL;
ClobDipStrategyBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
ClobDipStrategyBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
ClobDipStrategyBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
ClobDipStrategyBot.CONFIRMED_RESET_COUNTS = CONFIRMED_RESET_COUNTS;
ClobDipStrategyBot.PAPER_LEDGER_FILENAME = PAPER_LEDGER_FILENAME;
ClobDipStrategyBot.CANDLE_MS = CANDLE_MS;
ClobDipStrategyBot.MAX_SIGNAL_CANDLE_AGE_MS = MAX_SIGNAL_CANDLE_AGE_MS;
ClobDipStrategyBot.RECOVERY_PLAN_ID = RECOVERY_PLAN_ID;
ClobDipStrategyBot.quote = quote;
ClobDipStrategyBot.feeSchedule = feeSchedule;
ClobDipStrategyBot.takerFee = takerFee;
ClobDipStrategyBot.signalsFor = signalsFor;
ClobDipStrategyBot.planAllInBuy = planAllInBuy;
ClobDipStrategyBot.calculateRecoveryState = calculateRecoveryState;

module.exports = ClobDipStrategyBot;
