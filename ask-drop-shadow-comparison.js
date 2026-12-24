'use strict';

const TEST_ID = 'btc-ask-drop-shadow-100w-v1';
const TARGET_WINDOWS = 100;
const VARIANTS = Object.freeze([
  {
    id: 'baseline99',
    label: 'Current entries · stop on · TP $0.99',
    minimumEntryAsk: 0.60,
    maximumEntryAsk: null,
    stopEnabled: true,
  },
  {
    id: 'entryBand8090',
    label: 'Trigger ask $0.80–$0.90 · stop on',
    minimumEntryAsk: 0.80,
    maximumEntryAsk: 0.90,
    stopEnabled: true,
  },
  {
    id: 'stopDisabled',
    label: 'Current entries · stop off · TP $0.99',
    minimumEntryAsk: 0.60,
    maximumEntryAsk: null,
    stopEnabled: false,
  },
]);

const SIDES = ['UP', 'DOWN'];
const EPS = 1e-7;
const PRICE_EPS = 1e-9;
const EMPTY_DEPTH = () => ({ asks: {}, bids: {} });

function emptyVariant(config) {
  return {
    ...config,
    cash: 10_000,
    positions: [],
    history: [],
    cooldownUntil: 0,
    skipped: {},
    depth: {},
  };
}

class AskDropShadowComparison {
  constructor({ now = Date.now, feeSchedule, takerFee, onChange = () => {}, startedAt } = {}) {
    this.now = now;
    this.feeSchedule = feeSchedule;
    this.takerFee = takerFee;
    this.onChange = onChange;
    const testStartedAt = Number.isFinite(Number(startedAt)) ? Number(startedAt) : this.now();
    this.state = {
      testId: TEST_ID,
      targetWindows: TARGET_WINDOWS,
      startedAt: testStartedAt,
      eligibleWindowStart: testStartedAt,
      finishedAt: null,
      status: 'COLLECTING',
      error: null,
      windows: [],
      variants: Object.fromEntries(VARIANTS.map((variant) => [variant.id, emptyVariant(variant)])),
      events: [],
    };
    this.unrestoredState = null;
  }

  changed() {
    this.onChange();
  }

  addEvent(event) {
    this.state.events.unshift({ at: this.now(), ...event });
    this.state.events = this.state.events.slice(0, 2_000);
    this.changed();
  }

  getWindow(windowStart) {
    return this.state.windows.find((window) => window.windowStart === Number(windowStart)) || null;
  }

  observeWindow(market, now) {
    const start = Number(market?.start);
    if (!Number.isFinite(start)) return false;
    const existing = this.getWindow(start);
    if (existing) return true;
    if (start < this.state.eligibleWindowStart) return false;
    if (this.state.windows.length >= this.state.targetWindows || this.state.status === 'COMPLETE') {
      return false;
    }
    this.state.windows.push({
      index: this.state.windows.length + 1,
      windowStart: start,
      windowEnd: Number(market.end),
      title: String(market.title || ''),
      observedAt: now,
      completedAt: null,
    });
    if (this.state.windows.length >= this.state.targetWindows) this.state.status = 'DRAINING';
    this.changed();
    return true;
  }

  windowHasPositions(windowStart) {
    return Object.values(this.state.variants)
      .some((variant) => variant.positions.some((position) => position.windowStart === Number(windowStart)));
  }

  syncDepth(variant, windowStart, side, q) {
    const key = String(windowStart);
    const windowDepth = variant.depth[key] || (variant.depth[key] = { UP: EMPTY_DEPTH(), DOWN: EMPTY_DEPTH() });
    const depth = windowDepth[side];
    for (const book of ['asks', 'bids']) {
      const next = {};
      for (const level of q[book] || []) {
        const price = String(level.price);
        const old = depth[book][price];
        next[price] = {
          seen: Number(level.size),
          available: old
            ? Math.min(Number(level.size), old.available + Math.max(0, Number(level.size) - old.seen))
            : Number(level.size),
        };
      }
      depth[book] = next;
    }
    return depth;
  }

  mark(position, q, now) {
    if (!q || q.bestBid == null || now - q.updatedAt > 5_000) return null;
    let remaining = position.shares;
    let value = 0;
    for (const level of q.bids || []) {
      const shares = Math.min(remaining, Number(level.size));
      if (shares <= EPS) continue;
      value += shares * level.price
        - this.takerFee(shares, level.price, { rate: position.feeRate, exponent: position.feeExponent });
      remaining -= shares;
      if (remaining <= EPS) break;
    }
    return {
      at: now,
      bid: q.bestBid,
      value: remaining <= EPS ? value : null,
      partialValue: value,
      unpricedShares: remaining,
    };
  }

