'use strict';

// Paper-only BTC 5-minute ask-drop strategy. There is no order signing or
// submission code here: every "fill" is booked against the visible CLOB book.
const { CalibratedBot, quote } = require('./calibrated-bot');

const STARTING_CAPITAL = 10_000;
const RESET_REQUEST_ID = 'polymarket-btc5m-band10-50-reset-20261223-v1';
// The marker carried by the one ledger this reset is allowed to clear.
const PREVIOUS_RESET_REQUEST_ID = 'polymarket-btc5m-floor60-sl07-tp14-cutoff240-reset-20261223-v1';
const PAPER_LEDGER_FILENAME = 'btc-5m-ask-drop-50sh-paper-v1.json';
const SIDES = Object.freeze(['UP', 'DOWN']);
const EPS = 1e-7;
const PRICE_EPS = 1e-9;
const MAX_QUOTE_AGE_MS = 3000;
// Retention limit for the audit log only; it never limits trading.
const MAX_AUDIT_WINDOWS = 288;

const STRATEGY = Object.freeze({
  id: 'invented-btc5m-ask-drop-50sh-paper-v1',
  version: 2,
  name: 'BTC 5m · 5¢ ask-drop scalp · 50 shares',
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: Object.freeze(['5m']),
  startingCapital: STARTING_CAPITAL,
  windowDurationMs: 300_000,
  entryShares: 50,
  entryAskDrop: 0.05,
  entryLookbackMs: 1000,
  entryReferenceMaxAgeMs: 3000,
  minimumEntryAsk: 0.10,
  maximumEntryAsk: 0.50,
  takeProfitPerShare: 0.14,
  stopLossPerShare: 0.07,
  entryCutoffMs: 240_000,
  executionOrderType: 'PAPER_MARKET_FOK',
  entryRule: 'UP and DOWN are independent. Buy exactly 50 shares of a side when the current best ask is from $0.10 to $0.50 inclusive and at least $0.05 below its one-second-old reference (the side’s latest quote at least 1 second and at most 3 seconds older by exchange time; with none in that range there is no trigger). The window’s first quote, a reconnect and every handled trigger start a new baseline. No entry-count limit per window. No new entries from 4:00 after the window opens.',
  execution: 'Paper fill-or-kill sweep of visible CLOB asks for all 50 shares, never above $0.50 on any level, plus the market taker fee. Skipped if depth or paper cash cannot cover the whole lot. No live orders.',
  exitRule: 'Each lot is managed on its own: take profit when the best bid is at least its average entry price + $0.14; stop when the best bid is at or below its average entry price − $0.07. An average entry above $0.86 puts the target above $1, so that lot has no reachable take profit and is held to official settlement unless its stop triggers. Exits continue after the 4:00 entry cutoff. A lot still open at window end settles at the official market result.',
  warning: 'Paper simulation. Stop and take-profit prices are triggers, not guaranteed fills. No profitability is established.',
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

class ClobDipStrategyBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': emptyAccount() };
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = RESET_REQUEST_ID;
    this.resetHold = null;
    this.resetTickState(null);
  }

  // While held, nothing trades, settles or writes: the previous ledger stays as it is.
  holdForReset(details) {
    this.resetHold = { ...details };
    this.status = 'RUNNING_WITH_WARNINGS';
  }

  start() {
    if (!this.resetHold) super.start();
  }

  resetTickState(windowStart) {
    // history: per side, the distinct ticks that are, or can become, a reference.
    this.tickState = { windowStart, lastKey: {}, history: {}, depth: {}, disconnectedAt: -Infinity };
  }

  // A reconnect leaves a gap, so the next quote received is a new baseline. The
  // cached pre-gap quote may still look fresh and must not seed it.
  onStreamStatus(update) {
    if (update?.status !== 'DISCONNECTED') return;
    this.tickState.history = {};
    this.tickState.disconnectedAt = this.now();
  }

  scheduleFor(windowStart) {
    const key = String(windowStart);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(windowStart),
        entryCountsBySide: { UP: 0, DOWN: 0 },
        audit: [],
      };
      const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(b) - Number(a));
      for (const old of keys.slice(MAX_AUDIT_WINDOWS)) delete this.windowSchedules[old];
    }
    return this.windowSchedules[key];
  }

  audit(windowStart, entry) {
    this.scheduleFor(windowStart).audit.push(entry);
    this.dirty = true;
  }

  isFresh(q, market, side, now) {
    return Boolean(q) && q.tokenId === market.tokens[side]
      && q.updatedAt <= now && now - q.updatedAt <= MAX_QUOTE_AGE_MS
      && q.exchangeAt <= now + 1000 && now - q.exchangeAt <= MAX_QUOTE_AGE_MS;
  }

  // Visible size already taken by a paper fill is not offered again until the
  // book replenishes it, so lots cannot share the same liquidity.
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
    record.status = now - Number(market.start) < STRATEGY.entryCutoffMs
      ? 'Watching for a 5¢ ask drop on either side'
      : 'Entry cutoff passed; managing open lots only';

    for (const side of SIDES) {
      const q = record.quotes[side];
      if (!this.isFresh(q, market, side, now)) continue;
      this.syncDepth(side, q);
      this.manageExits(market, side, q, now);

      this.checkAskDrop(market, side, q, now);
    }
  }

  checkAskDrop(market, side, q, now) {
    const state = this.tickState;
    const key = `${q.exchangeAt}|${q.bestBid}|${q.bestAsk}`;
    if (q.updatedAt <= state.disconnectedAt || state.lastKey[side] === key) return;
    state.lastKey[side] = key;
    if (q.bestAsk == null) {
      delete state.history[side];
      return;
    }
    const tick = { ask: q.bestAsk, exchangeAt: q.exchangeAt };
    const history = state.history[side] || (state.history[side] = []);
    history.push(tick);
    // The reference is the latest tick 1–3 seconds older than this one, by exchange
    // time. Older ticks can never qualify again, so they are dropped.
    while (q.exchangeAt - history[0].exchangeAt > STRATEGY.entryReferenceMaxAgeMs) history.shift();
    const cutoff = q.exchangeAt - STRATEGY.entryLookbackMs;
    while (history.length > 1 && history[1].exchangeAt <= cutoff) history.shift();
    const reference = history[0];
    if (reference.exchangeAt > cutoff) return;
    if (reference.ask - q.bestAsk < STRATEGY.entryAskDrop - PRICE_EPS) return;
    this.handleTrigger(market, side, q, reference, now);
    // Entered or skipped, this dip is used up.
    state.history[side] = [tick];
  }

  handleTrigger(market, side, q, previous, now) {
    const tick = {
      at: now,
      side,
      exchangeAt: q.exchangeAt,
      previousExchangeAt: previous.exchangeAt,
      previousAsk: previous.ask,
      ask: q.bestAsk,
      bid: q.bestBid,
      drop: Number((previous.ask - q.bestAsk).toFixed(6)),
    };
    const skip = (reason) => this.audit(Number(market.start), { type: 'TRIGGER_SKIPPED', ...tick, reason });
    if (q.bestAsk < STRATEGY.minimumEntryAsk - PRICE_EPS) return skip('ASK_BELOW_ENTRY_FLOOR');
    if (q.bestAsk > STRATEGY.maximumEntryAsk + PRICE_EPS) return skip('ASK_ABOVE_ENTRY_CEILING');
    if (now - Number(market.start) >= STRATEGY.entryCutoffMs) return skip('AFTER_ENTRY_CUTOFF');
    const fees = feeSchedule(market);
    if (!fees) return skip('FEE_SCHEDULE_UNAVAILABLE');

    const depth = this.tickState.depth[side].asks;
    const fills = [];
    let remaining = STRATEGY.entryShares;
    for (const level of q.asks) {
      if (level.price > STRATEGY.maximumEntryAsk + PRICE_EPS) continue;
      const shares = Math.min(remaining, depth[level.price]?.available || 0);
      if (shares <= EPS) continue;
      fills.push({ price: level.price, shares, fee: takerFee(shares, level.price, fees) });
      remaining -= shares;
      if (remaining <= EPS) break;
    }
    if (remaining > EPS) return skip('INSUFFICIENT_ASK_DEPTH');
    const cost = fills.reduce((sum, fill) => sum + fill.shares * fill.price, 0);
    const entryFees = Number(fills.reduce((sum, fill) => sum + fill.fee, 0).toFixed(5));
    const account = this.accounts['5m'];
    if (cost + entryFees > account.cash + PRICE_EPS) return skip('INSUFFICIENT_PAPER_CASH');

    for (const fill of fills) depth[fill.price].available -= fill.shares;
    const shares = STRATEGY.entryShares;
    const position = {
      id: `ask-drop-${market.start}-${side}-${++this.tradeSequence}`,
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
      shares,
      initialShares: shares,
      cost,
      initialCost: cost,
      entryPrice: cost / shares,
      feeRate: fees.rate,
      feeExponent: fees.exponent,
      entryFees,
      exitFees: 0,
      fees: entryFees,
      proceeds: 0,
      payout: 0,
      fills,
      sales: [],
      entryTick: tick,
      openedAt: now,
      mark: null,
    };
    account.cash = Math.max(0, account.cash - cost - entryFees);
    position.mark = this.mark(position, q, now);
    account.positions.unshift(position);
    this.scheduleFor(position.windowStart).entryCountsBySide[side] += 1;
    this.audit(position.windowStart, {
      type: 'ENTRY', ...tick, lotId: position.id, shares, price: position.entryPrice, fee: entryFees, fills,
    });
    this.log(`${side}: bought ${shares} paper shares at $${position.entryPrice.toFixed(4)} (ask $${previous.ask} → $${q.bestAsk}).`);
  }

  manageExits(market, side, q, now) {
    if (q.bestBid == null) return;
    const account = this.accounts['5m'];
    const lots = account.positions
      .filter((lot) => lot.marketId === market.id && lot.side === side && lot.tokenId === q.tokenId)
      .reverse(); // oldest lot gets the visible bid first
    for (const lot of lots) {
      if (!lot.stopTriggeredAt && q.bestBid <= lot.entryPrice - STRATEGY.stopLossPerShare + PRICE_EPS) {
        // Latched: the stop keeps selling the remainder even if the bid rebounds.
        lot.stopTriggeredAt = now;
        this.dirty = true;
      }
      const target = lot.entryPrice + STRATEGY.takeProfitPerShare;
      const stopping = Boolean(lot.stopTriggeredAt);
      if (!stopping && q.bestBid < target - PRICE_EPS) continue;
      const reason = stopping ? 'STOP_LOSS' : 'TAKE_PROFIT';
      const depth = this.tickState.depth[side].bids;
      for (const level of q.bids) {
        if (lot.shares <= EPS || (!stopping && level.price < target - PRICE_EPS)) break;
        const shares = Math.min(lot.shares, depth[level.price]?.available || 0);
        if (shares <= EPS) continue;
        const fee = takerFee(shares, level.price, { rate: lot.feeRate, exponent: lot.feeExponent });
        const sale = { at: now, price: level.price, shares, fee, reason, bid: q.bestBid, exchangeAt: q.exchangeAt };
        depth[level.price].available -= shares;
        lot.shares -= shares;
        lot.exitFees += fee;
        lot.fees += fee;
        lot.proceeds += shares * level.price - fee;
        account.cash += shares * level.price - fee;
        lot.sales.push(sale);
        this.audit(lot.windowStart, { type: 'EXIT', side, lotId: lot.id, ...sale });
      }
      lot.mark = this.mark(lot, q, now);
      if (lot.shares <= EPS) this.closeLot(lot, reason, now);
    }
  }

  closeLot(lot, reason, now) {
    const account = this.accounts['5m'];
    lot.status = 'CLOSED';
    lot.exitReason = reason;
    lot.closedAt = now;
    lot.payout = lot.proceeds;
    lot.pnl = lot.proceeds - lot.cost - lot.entryFees;
    lot.exitPrice = (lot.proceeds + lot.exitFees) / lot.initialShares;
    lot.shares = lot.initialShares;
    lot.mark = null;
    account.positions = account.positions.filter((item) => item.id !== lot.id);
    account.history.unshift(lot);
    this.dirty = true;
    this.log(`${lot.side} ${reason}: ${lot.pnl >= 0 ? '+' : ''}$${lot.pnl.toFixed(2)} net.`);
  }

  async settle(now) {
    if (this.resetHold) return;
    await super.settle(now);
    for (const lot of this.accounts['5m'].history) {
      if (lot.status !== 'RESOLVED' || lot.exitReason) continue;
      lot.exitReason = 'MARKET_RESOLUTION';
      this.audit(lot.windowStart, {
        type: 'EXIT', side: lot.side, lotId: lot.id, at: lot.closedAt,
        price: lot.settlementPrice, reason: lot.exitReason,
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
      throw new Error('Invalid ask-drop paper ledger; it was left untouched.');
    }
    for (const trade of [...account.positions, ...account.history]) {
      if (trade?.strategyId !== STRATEGY.id || !SIDES.includes(trade.side)
        || !(Number(trade.initialShares) > 0) || !Number.isFinite(Number(trade.cost))
        || !Number.isFinite(Number(trade.entryFees))) {
        throw new Error('Invalid trade record in the ask-drop paper ledger.');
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
    const currentWindow = market ? {
      title: market.title,
      start: Number(market.start),
      end: Number(market.end),
      secondsElapsed: Math.floor(elapsed / 1000),
      secondsRemaining: Math.max(0, Math.ceil((Number(market.end) - now) / 1000)),
      entriesOpen: !this.resetHold && elapsed < STRATEGY.entryCutoffMs && now < Number(market.end),
      status: record.status,
      entriesBySide: schedule?.entryCountsBySide || { UP: 0, DOWN: 0 },
      audit: schedule?.audit.slice(-200) || [],
    } : null;
    return {
      ...base,
      status: this.resetHold ? 'RUNNING_WITH_WARNINGS' : base.status,
      mode: 'PAPER',
      strategy: STRATEGY,
      feed: { source: 'Polymarket CLOB market WebSocket books' },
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
ClobDipStrategyBot.PAPER_LEDGER_FILENAME = PAPER_LEDGER_FILENAME;
ClobDipStrategyBot.quote = quote;

module.exports = ClobDipStrategyBot;
