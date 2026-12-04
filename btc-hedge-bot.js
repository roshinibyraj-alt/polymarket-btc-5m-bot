'use strict';

const { normalizeBook, feeRate } = require('./movers-bot');
const { roundDown } = require('./perps-grid-execution');

const STRATEGY = Object.freeze({
  id: 'polymarket-btc-half-range-double-reversal-v2',
  name: 'BTC Half-Range Hedge · Double Reversal',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  leverage: 50,
  marginMode: 'CROSS',
  scanIntervalMs: 5000,
  asset: 'BTC',
  rangeLookbackMs: 15 * 60_000,
  rangeCandleInterval: '5m',
  gapFraction: 0.5,
  roundMarginFraction: 0.01,
  pairedSideFraction: 0.5,
  reversalMultiplier: 2,
  executionSource: 'Polymarket BTC perpetual mark triggers; Polymarket public order-book sweeps for paper fills',
  gapSource: 'Half of the Hyperliquid BTC 5-minute-candle high-low range over the trailing 15 minutes',
  entryRules: 'Immediately open one BTC long and one BTC short. When the Polymarket mark first moves one locked half-range gap from the round anchor, close the opposite leg and add one base unit to the move direction. If price moves one gap against the active direction, close it and open the opposite side at twice its prior unit count.',
  positionRules: 'At each new round, use 1% of closed net equity as total initial margin, split equally between the opening long and short. Each add uses one fixed base unit for that round. Each reversal doubles the previous active-side units. Recalculate the base only after a completed round.',
  exitRules: 'The active side targets one locked half-range gap in its direction. On target touch, close the round and start a fresh paired round at the current mark. No separate stop is used. If a doubled reversal cannot meet cross-margin or the BTC 50× risk tier, keep the current position and wait for its target.',
  riskRules: 'Paper-only 50× shared cross margin. New exposure is blocked when available margin is insufficient or the instrument risk tier no longer supports 50×. These checks do not model exchange liquidation or guarantee capital protection.',
});

const PREVIOUS_STRATEGY_ID = 'polymarket-btc-rolling-range-double-reversal-v1';
const HISTORY_RESET_REQUEST_ID = 'polymarket-btc-rolling-range-double-reversal-reset-20261205-v1';
const MAX_MARK_AGE_MS = 15_000;
const MAX_BOOK_AGE_MS = 15_000;
const MAX_EVENTS = 300;
const MAX_TRADES = 2_000;
const MAX_ROUNDS = 250;
const MAX_EQUITY_POINTS = 10_000;
const MAX_MARK_SAMPLES = 300;
const FUNDING_RATE_LIMIT = 0.04;
const EPSILON = 1e-9;
const FALLBACK_TAKER_FEE = 0.0005;

function initialState(now = Date.now(), historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'starting',
    statusMessage: 'Loading the BTC perpetual market and 15-minute volatility range.',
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
    completedRounds: [],
    round: null,
    market: {
      instrumentId: null,
      symbol: 'BTC-USD',
      mark: null,
      markAt: null,
      indexPrice: null,
      fundingRate: null,
      nextFundingAt: null,
      markSamples: [],
      latestRange: null,
    },
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital }],
    tradeCounter: 0,
    roundCounter: 0,
    execution: {
      mode: 'PAPER ONLY',
      leverage: STRATEGY.leverage,
      marginMode: STRATEGY.marginMode,
      feeSchedule: [],
      feeEstimates: {},
      feesUpdatedAt: null,
      lastBooks: {},
      fundingNote: 'Funding is estimated at published settlement times using the last observed funding rate and Polymarket mark.',
      riskTierNote: '50× is permitted only while BTC notional remains in a market risk tier that supports 50×.',
    },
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

function parseFundingInterval(value) {
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/i.exec(String(value || '1h'));
  if (!match) return 60 * 60 * 1000;
  const multiplier = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2].toLowerCase()];
  return Number(match[1]) * multiplier;
}

function instrumentBase(instrument) {
  return String(instrument?.base_asset || instrument?.symbol || '')
    .split('-')[0].trim().toUpperCase();
}

function quantizeDown(value, decimals) {
  const scale = 10 ** Math.max(0, Number(decimals) || 0);
  return roundDown(Number(value), Math.max(0, Number(decimals) || 0))
    || Math.floor((Number(value) + Number.EPSILON) * scale) / scale;
}

function calculateGapFromCandles(candles, now = Date.now(), priceDecimals = 1) {
  if (!Array.isArray(candles)) throw new Error('BTC reference candles are unavailable.');
  const windowStart = now - STRATEGY.rangeLookbackMs;
  const intervalMs = 5 * 60_000;
  const rows = candles.map((candle) => {
    const start = Number(candle?.t);
    const end = Number(candle?.T ?? (start + intervalMs - 1));
    const high = Number(candle?.h);
    const low = Number(candle?.l);
    return { start, end, high, low };
  }).filter((row) => Number.isFinite(row.start) && Number.isFinite(row.end)
    && row.start <= now && row.end > windowStart
    && row.high > 0 && row.low > 0 && row.high >= row.low)
    .sort((a, b) => a.start - b.start)
    .filter((row, index, all) => index === 0 || row.start !== all[index - 1].start);
  if (rows.length < 3) {
    throw new Error(`Need at least 3 recent ${STRATEGY.rangeCandleInterval} BTC candles to estimate the 15-minute range.`);
  }
  if (now - rows.at(-1).start > intervalMs + 2_000) {
    throw new Error('The latest BTC 5-minute candle is stale; cannot start a new round.');
  }
  const high = Math.max(...rows.map((row) => row.high));
  const low = Math.min(...rows.map((row) => row.low));
  const rawGap = high - low;
  const tickSize = 10 ** -Math.max(0, Number(priceDecimals) || 0);
  if (!(rawGap > 0) || !Number.isFinite(rawGap)) {
    throw new Error('The latest BTC 15-minute volatility range is not positive.');
  }
  const gap = Math.ceil((rawGap * STRATEGY.gapFraction - EPSILON) / tickSize) * tickSize;
  return {
    gapUsd: Number(gap.toFixed(Math.max(0, Number(priceDecimals) || 0))),
    rawRangeUsd: rawGap,
    gapFraction: STRATEGY.gapFraction,
    high,
    low,
    candleCount: rows.length,
    windowStart,
    asOf: now,
    source: STRATEGY.gapSource,
  };
}

