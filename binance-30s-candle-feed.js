'use strict';

const BinanceSecondCandleFeed = require('./binance-1s-candle-feed');
const { aggregateSecondCandlesTo30s, DEFAULT_ATR_LENGTH } = require('./supertrend-indicator');

const CANDLE_MS = 30_000;
const MINIMUM_CANDLES = DEFAULT_ATR_LENGTH;

function aggregateCurrentBar(closedCandles, currentCandle) {
  if (!currentCandle || currentCandle.closed) return null;
  const startAt = Math.floor(Number(currentCandle.startAt) / CANDLE_MS) * CANDLE_MS;
  const rows = [
    ...closedCandles.filter((candle) => candle.startAt >= startAt
      && candle.endAt <= Number(currentCandle.startAt)),
    currentCandle,
  ].sort((a, b) => a.startAt - b.startAt);
  if (!rows.length || rows.some((candle, index) =>
    candle.startAt !== startAt + index * 1_000 || candle.endAt !== candle.startAt + 1_000)) return null;
  return {
    startAt,
    endAt: startAt + CANDLE_MS,
    open: rows[0].open,
    high: Math.max(...rows.map((candle) => candle.high)),
    low: Math.min(...rows.map((candle) => candle.low)),
    close: rows.at(-1).close,
    volume: rows.reduce((sum, candle) => sum + (Number(candle.volume) || 0), 0),
    source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_30S',
    sourceBars: rows.map((candle) => ({ ...candle })),
    closed: false,
  };
}

class BinanceThirtySecondCandleFeed {
  constructor(options = {}) {
    this.feed = options.secondFeed || new BinanceSecondCandleFeed({
      ...options,
      historyLimit: options.historyLimit || BinanceSecondCandleFeed.HISTORY_LIMIT,
    });
  }

  get candles() {
    return aggregateSecondCandlesTo30s(this.feed.closedCandles || []);
  }

  get updatedAt() {
    return this.feed.snapshot().lastMessageAt;
  }

  get lastSuccessAt() {
    return this.feed.snapshot().lastMessageAt;
  }

  start() {
    return this.feed.start();
  }

  stop() {
    this.feed.stop();
  }

  isFresh(now = this.feed.now?.() ?? Date.now()) {
    const snapshot = this.feed.snapshot();
    const messageAt = Number(snapshot.lastMessageAt);
    return snapshot.status === 'CONNECTED'
      && snapshot.historyStatus === 'READY'
      && Number.isFinite(messageAt)
      && messageAt <= now
      && now - messageAt <= BinanceSecondCandleFeed.MAX_MESSAGE_AGE_MS
      && this.candles.length >= MINIMUM_CANDLES;
  }

  snapshot() {
    const sourceCandles = this.candles;
    const latestClosedCandle = sourceCandles.at(-1) || null;
    const raw = this.feed.snapshot();
    const now = this.feed.now?.() ?? Date.now();
    const latestClosedCandleAgeMs = latestClosedCandle
      ? Math.max(0, now - Number(latestClosedCandle.endAt))
      : null;
    const fresh = this.isFresh(now);
    const warm = sourceCandles.length >= MINIMUM_CANDLES;
    const status = fresh ? 'READY'
      : raw.status === 'CONNECTED' && !warm ? 'WARMING'
        : raw.status === 'CONNECTED' ? 'STALE' : raw.status;
    return {
      status,
      source: 'Binance BTCUSDT 1-second klines aggregated into UTC 30-second bars',
      historySeed: 'Binance public 1-second klines REST',
      product: 'BTCUSDT',
      granularitySeconds: CANDLE_MS / 1_000,
      candleCount: sourceCandles.length,
      sourceSecondCandleCount: raw.closedCandles.length,
      latestClosedCandle,
      latestCandles: sourceCandles.slice(-6),
      currentPrice: Number.isFinite(Number(raw.price)) ? Number(raw.price) : null,
      tickAt: Number.isFinite(Number(raw.tickAt)) ? Number(raw.tickAt) : null,
      currentCandle: aggregateCurrentBar(raw.closedCandles, raw.currentCandle),
      latestClosedCandleAgeMs,
      maxMessageAgeMs: BinanceSecondCandleFeed.MAX_MESSAGE_AGE_MS,
      updatedAt: raw.lastMessageAt,
      lastSuccessAt: raw.lastMessageAt,
      lastMessageAt: raw.lastMessageAt,
      messageAgeMs: raw.messageAgeMs,
      dataFresh: fresh,
      streamStatus: raw.status,
      historyStatus: warm ? 'READY' : 'WARMING',
      reconnectCount: raw.reconnectCount,
      error: fresh ? null : raw.error || (!warm
        ? `Waiting for ${MINIMUM_CANDLES} complete 30-second BTC bars.`
        : 'Waiting for a fresh Binance one-second kline message.'),
    };
  }
}

BinanceThirtySecondCandleFeed.CANDLE_MS = CANDLE_MS;
BinanceThirtySecondCandleFeed.MINIMUM_CANDLES = MINIMUM_CANDLES;
BinanceThirtySecondCandleFeed.aggregateCurrentBar = aggregateCurrentBar;

module.exports = BinanceThirtySecondCandleFeed;
