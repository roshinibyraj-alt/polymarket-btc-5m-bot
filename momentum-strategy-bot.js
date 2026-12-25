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
const MIN_SAMPLES = 30;
const MIN_SAMPLE_SPAN_MS = 25_000;
const LAGGING_MID_MAX = 0.40;
const LEADING_MID_MIN = 0.60;
const ENTRY_ASK_MAX = 0.40;
const MOMENTUM_HALF_LIFE_MS = 60_000;
const BTC_NEUTRAL_MOVE_PCT = 0.01;
const MAX_QUOTE_AGE_MS = 3_000;
const MAX_BTC_MESSAGE_AGE_MS = 15_000;
const MAX_AUDIT_WINDOWS = 288;
const MAX_MOMENTUM_SAMPLES = 300;
const MAX_MOMENTUM_EVALUATIONS = 120;
const BASE_STAKE_ALL_IN = 100;
const EPS = 1e-7;
const PRICE_EPS = 1e-9;
const LOG2 = Math.log(2);

const STRATEGY = Object.freeze({
  id: MOMENTUM_PLAN_ID,
  version: 3,
  name: 'BTC 5m · lagging-side momentum overtake',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  windowDurationMs: WINDOW_MS,
  observationMs: OBSERVATION_MS,
  signalAverageTicks: SIGNAL_AVERAGE_TICKS,
  laggingMidPriceMax: LAGGING_MID_MAX,
  leadingMidPriceMin: LEADING_MID_MIN,
  momentumHalfLifeMs: MOMENTUM_HALF_LIFE_MS,
  entryBudgetAllIn: BASE_STAKE_ALL_IN,
  maxEntriesPerWindow: 1,
  maxQuoteAgeMs: MAX_QUOTE_AGE_MS,
  maxBtcMessageAgeMs: MAX_BTC_MESSAGE_AGE_MS,
  executionOrderType: 'PAPER_MARKET_FOK',
  btcSource: 'Binance BTCUSDT 1-minute kline WebSocket',
  tokenPriceSource: 'Polymarket CLOB UP/DOWN best bid and ask',
  entryRule: 'Collect fresh paired UP/DOWN quote and Binance BTC samples from the start of each BTC 5-minute window. After 30 seconds of paired samples, average each group of five consecutive paired UP/DOWN midpoint samples. Use the latest five-tick mean to identify a lagging token below $0.40 and a leader above $0.60, and fit the full-window and latest 30-second momentum slopes over the rolling five-tick averages. Discount the projected slope with a 60-second half-life, and enter only if the lagging side is forecast to overtake before window close. A meaningful Binance BTC move from window open through the current evaluation must not oppose the lagging side. The entry ask and depth checks still use the current live book. At most one entry per window.',
  execution: 'One $100 all-in paper market FOK per qualifying window. The lagging-side best ask must remain below $0.40 and visible ask depth must support the full budget including modeled fees. No live orders.',
  exitRule: 'No recovery ladder, take-profit, or stop-loss. Hold the paper position through the five-minute window and close it at official market resolution.',
  warning: 'PAPER ONLY. The crossover is a projection from short-window token-price momentum, not a guarantee that the market will reverse or that a live order would fill. Binance BTCUSDT is not Polymarket’s Chainlink settlement source.',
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

function regressionSlope(points) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const origin = Number(points[0].at);
  const rows = points.map((point) => ({
    x: (Number(point.at) - origin) / 1000,
    y: Number(point.value),
  })).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
  if (rows.length < 2) return null;
  const meanX = rows.reduce((sum, point) => sum + point.x, 0) / rows.length;
  const meanY = rows.reduce((sum, point) => sum + point.y, 0) / rows.length;
  const numerator = rows.reduce((sum, point) => sum + (point.x - meanX) * (point.y - meanY), 0);
  const denominator = rows.reduce((sum, point) => sum + ((point.x - meanX) ** 2), 0);
  return denominator > 0 ? numerator / denominator : null;
}

function trailingAverage(points, count) {
  if (!Array.isArray(points) || !Number.isInteger(count) || count < 1 || points.length < count) return [];
  return points.slice(count - 1).map((point, index) => {
    const window = points.slice(index, index + count);
    return {
      at: Number(point.at),
      value: window.reduce((sum, row) => sum + Number(row.value), 0) / count,
    };
  });
}

function mean(values) {
  return values.length
    ? values.reduce((sum, value) => sum + Number(value), 0) / values.length
    : null;
}

function decayedTravel(slopePerSecond, remainingMs, halfLifeMs = MOMENTUM_HALF_LIFE_MS) {
  if (!(slopePerSecond > 0) || !(remainingMs > 0) || !(halfLifeMs > 0)) return 0;
  const halfLifeSeconds = halfLifeMs / 1000;
  const remainingSeconds = remainingMs / 1000;
  return slopePerSecond * halfLifeSeconds / LOG2
    * (1 - Math.exp(-LOG2 * remainingSeconds / halfLifeSeconds));
}

function secondsToCrossover(gap, slopePerSecond, halfLifeMs = MOMENTUM_HALF_LIFE_MS) {
  if (!(gap < 0) || !(slopePerSecond > 0) || !(halfLifeMs > 0)) return null;
  const halfLifeSeconds = halfLifeMs / 1000;
  const fraction = 1 - (-gap * LOG2) / (slopePerSecond * halfLifeSeconds);
  if (!(fraction > 0 && fraction < 1)) return null;
  const seconds = -(halfLifeSeconds / LOG2) * Math.log(fraction);
  return Number.isFinite(seconds) ? seconds : null;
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
    status: 'NO_TRADE',
    reason: null,
  };
  if (elapsedMs < OBSERVATION_MS) {
    return { ...base, status: 'OBSERVING', reason: 'FIRST_30_SECONDS' };
  }
  if (remainingMs <= 0) return { ...base, reason: 'WINDOW_CLOSED' };
  if (upMid == null || downMid == null) {
    return { ...base, status: 'WAITING', reason: 'FRESH_TWO_SIDED_BOOK_REQUIRED' };
  }

  const training = samples
    .filter((sample) => Number(sample.at) >= Number(windowStart)
      && Number(sample.at) <= Number(now)
      && Number.isFinite(Number(sample.upMid))
      && Number.isFinite(Number(sample.downMid)))
    .sort((a, b) => Number(a.at) - Number(b.at));
  const sampleSpanMs = training.length
    ? Number(training.at(-1).at) - Number(training[0].at)
    : 0;
  const recentSamples = training.slice(-SIGNAL_AVERAGE_TICKS);
  const smoothedUpMid = recentSamples.length === SIGNAL_AVERAGE_TICKS
    ? mean(recentSamples.map((sample) => sample.upMid))
    : null;
  const smoothedDownMid = recentSamples.length === SIGNAL_AVERAGE_TICKS
    ? mean(recentSamples.map((sample) => sample.downMid))
    : null;
  const sampleState = {
    ...base,
    sampleCount: training.length,
    sampleSpanMs,
    smoothingSampleCount: recentSamples.length,
    smoothedUpMid,
    smoothedDownMid,
  };
  if (recentSamples.length < SIGNAL_AVERAGE_TICKS) {
    return { ...sampleState, status: 'WAITING', reason: 'INSUFFICIENT_FIVE_TICK_AVERAGE' };
  }

  let laggingSide = null;
  let leadingSide = null;
  if (smoothedUpMid < LAGGING_MID_MAX && smoothedDownMid > LEADING_MID_MIN) {
    laggingSide = 'UP';
    leadingSide = 'DOWN';
  } else if (smoothedDownMid < LAGGING_MID_MAX && smoothedUpMid > LEADING_MID_MIN) {
    laggingSide = 'DOWN';
    leadingSide = 'UP';
  }
  if (!laggingSide) {
    return { ...sampleState, reason: 'NO_SIDE_BELOW_0_40_WITH_OPPOSITE_ABOVE_0_60' };
  }

  const shared = {
    ...sampleState,
    laggingSide,
    leadingSide,
    laggingMid: laggingSide === 'UP' ? smoothedUpMid : smoothedDownMid,
    leadingMid: laggingSide === 'UP' ? smoothedDownMid : smoothedUpMid,
    laggingAsk: laggingSide === 'UP' ? Number(upQuote.bestAsk) : Number(downQuote.bestAsk),
  };
  if (training.length < MIN_SAMPLES || sampleSpanMs < MIN_SAMPLE_SPAN_MS) {
    return { ...shared, status: 'WAITING', reason: 'INSUFFICIENT_30S_MOMENTUM_SAMPLES' };
  }

  const sign = laggingSide === 'UP' ? 1 : -1;
  const gaps = training.map((sample) => ({
    at: Number(sample.at),
    value: sign * (Number(sample.upMid) - Number(sample.downMid)),
  }));
  const averagedGaps = trailingAverage(gaps, SIGNAL_AVERAGE_TICKS);
  const fullSlope = regressionSlope(averagedGaps);
  const recentStart = Number(now) - 30_000;
  const recentGaps = averagedGaps.filter((point) => point.at >= recentStart);
  const recentSlope = regressionSlope(recentGaps);
  const currentGap = sign * (smoothedUpMid - smoothedDownMid);
  const btcRows = training.filter((sample) => Number(sample.btcPrice) > 0);
  const btcStartPrice = btcRows[0]?.btcPrice ?? null;
  const btcEndPrice = btcRows.at(-1)?.btcPrice ?? null;
  const btcMovePct = btcStartPrice && btcEndPrice
    ? ((Number(btcEndPrice) - Number(btcStartPrice)) / Number(btcStartPrice)) * 100
    : null;
  const btcTrend = btcMovePct == null || Math.abs(btcMovePct) < BTC_NEUTRAL_MOVE_PCT
    ? 'NEUTRAL'
    : btcMovePct > 0 ? 'UP' : 'DOWN';
  const btcSupportsLaggingSide = btcTrend === 'NEUTRAL' || btcTrend === laggingSide;
  const persistence = fullSlope > 0 && recentSlope > 0
    ? Math.max(0, Math.min(1, recentSlope / fullSlope))
    : 0;
  const effectiveSlope = fullSlope > 0 ? fullSlope * persistence : 0;
  const projectedGapChange = decayedTravel(effectiveSlope, remainingMs);
  const projectedGap = currentGap + projectedGapChange;
  const crossoverSeconds = secondsToCrossover(currentGap, effectiveSlope);
  const projectedLaggingMid = shared.laggingMid + projectedGapChange / 2;
  const projectedLeadingMid = shared.leadingMid - projectedGapChange / 2;
  const eligible = fullSlope > 0 && recentSlope > 0
    && btcSupportsLaggingSide
    && currentGap < 0
    && projectedGap > 0
    && crossoverSeconds != null
    && crossoverSeconds < remainingMs / 1000;
  let reason = 'PROJECTED_OVERTAKE';
  if (!(fullSlope > 0)) reason = 'ACCUMULATED_WINDOW_TREND_NOT_CATCHING_UP';
  else if (!(recentSlope > 0)) reason = 'LATEST_30_SECOND_TREND_NOT_PERSISTING';
  else if (!btcSupportsLaggingSide) reason = 'BINANCE_BTC_TREND_OPPOSES_LAGGING_SIDE';
  else if (!(currentGap < 0)) reason = 'SIDE_ALREADY_OVERTAKEN';
  else if (!(projectedGap > 0) || crossoverSeconds == null) reason = 'NO_OVERTAKE_BEFORE_WINDOW_CLOSE';
  return {
    ...shared,
    status: eligible ? 'QUALIFIED' : 'NO_TRADE',
    reason,
    fullSlopePerSecond: fullSlope,
    recent30sSlopePerSecond: recentSlope,
    momentumPersistence: persistence,
    effectiveSlopePerSecond: effectiveSlope,
    halfLifeMs: MOMENTUM_HALF_LIFE_MS,
    projectedGapChange,
    currentGap,
    projectedGap,
    projectedLaggingMid,
    projectedLeadingMid,
    crossoverSeconds,
    btcStartPrice,
    btcEndPrice,
    btcMovePct,
    btcTrend,
    btcSupportsLaggingSide,
  };
}