function migratePreviousStrategyState(saved) {
  if (!saved || saved.strategyId !== PREVIOUS_STRATEGY_ID) return saved;
  const migrated = structuredClone(saved);
  const round = migrated.round;
  if (round) {
    const decimals = Number(
      migrated.instruments?.[String(round.instrumentId || 6)]?.priceDecimals,
    );
    const precision = Number.isInteger(decimals) ? decimals : 1;
    const rawRange = Number(round.gapRawRangeUsd) || Number(round.gapUsd);
    if (!(rawRange > 0)) throw new Error('Cannot halve the active round: its source range is missing.');
    const tickSize = 10 ** -Math.max(0, precision);
    const gap = Number((Math.ceil((rawRange * STRATEGY.gapFraction - EPSILON) / tickSize)
      * tickSize).toFixed(Math.max(0, precision)));
    round.gapRawRangeUsd = rawRange;
    round.gapFraction = STRATEGY.gapFraction;
    round.gapUsd = gap;
    round.gapSource = STRATEGY.gapSource;
    round.upperTrigger = Number(round.anchorPrice) + gap;
    round.lowerTrigger = Number(round.anchorPrice) - gap;
    if (round.phase === 'DIRECTIONAL' && Number(round.activeEntryMark) > 0) {
      const sign = round.activeDirection === 'LONG' ? 1 : -1;
      round.targetPrice = Number(round.activeEntryMark) + sign * gap;
      round.reversalPrice = Number(round.activeEntryMark) - sign * gap;
    }
    round.lastDecision = `The active gap was halved to $${gap.toFixed(precision)}; existing BTC positions and fills were preserved.`;
    for (const position of migrated.positions || []) {
      if (position.roundId === round.id) position.lastDecision = round.lastDecision;
    }
  }
  migrated.strategyId = STRATEGY.id;
  migrated.strategyMigration = {
    from: PREVIOUS_STRATEGY_ID,
    to: STRATEGY.id,
    gapFraction: STRATEGY.gapFraction,
    at: Date.now(),
    positionsPreserved: true,
  };
  migrated.events ||= [];
  migrated.events.unshift({
    timestamp: migrated.strategyMigration.at,
    type: 'GAP_HALVED_MIGRATION',
    message: round
      ? `Updated the active round gap to $${round.gapUsd}; prior BTC positions and trade history were preserved.`
      : 'Halved the measured range for future rounds; trade history was preserved.',
  });
  migrated.events.length = Math.min(migrated.events.length, MAX_EVENTS);
  return migrated;
}

function maxLeverageForNotional(instrument, notional) {
  const tiers = Array.isArray(instrument?.risk_tiers)
    ? [...instrument.risk_tiers].sort((a, b) => Number(a.lower_bound) - Number(b.lower_bound))
    : [];
  let leverage = Number(instrument?.max_leverage) || 0;
  for (const tier of tiers) {
    if (Number(notional) + EPSILON >= Number(tier.lower_bound || 0)) {
      leverage = Number(tier.max_leverage) || leverage;
    }
  }
  return leverage;
}

function sweepSequence(levels, quantities, decimals) {
  const available = levels.map((level) => ({
    price: Number(level.price),
    quantity: Number(level.quantity),
  }));
  const results = [];
  for (const requested of quantities) {
    let remaining = Number(requested);
    let notional = 0;
    const fills = [];
    for (const level of available) {
      if (remaining <= EPSILON) break;
      const quantity = quantizeDown(Math.min(remaining, level.quantity), decimals);
      if (!(quantity > 0)) continue;
      const fill = { price: level.price, quantity, notional: level.price * quantity };
      fills.push(fill);
      notional += fill.notional;
      level.quantity = Math.max(0, level.quantity - quantity);
      remaining = Math.max(0, remaining - quantity);
    }
    const step = 10 ** -Math.max(0, Number(decimals) || 0);
    const complete = remaining < step / 2;
    if (!complete) return null;
    const filledQuantity = Number(requested) - remaining;
    results.push({
      fills,
      filledQuantity,
      remainingQuantity: remaining,
      notional,
      averagePrice: filledQuantity > 0 ? notional / filledQuantity : null,
      complete,
    });
  }
  return results;
}

class BtcHedgeBot {
  constructor({
    api,
    referenceApi,
    store = null,
    clock = Date.now,
    scanIntervalMs = STRATEGY.scanIntervalMs,
    historyReset = null,
    resetLedger = false,
  } = {}) {
    if (!api || !referenceApi) throw new Error('Polymarket and BTC reference APIs are required');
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
    this.instrument = null;
    this.lastTicker = null;
  }

  event(type, message, extra = {}) {
    this.state.events.unshift({ timestamp: this.clock(), type, message, ...extra });
    if (this.state.events.length > MAX_EVENTS) this.state.events.length = MAX_EVENTS;
  }

