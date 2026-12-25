'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');

const STARTING_CAPITAL = 10_000;
const RESET_REQUEST_ID = 'polymarket-btc5m-momentum-overtake-reset-20261225-v1';
const PREVIOUS_RESET_REQUEST_ID =
  'polymarket-btc5m-binance-1m-samecolor-first-second-200-allin-reset-20261224-v1';
const PREVIOUS_STRATEGY_ID =
  'invented-btc5m-binance-1m-samecolor-first-second-200-allin-v2';
const CONFIRMED_RESET_COUNTS = Object.freeze({ closed: 473, open: 1 });
const PAPER_LEDGER_FILENAME = 'btc-5m-ask-drop-50sh-paper-v1.json';
const MOMENTUM_PLAN_ID = 'btc5m-lagging-side-momentum-overtake-v1';
const SIDES = Object.freeze(['UP', 'DOWN']);
const WINDOW_MS = 300_000;
const OBSERVATION_MS = 30_000;
const SAMPLE_INTERVAL_MS = 1_000;
const SIGNAL_AVERAGE_TICKS = 5;
const REQUIRED_BINANCE_TICKS = SIGNAL_AVERAGE_TICKS * 2;
const ENTRY_ASK_MAX = 0.50;
const MAX_QUOTE_AGE_MS = 3_000;
const MAX_BTC_MESSAGE_AGE_MS = 15_000;
const MAX_AUDIT_WINDOWS = 288;
const MAX_MOMENTUM_SAMPLES = 300;
const MAX_MOMENTUM_EVALUATIONS = 120;
const BASE_STAKE_ALL_IN = 100;
const EPS = 1e-7;
const PRICE_EPS = 1e-9;

const STRATEGY = Object.freeze({
  id: MOMENTUM_PLAN_ID,
  version: 5,
  name: 'BTC 5m · Binance spot mean direction',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  windowDurationMs: WINDOW_MS,
  observationMs: OBSERVATION_MS,
  signalAverageTicks: SIGNAL_AVERAGE_TICKS,
  entryAskMax: ENTRY_ASK_MAX,
  entryBudgetAllIn: BASE_STAKE_ALL_IN,
  maxEntriesPerWindow: null,
  allowMultipleEntriesPerWindow: true,
  entryRearmRule: 'Each side may enter again only after its Binance direction or below-$0.50 ask condition becomes false and then qualifies again.',
  maxQuoteAgeMs: MAX_QUOTE_AGE_MS,
  maxBtcMessageAgeMs: MAX_BTC_MESSAGE_AGE_MS,
  executionOrderType: 'PAPER_MARKET_FOK',
  btcSource: 'Binance BTCUSDT live 1-minute kline WebSocket spot updates',
  tokenPriceSource: 'Polymarket CLOB best ask and depth for eligibility and paper execution only',
  entryRule: 'After a 30-second window warm-up, compare the mean of the latest five distinct Binance BTCUSDT spot updates with the mean of the preceding five. If the latest mean is higher, the candidate is UP; if lower, the candidate is DOWN; if equal, do not enter. Buy that candidate only when its current live Polymarket best ask is below $0.50. Do not use Polymarket midpoint movement, token-price slopes, projections, or candle colors as signal filters. Multiple $100 entries are allowed after a side-specific signal resets and qualifies again.',
  execution: 'Each qualifying reset-and-rearm signal may open a $100 all-in paper market FOK. The Binance-selected side must have a fresh best ask below $0.50 and visible ask depth must support the full budget including modeled fees. No live orders.',
  exitRule: 'No recovery ladder, take-profit, or stop-loss. Hold the paper position through the five-minute window and close it at official market resolution.',
  warning: 'PAPER ONLY. Binance BTCUSDT spot direction is not Polymarket’s Chainlink settlement source. Simulated fills do not guarantee live execution or profit.',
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
    if (budget - spend <= 0.01) break;
  }
  if (shares <= EPS || budget - spend > 0.01) return null;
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

function midpoint(q) {
  if (q?.bestBid == null || q?.bestAsk == null) return null;
  const bid = Number(q?.bestBid);
  const ask = Number(q?.bestAsk);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid < 0 || ask > 1 || ask < bid) return null;
  return (bid + ask) / 2;
}

