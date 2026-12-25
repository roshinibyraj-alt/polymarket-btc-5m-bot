'use strict';

const BinanceMinuteFeed = require('./binance-minute-feed');
const CANDLE_MS = 60_000;
const MAX_MESSAGE_AGE_MS = 15_000;
const HISTORY_LIMIT = 120;

function normalizeCandle(candle) {
  const startAt = Number(candle.start);
  const closeAt = Number(candle.closeAt);
  const open = Number(candle.open);
  const high = Number(candle.high);
  const low = Number(candle.low);
  const close = Number(candle.close);
  if (![startAt, closeAt, open, high, low, close].every(Number.isFinite)
    || closeAt < startAt || open <= 0 || high < low || close <= 0) return null;
  return {
    startAt,
    endAt: closeAt + 1,
    open,
    high,
    low,
    close,
    volume: Number(candle.volume) || 0,
    color: close > open ? 'GREEN' : close < open ? 'RED' : 'DOJI',
    source: candle.source === 'BINANCE_1M_WEBSOCKET'
      ? 'BINANCE_BTCUSDT_1M_WEBSOCKET'
      : 'BINANCE_BTCUSDT_1M_HISTORY',
  };
}

class BinanceOneMinuteCandleFeed {
  constructor(options = {}) {
    this.feed = options.minuteFeed || new BinanceMinuteFeed({
      ...options,
      historyLimit: options.historyLimit || HISTORY_LIMIT,
    });
  }

  get candles() {
    return this.feed.closedCandles.map(normalizeCandle).filter(Boolean);
  }

  get lastSuccessAt() {
    return this.feed.lastMessageAt;
  }

  get updatedAt() {
    return this.feed.lastMessageAt;
  }

  start() {
    return this.feed.start();
  }

  stop() {
    this.feed.stop();
  }

  isFresh(now = this.feed.now?.() ?? Date.now()) {
    const snapshot = this.feed.snapshot();
    const lastMessageAt = Number(snapshot.lastMessageAt);
    return snapshot.status === 'CONNECTED'
      && snapshot.historyStatus === 'READY'
      && Number.isFinite(lastMessageAt)
      && lastMessageAt <= now
      && now - lastMessageAt <= MAX_MESSAGE_AGE_MS
      && this.candles.length >= 2;
  }

  snapshot() {
    const sourceCandles = this.candles;
    const latestClosedCandle = sourceCandles.at(-1) || null;
    const rawCurrentCandle = this.feed.currentCandle;
    const normalizedCurrentCandle = rawCurrentCandle ? normalizeCandle(rawCurrentCandle) : null;
    const now = this.feed.now?.() ?? Date.now();
    const latestClosedCandleAgeMs = latestClosedCandle
      ? Math.max(0, now - Number(latestClosedCandle.endAt))
      : null;
    const raw = this.feed.snapshot();
    const fresh = this.isFresh(now);
    return {
      status: fresh ? 'READY' : raw.status === 'CONNECTED' ? 'STALE' : raw.status,
      source: 'Binance BTCUSDT 1-minute kline WebSocket',
      historySeed: 'Binance public 1-minute klines REST',
      product: 'BTCUSDT',
      granularitySeconds: CANDLE_MS / 1000,
      candleCount: sourceCandles.length,
      latestClosedCandle,
      latestCandles: sourceCandles.slice(-6),
      currentPrice: Number.isFinite(Number(this.feed.price)) ? Number(this.feed.price) : null,
      tickAt: Number.isFinite(Number(this.feed.tickAt)) ? Number(this.feed.tickAt) : null,
      currentCandle: normalizedCurrentCandle
        ? { ...normalizedCurrentCandle, closed: Boolean(rawCurrentCandle.closed) }
        : null,
      latestClosedCandleAgeMs,
      maxMessageAgeMs: MAX_MESSAGE_AGE_MS,
      updatedAt: raw.lastMessageAt,
      lastSuccessAt: raw.lastMessageAt,
      lastMessageAt: raw.lastMessageAt,
      messageAgeMs: raw.messageAgeMs,
      dataFresh: fresh,
      streamStatus: raw.status,
      historyStatus: raw.historyStatus,
      reconnectCount: raw.reconnectCount,
      error: raw.error,
    };
  }
}

BinanceOneMinuteCandleFeed.MAX_MESSAGE_AGE_MS = MAX_MESSAGE_AGE_MS;
BinanceOneMinuteCandleFeed.HISTORY_LIMIT = HISTORY_LIMIT;
BinanceOneMinuteCandleFeed.normalizeCandle = normalizeCandle;

module.exports = BinanceOneMinuteCandleFeed;
