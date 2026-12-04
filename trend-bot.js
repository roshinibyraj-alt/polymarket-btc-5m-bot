'use strict';

const { normalizeReferenceSnapshot } = require('./hyperliquid-reference-api');
const { normalizeBook, sweepDepth, feeRate } = require('./movers-bot');
const { calculateTrendSignal, TIMEFRAMES, SWING_CONFIRM_BARS } = require('./swing-signals');
const { buildTradeSetup } = require('./trade-setup');

const STRATEGY = Object.freeze({
  id: 'polymarket-15m-structure-15m-swing-rejection-compound-v4',
  name: '15m Swing Structure · 15m Rejection · Compounding',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  leverage: 5,
  marginMode: 'CROSS',
  marginPerUnit: 125,
  notionalPerUnit: 625,
  maxPositions: 20,
  maxLongs: 10,
  maxShorts: 10,
  scanIntervalMs: 5000,
  trendTimeframe: '15m',
  entryTimeframe: '15m',
  atrPeriod: 14,
  swingConfirmBars: SWING_CONFIRM_BARS,
  stopBufferAtr: 0.1,
  maxRiskPerPositionUsd: 25,
  maxOpenRiskUsd: 250,
  rankingSource: 'Hyperliquid public perpetual-market candles and reference prices',
  executionSource: 'Polymarket Perps public mark prices and order books',
  entryRules: 'Confirmed 15m swing structure defines the trend bias: higher highs and higher lows for longs, lower highs and lower lows for shorts. Use confirmed 15m swing highs/lows as range edges; enter only after a completed 15m candle wicks through an edge and closes back inside.',
  positionRules: 'One open position per instrument. Base unit is $125 initial margin / about $625 notional at 5× when closed net equity is $5,000; unit size scales directly with closed net equity without a cap or floor. Maximum 10 longs and 10 shorts.',
  exitRules: 'Stop 0.1× 15m ATR beyond the 15m rejection wick. Lock the opposite confirmed 15m swing as the target at entry. Close when that target is touched, then wait for the opposite 15m rejection before reversing. After a stop, wait for a fresh rejection while the original 15m bias remains valid.',
  riskRules: 'Base estimated initial stop risk is $25 per position and $250 across all open positions at $5,000 closed net equity; both limits scale proportionally without a cap or floor. Shared cross-margin paper account.',
});

const LEGACY_STRATEGY_IDS = new Set([
  'polymarket-15m-structure-5m-swing-rejection-compound-v3',
]);
const HISTORY_RESET_REQUEST_ID = 'polymarket-15m-structure-15m-swing-rejection-reset-20261204-v2';
const MAX_MARK_AGE_MS = 15_000;
const MAX_BOOK_AGE_MS = 15_000;
const MAX_REFERENCE_AGE_MS = 15_000;
const MAX_SIGNAL_AGE_MS = TIMEFRAMES[STRATEGY.entryTimeframe] + 20_000;
const MAX_EVENTS = 300;
const MAX_TRADES = 1000;
const MAX_EQUITY_POINTS = 10_000;
const FEE_FALLBACK = 0.0005;
const EPSILON = 1e-9;

function initialState(now = Date.now(), historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'starting',
    statusMessage: 'Loading 15m swing structure and confirmed 15m swing levels.',
    account: {
      startingCapital: STRATEGY.startingCapital,
      cash: STRATEGY.startingCapital,
      realizedPnl: 0,
      closedNetPnl: 0,
      closedNetEquity: STRATEGY.startingCapital,
      fees: 0,
      fundingPnl: 0,
      peakEquity: STRATEGY.startingCapital,
      maxDrawdown: 0,
    },
    instruments: {},
    positions: [],
    trades: [],
    events: [],
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital }],
    tradeCounter: 0,
    trend: {
      asOf: null,
      referenceAsOf: null,
      eligibleCount: 0,
      readyCount: 0,
      longSignalCount: 0,
      shortSignalCount: 0,
      longSignals: [],
      shortSignals: [],
      waiting: [],
      referenceSource: STRATEGY.rankingSource,
      executionSource: STRATEGY.executionSource,
    },
    execution: {
      mode: 'PAPER ONLY',
      latencyMs: null,
      leverage: STRATEGY.leverage,
      marginMode: STRATEGY.marginMode,
      feeSchedule: [],
      feeEstimates: {},
      feesUpdatedAt: null,
      lastBooks: {},
      fundingNote: 'Funding is estimated at published settlement times using the last available rate and mark.',
    },
    lastEntrySignalByInstrument: {},
    entryIntentByInstrument: {},
    historyReset: historyReset || {
      requestId: HISTORY_RESET_REQUEST_ID,
      archived: false,
      archiveName: null,
      previousTradeCount: 0,
      previousOpenPositionCount: 0,
      at: now,
    },
    persistence: { enabled: false, error: null, lastSavedAt: null },
  };
}

function instrumentBase(instrument) {
  return String(instrument.base_asset || instrument.symbol || '')
    .split('-')[0].trim().toUpperCase();
}

function isUsableInstrument(instrument) {
  return instrument?.instrument_type === 'perpetual'
    && instrument?.category === 'crypto'
    && !instrument.close_only && !instrument.post_only
    && Number(instrument.max_leverage) >= STRATEGY.leverage
    && Number.isInteger(Number(instrument.quantity_decimals))
    && Number.isInteger(Number(instrument.price_decimals))
    && Number(instrument.min_notional) > 0;
}

function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = { value: await worker(items[index], index) };
      } catch (error) {
        results[index] = { error };
      }
    }
  };
  return Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
    .then(() => results);
}

function nextRefresh(now, intervalMs) {
  return Math.floor(now / intervalMs) * intervalMs + intervalMs + 2_000;
}