function mean(values) {
  return values.length
    ? values.reduce((sum, value) => sum + Number(value), 0) / values.length
    : null;
}

function evaluateMomentum({
  samples = [],
  windowStart,
  windowEnd,
  now,
  upQuote,
  downQuote,
  btcSnapshot = {},
}) {
  const elapsedMs = Number(now) - Number(windowStart);
  const remainingMs = Number(windowEnd) - Number(now);
  const upMid = midpoint(upQuote);
  const downMid = midpoint(downQuote);
  const base = {
    evaluatedAt: Number(now),
    elapsedMs: Math.max(0, elapsedMs),
    remainingMs: Math.max(0, remainingMs),
    upMid,
    downMid,
    sampleCount: samples.length,
    signalAverageTicks: SIGNAL_AVERAGE_TICKS,
    btcSource: btcSnapshot.source || STRATEGY.btcSource,
    status: 'NO_TRADE',
    reason: null,
  };
  if (elapsedMs < OBSERVATION_MS) {
    return { ...base, status: 'OBSERVING', reason: 'FIRST_30_SECONDS' };
  }
  if (remainingMs <= 0) return { ...base, reason: 'WINDOW_CLOSED' };
  const training = samples
    .filter((sample) => Number(sample.at) >= Number(windowStart)
      && Number(sample.at) <= Number(now)
      && Number.isFinite(Number(sample.btcPrice)) && Number(sample.btcPrice) > 0
      && Number.isFinite(Number(sample.btcAt)) && Number(sample.btcAt) > 0
      && Number(sample.btcAt) >= Number(windowStart)
      && Number(sample.btcAt) <= Number(now))
    .sort((a, b) => Number(a.btcAt) - Number(b.btcAt));
  const distinct = [];
  for (const sample of training) {
    if (distinct.at(-1)?.btcAt === Number(sample.btcAt)) continue;
    distinct.push({ ...sample, btcAt: Number(sample.btcAt), btcPrice: Number(sample.btcPrice) });
  }
  const latestTicks = distinct.slice(-SIGNAL_AVERAGE_TICKS);
  const priorTicks = distinct.slice(-REQUIRED_BINANCE_TICKS, -SIGNAL_AVERAGE_TICKS);
  const btcCurrentMean = latestTicks.length === SIGNAL_AVERAGE_TICKS
    ? mean(latestTicks.map((sample) => sample.btcPrice))
    : null;
  const btcPreviousMean = priorTicks.length === SIGNAL_AVERAGE_TICKS
    ? mean(priorTicks.map((sample) => sample.btcPrice))
    : null;
  const sampleSpanMs = distinct.length > 1
    ? distinct.at(-1).btcAt - distinct[0].btcAt
    : 0;
  const sampleState = {
    ...base,
    sampleCount: distinct.length,
    binanceSampleCount: latestTicks.length,
    binanceComparisonSampleCount: priorTicks.length,
    sampleSpanMs,
    btcCurrentMean,
    btcPreviousMean,
    btcMeanDelta: btcCurrentMean != null && btcPreviousMean != null
      ? btcCurrentMean - btcPreviousMean
      : null,
    btcCurrentPrice: Number(btcSnapshot.currentPrice) || distinct.at(-1)?.btcPrice || null,
  };
  if (distinct.length < REQUIRED_BINANCE_TICKS) {
    return { ...sampleState, status: 'WAITING', reason: 'INSUFFICIENT_TEN_BINANCE_TICKS' };
  }

  const btcTrend = sampleState.btcMeanDelta > 0
    ? 'UP'
    : sampleState.btcMeanDelta < 0 ? 'DOWN' : 'NEUTRAL';
  const side = btcTrend === 'NEUTRAL' ? null : btcTrend;
  const candidateQuote = side === 'UP' ? upQuote : side === 'DOWN' ? downQuote : null;
  const sideMid = midpoint(candidateQuote);
  const sideAsk = candidateQuote?.bestAsk == null ? null : Number(candidateQuote.bestAsk);
  const shared = {
    ...sampleState,
    btcTrend,
    trend: btcTrend,
    laggingSide: side,
    candidateSide: side,
    leadingSide: side === 'UP' ? 'DOWN' : side === 'DOWN' ? 'UP' : null,
    laggingMid: sideMid,
    leadingMid: midpoint(side === 'UP' ? downQuote : side === 'DOWN' ? upQuote : null),
    laggingAsk: Number.isFinite(sideAsk) ? sideAsk : null,
  };
  if (btcTrend === 'NEUTRAL') {
    return { ...shared, reason: 'BINANCE_FIVE_TICK_MEAN_FLAT' };
  }
  if (!candidateQuote || sideAsk == null || !Number.isFinite(sideAsk)) {
    return { ...shared, status: 'WAITING', reason: 'FRESH_CANDIDATE_SIDE_BOOK_REQUIRED' };
  }
  if (!(sideAsk < ENTRY_ASK_MAX)) {
    return { ...shared, reason: 'BINANCE_DIRECTION_SIDE_NOT_BELOW_0_50' };
  }
  return {
    ...shared,
    status: 'QUALIFIED',
    reason: 'BINANCE_MEAN_DIRECTION_AND_SIDE_PRICE_MATCH',
  };
}

