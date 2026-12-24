'use strict';

const API_URL = 'https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60';
const CANDLE_MS = 60_000;
const MAX_CANDLES = 300;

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
    source: 'COINBASE_BTC_USD_1M_CLOSED_CANDLE',
  };
}

class CoinbaseOneMinuteCandleFeed {
  constructor({
    fetchImpl = globalThis.fetch,
    now = Date.now,
    url = API_URL,
    pollIntervalMs = 5000,
    closeDelayMs = 1500,
    maxDataAgeMs = 20_000,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.url = url;
    this.pollIntervalMs = pollIntervalMs;
    this.closeDelayMs = closeDelayMs;
    this.maxDataAgeMs = maxDataAgeMs;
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
    this.timer = setInterval(() => this.refresh().catch(() => {}), this.pollIntervalMs);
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
      const timeout = setTimeout(() => controller.abort(), 4000);
      timeout.unref?.();
      try {
        const response = await this.fetchImpl(this.url, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!response?.ok) {
          throw new Error(`Coinbase 1-minute candle endpoint returned HTTP ${response?.status ?? 'error'}.`);
        }
        const rows = await response.json();
        if (!Array.isArray(rows)) throw new Error('Coinbase candle response was not an array.');
        const closedBefore = this.now() - this.closeDelayMs;
        this.candles = rows.map(parseCandle)
          .filter((candle) => candle && candle.endAt <= closedBefore)
          .sort((a, b) => a.startAt - b.startAt)
          .slice(-MAX_CANDLES);
        this.status = this.candles.length >= 2 ? 'READY' : 'WAITING_FOR_CLOSED_CANDLES';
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

  isFresh(now = this.now()) {
    return this.status === 'READY'
      && Number.isFinite(this.lastSuccessAt)
      && this.lastSuccessAt <= now
      && now - this.lastSuccessAt <= this.maxDataAgeMs
      && this.candles.length >= 2;
  }

  snapshot() {
    const fresh = this.isFresh();
    const latestClosed = this.candles.at(-1) || null;
    return {
      status: fresh ? 'READY' : this.candles.length ? 'STALE' : this.status,
      source: 'Coinbase BTC-USD 1-minute REST candles',
      product: 'BTC-USD',
      granularitySeconds: 60,
      candleCount: this.candles.length,
      latestClosedCandle: latestClosed ? { ...latestClosed } : null,
      latestCandles: this.candles.slice(-3).map((candle) => ({ ...candle })),
      updatedAt: this.updatedAt,
      lastSuccessAt: this.lastSuccessAt,
      dataFresh: fresh,
      error: this.error,
    };
  }

  stop() {
    this.running = false;
    clearInterval(this.timer);
    this.timer = null;
  }
}

CoinbaseOneMinuteCandleFeed.constants = { API_URL, CANDLE_MS, MAX_CANDLES };
CoinbaseOneMinuteCandleFeed.parseCandle = parseCandle;

module.exports = CoinbaseOneMinuteCandleFeed;