class PerpsTrendBot {
  constructor({
    api,
    referenceApi,
    store = null,
    clock = Date.now,
    scanIntervalMs = STRATEGY.scanIntervalMs,
    historyReset = null,
    resetLedger = false,
  } = {}) {
    if (!api || !referenceApi) throw new Error('Polymarket and reference APIs are required');
    this.api = api;
    this.referenceApi = referenceApi;
    this.store = store;
    this.clock = clock;
    this.scanIntervalMs = scanIntervalMs;
    this.state = initialState(clock(), historyReset);
    this.resetLedger = resetLedger;
    this.timer = null;
    this.busy = false;
    this.persistenceError = null;
    this.lastSavedAt = null;
    this.instrumentRows = [];
    this.executionRows = [];
    this.lastTickerRows = [];
    this.referenceAssets = new Map();
    this.referenceAsOf = null;
    this.candleCache = new Map();
    this.nextCandleRefreshAt = { '5m': 0, '15m': 0 };
    this.candleErrors = [];
  }

  event(type, message, extra = {}) {
    this.state.events.unshift({ timestamp: this.clock(), type, message, ...extra });
    if (this.state.events.length > MAX_EVENTS) this.state.events.length = MAX_EVENTS;
  }

  validateState(saved) {
    if (!saved || saved.schemaVersion !== 1
      || (saved.strategyId !== STRATEGY.id && !LEGACY_STRATEGY_IDS.has(saved.strategyId))
      || !Array.isArray(saved.positions) || !Array.isArray(saved.trades)
      || !Array.isArray(saved.events) || !saved.account
      || Number(saved.account.startingCapital) !== STRATEGY.startingCapital
      || !Number.isFinite(Number(saved.account.cash))
      || !Number.isFinite(Number(saved.account.closedNetEquity))) {
      throw new Error('Trend paper ledger mismatch; refusing to import unrelated history.');
    }
    for (const position of saved.positions) {
      if (!(Number(position.quantity) > 0) || !(Number(position.entryPrice) > 0)
        || !['LONG', 'SHORT'].includes(position.direction)
        || !(Number(position.stopPrice) > 0)) {
        throw new Error('Invalid saved trend position');
      }
    }
  }

  async initialize() {
    const saved = this.resetLedger ? null : await this.store?.load();
    this.resetLedger = false;
    if (saved) {
      this.validateState(saved);
      this.state = saved;
      if (this.state.strategyId !== STRATEGY.id) {
        const previousStrategyId = this.state.strategyId;
        this.state.strategyId = STRATEGY.id;
        this.event('STRATEGY_TIMEFRAME_UPDATED',
          'New entries now use 15m trend and 15m rejection signals; existing positions keep their locked stops and targets.',
          { previousStrategyId, strategyId: STRATEGY.id });
      }
      this.state.status = 'starting';
      this.state.statusMessage = 'Restored the trend paper ledger; refreshing candles and prices.';
    }
    this.state.persistence.enabled = Boolean(this.store);
    await this.persist();
  }

  currentInstrument(instrumentId) {
    return this.executionRows.find((row) => String(row.instrument_id) === String(instrumentId))
      || this.state.instruments[String(instrumentId)] || null;
  }

  takerRate(instrument, now = this.clock()) {
    try {
      return feeRate(this.state, instrument || {
        instrument_type: 'perpetual',
        category: 'crypto',
        fee_override: null,
      }, 'TAKER', now);
    } catch {
      return FEE_FALLBACK;
    }
  }

  positionStopRisk(position) {
    if (!(position.quantity > 0) || !(position.mark > 0) || !(position.stopPrice > 0)) return 0;
    const sign = position.direction === 'LONG' ? 1 : -1;
    const remainingMoveToStop = Math.max(0, sign * (position.mark - position.stopPrice));
    const stopFee = position.quantity * position.stopPrice
      * this.takerRate(this.currentInstrument(position.instrumentId));
    return remainingMoveToStop * position.quantity + stopFee;
  }

  sizingTerms() {
    const closedNetEquity = Number(this.state.account.closedNetEquity);
    const sizeMultiplier = Number.isFinite(closedNetEquity)
      ? Math.max(0, closedNetEquity / STRATEGY.startingCapital) : 0;
    return {
      closedNetEquity,
      sizeMultiplier,
      notionalPerUnit: STRATEGY.notionalPerUnit * sizeMultiplier,
      marginPerUnit: STRATEGY.marginPerUnit * sizeMultiplier,
      maxRiskPerPositionUsd: STRATEGY.maxRiskPerPositionUsd * sizeMultiplier,
      maxOpenStopRiskUsd: STRATEGY.maxOpenRiskUsd * sizeMultiplier,
      marginMode: STRATEGY.marginMode,
    };
  }

  account() {
    const now = this.clock();
    const stale = this.state.positions.filter((position) => position.quantity > 0
      && (!Number.isFinite(position.markAt) || position.markAt > now
        || now - position.markAt > MAX_MARK_AGE_MS)).map((position) => position.symbol);
    let floatingPnl = 0;
    let openNotional = 0;
    let initialMargin = 0;
    let estimatedExitFees = 0;
    let openStopRiskUsd = 0;
    for (const position of this.state.positions) {
      if (!(position.quantity > 0) || !(position.mark > 0)) continue;
      const sign = position.direction === 'LONG' ? 1 : -1;
      const notional = position.quantity * position.mark;
      floatingPnl += sign * position.quantity * (position.mark - position.entryPrice);
      openNotional += notional;
      initialMargin += notional / STRATEGY.leverage;
      const instrument = this.currentInstrument(position.instrumentId);
      estimatedExitFees += notional * this.takerRate(instrument, now);
      openStopRiskUsd += this.positionStopRisk(position);
    }
    const known = stale.length === 0;
    const equity = known ? this.state.account.cash + floatingPnl - estimatedExitFees : null;
    const openLongCount = this.state.positions.filter((position) => position.direction === 'LONG').length;
    const openShortCount = this.state.positions.filter((position) => position.direction === 'SHORT').length;
    const availableSideSlots = Math.max(0, STRATEGY.maxLongs - openLongCount)
      + Math.max(0, STRATEGY.maxShorts - openShortCount);
    const availablePositionSlots = Math.max(0, STRATEGY.maxPositions - this.state.positions.length);
    const sizing = this.sizingTerms();
    const feeReservePerUnit = sizing.notionalPerUnit * FEE_FALLBACK;
    const unitCapitalRequirement = sizing.marginPerUnit + feeReservePerUnit;
    const affordableUnits = known && unitCapitalRequirement > 0
      ? Math.max(0, Math.floor((equity - initialMargin) / unitCapitalRequirement))
      : null;
    return {
      ...this.state.account,
      ...sizing,
      equityKnown: known,
      stalePositions: stale,
      floatingPnl: known ? floatingPnl : null,
      estimatedExitFees: known ? estimatedExitFees : null,
      equity,
      openNotional,
      initialMargin,
      freeMargin: known ? equity - initialMargin : null,
      marginUtilization: known && equity > 0 ? initialMargin / equity : null,
      openPositionCount: this.state.positions.length,
      openLongCount,
      openShortCount,
      openStopRiskUsd,
      availableStopRiskUsd: Math.max(0, sizing.maxOpenStopRiskUsd - openStopRiskUsd),
      availableUnits: known
        ? Math.min(availablePositionSlots, availableSideSlots, affordableUnits)
        : null,
    };
  }

