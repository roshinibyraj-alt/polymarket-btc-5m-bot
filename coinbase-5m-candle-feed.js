'use strict';

const API_URL = 'https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=300';
const CANDLE_MS = 5 * 60_000;

function parseCandle(row) {
  if (!Array.isArray(row) || row.length < 6) return null;
  const startSeconds = Number(row[0]);
  const low = Number(row[1]);
  const high = Number(row[2]);
  const open = Number(row[3]);
  const close = Number(row[4]);
  const volume = Number(row[5]);
  if (!Number.isSafeInteger(startSeconds) || startSeconds <= 0
    || ![low, high, open, close, volume].every(Number.isFinite)
    || low <= 0 || high < low || open <= 0 || close <= 0 || volume < 0
    || open < low || open > high || close < low || close > high) return null;
  const startAt = startSeconds * 1000;
  return {
    startAt,
    endAt: startAt + CANDLE_MS,
    open,
    high,
    low,
    close,
    volume,
    color: close > open ? 'GREEN' : close < open ? 'RED' : 'DOJI',
    source: 'COINBASE_BTC_USD_5M_CLOSED_CANDLE',
  };
}

class CoinbaseFiveMinuteCandleFeed {
  constructor({
    fetchImpl = globalThis.fetch,
    now = Date.now,
    url = API_URL,
    pollIntervalMs = 15_000,
    closeDelayMs = 1_000,
    alignmentToleranceMs = 15_000,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.url = url;
    this.pollIntervalMs = pollIntervalMs;
    this.closeDelayMs = closeDelayMs;
    this.alignmentToleranceMs = alignmentToleranceMs;
    this.candles = [];
    this.running = false;
    this.timer = null;
    this.refreshPromise = null;
    this.status = 'WAITING';
    this.error = null;
    this.updatedAt = null;
    this.lastSuccessAt = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.refresh().catch(() => {});
    this.timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  async refresh() {
    if (this.refreshPromise) return this.refreshPromise;
    if (typeof this.fetchImpl !== 'function') {
      this.status = 'UNAVAILABLE';
      this.error = 'Fetch is unavailable for Coinbase candles.';
      return null;
    }
    this.status = this.candles.length ? this.status : 'CONNECTING';
    this.refreshPromise = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      timeout.unref?.();
      try {
        const response = await this.fetchImpl(this.url, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!response?.ok) {
          throw new Error(`Coinbase candle endpoint returned HTTP ${response?.status ?? 'error'}.`);
        }
        const rows = await response.json();
        if (!Array.isArray(rows)) throw new Error('Coinbase candle response was not an array.');
        const closedBefore = this.now() - this.closeDelayMs;
        const candles = rows.map(parseCandle).filter((candle) =>
          candle && candle.endAt <= closedBefore)
          .sort((a, b) => a.startAt - b.startAt);
        this.candles = candles.slice(-100);
        this.status = this.candles.length ? 'READY' : 'WAITING_FOR_CLOSED_CANDLE';
        this.error = null;
        this.updatedAt = this.now();
        this.lastSuccessAt = this.updatedAt;
        return this.candles;
      } catch (error) {
        this.status = this.candles.length ? 'STALE' : 'UNAVAILABLE';
        this.error = String(error?.message || error).slice(0, 180);
        return null;
      } finally {
        clearTimeout(timeout);
        this.refreshPromise = null;
      }
    })();
    return this.refreshPromise;
  }

  previousClosedCandleBefore(windowStart) {
    const target = Number(windowStart);
    if (!Number.isFinite(target) || target <= 0) return null;
    const candle = [...this.candles].reverse().find((item) => item.endAt <= target);
    if (!candle || target - candle.endAt > this.alignmentToleranceMs) return null;
    return { ...candle };
  }

  snapshot() {
    const latest = this.candles.at(-1) || null;
    return {
      status: this.status,
      source: 'Coinbase BTC-USD 5-minute REST candles',
      granularitySeconds: 300,
      candleCount: this.candles.length,
      latestClosedCandle: latest ? { ...latest } : null,
      updatedAt: this.updatedAt,
      lastSuccessAt: this.lastSuccessAt,
      error: this.error,
    };
  }

  stop() {
    this.running = false;
    clearInterval(this.timer);
    this.timer = null;
  }
}

CoinbaseFiveMinuteCandleFeed.constants = { API_URL, CANDLE_MS };
CoinbaseFiveMinuteCandleFeed.parseCandle = parseCandle;

module.exports = CoinbaseFiveMinuteCandleFeed;
