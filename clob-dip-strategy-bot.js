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
const SIDES = Object.freeze(['UP', 'DOWN']);
const CANDLE_MS = 60_000;
const MAX_SIGNAL_CANDLE_AGE_MS = 90_000;
const EPS = 1e-7;
const PRICE_EPS = 1e-9;
const MAX_QUOTE_AGE_MS = 3000;
const MAX_AUDIT_WINDOWS = 288;
const MAX_WINDOW_SIGNALS = 100;
const MIN_BUDGET_REMAINDER = 0.01;

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-binance-1m-samecolor-first-second-200-allin-v2',
  version: 9,
  name: 'BTC 5m · Binance 1m side-reversed · candles 1&2 · $200 all-in',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  windowDurationMs: 300_000,
  entryBudgetAllIn: 200,
  maxSignalCandleAgeMs: MAX_SIGNAL_CANDLE_AGE_MS,
  candleSource: 'Binance BTCUSDT 1-minute kline WebSocket',
  triggerCandles: Object.freeze([1, 2]),
  sideByCandleColor: Object.freeze({ GREEN: 'UP', RED: 'DOWN' }),
  executionOrderType: 'PAPER_MARKET_FOK',
  entryRule: 'In each BTC 5-minute Polymarket window, evaluate only the first and second closed Binance BTCUSDT 1-minute candles. Each close independently triggers the same-direction side: GREEN triggers UP and RED triggers DOWN; a doji does not trigger. There is no Polymarket entry-price filter. Block any trigger when its source candle is more than 90 seconds old. Each eligible close can create one independent trigger.',
  execution: 'Paper fill-or-kill sweep of visible CLOB asks at any price. Each trigger has a $200 maximum total spend including modeled taker fees; at least $199.99 must be executable from visible depth or the trigger remains pending. No live orders.',
  exitRule: 'No intrawindow stop or take-profit. Hold each paper position until the BTC 5-minute market officially resolves; winning shares settle at $1 and losing shares at $0.',
  warning: 'Paper simulation only. Binance BTCUSDT is a reference feed and may differ from Polymarket’s Chainlink settlement source. Trigger prices are not guaranteed fills.',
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
        .filter((signal) => signal.status === 'WAITING_FOR_BOOK' || now - signal.createdAt < 30 * CANDLE_MS)
        .slice(-MAX_WINDOW_SIGNALS);
      this.dirty = true;
    }
  }

  expireSignals(market, now, schedule) {
    for (const signal of schedule.signals) {
      if (signal.status !== 'WAITING_FOR_BOOK') continue;
      if (now >= Number(signal.expiresAt) || now >= Number(market.end)) {
        signal.status = 'EXPIRED';
        signal.closedAt = now;
        this.audit(market.start, {
          type: 'SIGNAL_EXPIRED',
          at: now,
          side: signal.side,
          pattern: signal.pattern,
          signalId: signal.id,
          reason: 'CANDLE_TRIGGER_EXPIRED',
        });
      }
    }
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
          ? 'Waiting for a fresh ask book to fill a candle trigger'
          : 'Watching Binance window candles 2 and 3';

    for (const side of SIDES) {
      const q = record.quotes[side];
      if (!this.isFresh(q, market, side, now)) continue;
      this.syncDepth(side, q);
      this.trySignals(market, side, q, now, schedule);
    }
  }

  trySignals(market, side, q, now, schedule) {
    if (!this.candleFeedFresh(now)) return;
    const pending = schedule.signals.filter((signal) =>
      signal.side === side && signal.status === 'WAITING_FOR_BOOK');
    for (const signal of pending) {
      if (now >= Number(signal.expiresAt) || now >= Number(market.end)) continue;
      if (now - Number(signal.candleEndAt) > MAX_SIGNAL_CANDLE_AGE_MS) {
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
      if (account.cash + PRICE_EPS < STRATEGY.entryBudgetAllIn) {
        signal.status = 'SKIPPED';
        signal.closedAt = now;
        signal.waitReason = 'INSUFFICIENT_PAPER_CASH';
        this.audit(market.start, {
          type: 'SIGNAL_SKIPPED', at: now, side, pattern: signal.pattern, signalId: signal.id,
          ask: q.bestAsk, reason: 'INSUFFICIENT_PAPER_CASH',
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
          ask: q.bestAsk, reason: 'FEE_SCHEDULE_UNAVAILABLE',
        });
        continue;
      }
      const plan = planAllInBuy({
        quote: q,
        availableDepth: this.tickState.depth[side].asks,
        budget: STRATEGY.entryBudgetAllIn,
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
          ask: q.bestAsk, reason: 'INSUFFICIENT_PAPER_CASH',
        });
        continue;
      }
      for (const fill of plan.fills) this.tickState.depth[side].asks[fill.price].available -= fill.shares;
      const position = {
        id: `binance-countercolor-${market.start}-${side}-${++this.tradeSequence}`,
        strategyId: STRATEGY.id,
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
        entryTick: { at: now, side, bestAsk: q.bestAsk, bestBid: q.bestBid, exchangeAt: q.exchangeAt },
        openedAt: now,
        mark: null,
      };
      account.cash = Math.max(0, account.cash - plan.totalSpend);
      position.mark = this.mark(position, q, now);
      account.positions.unshift(position);
      schedule.entryCountsBySide[side] += 1;
      signal.status = 'FILLED';
      signal.closedAt = now;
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
        fills: plan.fills,
        lotId: position.id,
      });
      this.log(`${side}: paper-filled ${plan.shares.toFixed(4)} shares at $${plan.entryPrice.toFixed(4)} for $${plan.totalSpend.toFixed(2)} all-in (${signal.pattern}).`);
    }
  }

  async settle(now) {
    if (this.resetHold) return;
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
ClobDipStrategyBot.quote = quote;
ClobDipStrategyBot.feeSchedule = feeSchedule;
ClobDipStrategyBot.takerFee = takerFee;
ClobDipStrategyBot.signalsFor = signalsFor;
ClobDipStrategyBot.planAllInBuy = planAllInBuy;

module.exports = ClobDipStrategyBot;
