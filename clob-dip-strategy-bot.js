'use strict';

const { CalibratedBot, quote } = require('./calibrated-bot');
const {
  ClobBtcDirectionalIndicator,
  MINIMUM_SIDE_PROBABILITY,
  COMPONENT_WEIGHTS,
  WEIGHT_PROFILES,
  ADAPTIVE_WEIGHT_ALPHA,
  MAX_WEIGHT_DEVIATION,
} = require('./clob-btc-directional-indicator');
const CoinbaseFiveMinuteCandleFeed = require('./coinbase-5m-candle-feed');

const STARTING_CAPITAL = 10_000;
const RESET_REQUEST_ID = 'polymarket-btc5m-indicator-fixed50-reset-20261219-v4';
const PAPER_LEDGER_FILENAME = 'btc-5m-directional-indicator-paper-v1.json';
const PREVIOUS_STRATEGY_IDS = Object.freeze([
  'invented-btc5m-clob-dip-10s-v1',
  'invented-btc5m-autonomous-learning-v1',
  'invented-btc5m-opposite-market-rung-ladder-v2',
]);
const MIGRATABLE_STRATEGY_IDS = Object.freeze(['invented-btc5m-clob-dip-10s-v1']);
const SIDES = Object.freeze(['UP', 'DOWN']);
const EPS = 1e-7;
const MAX_SCHEDULES = 600;
const ENTRY_RESERVATIONS = Object.freeze({
  fourthEntryAfterElapsedSeconds: 240,
  fifthEntryAfterElapsedSeconds: 270,
});

function maxEntriesAvailableAt(elapsedMs) {
  if (elapsedMs >= ENTRY_RESERVATIONS.fifthEntryAfterElapsedSeconds * 1000) return 5;
  if (elapsedMs >= ENTRY_RESERVATIONS.fourthEntryAfterElapsedSeconds * 1000) return 4;
  return 3;
}

function formatElapsedTime(seconds) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-btc-indicator-paper-v1',
  version: 14,
  name: 'BTC 5m · Chainlink-reference directional indicator',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  windowDurationMs: 300_000,
  maxEntriesPerWindow: 10,
  maxEntriesPerSide: 5,
  entryReservations: ENTRY_RESERVATIONS,
  fixedStakeUsd: 50,
  maxStakeUsd: 100,
  favoredSideStakeUsd: 100,
  otherSideStakeUsd: 50,
  stakeSizingRule: 'Previous closed Coinbase BTC-USD 5-minute candle: GREEN favors UP at $100 and DOWN at $50; RED favors DOWN at $100 and UP at $50. DOJI or unavailable candle uses $50 on both sides.',
  adaptiveWeighting: Object.freeze({
    enabled: true,
    baselineWeights: COMPONENT_WEIGHTS,
    regimeProfiles: WEIGHT_PROFILES,
    smoothingAlpha: ADAPTIVE_WEIGHT_ALPHA,
    maximumDeviationPoints: MAX_WEIGHT_DEVIATION,
    updateCadence: 'Each fresh directional evaluation within the current five-minute window; reset to baseline for the next window.',
    regimes: Object.freeze({
      TRENDING: 'Raise trend and short-term momentum emphasis when trend strength and expansion or breakout agree.',
      RANGING: 'Reduce trend/breakout emphasis and rebalance toward volume and RSI when trend and volatility are subdued.',
      REVERSAL: 'Raise short-term momentum, probability-change, and volume emphasis when they conflict with the prior trend.',
      TRANSITIONAL: 'Use the published baseline weights while the regime is mixed.',
    }),
  }),
  modelUncertaintyHaircut: 0.05,
  minimumNetEdge: 0,
  minimumSideProbability: MINIMUM_SIDE_PROBABILITY,
  entryRule: 'Require a matching Polymarket Chainlink price-to-beat reference and fresh Binance BTCUSDT movement data. The adaptive weighted technical side must agree with modeled probability above 55% before the 5-point uncertainty haircut. Enter once per fresh directional signal when the conservative probability still exceeds fresh executable asks plus actual fees. Each side may use three entries before 4:00 elapsed, a fourth from 4:00, and a fifth from 4:30, with a five-entry per-side cap. Coinbase candle color changes stake size only; it does not select or block a direction.',
  execution: 'Use Polymarket’s public BTC price-to-beat reference for the exact market window and Binance BTCUSDT movement from the matching five-minute open as a proxy, not as settlement data. Adapt the six technical component weights each fresh evaluation using the current trend, volatility, breakout, and short-term reversal regime. Smooth weight changes, keep profiles within seven points of baseline, normalize to 100 points, and reset to baseline each new window. Use the previous closed Coinbase BTC-USD five-minute candle only to size UP/DOWN stakes: $100 on the favored side and $50 on the other, with $50/$50 for a doji or unavailable candle. Sweep only fresh visible CLOB asks with positive conservative edge after actual fees; each stake cap includes fees and available cash. Paper-only; no live orders.',
  exitRule: 'Hold each paper position through official market resolution. No early take-profit or stop-loss.',
  warning: 'This is a documented-rule approximation, not an exact Pine Script port. The weighted technical score and modeled probability are not calibrated guarantees. Binance BTCUSDT is only a movement proxy; Polymarket’s Chainlink price-to-beat is used as the official window reference. Paper-only; no profitability is established.',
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