  async refreshMetadata(force = false) {
    const now = this.clock();
    if (!force && this.instrumentRows.length && this.state.execution.feesUpdatedAt
      && now - this.state.execution.feesUpdatedAt < 60 * 60 * 1000) return;
    const [instruments, fees] = await Promise.all([this.api.instruments(), this.api.fees()]);
    if (!Array.isArray(instruments) || !Array.isArray(fees?.fee_schedule)) {
      throw new Error('Polymarket instrument metadata or fee schedule unavailable');
    }
    const eligible = instruments.filter(isUsableInstrument);
    const mapped = {};
    const heldIds = new Set(this.state.positions.map((position) => String(position.instrumentId)));
    for (const instrument of instruments.filter((row) => isUsableInstrument(row)
      || heldIds.has(String(row.instrument_id)))) {
      mapped[String(instrument.instrument_id)] = {
        id: Number(instrument.instrument_id),
        symbol: String(instrument.symbol),
        baseAsset: instrumentBase(instrument),
        category: instrument.category,
        instrumentType: instrument.instrument_type,
        quantityDecimals: Number(instrument.quantity_decimals),
        priceDecimals: Number(instrument.price_decimals),
        minNotional: Number(instrument.min_notional),
        maxLeverage: Number(instrument.max_leverage),
        riskTiers: instrument.risk_tiers || [],
        feeOverride: instrument.fee_override || null,
        fundingInterval: instrument.funding_interval || '1h',
      };
    }
    this.instrumentRows = eligible;
    this.executionRows = instruments;
    this.state.instruments = mapped;
    this.state.execution.feeSchedule = fees.fee_schedule;
    this.state.execution.feesUpdatedAt = now;
  }

  updateReference(payload) {
    this.referenceAssets = normalizeReferenceSnapshot(payload, this.clock());
    this.referenceAsOf = this.clock();
    this.state.trend.referenceAsOf = this.referenceAsOf;
  }

  updateMarks(rows) {
    if (!Array.isArray(rows)) throw new Error('Polymarket mark prices unavailable');
    const now = this.clock();
    const map = new Map(rows.map((row) => [String(row.instrument_id), row]));
    this.lastTickerRows = rows;
    for (const position of this.state.positions) {
      const ticker = map.get(String(position.instrumentId));
      const mark = Number(ticker?.mark_price);
      const at = Number(ticker?.timestamp);
      if (!(mark > 0) || !Number.isFinite(mark) || !Number.isFinite(at)
        || at > now + 2000 || now - at > MAX_MARK_AGE_MS) {
        position.markStale = true;
        continue;
      }
      position.mark = mark;
      position.markAt = at;
      position.markStale = false;
      const sign = position.direction === 'LONG' ? 1 : -1;
      position.bestPrice = sign > 0
        ? Math.max(Number(position.bestPrice) || mark, mark)
        : Math.min(Number(position.bestPrice) || mark, mark);
      const rate = Number(ticker.funding_rate);
      const nextFunding = Number(ticker.next_funding);
      if (Number.isFinite(rate) && Math.abs(rate) <= 0.04
        && Number.isFinite(nextFunding) && nextFunding > 0) {
        this.applyFunding(position, rate, nextFunding, mark, now);
        position.fundingQuote = { rate, deadline: nextFunding, observedAt: at };
      }
    }
  }

  applyFunding(position, rate, nextFunding, mark, now) {
    const previous = position.fundingQuote;
    const lastApplied = Number(position.lastFundingAt || 0);
    if (!previous || previous.deadline > now || previous.deadline <= lastApplied) return;
    const interval = parseFundingInterval(
      this.state.instruments[String(position.instrumentId)]?.fundingInterval,
    );
    const periods = Math.floor((now - previous.deadline) / interval) + 1;
    const sign = position.direction === 'LONG' ? 1 : -1;
    const payment = -sign * position.quantity * mark * previous.rate * periods;
    this.state.account.cash += payment;
    this.state.account.fundingPnl += payment;
    position.fundingPnl = Number(position.fundingPnl || 0) + payment;
    position.lastFundingAt = previous.deadline + (periods - 1) * interval;
    this.event('FUNDING_ESTIMATE',
      `${position.symbol}: estimated ${periods} funding settlement${periods === 1 ? '' : 's'}: ${payment >= 0 ? '+' : ''}$${payment.toFixed(4)}.`);
  }