  validateState(saved) {
    if (!saved || saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
      || !saved.account || !Array.isArray(saved.positions) || !Array.isArray(saved.trades)
      || !Array.isArray(saved.events) || !Number.isFinite(Number(saved.account.cash))
      || Number(saved.account.startingCapital) !== STRATEGY.startingCapital
      || !Number.isInteger(Number(saved.roundCounter))) {
      throw new Error('BTC hedge paper ledger mismatch; refusing to import unrelated history.');
    }
    for (const position of saved.positions) {
      if (!(Number(position.quantity) > 0) || !(Number(position.entryPrice) > 0)
        || !['LONG', 'SHORT'].includes(position.direction)) {
        throw new Error('Invalid saved BTC hedge position.');
      }
    }
    if (saved.round && !(Number(saved.round.gapUsd) > 0)) {
      throw new Error('Saved BTC hedge round has no valid fixed gap.');
    }
  }

  async initialize() {
    let saved = this.resetLedger ? null : await this.store?.load();
    if (saved) {
      saved = migratePreviousStrategyState(saved);
      this.validateState(saved);
      this.state = saved;
      this.state.status = 'starting';
      this.state.statusMessage = 'Restored the BTC hedge ledger; checking live marks and books.';
      this.state.round ||= null;
    }
    this.state.persistence.enabled = Boolean(this.store);
    try {
      await this.refreshMetadata(true);
      this.state.status = 'running';
      this.state.statusMessage = 'BTC perpetual market is ready; waiting for the live mark and current book.';
    } catch (error) {
      this.state.status = 'waiting';
      this.state.statusMessage = error.message;
      this.event('STARTUP_WAITING', error.message);
    }
    await this.persist();
  }

  async refreshMetadata(force = false) {
    const now = this.clock();
    if (!force && this.instrument && this.state.execution.feesUpdatedAt
      && now - this.state.execution.feesUpdatedAt < 60 * 60 * 1000) return;
    const [instruments, fees] = await Promise.all([this.api.instruments(), this.api.fees()]);
    if (!Array.isArray(instruments) || !Array.isArray(fees?.fee_schedule)) {
      throw new Error('Polymarket BTC instrument metadata or fee schedule unavailable.');
    }
    const btc = instruments.find((row) => row?.instrument_type === 'perpetual'
      && row?.category === 'crypto'
      && instrumentBase(row) === 'BTC'
      && !row.close_only && !row.post_only
      && String(row.symbol || '').toUpperCase() === 'BTC-USD');
    if (!btc) throw new Error('The BTC-USD perpetual instrument is unavailable.');
    if (Number(btc.max_leverage) < STRATEGY.leverage) {
      throw new Error(`BTC-USD does not support the configured ${STRATEGY.leverage}× leverage.`);
    }
    if (!Number.isInteger(Number(btc.quantity_decimals))
      || !Number.isInteger(Number(btc.price_decimals))
      || !(Number(btc.min_notional) > 0)) {
      throw new Error('BTC-USD returned invalid order-size metadata.');
    }
    this.instrument = btc;
    this.state.instruments[String(btc.instrument_id)] = {
      id: Number(btc.instrument_id),
      symbol: btc.symbol,
      baseAsset: 'BTC',
      category: btc.category,
      instrumentType: btc.instrument_type,
      quantityDecimals: Number(btc.quantity_decimals),
      priceDecimals: Number(btc.price_decimals),
      minNotional: Number(btc.min_notional),
      maxLeverage: Number(btc.max_leverage),
      riskTiers: btc.risk_tiers || [],
      feeOverride: btc.fee_override || null,
      fundingInterval: btc.funding_interval || '1h',
    };
    this.state.execution.feeSchedule = fees.fee_schedule;
    this.state.execution.feesUpdatedAt = now;
  }

  takerRate(now = this.clock()) {
    if (!this.instrument) return FALLBACK_TAKER_FEE;
    try {
      return feeRate(this.state, this.instrument, 'TAKER', now);
    } catch (error) {
      this.event('FEE_FALLBACK', error.message);
      this.state.execution.feeEstimates.crypto =
        'Published standard tier-0 taker estimate; the live fee endpoint omitted crypto.';
      return FALLBACK_TAKER_FEE;
    }
  }

  updateMark(tickers) {
    if (!Array.isArray(tickers)) throw new Error('Polymarket BTC mark-price feed is unavailable.');
    const row = tickers.find((ticker) =>
      String(ticker.instrument_id) === String(this.instrument.instrument_id));
    const mark = Number(row?.mark_price);
    const at = Number(row?.timestamp);
    const now = this.clock();
    if (!(mark > 0) || !Number.isFinite(at) || at > now + 2000 || now - at > MAX_MARK_AGE_MS) {
      this.state.market.mark = null;
      this.state.market.markAt = Number.isFinite(at) ? at : null;
      throw new Error('Waiting for a fresh Polymarket BTC perpetual mark.');
    }
    this.lastTicker = row;
    this.state.market.instrumentId = Number(row.instrument_id);
    this.state.market.symbol = String(row.symbol || this.instrument.symbol);
    this.state.market.mark = mark;
    this.state.market.markAt = at;
    this.state.market.indexPrice = Number(row.index_price) > 0 ? Number(row.index_price) : null;
    this.state.market.fundingRate = Number.isFinite(Number(row.funding_rate))
      ? Number(row.funding_rate) : null;
    this.state.market.nextFundingAt = Number.isFinite(Number(row.next_funding))
      ? Number(row.next_funding) : null;
    const samples = this.state.market.markSamples || [];
    const last = samples.at(-1);
    if (!last || last.at < at) samples.push({ at, mark });
    this.state.market.markSamples = samples.filter((sample) => sample.at >= now - STRATEGY.rangeLookbackMs)
      .slice(-MAX_MARK_SAMPLES);
    for (const position of this.state.positions) {
      position.mark = mark;
      position.markAt = at;
      position.markStale = false;
      this.applyFunding(position, row, mark, now);
    }
  }