  manageQuote(market, side, q, now) {
    let changed = false;
    for (const variant of Object.values(this.state.variants)) {
      const depth = this.syncDepth(variant, market.start, side, q);
      const lots = variant.positions
        .filter((position) => position.marketId === market.id
          && position.side === side && position.tokenId === q.tokenId)
        .reverse();
      for (const position of lots) {
        if (variant.stopEnabled && !position.stopTriggeredAt
          && q.bestBid != null && q.bestBid <= 0.40 + PRICE_EPS) {
          position.stopTriggeredAt = now;
          variant.cooldownUntil = Math.max(variant.cooldownUntil, now + 10_000);
          this.addEvent({ type: 'STOP_TRIGGER', variant: variant.id, lotId: position.id, side, bid: q.bestBid });
          changed = true;
        }

        const stopping = Boolean(position.stopTriggeredAt);
        if (!stopping && (q.bestBid == null || q.bestBid < 0.99 - PRICE_EPS)) {
          position.mark = this.mark(position, q, now);
          continue;
        }
        const reason = stopping ? 'STOP_LOSS' : 'TAKE_PROFIT';
        for (const level of q.bids || []) {
          if (position.shares <= EPS || (!stopping && level.price < 0.99 - PRICE_EPS)) break;
          const available = depth.bids[String(level.price)]?.available || 0;
          const shares = Math.min(position.shares, available);
          if (shares <= EPS) continue;
          const fee = this.takerFee(shares, level.price, {
            rate: position.feeRate,
            exponent: position.feeExponent,
          });
          const creditedPrice = stopping ? level.price : 0.99;
          const sale = {
            at: now,
            price: level.price,
            paperCreditPrice: creditedPrice,
            shares,
            fee,
            reason,
            bid: q.bestBid,
            exchangeAt: q.exchangeAt,
          };
          depth.bids[String(level.price)].available -= shares;
          position.shares -= shares;
          position.exitFees += fee;
          position.fees += fee;
          position.proceeds += shares * creditedPrice - fee;
          variant.cash += shares * creditedPrice - fee;
          position.sales.push(sale);
          this.addEvent({
            type: 'EXIT',
            variant: variant.id,
            lotId: position.id,
            side,
            price: level.price,
            creditedPrice,
            shares,
            fee,
            reason,
          });
          changed = true;
        }
        position.mark = this.mark(position, q, now);
        if (position.shares <= EPS) {
          this.closeLot(variant, position, reason, now);
          changed = true;
        }
      }
    }
    if (changed) this.changed();
  }

  onTrigger(market, side, q, tick, now) {
    const window = this.getWindow(market.start);
    if (!window || window.completedAt) return;
    for (const variant of Object.values(this.state.variants)) {
      let reason = null;
      const elapsed = now - Number(market.start);
      if (elapsed < 30_000) reason = 'BEFORE_ENTRY_DELAY';
      else if (q.bestAsk < variant.minimumEntryAsk - PRICE_EPS) reason = 'ASK_BELOW_ENTRY_FLOOR';
      else if (variant.maximumEntryAsk != null && q.bestAsk > variant.maximumEntryAsk + PRICE_EPS) {
        reason = 'ASK_ABOVE_ENTRY_CEILING';
      } else if (elapsed >= 240_000) reason = 'AFTER_ENTRY_CUTOFF';
      else if (variant.stopEnabled && now < variant.cooldownUntil) reason = 'STOP_COOLDOWN_ACTIVE';

      const fees = this.feeSchedule(market);
      if (!reason && !fees) reason = 'FEE_SCHEDULE_UNAVAILABLE';
      const depth = variant.depth[String(market.start)]?.[side]?.asks;
      const fills = [];
      let remaining = 50;
      if (!reason && !depth) reason = 'SHADOW_DEPTH_UNAVAILABLE';
      if (!reason) {
        for (const level of q.asks || []) {
          const available = depth[String(level.price)]?.available || 0;
          const shares = Math.min(remaining, available);
          if (shares <= EPS) continue;
          fills.push({
            price: level.price,
            shares,
            fee: this.takerFee(shares, level.price, fees),
          });
          remaining -= shares;
          if (remaining <= EPS) break;
        }
        if (remaining > EPS) reason = 'INSUFFICIENT_ASK_DEPTH';
      }
      const cost = fills.reduce((sum, fill) => sum + fill.shares * fill.price, 0);
      const entryFees = Number(fills.reduce((sum, fill) => sum + fill.fee, 0).toFixed(5));
      if (!reason && cost + entryFees > variant.cash + PRICE_EPS) reason = 'INSUFFICIENT_SHADOW_CASH';
      if (reason) {
        variant.skipped[reason] = (variant.skipped[reason] || 0) + 1;
        this.addEvent({ type: 'SKIPPED', variant: variant.id, side, reason, ask: q.bestAsk, drop: tick.drop });
        continue;
      }

      for (const fill of fills) depth[String(fill.price)].available -= fill.shares;
      const position = {
        id: `shadow-${variant.id}-${market.start}-${side}-${variant.history.length + variant.positions.length + 1}`,
        variantId: variant.id,
        strategyId: `shadow:${TEST_ID}:${variant.id}`,
        timeframe: '5m',
        marketId: market.id,
        marketSlug: market.slug,
        title: market.title,
        tokenId: market.tokens[side],
        side,
        windowStart: Number(market.start),
        windowEnd: Number(market.end),
        status: 'OPEN',
        shares: 50,
        initialShares: 50,
        cost,
        initialCost: cost,
        entryPrice: cost / 50,
        triggerAsk: q.bestAsk,
        entryTick: { ...tick },
        feeRate: fees.rate,
        feeExponent: fees.exponent,
        entryFees,
        exitFees: 0,
        fees: entryFees,
        proceeds: 0,
        payout: 0,
        fills,
        sales: [],
        openedAt: now,
        mark: this.mark({
          shares: 50,
          tokenId: market.tokens[side],
          feeRate: fees.rate,
          feeExponent: fees.exponent,
        }, q, now),
      };
      variant.cash = Math.max(0, variant.cash - cost - entryFees);
      variant.positions.unshift(position);
      this.addEvent({
        type: 'ENTRY',
        variant: variant.id,
        side,
        lotId: position.id,
        shares: 50,
        triggerAsk: q.bestAsk,
        price: position.entryPrice,
        fee: entryFees,
        drop: tick.drop,
      });
    }
  }