function unitFee(price, fees) {
  return fees.rate * Math.pow(price * (1 - price), fees.exponent);
}

function buildBuyPlan(
  book,
  market,
  cash,
  conservativeProbability = null,
  maxStakeUsd = cash,
) {
  const fees = feeSchedule(market);
  if (!book || !fees || !Number.isFinite(cash) || cash <= 0
    || !Number.isFinite(conservativeProbability)
    || !Number.isFinite(maxStakeUsd) || maxStakeUsd <= 0) return null;
  const spendingLimit = Math.min(cash, maxStakeUsd);

  let shares = 0;
  let cost = 0;
  let totalFees = 0;
  let minimumExpectedEdge = Infinity;
  const fills = [];
  for (const level of book.asks || []) {
    const price = Number(level.price);
    const depth = Number(level.size);
    if (!Number.isFinite(price) || price <= 0 || price >= 1
      || !Number.isFinite(depth) || depth <= 0) {
      continue;
    }
    const perShareFee = unitFee(price, fees);
    const expectedEdge = conservativeProbability - price - perShareFee;
    if (expectedEdge <= STRATEGY.minimumNetEdge) continue;
    const roundingBuffer = fees.rate > 0 ? 0.00001 : 0;
    const remainingBudget = spendingLimit - cost - totalFees - roundingBuffer;
    const affordableShares = Math.floor(
      (Math.max(0, remainingBudget) / (price + perShareFee)) * 1_000_000,
    ) / 1_000_000;
    const quantity = Math.floor(Math.min(affordableShares, depth) * 1_000_000) / 1_000_000;
    if (quantity <= EPS) continue;
    const fee = Number((quantity * perShareFee).toFixed(5));
    fills.push({ price, shares: quantity, fee, expectedEdge });
    shares += quantity;
    cost += quantity * price;
    totalFees += fee;
    minimumExpectedEdge = Math.min(minimumExpectedEdge, expectedEdge);
  }

  if (shares <= EPS || cost + totalFees > spendingLimit + EPS) return null;
  return {
    shares,
    cost: Number(cost.toFixed(6)),
    fees: Number(totalFees.toFixed(5)),
    totalCost: Number((cost + totalFees).toFixed(5)),
    fills,
    entryPrice: cost / shares,
    feeRate: fees.rate,
    feeExponent: fees.exponent,
    conservativeProbability,
    expectedEdge: minimumExpectedEdge,
  };
}

class ClobDipStrategyBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.strategyActivatedAt = this.now();
    this.coinbaseCandleFeed = options.coinbaseCandleFeed || new CoinbaseFiveMinuteCandleFeed({
      now: this.now,
      fetchImpl: options.fetchImpl,
    });
    this.indicator = options.indicator || new ClobBtcDirectionalIndicator({
      now: this.now,
      fetchImpl: options.fetchImpl,
      feed: options.btcFeed,
    });
    this.indicatorStartError = null;
    this.openingReferences = new Map();
    this.openingReferenceRequests = new Map();
    this.openingReferenceRetryAt = new Map();
    this.openingReferenceErrors = new Map();
    this.accounts = { '5m': emptyAccount() };
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
    this.records['5m'].decision = null;
    this.records['5m'].entryDepths = {};
    this.removeTickListener = this.indicator.feed?.onTick?.(() => {
      if (this.running && this.records['5m']?.market) this.consider('5m', this.now());
    }) || null;
  }

  start() {
    this.coinbaseCandleFeed.start?.();
    Promise.resolve(this.indicator.start()).catch(error => {
      this.indicatorStartError = String(error?.message || error).slice(0, 180);
      this.log(`BTC indicator feed failed to start: ${this.indicatorStartError}`);
    });
    super.start();
  }

  stop() {
    super.stop();
    this.coinbaseCandleFeed.stop?.();
    this.indicator.stop();
    this.removeTickListener?.();
    this.removeTickListener = null;
  }

  async refresh(timeframe, now) {
    await super.refresh(timeframe, now);
    if (timeframe !== '5m') return;
    const market = this.records['5m']?.market;
    if (!market || this.now() < Number(market.start) || this.now() >= Number(market.end)) return;
    const start = Number(market.start);
    if (this.openingReferences.has(start) || this.openingReferenceRequests.has(start)
      || this.now() < (this.openingReferenceRetryAt.get(start) || 0)) return;
    if (typeof this.data.getBtcPriceToBeat !== 'function') {
      this.openingReferenceErrors.set(start, 'Polymarket opening-reference endpoint is unavailable.');
      this.openingReferenceRetryAt.set(start, this.now() + 10_000);
      return;
    }

    const request = Promise.resolve().then(() => this.data.getBtcPriceToBeat(market, this.now()));
    this.openingReferenceRequests.set(start, request);
    try {
      const reference = await request;
      if (Number(reference?.referenceTimestamp) !== start || !(Number(reference?.price) > 0)) {
        throw new Error('Polymarket returned a missing or mismatched price-to-beat reference.');
      }
      if (this.records['5m']?.market?.start !== start || this.now() >= Number(market.end)) return;
      this.openingReferences.set(start, {
        start,
        price: Number(reference.price),
        at: Number(reference.at),
        source: reference.source || 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
      });
      this.openingReferenceErrors.delete(start);
      this.openingReferenceRetryAt.delete(start);
      for (const key of this.openingReferences.keys()) {
        if (key < start - 2 * STRATEGY.windowDurationMs) this.openingReferences.delete(key);
      }
      this.dirty = true;
      this.consider('5m', this.now());
    } catch (error) {
      const message = String(error?.message || error).slice(0, 180);
      this.openingReferenceErrors.set(start, message);
      this.openingReferenceRetryAt.set(start, this.now() + 10_000);
      this.log(`Waiting for Polymarket price-to-beat: ${message}`);
    } finally {
      this.openingReferenceRequests.delete(start);
    }
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        signals: { UP: null, DOWN: null },
        selectedSide: null,
        signalFinalized: false,
        indicator: null,
        coinbaseCandleSizing: null,
        probabilitySamples: [],
        entryUsed: false,
        lastDirectionalSide: null,
        signalGeneration: 0,
        lastTriggeredSignalGeneration: null,
        entryCount: 0,
        entryCountsBySide: { UP: 0, DOWN: 0 },
        attempts: {},
      };
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_SCHEDULES)) delete this.windowSchedules[old];
    }
    return this.windowSchedules[key];
  }

  captureCoinbaseCandleSizing(schedule, market) {
    const windowStart = Number(market.start);
    const current = schedule.coinbaseCandleSizing;
    if (current?.status === 'READY' && current.windowStart === windowStart) return current;

    const candle = this.coinbaseCandleFeed.previousClosedCandleBefore?.(windowStart) || null;
    let sizing;
    if (candle) {
      const color = candle.close > candle.open ? 'GREEN'
        : candle.close < candle.open ? 'RED' : 'DOJI';
      const favoredSide = color === 'GREEN' ? 'UP' : color === 'RED' ? 'DOWN' : null;
      sizing = {
        status: 'READY',
        source: candle.source || 'COINBASE_BTC_USD_5M_CLOSED_CANDLE',
        windowStart,
        candleStartAt: Number(candle.startAt),
        candleEndAt: Number(candle.endAt),
        open: Number(candle.open),
        close: Number(candle.close),
        color,
        favoredSide,
        stakeBySide: favoredSide
          ? {
            UP: favoredSide === 'UP' ? STRATEGY.favoredSideStakeUsd : STRATEGY.otherSideStakeUsd,
            DOWN: favoredSide === 'DOWN' ? STRATEGY.favoredSideStakeUsd : STRATEGY.otherSideStakeUsd,
          }
          : { UP: STRATEGY.fixedStakeUsd, DOWN: STRATEGY.fixedStakeUsd },
        fallback: color === 'DOJI',
        reason: color === 'DOJI'
          ? 'Coinbase candle is a doji; both sides retain the $50 baseline.'
          : `Previous closed Coinbase candle was ${color.toLowerCase()}; ${favoredSide} receives the larger stake.`,
      };
    } else {
      const feedStatus = this.coinbaseCandleFeed.snapshot?.()?.status || 'UNAVAILABLE';
      sizing = {
        status: 'FALLBACK',
        source: 'COINBASE_BTC_USD_5M_CLOSED_CANDLE',
        windowStart,
        candleStartAt: null,
        candleEndAt: null,
        open: null,
        close: null,
        color: null,
        favoredSide: null,
        stakeBySide: { UP: STRATEGY.fixedStakeUsd, DOWN: STRATEGY.fixedStakeUsd },
        fallback: true,
        feedStatus,
        reason: `No aligned closed Coinbase candle is available (${feedStatus}); both sides retain the $50 baseline.`,
      };
    }

    const changed = JSON.stringify(current) !== JSON.stringify(sizing);
    if (changed) {
      schedule.coinbaseCandleSizing = sizing;
      this.dirty = true;
    }
    return schedule.coinbaseCandleSizing;
  }

  stakeForSide(schedule, side) {
    const stake = Number(schedule?.coinbaseCandleSizing?.stakeBySide?.[side]);
    return Number.isFinite(stake) && stake > 0 ? stake : STRATEGY.fixedStakeUsd;
  }

  freshQuote(record, market, side, now) {
    const current = record.quotes[side];
    return current && current.tokenId === market.tokens[side]
      && current.bestAsk != null && Number.isFinite(Number(current.bestAsk))
      && current.updatedAt <= now && now - current.updatedAt <= 3000
      && current.exchangeAt <= now && now - current.exchangeAt <= 3000;
  }

  entryBook(record, market, side) {
    const current = record.quotes[side];
    record.entryDepths = record.entryDepths || {};
    let depth = record.entryDepths[side];
    if (!depth || depth.start !== market.start) {
      depth = record.entryDepths[side] = { start: Number(market.start), at: 0, levels: {} };
    }
    if (current.exchangeAt > depth.at) {
      const nextLevels = {};
      for (const level of current.asks) {
        const key = String(level.price);
        const old = depth.levels[key];
        nextLevels[key] = {
          seen: level.size,
          available: old
            ? Math.min(level.size, old.available + Math.max(0, level.size - old.seen))
            : level.size,
        };
      }
      depth.at = current.exchangeAt;
      depth.levels = nextLevels;
    }
    return {
      ...current,
      asks: current.asks.map((level) => ({
        ...level,
        size: depth.levels[String(level.price)]?.available || 0,
      })),
    };
  }

  recordDecision(record, action, reason, details = {}) {
    record.status = reason;
    record.pending = null;
    record.decision = { at: this.now(), action, reason, ...details };
  }

  captureIndicator(schedule, market, now) {
    const start = Number(market.start);
    const indicator = this.indicator.evaluate(
      market,
      now,
      schedule.probabilitySamples,
      this.openingReferences.get(start) || null,
    );
    if (indicator.status === 'WAITING_FOR_REFERENCE') {
      const referenceError = this.openingReferenceErrors.get(start);
      if (referenceError) indicator.reason = `${indicator.reason} Latest error: ${referenceError}`;
    }
    schedule.indicator = indicator;
    if (Number.isFinite(Number(indicator?.upProbability))) {
      const previous = schedule.probabilitySamples.at(-1);
      let samplesChanged = false;
      if (!previous || now - Number(previous.at) >= 5_000) {
        schedule.probabilitySamples.push({ at: now, upProbability: Number(indicator.upProbability) });
        samplesChanged = true;
      }
      const retained = schedule.probabilitySamples
        .filter(sample => now - Number(sample.at) <= 30_000)
        .slice(-20);
      if (retained.length !== schedule.probabilitySamples.length) samplesChanged = true;
      schedule.probabilitySamples = retained;
      if (samplesChanged) this.dirty = true;
    }
    return indicator;
  }

  attemptEntry(record, market, schedule, signal, now) {
    const side = signal.side;
    const signalGeneration = Number(schedule.signalGeneration) || 0;
    if (schedule.lastTriggeredSignalGeneration === signalGeneration) {
      this.recordDecision(record, 'SIGNAL_ALREADY_TRIGGERED',
        `The ${side} signal already triggered once; waiting for a new directional signal.`, {
          side, indicator: signal,
        });
      return;
    }

    schedule.entryCountsBySide = schedule.entryCountsBySide || { UP: 0, DOWN: 0 };
    const sideEntryCount = Number(schedule.entryCountsBySide[side]) || 0;
    if (sideEntryCount >= STRATEGY.maxEntriesPerSide) {
      const reason = `${side} reached its ${STRATEGY.maxEntriesPerSide}-entry limit for this window; UP and DOWN have independent limits.`;
      schedule.attempts.last = {
        status: 'SIDE_ENTRY_LIMIT_REACHED',
        at: now,
        side,
        sideEntryCount,
        maxEntriesPerSide: STRATEGY.maxEntriesPerSide,
        reason,
      };
      schedule.lastTriggeredSignalGeneration = signalGeneration;
      this.dirty = true;
      this.recordDecision(record, 'SIDE_ENTRY_LIMIT_REACHED', reason, {
        side,
        sideEntryCount,
        maxEntriesPerSide: STRATEGY.maxEntriesPerSide,
        indicator: signal,
      });
      return;
    }

    const elapsedMs = Math.max(0, now - Number(market.start));
    const entriesAvailableAtElapsed = maxEntriesAvailableAt(elapsedMs);
    if (sideEntryCount >= entriesAvailableAtElapsed) {
      const reservedEntryNumber = sideEntryCount + 1;
      const availableAtSeconds = reservedEntryNumber === 4
        ? ENTRY_RESERVATIONS.fourthEntryAfterElapsedSeconds
        : ENTRY_RESERVATIONS.fifthEntryAfterElapsedSeconds;
      const availableAt = formatElapsedTime(availableAtSeconds);
      const reason = `${side} entry ${reservedEntryNumber} is reserved until ${availableAt} elapsed; ${entriesAvailableAtElapsed} entries per side are available so far.`;
      schedule.attempts.last = {
        status: 'ENTRY_SLOT_RESERVED',
        at: now,
        side,
        sideEntryCount,
        entriesAvailableAtElapsed,
        nextEntryAvailableAtSeconds: availableAtSeconds,
        reason,
      };
      this.recordDecision(record, 'ENTRY_SLOT_RESERVED', reason, {
        side,
        sideEntryCount,
        entriesAvailableAtElapsed,
        nextEntryAvailableAtSeconds: availableAtSeconds,
        indicator: signal,
      });
      return;
    }

    if (Number(schedule.entryCount) >= STRATEGY.maxEntriesPerWindow) {
      this.recordDecision(record, 'WINDOW_ENTRY_LIMIT_REACHED',
        'This window reached its ten-entry total cap.', { side, indicator: signal });
      return;
    }

    if (!this.freshQuote(record, market, side, now)) {
      this.recordDecision(record, 'WAIT', `Waiting for a fresh ${side} CLOB ask before sizing this entry.`, {
        side, indicator: signal,
      });
      return;
    }

    const quoteNow = record.quotes[side];
    const ask = Number(quoteNow.bestAsk);
    const account = this.accounts['5m'];
    const availableBook = this.entryBook(record, market, side);
    const conservativeProbability = Math.max(0, Number(signal.sideProbability) - STRATEGY.modelUncertaintyHaircut);
    const stakeCapUsd = this.stakeForSide(schedule, side);
    const riskBudget = Math.min(account.cash, stakeCapUsd);
    const fees = feeSchedule(market);
    const bestAskFee = fees && ask > 0 ? unitFee(ask, fees) : null;
    const bestAskEdge = bestAskFee == null ? null : conservativeProbability - ask - bestAskFee;
    signal.bestAsk = ask;
    signal.conservativeProbability = conservativeProbability;
    signal.expectedEdge = bestAskEdge;
    signal.stakeCapUsd = riskBudget;
    signal.coinbaseCandleSizing = schedule.coinbaseCandleSizing || null;

    if (!fees) {
      const reason = 'The current Polymarket fee schedule is unavailable; skipped this signal.';
      schedule.attempts.last = { status: 'WAITING_FOR_FEES', at: now, side, ask, reason };
      this.recordDecision(record, 'WAIT', reason, { side, ask, indicator: signal, riskBudget });
      return;
    }
    if (!(ask > 0) || !(bestAskEdge > 0)) {
      const reason = `Waiting: ${side} has no positive conservative edge after fees and the 5-point uncertainty haircut.`;
      schedule.attempts.last = { status: 'NO_EDGE', at: now, side, ask, expectedEdge: bestAskEdge, reason };
      this.recordDecision(record, 'WAITING_FOR_EDGE', reason, {
        side, ask, expectedEdge: bestAskEdge, indicator: signal, riskBudget,
      });
      return;
    }

    const plan = buildBuyPlan(
      availableBook, market, account.cash, conservativeProbability, riskBudget,
    );
    if (!plan) {
      const reason = `Waiting for visible ${side} ask depth with positive conservative edge within the $${riskBudget.toFixed(2)} total-cost cap for this signal.`;
      schedule.attempts.last = { status: 'WAITING_FOR_DEPTH', at: now, side, ask, expectedEdge: bestAskEdge, reason };
      this.recordDecision(record, 'WAITING_FOR_DEPTH', reason, {
        side, ask, riskBudget, expectedEdge: bestAskEdge, indicator: signal,
      });
      return;
    }

    signal.bestAskEdge = bestAskEdge;
    signal.expectedEdge = plan.expectedEdge;
    const position = {
      id: `btc-indicator-${market.start}-${Math.floor((now - Number(market.start)) / 1000)}-${side}-${++this.tradeSequence}`,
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
      grossCost: plan.cost,
      totalCost: plan.totalCost,
      entryPrice: plan.entryPrice,
      feeRate: plan.feeRate,
      feeExponent: plan.feeExponent,
      entryFees: plan.fees,
      exitFees: 0,
      fees: plan.fees,
      proceeds: 0,
      payout: 0,
      sales: [],
      fills: plan.fills,
      openedAt: now,
      mark: null,
      signalAt: signal.at,
      signalPrice: ask,
      signalProbability: signal.sideProbability,
      conservativeProbability,
      expectedEdge: plan.expectedEdge,
      signalConfidence: signal.confidence,
      signalReason: signal.reason,
      stakePercent: null,
      riskBudget,
      stakeSizingSource: schedule.coinbaseCandleSizing?.source || null,
      coinbaseCandleColor: schedule.coinbaseCandleSizing?.color || null,
      coinbaseCandleStartAt: schedule.coinbaseCandleSizing?.candleStartAt ?? null,
      entryReason: 'Tick-driven BTC directional approximation using Polymarket’s exact-window Chainlink price-to-beat reference and Binance movement proxy; Coinbase previous closed 5-minute candle adjusts stake only. One fee- and uncertainty-adjusted CLOB paper entry per fresh directional signal, three entries per side before 4:00, a fourth from 4:00, and a fifth from 4:30.',
      slotIndex: null,
      slotSecond: Math.floor((now - Number(market.start)) / 1000),
    };
    account.cash -= plan.totalCost;
    account.positions.unshift(position);
    position.mark = this.mark(position, quoteNow, now);
    for (const fill of plan.fills) {
      const level = record.entryDepths?.[side]?.levels?.[String(fill.price)];
      if (level) level.available = Math.max(0, Number(level.available) - fill.shares);
    }

    const reason = `Bought ${plan.shares} ${side} shares at a $${plan.entryPrice.toFixed(3)} average ask; indicator score ${signal.confidence.toFixed(1)}/100 and modeled side probability ${(signal.sideProbability * 100).toFixed(1)}%.`;
    schedule.attempts.last = {
      status: 'TRADED',
      at: now,
      side,
      ask,
      shares: plan.shares,
      averageEntryPrice: plan.entryPrice,
      fees: plan.fees,
      expectedEdge: plan.expectedEdge,
      riskBudget,
      positionId: position.id,
      reason,
    };
    schedule.selectedSide = side;
    schedule.signalFinalized = true;
    schedule.lastTriggeredSignalGeneration = signalGeneration;
    schedule.entryUsed = true;
    schedule.entryCount = (Number(schedule.entryCount) || 0) + 1;
    schedule.entryCountsBySide = schedule.entryCountsBySide || { UP: 0, DOWN: 0 };
    schedule.entryCountsBySide[side] = (Number(schedule.entryCountsBySide[side]) || 0) + 1;
    schedule.signals = { UP: null, DOWN: null, [side]: { ...signal } };
    this.dirty = true;
    this.recordDecision(record, 'TRADED', reason, {
      side, ask, shares: plan.shares, averageEntryPrice: plan.entryPrice,
      fees: plan.fees, expectedEdge: plan.expectedEdge,
      riskBudget, slotIndex: null, slotSecond: position.slotSecond,
      positionId: position.id, indicator: signal,
    });
    this.log(`${side}: bought ${plan.shares.toFixed(4)} paper shares at $${plan.entryPrice.toFixed(4)} plus $${plan.fees.toFixed(4)} fees; risk cap $${riskBudget.toFixed(2)}; conservative edge ${(plan.expectedEdge * 100).toFixed(1)}¢.`);
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    if (timeframe !== '5m' || !record || !market || now < Number(market.start)
      || now >= Number(market.end) || market.raw?.closed || market.raw?.acceptingOrders === false) {
      if (record) this.recordDecision(record, 'WAIT', 'Waiting for the current open BTC five-minute market.');
      return;
    }
    if (Number(market.start) < this.strategyActivatedAt) {
      this.recordDecision(record, 'WAIT', 'This window started before the strategy update; entries begin with the next full window.');
      return;
    }

    const schedule = this.scheduleFor(market);
    this.captureCoinbaseCandleSizing(schedule, market);
    const windowTrades = [...this.accounts['5m'].positions, ...this.accounts['5m'].history]
      .filter(trade => Number(trade.windowStart) === Number(market.start));
    schedule.entryCount = Math.max(Number(schedule.entryCount) || 0, windowTrades.length);
    schedule.entryCountsBySide = schedule.entryCountsBySide || { UP: 0, DOWN: 0 };
    for (const side of SIDES) {
      const recordedSideCount = windowTrades.filter(trade => trade.side === side).length;
      schedule.entryCountsBySide[side] = Math.max(
        Number(schedule.entryCountsBySide[side]) || 0,
        recordedSideCount,
      );
    }
    schedule.entryUsed = schedule.entryCount > 0;
    const indicator = this.captureIndicator(schedule, market, now);

    if (indicator.status !== 'SIGNAL' || !SIDES.includes(indicator.side)) {
      schedule.signals = { UP: null, DOWN: null };
      const action = indicator.status === 'NO_SIGNAL' ? 'NO_SIGNAL' : 'WAIT';
      this.recordDecision(record, action, indicator.reason || 'Waiting for an eligible BTC indicator signal.', {
        indicator,
      });
      return;
    }

    if (schedule.lastDirectionalSide !== indicator.side) {
      schedule.lastDirectionalSide = indicator.side;
      schedule.signalGeneration = (Number(schedule.signalGeneration) || 0) + 1;
    }
    schedule.signals = { UP: null, DOWN: null, [indicator.side]: { ...indicator } };
    this.attemptEntry(record, market, schedule, indicator, now);
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.strategyMigration = null;
    this.records['5m'].entryDepths = {};
    this.openingReferences.clear();
    this.openingReferenceRequests.clear();
    this.openingReferenceRetryAt.clear();
    this.openingReferenceErrors.clear();
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || savedLedger?.snapshot?.strategy?.id || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
      archivedClosed: savedLedger?.accounts?.['5m']?.history?.length || 0,
      archivedOpen: savedLedger?.accounts?.['5m']?.positions?.length || 0,
      reason: 'Paper-ledger reset for the BTC directional indicator strategy.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived the previous paper ledger and reset to $${STARTING_CAPITAL.toFixed(2)} for the BTC directional indicator strategy.`);
  }

  restoreLedger(saved) {
    const account = saved?.accounts?.['5m'];
    const strategyVersion = Number(saved?.strategyVersion);
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !Number.isInteger(strategyVersion) || strategyVersion < 1 || strategyVersion > STRATEGY.version
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Invalid CLOB dip-strategy paper ledger.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (!trade || ![STRATEGY.id, ...MIGRATABLE_STRATEGY_IDS].includes(trade.strategyId)
        || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees)) || !Number.isFinite(Number(trade.proceeds || 0))) {
        throw new Error('Invalid trade record in the BTC indicator paper ledger.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.strategyMigration = saved.strategyMigration || null;
    this.historyResetRequestId = saved.historyResetRequestId;
    this.windowSchedules = {};
    for (const [key, schedule] of Object.entries(saved.windowSchedules || {})) {
      if (!schedule || !Number.isFinite(Number(schedule.windowStart))) continue;
      this.windowSchedules[key] = {
        windowStart: Number(schedule.windowStart),
        signals: { UP: schedule.signals?.UP || null, DOWN: schedule.signals?.DOWN || null },
        selectedSide: SIDES.includes(schedule.selectedSide) ? schedule.selectedSide : null,
        signalFinalized: Boolean(schedule.signalFinalized),
        indicator: schedule.indicator || null,
        coinbaseCandleSizing: schedule.coinbaseCandleSizing || null,
        probabilitySamples: Array.isArray(schedule.probabilitySamples) ? schedule.probabilitySamples.slice(-20) : [],
        entryUsed: Boolean(schedule.entryUsed) || Number(schedule.entryCount) > 0,
        lastDirectionalSide: SIDES.includes(schedule.lastDirectionalSide) ? schedule.lastDirectionalSide : null,
        signalGeneration: Math.max(0, Number(schedule.signalGeneration) || 0),
        lastTriggeredSignalGeneration: Number.isFinite(Number(schedule.lastTriggeredSignalGeneration))
          ? Number(schedule.lastTriggeredSignalGeneration) : null,
        entryCount: Math.max(0, Number(schedule.entryCount) || 0),
        entryCountsBySide: Object.fromEntries(SIDES.map((side) => {
          const savedCount = Math.max(0, Number(schedule.entryCountsBySide?.[side]) || 0);
          const recordedCount = [...this.accounts['5m'].positions, ...this.accounts['5m'].history]
            .filter((trade) => Number(trade.windowStart) === Number(schedule.windowStart)
              && trade.side === side).length;
          return [side, Math.max(savedCount, recordedCount)];
        })),
        attempts: {},
      };
      if ([...this.accounts['5m'].positions, ...this.accounts['5m'].history]
        .some(trade => Number(trade.windowStart) === Number(schedule.windowStart))) {
        this.windowSchedules[key].entryUsed = true;
      }
    }
    this.records['5m'].entryDepths = {};
  }

  migrateLedger(saved, archiveFile = null) {
    const account = saved?.accounts?.['5m'];
    const sourceStrategyId = saved?.strategyId || saved?.snapshot?.strategy?.id;
    if (!MIGRATABLE_STRATEGY_IDS.includes(sourceStrategyId)
      || !account || Number(account.initialCapital) !== STARTING_CAPITAL
      || !Number.isFinite(Number(account.cash)) || Number(account.cash) < -EPS
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) {
      throw new Error('Cannot safely migrate this paper ledger to the BTC indicator strategy.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (!trade || trade.strategyId !== sourceStrategyId || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees)) || !Number.isFinite(Number(trade.proceeds || 0))) {
        throw new Error('The existing paper ledger contains an invalid trade; migration stopped without changing it.');
      }
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.tradeSequence = Number(saved.tradeSequence) || 0;
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId || RESET_REQUEST_ID;
    this.windowSchedules = {};
    this.records['5m'].entryDepths = {};
    this.strategyMigration = {
      at: this.now(),
      fromStrategyId: sourceStrategyId,
      toStrategyId: STRATEGY.id,
      historyPreserved: true,
      archiveFile: archiveFile ? require('node:path').basename(archiveFile) : null,
    };
    this.dirty = true;
    this.log(`Migrated the existing paper ledger to the BTC indicator strategy; ${account.history.length} closed trades and ${account.positions.length} open positions were preserved.`);
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      strategyVersion: STRATEGY.version,
      historyResetRequestId: this.historyResetRequestId,
      accounts: this.accounts,
      events: this.events,
      tradeSequence: this.tradeSequence,
      windowSchedules: this.windowSchedules,
      entryDepths: this.records['5m'].entryDepths || {},
      ledgerReset: this.ledgerReset,
      strategyMigration: this.strategyMigration || null,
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

  snapshot() {
    const base = super.snapshot();
    const now = this.now();
    const record = this.records['5m'];
    const market = record.market;
    const schedule = market ? this.windowSchedules[String(market.start)] || null : null;
    const account = this.accounts['5m'];
    const windowTrades = market ? [...account.positions, ...account.history]
      .filter(trade => Number(trade.windowStart) === Number(market.start)) : [];
    const entriesBySide = Object.fromEntries(SIDES.map((side) => [side, Math.max(
      Number(schedule?.entryCountsBySide?.[side]) || 0,
      windowTrades.filter(trade => trade.side === side).length,
    )]));
    const entriesThisWindow = Math.max(Number(schedule?.entryCount) || 0, windowTrades.length);
    const entryUsed = entriesThisWindow > 0;
    const entryCapacityReached = entriesThisWindow >= STRATEGY.maxEntriesPerWindow
      || SIDES.every(side => entriesBySide[side] >= STRATEGY.maxEntriesPerSide);
    const nextSide = schedule?.indicator?.side || schedule?.indicator?.candidateSide;
    const nextStakeUsd = market && !entryCapacityReached
      && Number(market.start) >= this.strategyActivatedAt && account.cash > EPS
      ? Math.min(account.cash, this.stakeForSide(schedule, nextSide))
      : null;
    const nextQuote = nextSide && entriesBySide[nextSide] < STRATEGY.maxEntriesPerSide
      && market && this.freshQuote(record, market, nextSide, now)
      ? record.quotes[nextSide] : null;
    const nextFees = market ? feeSchedule(market) : null;
    const nextAsk = Number(nextQuote?.bestAsk);
    const nextUnitFee = nextFees && nextAsk > 0 ? unitFee(nextAsk, nextFees) : null;
    const estimatedSharesAtBestAsk = nextStakeUsd != null && nextUnitFee != null
      ? Math.floor((nextStakeUsd / (nextAsk + nextUnitFee)) * 1_000_000) / 1_000_000
      : null;
    const currentWindow = market ? {
      title: market.title,
      marketId: market.id,
      slug: market.slug,
      start: Number(market.start),
      end: Number(market.end),
      secondsElapsed: Math.max(0, Math.floor((now - Number(market.start)) / 1000)),
      secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
      strategyActiveForWindow: Number(market.start) >= this.strategyActivatedAt,
      phase: record.status,
      status: record.status,
      decision: record.decision || null,
      evaluationMode: 'Every fresh Binance trade tick and CLOB book refresh',
      maximumEntriesPerWindow: STRATEGY.maxEntriesPerWindow,
      maximumEntriesPerSide: STRATEGY.maxEntriesPerSide,
      entriesAvailablePerSideAtElapsed: maxEntriesAvailableAt(
        Math.max(0, now - Number(market.start)),
      ),
      entryReservations: STRATEGY.entryReservations,
      entriesThisWindow,
      entriesBySide,
      coinbaseCandleSizing: schedule?.coinbaseCandleSizing || {
        status: 'FALLBACK',
        color: null,
        favoredSide: null,
        stakeBySide: { UP: STRATEGY.fixedStakeUsd, DOWN: STRATEGY.fixedStakeUsd },
        fallback: true,
        reason: 'No aligned closed Coinbase candle has been applied to this window; both sides retain the $50 baseline.',
      },
      stakeBySide: schedule?.coinbaseCandleSizing?.stakeBySide
        || { UP: STRATEGY.fixedStakeUsd, DOWN: STRATEGY.fixedStakeUsd },
      entryUsed,
      entryCapacityReached,
      signalSides: SIDES.filter((side) => schedule?.signals?.[side]),
      signals: schedule?.signals || { UP: null, DOWN: null },
      selectedSide: schedule?.selectedSide || null,
      signalFinalized: Boolean(schedule?.signalFinalized),
      indicator: schedule?.indicator || null,
      priceToBeat: this.openingReferences.get(Number(market.start))?.price ?? null,
      priceToBeatSource: this.openingReferences.get(Number(market.start))?.source ?? null,
      priceToBeatError: this.openingReferenceErrors.get(Number(market.start)) || null,
      nextEntryShares: estimatedSharesAtBestAsk,
      nextStakeUsd,
      fixedStakeUsd: STRATEGY.fixedStakeUsd,
      maxStakeUsd: STRATEGY.maxStakeUsd,
      entryAttempts: schedule?.attempts || {},
      quotes: Object.fromEntries(SIDES.map((side) => {
        const current = record.quotes[side];
        const fresh = this.freshQuote(record, market, side, now);
        return [side, fresh ? {
          bestBid: current.bestBid,
          bestAsk: current.bestAsk,
          updatedAt: current.updatedAt,
          exchangeAt: current.exchangeAt,
        } : null];
      })),
      buysBySide: Object.fromEntries(SIDES.map((side) => [side,
        [...account.positions, ...account.history].filter((trade) =>
          Number(trade.windowStart) === Number(market.start) && trade.side === side).length])),
      entries: [...account.positions, ...account.history]
        .filter((trade) => Number(trade.windowStart) === Number(market.start))
        .map((trade) => ({
          positionId: trade.id,
          side: trade.side,
          shares: trade.initialShares,
          ask: trade.entryPrice,
          openedAt: trade.openedAt,
          status: trade.status,
          entrySecond: trade.slotSecond,
        })),
    } : null;
    return {
      ...base,
      mode: 'PAPER',
      strategy: STRATEGY,
      model: {
        status: schedule?.indicator?.status || (market ? 'WAITING' : 'WAITING'),
        type: 'Approximate TradingView-style BTC directional indicator',
        direction: schedule?.indicator?.side || null,
        upProbability: schedule?.indicator?.upProbability ?? null,
        downProbability: schedule?.indicator?.downProbability ?? null,
        sideScores: {
          UP: schedule?.indicator?.upScore ?? null,
          DOWN: schedule?.indicator?.downScore ?? null,
        },
        confidence: schedule?.indicator?.confidence ?? null,
        source: 'Polymarket Chainlink price-to-beat reference + Binance BTCUSDT movement proxy',
        reason: record.decision?.reason || 'Waiting for the official Polymarket window reference and Binance indicator inputs.',
      },
      feed: {
        source: 'Polymarket CLOB books + Binance BTCUSDT aggregate trades and one-minute klines',
        btcPriceFeed: 'BINANCE_SPOT_MOVEMENT_PROXY',
        indicator: this.indicator.snapshot?.() || null,
        coinbaseFiveMinuteCandle: this.coinbaseCandleFeed.snapshot?.() || {
          status: 'UNAVAILABLE',
          source: 'Coinbase BTC-USD 5-minute REST candles',
          error: 'Candle feed does not expose a status snapshot.',
        },
        startError: this.indicatorStartError,
      },
      currentWindow,
      schedule: schedule ? { ...schedule } : null,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      strategyMigration: this.strategyMigration || null,
      risk: { availableCash: account.cash },
    };
  }
}

ClobDipStrategyBot.STRATEGY = STRATEGY;
ClobDipStrategyBot.STARTING_CAPITAL = STARTING_CAPITAL;
ClobDipStrategyBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
ClobDipStrategyBot.PAPER_LEDGER_FILENAME = PAPER_LEDGER_FILENAME;
ClobDipStrategyBot.PREVIOUS_STRATEGY_IDS = PREVIOUS_STRATEGY_IDS;
ClobDipStrategyBot.PREVIOUS_STRATEGY_ID = PREVIOUS_STRATEGY_IDS[0];
ClobDipStrategyBot.MIGRATABLE_STRATEGY_IDS = MIGRATABLE_STRATEGY_IDS;
ClobDipStrategyBot.buildBuyPlan = buildBuyPlan;
ClobDipStrategyBot.quote = quote;

module.exports = ClobDipStrategyBot;