  async refreshCandleHistory(now = this.clock()) {
    const refresh5m = now >= this.nextCandleRefreshAt['5m'];
    const refresh15m = now >= this.nextCandleRefreshAt['15m'];
    if (!refresh5m && !refresh15m) return;
    const bases = [...new Set(this.instrumentRows.map(instrumentBase))];
    const results = await mapLimit(bases, 4, async (base) => {
      const reference = this.referenceAssets.get(base);
      if (!reference?.coin) throw new Error(`${base}: no matching Hyperliquid reference symbol`);
      const current = this.candleCache.get(base) || { fiveMinute: [], fifteenMinute: [] };
      const [fiveMinute, fifteenMinute] = await Promise.all([
        refresh5m
          ? this.referenceApi.candles(reference.coin, '5m', now, 30)
          : Promise.resolve(current.fiveMinute),
        refresh15m
          ? this.referenceApi.candles(reference.coin, '15m', now, 55)
          : Promise.resolve(current.fifteenMinute),
      ]);
      this.candleCache.set(base, {
        fiveMinute: Array.isArray(fiveMinute) ? fiveMinute : current.fiveMinute,
        fifteenMinute: Array.isArray(fifteenMinute) ? fifteenMinute : current.fifteenMinute,
      });
      return base;
    });
    const failed = results.filter((result) => result.error);
    this.candleErrors = failed.slice(0, 10).map((result) => result.error.message);
    this.nextCandleRefreshAt['5m'] = failed.length
      ? now + 30_000 : refresh5m ? nextRefresh(now, TIMEFRAMES['5m']) : this.nextCandleRefreshAt['5m'];
    this.nextCandleRefreshAt['15m'] = failed.length
      ? now + 30_000 : refresh15m ? nextRefresh(now, TIMEFRAMES['15m']) : this.nextCandleRefreshAt['15m'];
    if (failed.length) {
      this.event('CANDLE_REFRESH_WARNING',
        `${failed.length} symbol candle history request${failed.length === 1 ? '' : 's'} failed; retrying shortly.`);
    }
  }

  trendRows(now = this.clock()) {
    const rows = [];
    const referenceFresh = Number.isFinite(this.referenceAsOf)
      && this.referenceAsOf <= now + 2000 && now - this.referenceAsOf <= MAX_REFERENCE_AGE_MS;
    for (const instrument of this.instrumentRows) {
      const baseAsset = instrumentBase(instrument);
      const instrumentId = String(instrument.instrument_id);
      const reference = this.referenceAssets.get(baseAsset);
      const ticker = this.lastTickerRows.find((row) =>
        String(row.instrument_id) === instrumentId);
      const mark = Number(ticker?.mark_price);
      const markAt = Number(ticker?.timestamp);
      const cache = this.candleCache.get(baseAsset);
      const calculated = calculateTrendSignal(
        cache?.fifteenMinute || [],
        cache?.fifteenMinute || [],
        now,
        {
          entryTimeframe: STRATEGY.entryTimeframe,
          trendTimeframe: STRATEGY.trendTimeframe,
        },
      );
      let intent = this.state.entryIntentByInstrument[instrumentId] || null;
      let direction = calculated.direction;
      let entryReason = calculated.reason;
      let signalAt = calculated.signalAt || null;
      let rejection = direction === 'LONG'
        ? calculated.longRejection : direction === 'SHORT' ? calculated.shortRejection : false;
      let rejectionBoundaryPrice = direction === 'LONG'
        ? calculated.entryCandle?.swingLow?.price
        : direction === 'SHORT' ? calculated.entryCandle?.swingHigh?.price : null;

      if (intent?.reason === 'STOP_REENTRY') {
        const biasMatches = (intent.direction === 'LONG' && calculated.trend === 'UP')
          || (intent.direction === 'SHORT' && calculated.trend === 'DOWN');
        if (biasMatches) {
          direction = intent.direction;
          rejection = direction === 'LONG' ? calculated.longRejection : calculated.shortRejection;
          rejectionBoundaryPrice = direction === 'LONG'
            ? calculated.entryCandle?.swingLow?.price
            : calculated.entryCandle?.swingHigh?.price;
          entryReason = `Fresh 15m rejection after stop; 15m ${calculated.trend.toLowerCase()} structure still holds.`;
        } else {
          delete this.state.entryIntentByInstrument[instrumentId];
          intent = null;
        }
      } else if (intent?.reason === 'TARGET_REVERSAL') {
        direction = intent.direction;
        rejectionBoundaryPrice = Number(intent.boundaryPrice);
        const candle = calculated.entryCandle;
        rejection = direction === 'LONG'
          ? Number(candle?.low) < rejectionBoundaryPrice
            && Number(candle?.close) > rejectionBoundaryPrice
          : Number(candle?.high) > rejectionBoundaryPrice
            && Number(candle?.close) < rejectionBoundaryPrice;
        entryReason = `Opposite-side 15m rejection after the prior swing target; reversal follows the range cycle.`;
      }

      const targetPrice = direction === 'LONG'
        ? calculated.entryCandle?.swingHigh?.price
        : direction === 'SHORT' ? calculated.entryCandle?.swingLow?.price : null;
      const rejectionWickPrice = direction === 'LONG'
        ? calculated.entryCandle?.rejectionWickLow
        : direction === 'SHORT' ? calculated.entryCandle?.rejectionWickHigh : null;
      const row = {
        instrumentId: Number(instrument.instrument_id),
        symbol: String(instrument.symbol),
        baseAsset,
        ready: calculated.ready,
        status: calculated.status,
        trend: calculated.trend,
        direction,
        eligible: false,
        reason: rejection ? entryReason : calculated.reason,
        signalAt,
        entryIntent: intent?.reason || 'INITIAL_TREND',
        targetPrice,
        rejectionWickPrice,
        rejectionBoundaryPrice,
        rejectionConfirmed: Boolean(rejection),
        referenceCoin: reference?.coin || null,
        referenceMark: reference?.mark || null,
        referenceAgeMs: Number.isFinite(this.referenceAsOf) ? now - this.referenceAsOf : null,
        polymarketMark: Number.isFinite(mark) && mark > 0 ? mark : null,
        polymarketMarkAt: Number.isFinite(markAt) ? markAt : null,
        basisGapPercent: reference?.mark > 0 && mark > 0 ? (mark / reference.mark - 1) * 100 : null,
        entryCandle: calculated.entryCandle || null,
        fifteenMinute: calculated.fifteenMinute || null,
      };
      if (row.ready && row.direction && rejection) {
        if (!referenceFresh || !reference?.mark) {
          row.reason = 'Waiting for a fresh Hyperliquid reference price.';
        } else if (!Number.isFinite(mark) || !(mark > 0)
          || !Number.isFinite(markAt) || markAt > now + 2000
          || now - markAt > MAX_MARK_AGE_MS) {
          row.reason = 'Waiting for a fresh Polymarket execution mark.';
        } else if (now - row.signalAt > MAX_SIGNAL_AGE_MS) {
          row.status = 'SIGNAL_EXPIRED';
          row.reason = 'The 15m rejection candle is too old to enter.';
        } else if (intent && row.signalAt <= Number(intent.afterSignalAt || 0)) {
          row.reason = 'Waiting for a new rejection candle after the last exit.';
        } else if (!(row.targetPrice > 0) || !(row.rejectionWickPrice > 0)) {
          row.reason = 'Waiting for a valid opposite swing target and rejection wick.';
        } else {
          row.eligible = true;
          row.status = `${row.direction}_REJECTION_READY`;
          row.reason = entryReason;
        }
      } else if (row.ready && row.direction && intent
        && row.signalAt <= Number(intent.afterSignalAt || 0)) {
        row.reason = 'Waiting for a new rejection candle after the last exit.';
      }
      rows.push(row);
    }
    return rows;
  }