  applyFunding(position, ticker, mark, now) {
    const previous = position.fundingQuote;
    const lastApplied = Number(position.lastFundingAt || 0);
    if (previous && previous.deadline <= now && previous.deadline > lastApplied) {
      const interval = parseFundingInterval(
        this.state.instruments[String(position.instrumentId)]?.fundingInterval,
      );
      const periods = Math.floor((now - previous.deadline) / interval) + 1;
      const sign = position.direction === 'LONG' ? 1 : -1;
      const payment = -sign * position.quantity * mark * previous.rate * periods;
      this.state.account.cash += payment;
      this.state.account.fundingPnl += payment;
      position.fundingPnl = Number(position.fundingPnl || 0) + payment;
      if (this.state.round) this.state.round.fundingPnl += payment;
      position.lastFundingAt = previous.deadline + (periods - 1) * interval;
      this.event('FUNDING_ESTIMATE',
        `${position.direction} BTC: estimated ${periods} funding settlement${periods === 1 ? '' : 's'}: ${payment >= 0 ? '+' : ''}$${payment.toFixed(4)}.`);
    }
    const rate = Number(ticker?.funding_rate);
    const deadline = Number(ticker?.next_funding);
    if (Number.isFinite(rate) && Math.abs(rate) <= FUNDING_RATE_LIMIT
      && Number.isFinite(deadline) && deadline > 0) {
      position.fundingQuote = { rate, deadline, observedAt: Number(ticker.timestamp) || now };
    }
  }

  currentRange() {
    return this.state.market.latestRange;
  }

  async calculateRoundGap() {
    const now = this.clock();
    const candles = await this.referenceApi.candles(
      'BTC', STRATEGY.rangeCandleInterval, now, 4,
    );
    const range = calculateGapFromCandles(
      candles, now, this.state.instruments[String(this.instrument.instrument_id)].priceDecimals,
    );
    this.state.market.latestRange = range;
    return range;
  }

  account() {
    const now = this.clock();
    let floatingPnl = 0;
    let openNotional = 0;
    let initialMargin = 0;
    let estimatedExitFees = 0;
    const stale = [];
    const rate = this.takerRate(now);
    for (const position of this.state.positions) {
      if (!(position.quantity > 0) || !(position.mark > 0)
        || !Number.isFinite(position.markAt) || now - position.markAt > MAX_MARK_AGE_MS) {
        stale.push(position.symbol);
        continue;
      }
      const sign = position.direction === 'LONG' ? 1 : -1;
      const notional = position.quantity * position.mark;
      floatingPnl += sign * position.quantity * (position.mark - position.entryPrice);
      openNotional += notional;
      initialMargin += notional / STRATEGY.leverage;
      estimatedExitFees += notional * rate;
    }
    const equityKnown = stale.length === 0;
    const equity = equityKnown ? this.state.account.cash + floatingPnl - estimatedExitFees : null;
    const long = this.state.positions.filter((position) => position.direction === 'LONG');
    const short = this.state.positions.filter((position) => position.direction === 'SHORT');
    const baseMarginTotal = Math.max(0, Number(this.state.account.closedNetEquity) || 0)
      * STRATEGY.roundMarginFraction;
    const baseMarginPerSide = baseMarginTotal * STRATEGY.pairedSideFraction;
    const unitNotional = baseMarginPerSide * STRATEGY.leverage;
    return {
      ...this.state.account,
      equityKnown,
      stalePositions: stale,
      floatingPnl: equityKnown ? floatingPnl : null,
      estimatedExitFees: equityKnown ? estimatedExitFees : null,
      equity,
      openNotional,
      initialMargin,
      freeMargin: equityKnown ? equity - initialMargin : null,
      marginUtilization: equityKnown && equity > 0 ? initialMargin / equity : null,
      openPositionCount: this.state.positions.length,
      openLongCount: long.length,
      openShortCount: short.length,
      openLongNotional: long.reduce((sum, position) => sum + position.quantity * position.mark, 0),
      openShortNotional: short.reduce((sum, position) => sum + position.quantity * position.mark, 0),
      baseMarginTotal,
      baseMarginPerSide,
      baseUnitNotional: unitNotional,
      sizeMultiplier: this.state.account.closedNetEquity / STRATEGY.startingCapital,
      marginMode: STRATEGY.marginMode,
      leverage: STRATEGY.leverage,
    };
  }

  async freshBook() {
    const id = this.instrument.instrument_id;
    const book = normalizeBook(await this.api.book(id), id, this.clock());
    const key = `${book.sequence ?? ''}:${book.timestamp}`;
    if (this.state.execution.lastBooks[String(id)] === key) {
      throw new Error('Waiting for a newer Polymarket order-book snapshot.');
    }
    this.state.execution.lastBooks[String(id)] = key;
    return book;
  }

  feeFor(notional) {
    return Number(notional) * this.takerRate(this.clock());
  }

  sizeAtNotional(notional, price) {
    const meta = this.state.instruments[String(this.instrument.instrument_id)];
    const quantity = quantizeDown(Number(notional) / Number(price), meta.quantityDecimals);
    if (!(quantity > 0) || quantity * price + EPSILON < meta.minNotional) {
      throw new Error('The requested BTC size is below the market minimum.');
    }
    return quantity;
  }

  riskTierSupports(notional) {
    return maxLeverageForNotional(this.instrument, notional) >= STRATEGY.leverage;
  }