function summarizeMomentum(momentum) {
  const fields = [
    'evaluatedAt', 'status', 'reason', 'candidateSide', 'laggingSide', 'leadingSide',
    'upMid', 'downMid', 'signalAverageTicks', 'binanceSampleCount',
    'binanceComparisonSampleCount', 'btcCurrentMean', 'btcPreviousMean', 'btcMeanDelta',
    'btcCurrentPrice', 'laggingMid', 'leadingMid', 'laggingAsk', 'sampleCount',
    'sampleSpanMs', 'remainingMs', 'btcTrend', 'btcSource',
  ];
  return Object.fromEntries(fields
    .filter((key) => momentum[key] !== undefined)
    .map((key) => [key, momentum[key]]));
}

class MomentumStrategyBot extends CalibratedBot {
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
        windowEnd: Number(windowStart) + WINDOW_MS,
        entryCountsBySide: { UP: 0, DOWN: 0 },
        entryUsed: false,
        signalLatchedBySide: { UP: false, DOWN: false },
        momentumSamples: [],
        momentumEvaluations: [],
        momentumState: null,
        audit: [],
      };
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_AUDIT_WINDOWS)) delete this.windowSchedules[old];
    }
    const schedule = this.windowSchedules[key];
    schedule.windowEnd ||= Number(windowStart) + WINDOW_MS;
    schedule.entryCountsBySide ||= { UP: 0, DOWN: 0 };
    schedule.entryUsed ||= false;
    if (!schedule.signalLatchedBySide
      || typeof schedule.signalLatchedBySide !== 'object') {
      const latched = { UP: false, DOWN: false };
      const priorEntry = schedule.audit?.filter((event) => event.type === 'MOMENTUM_ENTRY')
        .at(-1);
      if (SIDES.includes(priorEntry?.side)) {
        latched[priorEntry.side] = true;
      } else if (schedule.entryUsed) {
        for (const side of SIDES) {
          latched[side] = Number(schedule.entryCountsBySide[side]) > 0;
        }
        if (!latched.UP && !latched.DOWN) {
          const account = this.accounts['5m'];
          const priorTrade = [...(account.positions || []), ...(account.history || [])]
            .filter((trade) => Number(trade.windowStart) === Number(windowStart))
            .at(-1);
          if (SIDES.includes(priorTrade?.side)) latched[priorTrade.side] = true;
        }
      }
      schedule.signalLatchedBySide = latched;
    }
    schedule.momentumSamples ||= [];
    schedule.momentumEvaluations ||= [];
    schedule.audit ||= [];
    return schedule;
  }

  auditMessage(entry) {
    if (entry.type === 'MOMENTUM_ENTRY') {
      return `${entry.side} entered on the Binance BTC five-tick mean direction.`;
    }
    if (entry.type === 'RESOLUTION') {
      return `${entry.side} resolved ${entry.winner}; paper P&L ${Number(entry.pnl) >= 0 ? '+' : ''}$${Number(entry.pnl).toFixed(2)}.`;
    }
    return `${entry.side || 'BTC'} ${entry.type}${entry.reason ? `: ${entry.reason}` : ''}.`;
  }

  audit(windowStart, entry) {
    const schedule = this.scheduleFor(windowStart);
    schedule.audit.push(entry);
    schedule.audit = schedule.audit.slice(-500);
    this.events.unshift({
      at: Number(entry.at) || this.now(),
      type: entry.type,
      message: this.auditMessage(entry),
    });
    this.events = this.events.slice(0, 100);
    this.dirty = true;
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
    const feed = this.candleFeed.snapshot?.() || {};
    const updatedAt = Number(feed.lastSuccessAt || feed.updatedAt
      || this.candleFeed.lastSuccessAt || this.candleFeed.updatedAt);
    const currentPrice = Number(feed.currentPrice || feed.currentCandle?.close);
    const freshTimestamp = Number.isFinite(updatedAt)
      && updatedAt <= now && now - updatedAt <= MAX_BTC_MESSAGE_AGE_MS;
    return freshTimestamp && Number.isFinite(currentPrice) && currentPrice > 0
      && (typeof this.candleFeed.isFresh !== 'function' || this.candleFeed.isFresh(now));
  }

  collectMomentumSample(market, now, schedule) {
    const elapsed = now - Number(market.start);
    if (elapsed < 0 || elapsed >= WINDOW_MS) return;
    const record = this.records['5m'];
    const up = record.quotes.UP;
    const down = record.quotes.DOWN;
    const btc = this.candleFeed?.snapshot?.() || {};
    const btcAt = Number(btc.tickAt || btc.lastSuccessAt || btc.updatedAt);
    const btcPrice = Number(btc.currentPrice || btc.currentCandle?.close);
    if (!(btcPrice > 0) || !(btcAt > 0)) return;
    const previous = schedule.momentumSamples.at(-1);
    if (previous && now - Number(previous.at) < SAMPLE_INTERVAL_MS) return;
    if (previous && btcAt <= Number(previous.btcAt)) return;
    const freshUp = this.isFresh(up, market, 'UP', now) ? up : null;
    const freshDown = this.isFresh(down, market, 'DOWN', now) ? down : null;
    const sample = {
      at: now,
      upMid: midpoint(freshUp),
      downMid: midpoint(freshDown),
      upBid: freshUp?.bestBid == null ? null : Number(freshUp.bestBid),
      upAsk: freshUp?.bestAsk == null ? null : Number(freshUp.bestAsk),
      downBid: freshDown?.bestBid == null ? null : Number(freshDown.bestBid),
      downAsk: freshDown?.bestAsk == null ? null : Number(freshDown.bestAsk),
      upExchangeAt: freshUp ? Number(freshUp.exchangeAt) : null,
      downExchangeAt: freshDown ? Number(freshDown.exchangeAt) : null,
      btcPrice,
      btcAt,
      btcSource: btc.source || STRATEGY.btcSource,
    };
    schedule.momentumSamples.push(sample);
    schedule.momentumSamples = schedule.momentumSamples.slice(-MAX_MOMENTUM_SAMPLES);
    this.dirty = true;
  }

  recordMomentumEvaluation(schedule, momentum, now) {
    schedule.momentumState = momentum;
    const previous = schedule.momentumEvaluations.at(-1);
    if (previous && now - Number(previous.evaluatedAt) < 5_000
      && previous.status === momentum.status
      && previous.reason === momentum.reason
      && previous.laggingSide === momentum.laggingSide) return;
    schedule.momentumEvaluations.push(summarizeMomentum(momentum));
    schedule.momentumEvaluations = schedule.momentumEvaluations.slice(-MAX_MOMENTUM_EVALUATIONS);
    this.audit(schedule.windowStart, {
      type: 'MOMENTUM_EVALUATION',
      at: now,
      side: momentum.laggingSide || null,
      reason: momentum.reason,
      status: momentum.status,
      sampleCount: momentum.sampleCount,
      btcTrend: momentum.btcTrend,
      btcCurrentMean: momentum.btcCurrentMean,
      btcPreviousMean: momentum.btcPreviousMean,
      btcMeanDelta: momentum.btcMeanDelta,
      laggingAsk: momentum.laggingAsk,
    });
  }

  resetSignalLatches(schedule, momentum) {
    if (momentum.btcTrend === 'UP') {
      schedule.signalLatchedBySide.DOWN = false;
      if (momentum.reason === 'BINANCE_DIRECTION_SIDE_NOT_BELOW_0_50') {
        schedule.signalLatchedBySide.UP = false;
      }
    } else if (momentum.btcTrend === 'DOWN') {
      schedule.signalLatchedBySide.UP = false;
      if (momentum.reason === 'BINANCE_DIRECTION_SIDE_NOT_BELOW_0_50') {
        schedule.signalLatchedBySide.DOWN = false;
      }
    } else if (momentum.btcTrend === 'NEUTRAL') {
      schedule.signalLatchedBySide.UP = false;
      schedule.signalLatchedBySide.DOWN = false;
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
    if (this.tickState.windowStart !== Number(market.start)) {
      this.resetTickState(Number(market.start));
    }
    const schedule = this.scheduleFor(market.start);
    const elapsedMs = now - Number(market.start);
    for (const side of SIDES) {
      const q = record.quotes[side];
      if (this.isFresh(q, market, side, now)) this.syncDepth(side, q);
    }
    if (this.candleFeedFresh(now)) this.collectMomentumSample(market, now, schedule);

    if (elapsedMs < OBSERVATION_MS) {
      const upQuote = record.quotes.UP;
      const downQuote = record.quotes.DOWN;
      const freshUp = this.isFresh(upQuote, market, 'UP', now) ? upQuote : null;
      const freshDown = this.isFresh(downQuote, market, 'DOWN', now) ? downQuote : null;
      schedule.momentumState = {
        status: 'OBSERVING',
        reason: 'FIRST_30_SECONDS',
        evaluatedAt: now,
        elapsedMs,
        remainingMs: Number(market.end) - now,
        sampleCount: schedule.momentumSamples.length,
        upMid: midpoint(freshUp),
        downMid: midpoint(freshDown),
        upAsk: freshUp?.bestAsk ?? null,
        downAsk: freshDown?.bestAsk ?? null,
      };
      record.status = `Observing first 30 seconds · ${schedule.momentumSamples.length} paired samples`;
      return;
    }
    if (!this.candleFeedFresh(now)) {
      schedule.momentumState = {
        status: 'WAITING',
        reason: 'BINANCE_BTC_FEED_STALE',
        evaluatedAt: now,
        elapsedMs,
        remainingMs: Number(market.end) - now,
        sampleCount: schedule.momentumSamples.length,
      };
      record.status = 'Waiting for fresh Binance BTC price data';
      return;
    }
    const up = record.quotes.UP;
    const down = record.quotes.DOWN;
    const currentWindow = this.candleFeed?.snapshot?.() || {};
    const momentum = evaluateMomentum({
      samples: schedule.momentumSamples,
      windowStart: market.start,
      windowEnd: market.end,
      now,
      upQuote: this.isFresh(up, market, 'UP', now) ? up : null,
      downQuote: this.isFresh(down, market, 'DOWN', now) ? down : null,
      btcSnapshot: currentWindow,
    });
    this.recordMomentumEvaluation(schedule, momentum, now);
    this.resetSignalLatches(schedule, momentum);
    if (momentum.status === 'QUALIFIED') {
      if (schedule.signalLatchedBySide[momentum.laggingSide]) {
        schedule.momentumState = {
          ...momentum,
          status: 'ENTERED',
          reason: 'WAITING_FOR_SIGNAL_RESET',
        };
        record.status = 'Position open · waiting for a fresh signal reset';
        return;
      }
      this.tryEntry(market, momentum.laggingSide, momentum, now, schedule);
    } else if (momentum.status === 'WAITING') {
      record.status = momentum.reason === 'INSUFFICIENT_30S_MOMENTUM_SAMPLES'
        ? 'Waiting · not enough 30-second momentum samples'
        : 'Waiting for fresh UP/DOWN books';
    } else {
      record.status = `${momentum.reason.replaceAll('_', ' ').toLowerCase()} · no entry`;
    }
  }

  tryEntry(market, side, momentum, now, schedule) {
    const record = this.records['5m'];
    const q = record.quotes[side];
    if (!this.isFresh(q, market, side, now)) {
      schedule.momentumState = { ...momentum, status: 'WAITING', reason: 'LAGGING_SIDE_BOOK_STALE' };
      record.status = 'Waiting for fresh lagging-side order book';
      return;
    }
    if (q.bestAsk == null || Number(q.bestAsk) >= ENTRY_ASK_MAX) {
      schedule.momentumState = { ...momentum, status: 'NO_TRADE', reason: 'BINANCE_DIRECTION_SIDE_NOT_BELOW_0_50' };
      record.status = 'Binance-selected side ask is not below $0.50';
      return;
    }
    const account = this.accounts['5m'];
    if (account.cash + PRICE_EPS < BASE_STAKE_ALL_IN) {
      schedule.momentumState = { ...momentum, status: 'NO_TRADE', reason: 'INSUFFICIENT_PAPER_CASH' };
      record.status = 'Insufficient paper cash for the full $100 entry';
      return;
    }
    const fees = feeSchedule(market);
    if (!fees) {
      schedule.momentumState = { ...momentum, status: 'NO_TRADE', reason: 'FEE_SCHEDULE_UNAVAILABLE' };
      record.status = 'Waiting for market fee schedule';
      return;
    }
    const plan = planAllInBuy({
      quote: q,
      availableDepth: this.tickState.depth[side]?.asks,
      budget: BASE_STAKE_ALL_IN,
      fees,
    });
    if (!plan) {
      schedule.momentumState = { ...momentum, status: 'WAITING', reason: 'INSUFFICIENT_ASK_DEPTH_FOR_FULL_100' };
      record.status = 'Waiting for full $100 paper FOK depth';
      return;
    }
    if (plan.totalSpend > account.cash + PRICE_EPS) {
      schedule.momentumState = { ...momentum, status: 'NO_TRADE', reason: 'INSUFFICIENT_PAPER_CASH' };
      record.status = 'Insufficient paper cash for the full $100 entry';
      return;
    }
    for (const fill of plan.fills) this.tickState.depth[side].asks[fill.price].available -= fill.shares;
    const position = {
      id: `btc-momentum-${market.start}-${side}-${++this.tradeSequence}`,
      strategyId: STRATEGY.id,
      strategyVersion: STRATEGY.version,
      momentumPlanId: MOMENTUM_PLAN_ID,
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
      orderBudget: BASE_STAKE_ALL_IN,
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
      momentum: {
        ...summarizeMomentum(momentum),
        entryAt: now,
        entryAsk: Number(q.bestAsk),
        entryBid: q.bestBid == null ? null : Number(q.bestBid),
        entryMid: midpoint(q),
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
    schedule.entryUsed = true;
    schedule.entryCountsBySide[side] += 1;
    schedule.signalLatchedBySide[side] = true;
    schedule.momentumState = { ...momentum, status: 'ENTERED', reason: 'BINANCE_MEAN_TRIGGER_FILLED' };
    this.audit(market.start, {
      type: 'MOMENTUM_ENTRY',
      at: now,
      side,
      leadingSide: momentum.leadingSide,
      ask: q.bestAsk,
      shares: plan.shares,
      price: plan.entryPrice,
      fee: plan.fees,
      totalSpend: plan.totalSpend,
      budget: BASE_STAKE_ALL_IN,
      btcTrend: momentum.btcTrend,
      btcCurrentMean: momentum.btcCurrentMean,
      btcPreviousMean: momentum.btcPreviousMean,
      btcMeanDelta: momentum.btcMeanDelta,
      momentum: summarizeMomentum(momentum),
      fills: plan.fills,
      lotId: position.id,
    });
    this.log(`${side}: paper FOK filled ${plan.shares.toFixed(4)} shares for $${plan.totalSpend.toFixed(2)} all-in on Binance BTC five-tick mean ${momentum.btcTrend.toLowerCase()}.`);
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
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid momentum paper ledger; it was left untouched.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (trade?.strategyId !== STRATEGY.id || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees))) {
        throw new Error('Invalid trade record in the momentum paper ledger.');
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
    this.log(`Started a fresh $${STARTING_CAPITAL.toFixed(2)} momentum paper ledger (${details.mode}).`);
  }

  async flushLedger() {
    if (!this.ledgerStore || this.resetHold) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      strategyVersion: STRATEGY.version,
      historyResetRequestId: RESET_REQUEST_ID,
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
      currentPrice: null,
      currentCandle: null,
      error: 'Binance BTC feed is not configured.',
      ...(this.candleFeed?.snapshot?.() || {}),
    };
    const latest = this.candleFeed?.candles || [];
    const latestClosedCandle = latest.filter((candle) => Number(candle.endAt) <= now).at(-1) || null;
    const latestClosedCandleAgeMs = latestClosedCandle
      ? Math.max(0, now - Number(latestClosedCandle.endAt))
      : null;
    feed.latestClosedCandle = latestClosedCandle;
    feed.latestClosedCandleAgeMs = latestClosedCandleAgeMs;
    const currentWindow = market ? {
      title: market.title,
      start: Number(market.start),
      end: Number(market.end),
      secondsElapsed: Math.floor(elapsed / 1000),
      secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
      entriesOpen: !this.resetHold && elapsed >= OBSERVATION_MS
        && now < Number(market.end),
      status: record.status,
      entriesBySide: schedule?.entryCountsBySide || { UP: 0, DOWN: 0 },
      signalLatchedBySide: schedule?.signalLatchedBySide || { UP: false, DOWN: false },
      momentum: schedule?.momentumState || {
        status: elapsed < OBSERVATION_MS ? 'OBSERVING' : 'WAITING',
        reason: elapsed < OBSERVATION_MS ? 'FIRST_30_SECONDS' : 'WAITING_FOR_BOOK',
        elapsedMs: elapsed,
        remainingMs: market ? Number(market.end) - now : null,
      },
      momentumEvaluations: schedule?.momentumEvaluations.slice(-10).reverse() || [],
      momentumSampleCount: schedule?.momentumSamples.length || 0,
      momentumSamples: schedule?.momentumSamples.slice(-12) || [],
      latestCandles: latest.filter((candle) => Number(candle.endAt) <= now).slice(-6),
      audit: schedule?.audit.slice(-100) || [],
    } : null;
    return {
      ...base,
      status: this.resetHold ? 'RUNNING_WITH_WARNINGS' : base.status,
      mode: 'PAPER',
      strategy: STRATEGY,
      btcCandleFeed: feed,
      currentWindow,
      resetHold: this.resetHold,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: RESET_REQUEST_ID,
      risk: { availableCash: this.accounts['5m'].cash },
    };
  }
}