  positionFor(instrumentId) {
    return this.state.positions.find((position) =>
      String(position.instrumentId) === String(instrumentId));
  }

  positionNetPnlIfClosed(position) {
    if (position.markStale || !(position.mark > 0) || !(position.quantity > 0)) return null;
    const sign = position.direction === 'LONG' ? 1 : -1;
    const instrument = this.currentInstrument(position.instrumentId);
    const estimatedExitFee = position.quantity * position.mark
      * this.takerRate(instrument, this.clock());
    const floatingGross = sign * position.quantity * (position.mark - position.entryPrice);
    return Number(position.realizedPnl || 0) + floatingGross
      - Number(position.entryFee || 0) - Number(position.exitFees || 0)
      + Number(position.fundingPnl || 0) - estimatedExitFee;
  }

  async processPositionExit(position, trendRow) {
    if (position.markStale || !(position.mark > 0) || !(position.quantity > 0)) return;
    const sign = position.direction === 'LONG' ? 1 : -1;
    if (!position.exitTriggered) {
      const stopHit = sign > 0
        ? position.mark <= position.stopPrice
        : position.mark >= position.stopPrice;
      const targetHit = sign > 0
        ? position.mark >= Number(position.targetPrice)
        : position.mark <= Number(position.targetPrice);
      if (stopHit) {
        position.exitTriggered = 'SWING_STOP';
      } else if (Number(position.targetPrice) > 0 && targetHit) {
        position.exitTriggered = 'OPPOSITE_SWING_TARGET';
      }
      if (position.exitTriggered) {
        position.exitTriggerPrice = position.mark;
        position.exitTriggerNetPnl = this.positionNetPnlIfClosed(position);
        position.exitTriggeredAt = this.clock();
        position.lastDecision = `${position.exitTriggered.replaceAll('_', ' ')} triggered; sweeping fresh Polymarket depth until fully closed.`;
        this.event('EXIT_TRIGGERED',
          `${position.symbol}: ${position.exitTriggered.replaceAll('_', ' ')} triggered; closing by fresh book sweep.`);
      }
    }
    if (!position.exitTriggered) return;

    const instrument = this.currentInstrument(position.instrumentId);
    const metadata = this.state.instruments[String(position.instrumentId)];
    if (!instrument || !metadata || !(position.quantity > 0)) return;
    const book = normalizeBook(await this.api.book(position.instrumentId), position.instrumentId, this.clock());
    if (book.timestamp <= Number(position.lastBookAt || 0)) {
      position.lastDecision = 'Exit triggered; waiting for a newer Polymarket book.';
      return;
    }
    const levels = sign > 0 ? book.bids : book.asks;
    const result = sweepDepth(levels, position.quantity, metadata.quantityDecimals);
    if (!(result.filledQuantity > 0)) {
      position.lastDecision = 'Exit triggered; no executable depth yet.';
      return;
    }
    const fee = result.notional * this.takerRate(instrument, this.clock());
    const gross = sign * result.filledQuantity * (result.averagePrice - position.entryPrice);
    const netClose = gross - fee;
    position.quantity = Math.max(0, position.quantity - result.filledQuantity);
    position.realizedPnl += gross;
    position.exitFees += fee;
    position.exitNotional += result.notional;
    position.lastBookAt = book.timestamp;
    this.state.account.cash += netClose;
    this.state.account.realizedPnl += gross;
    this.state.account.fees += fee;
    this.state.tradeCounter += 1;
    this.state.trades.unshift({
      id: `trend-${this.state.tradeCounter}`,
      positionId: position.id,
      timestamp: this.clock(),
      symbol: position.symbol,
      direction: position.direction,
      action: 'CLOSE_FILL',
      exitReason: position.exitTriggered,
      quantity: result.filledQuantity,
      price: result.averagePrice,
      notional: result.notional,
      fee,
      realizedPnl: gross,
      netPnl: netClose,
      fillStatus: result.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
    });
    this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);