  projectedAccount(positions, cash) {
    let floating = 0;
    let margin = 0;
    let exitFees = 0;
    const rate = this.takerRate(this.clock());
    for (const position of positions) {
      const mark = this.state.market.mark;
      const sign = position.direction === 'LONG' ? 1 : -1;
      const notional = position.quantity * mark;
      floating += sign * position.quantity * (mark - position.entryPrice);
      margin += notional / STRATEGY.leverage;
      exitFees += notional * rate;
    }
    const equity = cash + floating - exitFees;
    return { equity, margin, freeMargin: equity - margin };
  }

  projectedGrossNotional(positions) {
    return positions.reduce((sum, position) =>
      sum + position.quantity * this.state.market.mark, 0);
  }

  makePosition(direction, execution, units, entryFee, fundingQuote = null) {
    const now = this.clock();
    return {
      id: `btc-position-${this.state.tradeCounter + 1}`,
      roundId: this.state.round.id,
      instrumentId: Number(this.instrument.instrument_id),
      symbol: this.instrument.symbol,
      baseAsset: 'BTC',
      direction,
      units,
      entryAt: now,
      lastAddAt: now,
      entryPrice: execution.averagePrice,
      entryNotional: execution.notional,
      initialQuantity: execution.filledQuantity,
      quantity: execution.filledQuantity,
      entryFee,
      exitFees: 0,
      realizedPnl: 0,
      fundingPnl: 0,
      mark: this.state.market.mark,
      markAt: this.state.market.markAt,
      markStale: false,
      fundingQuote,
      lastFundingAt: 0,
      lastBookAt: this.clock(),
      lastDecision: `${direction} BTC paper position; target and reversal are based on the round's fixed $${this.state.round.gapUsd.toFixed(2)} gap.`,
    };
  }

  fundingQuote() {
    const rate = Number(this.lastTicker?.funding_rate);
    const deadline = Number(this.lastTicker?.next_funding);
    if (!Number.isFinite(rate) || Math.abs(rate) > FUNDING_RATE_LIMIT
      || !Number.isFinite(deadline) || deadline <= 0) return null;
    return { rate, deadline, observedAt: Number(this.lastTicker.timestamp) || this.clock() };
  }

  recordTrade(trade) {
    this.state.tradeCounter += 1;
    this.state.trades.unshift({
      id: `btc-trade-${this.state.tradeCounter}`,
      timestamp: this.clock(),
      roundId: this.state.round?.id || null,
      symbol: this.instrument.symbol,
      ...trade,
    });
    if (this.state.trades.length > MAX_TRADES) this.state.trades.length = MAX_TRADES;
  }

  openPosition(direction, execution, units, fee, action = 'OPEN') {
    const existing = this.state.positions.find((position) => position.direction === direction);
    if (existing) {
      const totalQuantity = existing.quantity + execution.filledQuantity;
      existing.entryPrice = ((existing.entryPrice * existing.quantity) + execution.notional)
        / totalQuantity;
      existing.entryNotional += execution.notional;
      existing.initialQuantity += execution.filledQuantity;
      existing.quantity = totalQuantity;
      existing.units += units;
      existing.entryFee += fee;
      existing.lastAddAt = this.clock();
      existing.lastBookAt = this.clock();
      existing.lastDecision = `${action === 'ADD' ? 'Added' : 'Reopened'} ${units} BTC base unit${units === 1 ? '' : 's'}; the round gap remains fixed at $${this.state.round.gapUsd.toFixed(2)}.`;
    } else {
      this.state.positions.push(this.makePosition(
        direction, execution, units, fee, this.fundingQuote(),
      ));
    }
    this.state.account.cash -= fee;
    this.state.account.fees += fee;
    this.state.round.fees += fee;
    this.recordTrade({
      action,
      direction,
      units,
      quantity: execution.filledQuantity,
      price: execution.averagePrice,
      notional: execution.notional,
      fee,
      feeRate: this.takerRate(this.clock()),
      realizedPnl: 0,
      netPnl: -fee,
      fillStatus: 'FULL_FILL',
      executionType: 'TAKER_BOOK_SWEEP',
    });
  }

  closePosition(position, execution, exitReason, allowPartial = false) {
    const sign = position.direction === 'LONG' ? 1 : -1;
    const quantity = Math.min(position.quantity, execution.filledQuantity);
    if (!(quantity > 0)) return false;
    const proportion = quantity / execution.filledQuantity;
    const notional = execution.notional * proportion;
    const fee = this.feeFor(notional);
    const gross = sign * quantity * (execution.averagePrice - position.entryPrice);
    const net = gross - fee;
    position.quantity = Math.max(0, position.quantity - quantity);
    position.realizedPnl += gross;
    position.exitFees += fee;
    position.lastBookAt = this.clock();
    this.state.account.cash += net;
    this.state.account.realizedPnl += gross;
    this.state.account.fees += fee;
    this.state.round.realizedGross += gross;
    this.state.round.fees += fee;
    this.recordTrade({
      action: 'CLOSE',
      direction: position.direction,
      units: position.units,
      quantity,
      price: execution.averagePrice,
      entryPrice: position.entryPrice,
      notional,
      fee,
      realizedPnl: gross,
      netPnl: net,
      exitReason,
      fillStatus: execution.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
      executionType: 'TAKER_BOOK_SWEEP',
    });
    const step = 10 ** -this.state.instruments[String(position.instrumentId)].quantityDecimals;
    if (position.quantity < step / 2) {
      this.state.positions = this.state.positions.filter((row) => row.id !== position.id);
      return true;
    }
    position.lastDecision = `${exitReason.replaceAll('_', ' ')}: ${position.quantity} units remain after a partial book fill.`;
    if (!allowPartial) return false;
    return false;
  }