function summarizeMomentum(momentum) {
  const fields = [
    'evaluatedAt', 'status', 'reason', 'laggingSide', 'leadingSide', 'upMid', 'downMid',
    'signalAverageTicks', 'smoothingSampleCount', 'smoothedUpMid', 'smoothedDownMid',
    'laggingMid', 'leadingMid', 'laggingAsk', 'sampleCount', 'sampleSpanMs',
    'fullSlopePerSecond', 'recent30sSlopePerSecond', 'momentumPersistence',
    'effectiveSlopePerSecond', 'halfLifeMs', 'currentGap', 'projectedGap',
    'projectedLaggingMid', 'projectedLeadingMid', 'crossoverSeconds', 'remainingMs',
    'btcStartPrice', 'btcEndPrice', 'btcMovePct', 'btcTrend', 'btcSupportsLaggingSide',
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
    schedule.momentumSamples ||= [];
    schedule.momentumEvaluations ||= [];
    schedule.audit ||= [];
    return schedule;
  }

  auditMessage(entry) {
    if (entry.type === 'MOMENTUM_ENTRY') {
      return `${entry.side} entered after projected momentum overtake in ${entry.secondsToCross?.toFixed?.(1) || '—'} seconds.`;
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
    if (!this.isFresh(up, market, 'UP', now) || !this.isFresh(down, market, 'DOWN', now)) return;
    const upMid = midpoint(up);
    const downMid = midpoint(down);
    if (upMid == null || downMid == null) return;
    const previous = schedule.momentumSamples.at(-1);
    if (previous && now - Number(previous.at) < SAMPLE_INTERVAL_MS) return;
    const btc = this.candleFeed?.snapshot?.() || {};
    const btcAt = Number(btc.lastSuccessAt || btc.updatedAt);
    const btcPrice = Number(btc.currentPrice || btc.currentCandle?.close);
    const sample = {
      at: now,
      upMid,
      downMid,
      upBid: Number(up.bestBid),
      upAsk: Number(up.bestAsk),
      downBid: Number(down.bestBid),
      downAsk: Number(down.bestAsk),
      upExchangeAt: Number(up.exchangeAt),
      downExchangeAt: Number(down.exchangeAt),
      btcPrice: Number.isFinite(btcPrice) && btcPrice > 0 ? btcPrice : null,
      btcAt: Number.isFinite(btcAt) ? btcAt : null,
      btcSource: btc.source || 'Binance BTCUSDT 1-minute kline WebSocket',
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
      currentGap: momentum.currentGap,
      projectedGap: momentum.projectedGap,
      crossoverSeconds: momentum.crossoverSeconds,
    });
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
    if (schedule.entryUsed) {
      schedule.momentumState = {
        ...(schedule.momentumState || {}),
        status: 'ENTERED',
        reason: 'ONE_ENTRY_PER_WINDOW',
        evaluatedAt: now,
      };
      record.status = 'Momentum entry used · holding to official resolution';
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
    if (momentum.status === 'QUALIFIED') {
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
      schedule.momentumState = { ...momentum, status: 'NO_TRADE', reason: 'LAGGING_SIDE_ASK_NOT_BELOW_0_40' };
      record.status = 'Lagging-side ask is no longer below $0.40';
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
    schedule.momentumState = { ...momentum, status: 'ENTERED', reason: 'PROJECTED_OVERTAKE_FILLED' };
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
      secondsToCross: momentum.crossoverSeconds,
      momentum: summarizeMomentum(momentum),
      fills: plan.fills,
      lotId: position.id,
    });
    this.log(`${side}: paper FOK filled ${plan.shares.toFixed(4)} shares for $${plan.totalSpend.toFixed(2)} all-in after projected lagging-side crossover in ${Number(momentum.crossoverSeconds).toFixed(1)} seconds.`);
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
        && now < Number(market.end) && !schedule?.entryUsed,
      status: record.status,
      entriesBySide: schedule?.entryCountsBySide || { UP: 0, DOWN: 0 },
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
MomentumStrategyBot.LAGGING_MID_MAX = LAGGING_MID_MAX;
MomentumStrategyBot.LEADING_MID_MIN = LEADING_MID_MIN;
MomentumStrategyBot.ENTRY_ASK_MAX = ENTRY_ASK_MAX;
MomentumStrategyBot.MOMENTUM_HALF_LIFE_MS = MOMENTUM_HALF_LIFE_MS;
MomentumStrategyBot.MOMENTUM_PLAN_ID = MOMENTUM_PLAN_ID;
MomentumStrategyBot.quote = quote;
MomentumStrategyBot.feeSchedule = feeSchedule;
MomentumStrategyBot.takerFee = takerFee;
MomentumStrategyBot.planAllInBuy = planAllInBuy;
MomentumStrategyBot.midpoint = midpoint;
MomentumStrategyBot.regressionSlope = regressionSlope;
MomentumStrategyBot.decayedTravel = decayedTravel;
MomentumStrategyBot.secondsToCrossover = secondsToCrossover;
MomentumStrategyBot.evaluateMomentum = evaluateMomentum;
MomentumStrategyBot.summarizeMomentum = summarizeMomentum;

module.exports = MomentumStrategyBot;