    const step = 10 ** -metadata.quantityDecimals;
    if (position.quantity < step / 2) {
      const closed = {
        ...position,
        quantity: 0,
        exitAt: this.clock(),
        exitPrice: position.exitNotional / Math.max(EPSILON, position.initialQuantity),
        grossPnl: position.realizedPnl,
        totalFees: position.entryFee + position.exitFees,
        netPnl: position.realizedPnl - position.entryFee
          - position.exitFees + position.fundingPnl,
        exitReason: position.exitTriggered,
      };
      this.state.trades.unshift({
        id: `${position.id}-closed`,
        timestamp: closed.exitAt,
        symbol: position.symbol,
        direction: position.direction,
        action: 'CLOSED',
        entryPrice: position.entryPrice,
        exitPrice: closed.exitPrice,
        quantity: position.initialQuantity,
        grossPnl: closed.grossPnl,
        fees: closed.totalFees,
        fundingPnl: closed.fundingPnl,
        netPnl: closed.netPnl,
        exitReason: closed.exitReason,
      });
      this.state.account.closedNetPnl += closed.netPnl;
      this.state.account.closedNetEquity += closed.netPnl;
      this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);
      this.state.positions = this.state.positions.filter((item) => item.id !== position.id);
      const instrumentKey = String(position.instrumentId);
      const targetExit = closed.exitReason === 'OPPOSITE_SWING_TARGET';
      this.state.entryIntentByInstrument ||= {};
      this.state.entryIntentByInstrument[instrumentKey] = {
        direction: targetExit ? (position.direction === 'LONG' ? 'SHORT' : 'LONG') : position.direction,
        reason: targetExit ? 'TARGET_REVERSAL' : 'STOP_REENTRY',
        afterSignalAt: Number(trendRow?.signalAt || position.signalAt || 0),
        boundaryPrice: targetExit ? Number(position.targetPrice) : null,
        createdAt: closed.exitAt,
      };
      const nextSizing = this.sizingTerms();
      this.event('POSITION_CLOSED',
        `${position.direction} ${position.symbol} closed by ${position.exitTriggered.replaceAll('_', ' ')}; net P&L ${closed.netPnl >= 0 ? '+' : ''}$${closed.netPnl.toFixed(2)} after fees and funding. ${targetExit ? `Waiting for a fresh ${this.state.entryIntentByInstrument[instrumentKey].direction} rejection to reverse.` : `Waiting for a fresh ${position.direction} rejection while the 15m bias holds.`} Closed net equity $${nextSizing.closedNetEquity.toFixed(2)}; next unit ${nextSizing.sizeMultiplier.toFixed(4)}×.`);
    } else {
      position.lastDecision = `Exit triggered; ${position.quantity.toFixed(metadata.quantityDecimals)} units remain after a partial book fill.`;
      this.event('EXIT_PARTIAL_FILL',
        `${position.symbol}: ${result.filledQuantity} closed; ${position.quantity} remains; exit stays active.`);
    }
  }

  async entryMarket(candidate) {
    const instrument = this.instrumentRows.find((row) =>
      String(row.instrument_id) === String(candidate.instrumentId));
    const metadata = this.state.instruments[String(candidate.instrumentId)];
    if (!instrument || !metadata || this.positionFor(candidate.instrumentId)) return false;
    if (!(candidate.entryCandle?.atrPercent > 0)
      || this.clock() - candidate.signalAt > MAX_SIGNAL_AGE_MS) return false;

    const sizing = this.sizingTerms();
    if (!(sizing.notionalPerUnit > 0)) {
      this.event('ENTRY_SKIPPED_SIZE',
        `${candidate.symbol}: closed net equity is not positive; no compounding unit is available.`);
      return false;
    }
    const book = normalizeBook(await this.api.book(candidate.instrumentId),
      candidate.instrumentId, this.clock());
    const bookKey = `${book.sequence ?? ''}:${book.timestamp}`;
    if (this.state.execution.lastBooks[String(candidate.instrumentId)] === bookKey) {
      this.event('ENTRY_WAITING_BOOK', `${candidate.symbol}: waiting for a new Polymarket book.`);
      return false;
    }
    const sign = candidate.direction === 'LONG' ? 1 : -1;
    const levels = sign > 0 ? book.asks : book.bids;
    const referencePrice = levels[0]?.price;
    if (!(referencePrice > 0)) return false;
    const requestedQuantity = Math.floor(
      (sizing.notionalPerUnit / referencePrice)
      / (10 ** -metadata.quantityDecimals),
    ) * (10 ** -metadata.quantityDecimals);
    if (!(requestedQuantity > 0)) return false;
    const result = sweepDepth(levels, requestedQuantity, metadata.quantityDecimals);
    if (!result.complete || !(result.filledQuantity > 0)) {
      this.state.execution.lastBooks[String(candidate.instrumentId)] = bookKey;
      this.event('ENTRY_SKIPPED_DEPTH',
        `${candidate.symbol}: the full $${sizing.notionalPerUnit.toFixed(2)} compounding unit did not fit the current book.`);
      return false;
    }
    const notional = result.notional;
    const fee = notional * this.takerRate(instrument, this.clock());
    const margin = notional / STRATEGY.leverage;
    const latestAccount = this.account();
    if (!latestAccount.equityKnown
      || latestAccount.freeMargin < margin + fee) {
      this.state.execution.lastBooks[String(candidate.instrumentId)] = bookKey;
      this.event('ENTRY_SKIPPED_MARGIN',
        `${candidate.symbol}: shared cross-margin equity cannot fund the full $${sizing.marginPerUnit.toFixed(2)} margin unit plus fees.`);
      return false;
    }

    const stopBuffer = candidate.entryCandle.atr * STRATEGY.stopBufferAtr;
    const stopPrice = sign > 0
      ? candidate.rejectionWickPrice - stopBuffer
      : candidate.rejectionWickPrice + stopBuffer;
    const targetPrice = Number(candidate.targetPrice);
    const validStop = sign > 0 ? stopPrice < result.averagePrice : stopPrice > result.averagePrice;
    const validTarget = sign > 0 ? targetPrice > result.averagePrice : targetPrice < result.averagePrice;
    if (!(stopPrice > 0) || !validStop) {
      this.state.execution.lastBooks[String(candidate.instrumentId)] = bookKey;
      this.event('ENTRY_SKIPPED_STOP', `${candidate.symbol}: rejection-wick stop is not beyond the entry price.`);
      return false;
    }
    if (!(targetPrice > 0) || !validTarget) {
      this.state.execution.lastBooks[String(candidate.instrumentId)] = bookKey;
      this.event('ENTRY_SKIPPED_TARGET',
        `${candidate.symbol}: the opposite confirmed swing is not beyond the entry price.`);
      return false;
    }
    const stopDistance = Math.abs(result.averagePrice - stopPrice);
    const estimatedStopFee = result.filledQuantity * stopPrice
      * this.takerRate(instrument, this.clock());
    const initialRiskUsd = result.filledQuantity * stopDistance + fee + estimatedStopFee;
    const riskBudget = latestAccount.maxOpenStopRiskUsd;
    if (initialRiskUsd > latestAccount.maxRiskPerPositionUsd
      || latestAccount.openStopRiskUsd + initialRiskUsd > riskBudget) {
      this.state.execution.lastBooks[String(candidate.instrumentId)] = bookKey;
      this.event('ENTRY_SKIPPED_RISK',
        `${candidate.symbol}: estimated ATR-stop risk $${initialRiskUsd.toFixed(2)} exceeds the scaled per-position or shared risk budget.`);
      return false;
    }

    this.state.execution.lastBooks[String(candidate.instrumentId)] = bookKey;
    this.state.account.cash -= fee;
    this.state.account.fees += fee;
    this.state.tradeCounter += 1;
    const position = {
      id: `trend-position-${this.state.tradeCounter}`,
      instrumentId: Number(candidate.instrumentId),
      symbol: candidate.symbol,
      baseAsset: candidate.baseAsset,
      category: candidate.category,
      direction: candidate.direction,
      entryAt: this.clock(),
      entryPrice: result.averagePrice,
      entryNotional: notional,
      initialQuantity: result.filledQuantity,
      quantity: result.filledQuantity,
      margin,
      entryFee: fee,
      exitFees: 0,
      realizedPnl: 0,
      fundingPnl: 0,
      mark: Number(candidate.polymarketMark),
      markAt: Number(candidate.polymarketMarkAt),
      markStale: false,
      referenceMarkAtEntry: candidate.referenceMark,
      signalAt: candidate.signalAt,
      trendAtEntry: candidate.trend,
      swingSupportAtEntry: candidate.entryCandle.swingLow?.price ?? null,
      swingResistanceAtEntry: candidate.entryCandle.swingHigh?.price ?? null,
      rejectionBoundaryPrice: candidate.rejectionBoundaryPrice,
      rejectionWickPrice: candidate.rejectionWickPrice,
      targetPrice,
      entryTimeframe: STRATEGY.entryTimeframe,
      entryAtr: candidate.entryCandle.atr,
      entryAtrPercent: candidate.entryCandle.atrPercent,
      stopBufferPrice: stopBuffer,
      initialStopPrice: stopPrice,
      stopPrice,
      initialRiskUsd,
      bestPrice: result.averagePrice,
      lastExitCandleEnd: candidate.signalAt,
      exitTriggered: null,
      exitTriggerPrice: null,
      exitTriggerNetPnl: null,
      exitTriggeredAt: null,
      exitNotional: 0,
      lastBookAt: book.timestamp,
      fundingQuote: null,
      lastFundingAt: 0,
      lastDecision: `${candidate.direction} after a 15m wick-through rejection; stop 0.1 ATR beyond wick and target locked to the opposite confirmed swing.`,
    };
    const ticker = this.lastTickerRows.find((row) =>
      String(row.instrument_id) === String(candidate.instrumentId));
    if (ticker) {
      const rate = Number(ticker.funding_rate);
      const deadline = Number(ticker.next_funding);
      if (Number.isFinite(rate) && Math.abs(rate) <= 0.04
        && Number.isFinite(deadline) && deadline > this.clock()) {
        position.fundingQuote = { rate, deadline, observedAt: Number(ticker.timestamp) };
      }
    }
    this.state.positions.push(position);
    this.state.trades.unshift({
      id: position.id,
      timestamp: position.entryAt,
      symbol: position.symbol,
      direction: position.direction,
      action: 'OPEN',
      quantity: position.quantity,
      price: position.entryPrice,
      notional,
      fee,
      realizedPnl: 0,
      netPnl: -fee,
      fillStatus: 'FULL_FILL',
      signalType: 'SWING_REJECTION',
      signalAt: position.signalAt,
      targetPrice: position.targetPrice,
      initialStopPrice: position.initialStopPrice,
      initialRiskUsd,
    });
    this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);
    this.state.entryIntentByInstrument ||= {};
    delete this.state.entryIntentByInstrument[String(candidate.instrumentId)];
    this.event('POSITION_OPENED',
      `${candidate.direction} ${candidate.symbol} after a confirmed 15m swing rejection; target $${targetPrice.toFixed(6)}, stop $${stopPrice.toFixed(6)}; $${notional.toFixed(2)} notional at ${latestAccount.sizeMultiplier.toFixed(4)}× size, $${margin.toFixed(2)} shared cross-margin, $${initialRiskUsd.toFixed(2)} estimated stop risk.`);
    return true;
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    const errors = [];
    try {
      if (this.persistenceError) await this.persist();
      try {
        await this.refreshMetadata();
      } catch (error) {
        if (!this.instrumentRows.length) throw error;
        errors.push(`Metadata refresh: ${error.message}`);
      }

      const tickers = await this.api.tickers();
      this.updateMarks(tickers);
      try {
        this.updateReference(await this.referenceApi.marketSnapshot());
      } catch (error) {
        errors.push(`Hyperliquid reference: ${error.message}`);
      }
      try {
        await this.refreshCandleHistory(this.clock());
      } catch (error) {
        errors.push(`Candle history: ${error.message}`);
      }

      const signalRows = this.trendRows(this.clock());
      const byInstrument = new Map(signalRows.map((row) => [String(row.instrumentId), row]));
      this.state.trend = {
        ...this.state.trend,
        asOf: this.clock(),
        referenceAsOf: this.referenceAsOf,
        eligibleCount: this.instrumentRows.length,
        readyCount: signalRows.filter((row) => row.ready).length,
        longSignalCount: signalRows.filter((row) => row.eligible && row.direction === 'LONG').length,
        shortSignalCount: signalRows.filter((row) => row.eligible && row.direction === 'SHORT').length,
        longSignals: signalRows.filter((row) => row.eligible && row.direction === 'LONG'),
        shortSignals: signalRows.filter((row) => row.eligible && row.direction === 'SHORT'),
        waiting: signalRows.filter((row) => !row.eligible).slice(0, 30),
        candleErrors: this.candleErrors,
      };

      for (const position of [...this.state.positions]) {
        try {
          await this.processPositionExit(position, byInstrument.get(String(position.instrumentId)));
        } catch (error) {
          position.lastDecision = `Exit check waiting: ${error.message}`;
          errors.push(`${position.symbol} exit: ${error.message}`);
        }
      }

      const alreadyOpen = new Set(this.state.positions.map((position) => String(position.instrumentId)));
      const candidates = signalRows.filter((row) => row.eligible
        && !alreadyOpen.has(String(row.instrumentId))
        && Number(this.state.lastEntrySignalByInstrument[String(row.instrumentId)] || 0) < row.signalAt)
        .sort((a, b) => b.signalAt - a.signalAt || a.symbol.localeCompare(b.symbol));
      for (const candidate of candidates) {
        const account = this.account();
        const openLongs = this.state.positions.filter((position) => position.direction === 'LONG').length;
        const openShorts = this.state.positions.filter((position) => position.direction === 'SHORT').length;
        if (this.state.positions.length >= STRATEGY.maxPositions
          || (candidate.direction === 'LONG' && openLongs >= STRATEGY.maxLongs)
          || (candidate.direction === 'SHORT' && openShorts >= STRATEGY.maxShorts)
          || !account.equityKnown || !(account.notionalPerUnit > 0)
          || account.freeMargin < account.marginPerUnit) continue;
        this.state.lastEntrySignalByInstrument[String(candidate.instrumentId)] = candidate.signalAt;
        try {
          await this.entryMarket(candidate);
        } catch (error) {
          errors.push(`${candidate.symbol} entry: ${error.message}`);
        }
      }

      const account = this.account();
      if (account.equityKnown && account.equity > this.state.account.peakEquity) {
        this.state.account.peakEquity = account.equity;
      }
      if (account.equityKnown) {
        this.state.account.maxDrawdown = Math.max(
          this.state.account.maxDrawdown,
          this.state.account.peakEquity - account.equity,
        );
      }
      const trendReady = this.state.trend.readyCount;
      this.state.status = errors.length ? 'running_with_warnings' : 'running';
      this.state.statusMessage = errors.length
        ? errors.slice(0, 3).join(' · ')
        : `15m swing-structure / 15m rejection scan: ${trendReady}/${this.instrumentRows.length} symbols ready; ${this.state.trend.longSignalCount} long and ${this.state.trend.shortSignalCount} short entries eligible; ${this.state.positions.length}/${STRATEGY.maxPositions} positions open.`;
    } catch (error) {
      this.state.status = 'waiting';
      this.state.statusMessage = error.message;
      errors.push(error.message);
      this.event('SCAN_WAITING', error.message);
    } finally {
      const now = this.clock();
      this.state.updatedAt = now;
      const equity = this.account().equity;
      const last = this.state.equityCurve.at(-1);
      if (!last || now - last.at >= 30_000) {
        this.state.equityCurve.push({ at: now, equity });
        if (this.state.equityCurve.length > MAX_EQUITY_POINTS) {
          this.state.equityCurve = this.state.equityCurve.filter((_, index) => index === 0 || index % 2);
        }
      }
      try {
        await this.persist();
      } catch (error) {
        this.state.status = 'persistence_error';
        this.state.statusMessage = error.message;
      }
      this.busy = false;
    }
  }

  async persist() {
    if (!this.store) return;
    this.state.persistence.enabled = true;
    try {
      this.lastSavedAt = this.clock();
      this.state.persistence.lastSavedAt = this.lastSavedAt;
      await this.store.save(this.state);
      this.persistenceError = null;
      this.state.persistence.error = null;
    } catch (error) {
      this.persistenceError = error.message;
      this.state.persistence.error = error.message;
      this.lastSavedAt = null;
      this.state.persistence.lastSavedAt = null;
      throw error;
    }
  }

  start() {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.scanIntervalMs);
  }

  async stopAndFlush() {
    clearInterval(this.timer);
    this.timer = null;
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 20));
    await this.persist();
  }

  snapshot() {
    const now = this.clock();
    const account = this.account();
    const trend = this.state.trend || {};
    const setupRows = [
      ...(trend.longSignals || []),
      ...(trend.shortSignals || []),
      ...(trend.waiting || []),
    ];
    const setupPriority = (setup) => {
      if (setup.status === 'READY') return 0;
      if (setup.status === 'POSITION_OPEN') return 1;
      if (setup.status === 'NOT_ACTIONABLE') return 2;
      return setup.direction ? 3 : 4;
    };
    const tradeSetups = setupRows.map((row) => {
      const position = this.positionFor(row.instrumentId);
      const instrument = this.currentInstrument(row.instrumentId);
      return buildTradeSetup(row, {
        notional: account.notionalPerUnit,
        feeRate: this.takerRate(instrument, now),
        leverage: STRATEGY.leverage,
        now,
        maxMarkAgeMs: MAX_MARK_AGE_MS,
        maxSignalAgeMs: MAX_SIGNAL_AGE_MS,
        hasOpenPosition: Boolean(position),
        openPositionDirection: position?.direction || null,
      });
    }).sort((a, b) => setupPriority(a) - setupPriority(b)
      || Number(b.signalAt || 0) - Number(a.signalAt || 0)
      || String(a.symbol).localeCompare(String(b.symbol)))
      .slice(0, 12);
    const positions = this.state.positions.map((position) => {
      const sign = position.direction === 'LONG' ? 1 : -1;
      const unrealizedPnl = position.mark > 0
        ? sign * position.quantity * (position.mark - position.entryPrice) : null;
      return {
        ...structuredClone(position),
        unrealizedPnl,
        netPnlIfClosedNow: this.positionNetPnlIfClosed(position),
        notional: position.mark > 0 ? position.quantity * position.mark : null,
        initialMargin: position.mark > 0 ? position.quantity * position.mark / STRATEGY.leverage : null,
        markAgeMs: Number.isFinite(position.markAt) ? Math.max(0, now - position.markAt) : null,
        stopRiskUsd: this.positionStopRisk(position),
      };
    });
    return {
      ...structuredClone(this.state),
      strategy: STRATEGY,
      mode: 'PAPER ONLY',
      now,
      account,
      positions,
      tradeSetups,
      persistence: {
        enabled: Boolean(this.store),
        error: this.persistenceError,
        lastSavedAt: this.lastSavedAt,
      },
    };
  }
}

function parseFundingInterval(value) {
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/i.exec(String(value || '1h'));
  if (!match) return 60 * 60 * 1000;
  const multiplier = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2].toLowerCase()];
  return Number(match[1]) * multiplier;
}

module.exports = {
  PerpsTrendBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  initialState,
  isUsableInstrument,
  parseFundingInterval,
};