  async beginRound() {
    if (this.state.round || this.state.positions.length) return false;
    if (!(this.state.account.closedNetEquity > 0)) {
      this.state.statusMessage = 'Closed net equity is not positive; no new base unit is available.';
      this.event('ROUND_BLOCKED_EQUITY', this.state.statusMessage);
      return false;
    }
    const mark = Number(this.state.market.mark);
    if (!(mark > 0) || this.clock() - Number(this.state.market.markAt) > MAX_MARK_AGE_MS) {
      throw new Error('Waiting for a fresh BTC mark before starting the paired round.');
    }
    const range = await this.calculateRoundGap();
    const book = await this.freshBook();
    const meta = this.state.instruments[String(this.instrument.instrument_id)];
    const totalBaseMargin = this.state.account.closedNetEquity * STRATEGY.roundMarginFraction;
    const marginPerSide = totalBaseMargin * STRATEGY.pairedSideFraction;
    const unitNotional = marginPerSide * STRATEGY.leverage;
    const askPrice = book.asks[0]?.price;
    const bidPrice = book.bids[0]?.price;
    const longQuantity = this.sizeAtNotional(unitNotional, askPrice);
    const shortQuantity = this.sizeAtNotional(unitNotional, bidPrice);
    const fills = sweepSequence(book.asks, [longQuantity], meta.quantityDecimals);
    const sells = sweepSequence(book.bids, [shortQuantity], meta.quantityDecimals);
    if (!fills || !sells) {
      this.event('ROUND_WAITING_DEPTH',
        'The current BTC book cannot fill both opening sides completely; no one-sided round was opened.');
      return false;
    }
    const longFill = fills[0];
    const shortFill = sells[0];
    const longFee = this.feeFor(longFill.notional);
    const shortFee = this.feeFor(shortFill.notional);
    const proposed = [
      { direction: 'LONG', quantity: longFill.filledQuantity, entryPrice: longFill.averagePrice },
      { direction: 'SHORT', quantity: shortFill.filledQuantity, entryPrice: shortFill.averagePrice },
    ];
    const projected = this.projectedAccount(proposed, this.state.account.cash - longFee - shortFee);
    const grossNotional = this.projectedGrossNotional(proposed);
    if (!this.riskTierSupports(grossNotional)) {
      this.event('ROUND_BLOCKED_RISK_TIER',
        'The BTC market risk tier does not support 50× for the opening exposure.');
      return false;
    }
    if (projected.freeMargin < -EPSILON) {
      this.event('ROUND_BLOCKED_MARGIN',
        'The shared cross-margin account cannot fund both opening sides and fees.');
      return false;
    }
    this.state.roundCounter += 1;
    this.state.round = {
      id: `btc-round-${this.state.roundCounter}`,
      status: 'ACTIVE',
      phase: 'HEDGED',
      startedAt: this.clock(),
      anchorPrice: mark,
      gapUsd: range.gapUsd,
      gapSource: range.source,
      gapFraction: range.gapFraction,
      gapAsOf: range.asOf,
      gapHigh: range.high,
      gapLow: range.low,
      gapCandleCount: range.candleCount,
      gapRawRangeUsd: range.rawRangeUsd,
      baseEquity: this.state.account.closedNetEquity,
      baseMarginTotal: totalBaseMargin,
      baseMarginPerSide: marginPerSide,
      baseUnitNotional: unitNotional,
      upperTrigger: mark + range.gapUsd,
      lowerTrigger: mark - range.gapUsd,
      activeDirection: null,
      activeUnits: null,
      activeEntryMark: null,
      targetPrice: null,
      reversalPrice: null,
      reversalCount: 0,
      reversalBlocked: false,
      realizedGross: 0,
      fees: 0,
      fundingPnl: 0,
      lastDecision: `Paired round opened at the current BTC mark; its $${range.gapUsd.toFixed(2)} gap is locked until take-profit.`,
    };
    this.openPosition('LONG', longFill, 1, longFee, 'OPEN');
    this.openPosition('SHORT', shortFill, 1, shortFee, 'OPEN');
    this.event('ROUND_STARTED',
      `Round ${this.state.round.id} opened one BTC long and one BTC short at the current mark; fixed gap $${range.gapUsd.toFixed(2)} from the trailing 15-minute candle range; $${totalBaseMargin.toFixed(2)} total starting margin.`);
    return true;
  }