  closeLot(variant, position, reason, now) {
    position.status = 'CLOSED';
    position.exitReason = reason;
    position.closedAt = now;
    position.pnl = position.proceeds - position.cost - position.entryFees;
    position.payout = position.proceeds;
    position.exitPrice = (position.proceeds + position.exitFees) / position.initialShares;
    position.shares = position.initialShares;
    position.mark = null;
    variant.positions = variant.positions.filter((item) => item.id !== position.id);
    variant.history.unshift(position);
    this.addEvent({ type: 'CLOSED', variant: variant.id, lotId: position.id, side: position.side, pnl: position.pnl, reason });
  }

  async settle(now, marketData) {
    const toResolve = Object.values(this.state.variants)
      .flatMap((variant) => variant.positions.filter((position) => now >= position.windowEnd)
        .map((position) => ({ variant, position })));
    const marketResults = new Map();
    for (const { variant, position } of toResolve) {
      try {
        let result = marketResults.get(position.marketId);
        if (result === undefined) {
          const market = await marketData.getMarket(position.marketId);
          if (String(market.id) !== String(position.marketId)) throw new Error('Shadow resolution market mismatch');
          result = marketData.resolvedWinner(market) || null;
          marketResults.set(position.marketId, result);
        }
        if (!result) {
          position.status = 'AWAITING_RESOLUTION';
          continue;
        }
        const payout = result === position.side ? position.shares : 0;
        position.closedAt = now;
        position.winner = result;
        position.settlementPrice = result === position.side ? 1 : 0;
        position.payout = position.proceeds + payout;
        position.pnl = position.payout - position.cost - position.entryFees;
        position.status = 'RESOLVED';
        position.exitReason = 'MARKET_RESOLUTION';
        position.exitPrice = (position.payout + position.exitFees) / position.initialShares;
        position.shares = position.initialShares;
        position.mark = null;
        variant.cash += payout;
        variant.positions = variant.positions.filter((item) => item.id !== position.id);
        variant.history.unshift(position);
        this.addEvent({
          type: 'SETTLEMENT',
          variant: variant.id,
          lotId: position.id,
          side: position.side,
          winner: result,
          pnl: position.pnl,
        });
      } catch (error) {
        this.state.error = `Shadow settlement: ${String(error?.message || error).slice(0, 160)}`;
        this.changed();
      }
    }

    for (const window of this.state.windows) {
      if (window.completedAt || now < window.windowEnd || this.windowHasPositions(window.windowStart)) continue;
      window.completedAt = now;
      for (const variant of Object.values(this.state.variants)) delete variant.depth[String(window.windowStart)];
      this.changed();
    }
    const completed = this.state.windows.filter((window) => window.completedAt).length;
    if (this.state.windows.length >= this.state.targetWindows && completed >= this.state.targetWindows) {
      this.state.status = 'COMPLETE';
      this.state.finishedAt ||= now;
    } else if (this.state.windows.length >= this.state.targetWindows) {
      this.state.status = 'DRAINING';
    }
  }