MomentumStrategyBot.STRATEGY = STRATEGY;
MomentumStrategyBot.STARTING_CAPITAL = STARTING_CAPITAL;
MomentumStrategyBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
MomentumStrategyBot.PREVIOUS_RESET_REQUEST_ID = PREVIOUS_RESET_REQUEST_ID;
MomentumStrategyBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_ID;
MomentumStrategyBot.CONFIRMED_RESET_COUNTS = CONFIRMED_RESET_COUNTS;
MomentumStrategyBot.PAPER_LEDGER_FILENAME = PAPER_LEDGER_FILENAME;
MomentumStrategyBot.OBSERVATION_MS = OBSERVATION_MS;
MomentumStrategyBot.ENTRY_ASK_MAX = ENTRY_ASK_MAX;
MomentumStrategyBot.REQUIRED_BINANCE_TICKS = REQUIRED_BINANCE_TICKS;
MomentumStrategyBot.MOMENTUM_PLAN_ID = MOMENTUM_PLAN_ID;
MomentumStrategyBot.quote = quote;
MomentumStrategyBot.feeSchedule = feeSchedule;
MomentumStrategyBot.takerFee = takerFee;
MomentumStrategyBot.planAllInBuy = planAllInBuy;
MomentumStrategyBot.midpoint = midpoint;
MomentumStrategyBot.evaluateMomentum = evaluateMomentum;
MomentumStrategyBot.summarizeMomentum = summarizeMomentum;

module.exports = MomentumStrategyBot;