  async handleFirstBreak(direction) {
    const round = this.state.round;
    const closeDirection = direction === 'LONG' ? 'SHORT' : 'LONG';
    const closePosition = this.state.positions.find((position) => position.direction === closeDirection);
    if (!closePosition) return false;
    const book = await this.freshBook();
    const meta = this.state.instruments[String(this.instrument.instrument_id)];
    const side = direction === 'LONG' ? 'asks' : 'bids';
    const openPrice = book[side][0]?.price;
    const addQuantity = this.sizeAtNotional(round.baseUnitNotional, openPrice);
    const sequence = sweepSequence(book[side], [closePosition.quantity, addQuantity], meta.quantityDecimals);
    if (!sequence) {
      round.lastDecision = `First ${direction} trigger reached; waiting for enough fresh book depth to close the hedge and add one unit together.`;
      this.event('FIRST_BREAK_WAITING_DEPTH', round.lastDecision);
      return false;
    }
    const closeFill = sequence[0];
    const addFill = sequence[1];
    const closeFee = this.feeFor(closeFill.notional);
    const addFee = this.feeFor(addFill.notional);
    const retained = this.state.positions.filter((position) => position.id !== closePosition.id);
    const projectedPositions = retained.map((position) => ({ ...position }));
    const current = projectedPositions.find((position) => position.direction === direction);
    if (current) {
      const q = current.quantity + addFill.filledQuantity;
      current.entryPrice = (current.entryPrice * current.quantity + addFill.notional) / q;
      current.quantity = q;
    } else {
      projectedPositions.push({
        direction,
        quantity: addFill.filledQuantity,
        entryPrice: addFill.averagePrice,
      });
    }
    const closeGross = (closeDirection === 'LONG' ? 1 : -1)
      * closePosition.quantity * (closeFill.averagePrice - closePosition.entryPrice);
    const projectedCash = this.state.account.cash + closeGross - closeFee - addFee;
    const projected = this.projectedAccount(projectedPositions, projectedCash);
    if (!this.riskTierSupports(this.projectedGrossNotional(projectedPositions))
      || projected.freeMargin < -EPSILON) {
      round.lastDecision = 'The first add is blocked by the 50× risk tier or shared cross margin; the hedge remains open until a later eligible trigger.';
      this.event('FIRST_BREAK_BLOCKED',
        'Could not safely fund the close-and-add sequence; existing hedge was left unchanged.');
      return false;
    }
    this.closePosition(closePosition, closeFill, 'FIRST_MOVE_HEDGE_CLOSE');
    this.openPosition(direction, addFill, 1, addFee, 'ADD');
    round.phase = 'DIRECTIONAL';
    round.activeDirection = direction;
    round.activeUnits = this.state.positions.find((position) => position.direction === direction).units;
    round.activeEntryMark = direction === 'LONG' ? round.upperTrigger : round.lowerTrigger;
    round.targetPrice = round.activeEntryMark
      + (direction === 'LONG' ? round.gapUsd : -round.gapUsd);
    round.reversalPrice = round.activeEntryMark
      + (direction === 'LONG' ? -round.gapUsd : round.gapUsd);
    round.firstTrigger = direction;
    round.lastDecision = `${direction} first-break sequence completed; the fixed $${round.gapUsd.toFixed(2)} gap remains locked.`;
    this.event('FIRST_BREAK_EXECUTED',
      `${direction} trigger: closed the opposite hedge and added one base unit; target $${round.targetPrice.toFixed(2)}, reversal threshold $${round.reversalPrice.toFixed(2)}.`);
    return true;
  }

  async reverseActiveSide() {
    const round = this.state.round;
    const currentDirection = round.activeDirection;
    const triggerPrice = Number(round.reversalPrice);
    const current = this.state.positions.find((position) => position.direction === currentDirection);
    if (!current || round.reversalBlocked) return false;
    const nextDirection = currentDirection === 'LONG' ? 'SHORT' : 'LONG';
    const nextUnits = current.units * STRATEGY.reversalMultiplier;
    const targetNotional = round.baseUnitNotional * nextUnits;
    const book = await this.freshBook();
    const meta = this.state.instruments[String(this.instrument.instrument_id)];
    const side = nextDirection === 'LONG' ? 'asks' : 'bids';
    const entryQuantity = this.sizeAtNotional(targetNotional, book[side][0]?.price);
    const sequence = sweepSequence(book[side], [current.quantity, entryQuantity], meta.quantityDecimals);
    if (!sequence) {
      round.lastDecision = `Reversal threshold touched; waiting for complete book depth to close ${currentDirection} and open ${nextUnits} ${nextDirection} units.`;
      this.event('REVERSAL_WAITING_DEPTH', round.lastDecision);
      return false;
    }
    const closeFill = sequence[0];
    const openFill = sequence[1];
    const closeFee = this.feeFor(closeFill.notional);
    const openFee = this.feeFor(openFill.notional);
    const closeGross = (currentDirection === 'LONG' ? 1 : -1)
      * current.quantity * (closeFill.averagePrice - current.entryPrice);
    const projectedCash = this.state.account.cash + closeGross - closeFee - openFee;
    const projectedPositions = this.state.positions
      .filter((position) => position.id !== current.id)
      .map((position) => ({ ...position }));
    projectedPositions.push({
      direction: nextDirection,
      quantity: openFill.filledQuantity,
      entryPrice: openFill.averagePrice,
    });
    const projected = this.projectedAccount(projectedPositions, projectedCash);
    const riskAllowed = this.riskTierSupports(this.projectedGrossNotional(projectedPositions));
    if (!riskAllowed || projected.freeMargin < -EPSILON) {
      round.reversalBlocked = true;
      round.blockedReason = !riskAllowed
        ? 'BTC risk tier no longer supports 50×'
        : 'insufficient shared cross margin';
      round.lastDecision = `The doubled ${nextDirection} reversal is blocked (${round.blockedReason}); keeping the current ${currentDirection} position and waiting for its fixed-gap target.`;
      this.event('REVERSAL_BLOCKED', round.lastDecision);
      return false;
    }
    this.closePosition(current, closeFill, 'DOUBLED_REVERSAL');
    this.openPosition(nextDirection, openFill, nextUnits, openFee, 'REVERSE_OPEN');
    round.activeDirection = nextDirection;
    round.activeUnits = nextUnits;
    round.activeEntryMark = triggerPrice;
    round.targetPrice = round.activeEntryMark
      + (nextDirection === 'LONG' ? round.gapUsd : -round.gapUsd);
    round.reversalPrice = round.activeEntryMark
      + (nextDirection === 'LONG' ? -round.gapUsd : round.gapUsd);
    round.reversalCount += 1;
    round.lastDecision = `${nextDirection} reopened at ${nextUnits} units; the gap remains fixed at $${round.gapUsd.toFixed(2)}.`;
    this.event('REVERSAL_EXECUTED',
      `${currentDirection} closed; ${nextDirection} opened at ${nextUnits} units; fixed-gap target $${round.targetPrice.toFixed(2)}.`);
    return true;
  }