  restore(saved) {
    if (!saved) return;
    if (saved.testId !== TEST_ID || !Array.isArray(saved.windows)
      || !saved.variants || Number(saved.targetWindows) !== TARGET_WINDOWS) {
      this.state.status = 'ERROR';
      this.state.error = 'Saved shadow comparison is invalid; shadow tracking is paused.';
      this.unrestoredState = saved;
      return;
    }
    try {
      const restoredVariants = {};
      for (const config of VARIANTS) {
        const source = saved.variants[config.id];
        if (!source || !Array.isArray(source.positions) || !Array.isArray(source.history)
          || !Number.isFinite(Number(source.cash)) || !Number.isFinite(Number(source.cooldownUntil))) {
          throw new Error(`Invalid shadow variant ${config.id}`);
        }
        restoredVariants[config.id] = {
          ...config,
          ...source,
          depth: {},
          skipped: source.skipped && typeof source.skipped === 'object' ? source.skipped : {},
        };
      }
      this.state = {
        testId: TEST_ID,
        targetWindows: Number(saved.targetWindows),
        startedAt: Number(saved.startedAt) || this.now(),
        eligibleWindowStart: Number.isFinite(Number(saved.eligibleWindowStart))
          ? Number(saved.eligibleWindowStart)
          : Number(saved.startedAt) || this.now(),
        finishedAt: Number(saved.finishedAt) || null,
        status: String(saved.status || 'COLLECTING'),
        error: saved.error || null,
        windows: saved.windows,
        variants: restoredVariants,
        events: Array.isArray(saved.events) ? saved.events.slice(0, 2_000) : [],
      };
      this.unrestoredState = null;
    } catch (error) {
      this.state.status = 'ERROR';
      this.state.error = `Saved shadow comparison is invalid; shadow tracking is paused. ${String(error.message).slice(0, 100)}`;
      this.unrestoredState = saved;
    }
  }

  exportState() {
    if (this.unrestoredState) return this.unrestoredState;
    const variants = Object.fromEntries(Object.entries(this.state.variants).map(([id, variant]) => {
      const { depth, ...durable } = variant;
      return [id, durable];
    }));
    return JSON.parse(JSON.stringify({ ...this.state, variants }));
  }

  summary() {
    const variants = Object.fromEntries(Object.entries(this.state.variants).map(([id, variant]) => {
      const realizedPnl = variant.history.reduce((sum, position) => sum + Number(position.pnl || 0), 0);
      const openUnrealized = variant.positions.reduce((sum, position) => {
        if (position.mark?.value == null) return sum;
        return sum + position.mark.value + position.proceeds - position.cost - position.entryFees;
      }, 0);
      return [id, {
        id,
        label: variant.label,
        minimumEntryAsk: variant.minimumEntryAsk,
        maximumEntryAsk: variant.maximumEntryAsk,
        stopEnabled: variant.stopEnabled,
        cash: variant.cash,
        realizedPnl,
        openUnrealizedPnl: openUnrealized,
        wins: variant.history.filter((position) => position.pnl > 0).length,
        losses: variant.history.filter((position) => position.pnl < 0).length,
        closedTrades: variant.history.length,
        openLots: variant.positions.length,
        fees: [...variant.positions, ...variant.history]
          .reduce((sum, position) => sum + Number(position.fees || 0), 0),
        skipped: variant.skipped,
      }];
    }));
    return {
      testId: this.state.testId,
      status: this.state.status,
      startedAt: this.state.startedAt,
      finishedAt: this.state.finishedAt,
      targetWindows: this.state.targetWindows,
      observedWindows: this.state.windows.length,
      completedWindows: this.state.windows.filter((window) => window.completedAt).length,
      openWindowPositions: Object.values(this.state.variants)
        .reduce((sum, variant) => sum + variant.positions.length, 0),
      error: this.state.error,
      variants,
    };
  }

  snapshot() {
    return {
      ...this.summary(),
      recentEvents: this.state.events.slice(0, 60),
    };
  }
}

AskDropShadowComparison.TEST_ID = TEST_ID;
AskDropShadowComparison.TARGET_WINDOWS = TARGET_WINDOWS;
AskDropShadowComparison.VARIANTS = VARIANTS;

module.exports = AskDropShadowComparison;