  async closeForTakeProfit() {
    const round = this.state.round;
    if (!round) return false;
    round.phase = 'TAKE_PROFIT_CLOSING';
    round.status = 'TAKE_PROFIT_CLOSING';
    round.lastDecision = 'Fixed-gap target touched; sweeping fresh BTC book depth to close the round.';
    if (this.state.positions.length) {
      const book = await this.freshBook();
      for (const position of [...this.state.positions]) {
        const levels = position.direction === 'LONG' ? book.bids : book.asks;
        const meta = this.state.instruments[String(position.instrumentId)];
        const fill = sweepSequence(levels, [position.quantity], meta.quantityDecimals)?.[0];
        if (!fill) {
          round.lastDecision = 'Target touched; waiting for sufficient fresh order-book depth to close all remaining BTC.';
          this.event('TAKE_PROFIT_WAITING_DEPTH', round.lastDecision);
          return false;
        }
        this.closePosition(position, fill, 'FIXED_GAP_TAKE_PROFIT', true);
      }
    }
    if (this.state.positions.length) return false;
    await this.finishRoundAndRestart();
    return true;
  }

  async finishRoundAndRestart() {
    const completed = this.state.round;
    if (!completed || completed.completedAt) return;
    completed.completedAt = this.clock();
    completed.status = 'TAKE_PROFIT_COMPLETE';
    completed.netPnl = completed.realizedGross - completed.fees + completed.fundingPnl;
    this.state.account.closedNetPnl += completed.netPnl;
    this.state.account.closedNetEquity += completed.netPnl;
    this.state.completedRounds.unshift(structuredClone(completed));
    this.state.completedRounds.length = Math.min(this.state.completedRounds.length, MAX_ROUNDS);
    this.event('ROUND_COMPLETED',
      `Round ${completed.id} closed at its fixed-gap target; net P&L ${completed.netPnl >= 0 ? '+' : ''}$${completed.netPnl.toFixed(2)} after fees and funding. Next base uses closed net equity $${this.state.account.closedNetEquity.toFixed(2)}.`);
    this.state.round = null;
    await this.beginRound();
  }

  async evaluateRound() {
    const round = this.state.round;
    if (!round) {
      await this.beginRound();
      return;
    }
    if (round.phase === 'TAKE_PROFIT_CLOSING') {
      await this.closeForTakeProfit();
      return;
    }
    const mark = Number(this.state.market.mark);
    if (!(mark > 0) || !Number.isFinite(mark)) return;
    if (round.phase === 'HEDGED') {
      if (mark >= round.upperTrigger) await this.handleFirstBreak('LONG');
      else if (mark <= round.lowerTrigger) await this.handleFirstBreak('SHORT');
      return;
    }
    if (round.phase !== 'DIRECTIONAL') return;
    const directionSign = round.activeDirection === 'LONG' ? 1 : -1;
    const targetHit = directionSign > 0
      ? mark >= round.targetPrice : mark <= round.targetPrice;
    if (targetHit) {
      await this.closeForTakeProfit();
      return;
    }
    const reversalHit = directionSign > 0
      ? mark <= round.reversalPrice : mark >= round.reversalPrice;
    if (reversalHit && !round.reversalBlocked) await this.reverseActiveSide();
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    const errors = [];
    try {
      if (this.persistenceError) await this.persist();
      await this.refreshMetadata();
      this.updateMark(await this.api.tickers());
      await this.evaluateRound();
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
      this.state.status = 'running';
      this.state.statusMessage = this.state.round
        ? `${this.state.round.id} · ${this.state.round.phase}: ${this.state.round.activeDirection || 'hedged'} BTC · fixed $${this.state.round.gapUsd.toFixed(2)} gap · ${this.state.positions.length} open sides.`
        : 'BTC market is ready; starting the next paired round.';
    } catch (error) {
      errors.push(error.message || String(error));
      this.state.status = this.instrument ? 'running_with_warnings' : 'waiting';
      this.state.statusMessage = errors[0];
      this.event('SCAN_WAITING', errors[0]);
    } finally {
      const now = this.clock();
      this.state.updatedAt = now;
      const account = this.account();
      const last = this.state.equityCurve.at(-1);
      if (!last || now - last.at >= 30_000) {
        this.state.equityCurve.push({ at: now, equity: account.equity });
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
    const positions = this.state.positions.map((position) => {
      const sign = position.direction === 'LONG' ? 1 : -1;
      const unrealizedPnl = position.mark > 0
        ? sign * position.quantity * (position.mark - position.entryPrice) : null;
      const notional = position.mark > 0 ? position.quantity * position.mark : null;
      const estimatedExitFee = notional == null ? null : notional * this.takerRate(now);
      return {
        ...structuredClone(position),
        unrealizedPnl,
        netPnlIfClosedNow: unrealizedPnl == null || estimatedExitFee == null
          ? null : position.realizedPnl - position.entryFee - position.exitFees
            + position.fundingPnl + unrealizedPnl - estimatedExitFee,
        notional,
        initialMargin: notional == null ? null : notional / STRATEGY.leverage,
        markAgeMs: Number.isFinite(position.markAt) ? Math.max(0, now - position.markAt) : null,
      };
    });
    return {
      ...structuredClone(this.state),
      strategy: STRATEGY,
      mode: 'PAPER ONLY',
      now,
      account,
      positions,
      persistence: {
        enabled: Boolean(this.store),
        error: this.persistenceError,
        lastSavedAt: this.lastSavedAt,
      },
    };
  }
}

module.exports = {
  BtcHedgeBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  initialState,
  calculateGapFromCandles,
  migratePreviousStrategyState,
  maxLeverageForNotional,
  sweepSequence,
  parseFundingInterval,
};
