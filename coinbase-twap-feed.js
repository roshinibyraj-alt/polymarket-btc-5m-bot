'use strict';

const STREAM_URL = 'wss://ws-feed.exchange.coinbase.com';
const PRODUCT_ID = 'BTC-USD';
const MAX_BUFFER_MS = 15 * 60_000;

class CoinbaseTwapFeed {
  constructor({
    WebSocketImpl = globalThis.WebSocket,
    now = Date.now,
    url = STREAM_URL,
    productId = PRODUCT_ID,
    windowMs = 60_000,
    maxTickAgeMs = 5_000,
  } = {}) {
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.url = url;
    this.productId = productId;
    this.windowMs = windowMs;
    this.maxTickAgeMs = maxTickAgeMs;
    this.points = [];
    this.running = false;
    this.socket = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.reconnectCount = 0;
    this.status = 'STOPPED';
    this.error = null;
    this.connectedAt = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  connect() {
    if (!this.running) return;
    if (typeof this.WebSocketImpl !== 'function') {
      this.status = 'ERROR';
      this.error = 'WebSocket is unavailable; Coinbase TWAP signals are disabled.';
      this.scheduleReconnect();
      return;
    }

    this.status = 'CONNECTING';
    this.error = null;
    try {
      const socket = new this.WebSocketImpl(this.url);
      this.socket = socket;
      socket.addEventListener('open', () => {
        if (!this.running || socket !== this.socket) return;
        socket.send(JSON.stringify({
          type: 'subscribe',
          product_ids: [this.productId],
          channels: ['matches'],
        }));
        this.status = 'CONNECTED';
        this.connectedAt = this.now();
        this.reconnectAttempt = 0;
        this.error = null;
      });
      socket.addEventListener('message', (event) => {
        if (!this.running || socket !== this.socket) return;
        this.handleMessage(event?.data);
      });
      socket.addEventListener('error', () => {
        if (socket !== this.socket) return;
        this.error = 'Coinbase public trade stream reported an error.';
        if (this.status !== 'CONNECTED') this.status = 'ERROR';
      });
      socket.addEventListener('close', () => {
        if (socket !== this.socket) return;
        this.socket = null;
        this.status = this.running ? 'DISCONNECTED' : 'STOPPED';
        if (this.running) this.scheduleReconnect();
      });
    } catch (error) {
      this.socket = null;
      this.status = 'ERROR';
      this.error = error?.message || 'Could not connect to Coinbase.';
      this.scheduleReconnect();
    }
  }

  handleMessage(raw) {
    let message;
    try {
      const text = typeof raw === 'string' ? raw : String(raw ?? '');
      message = JSON.parse(text);
    } catch {
      return false;
    }
    if (!message || message.type !== 'match' || message.product_id !== this.productId) return false;
    return this.recordTrade(Number(message.price), Date.parse(message.time), message.trade_id);
  }

  recordTrade(price, at = this.now(), tradeId = null) {
    const value = Number(price);
    const timestamp = Number(at);
    if (!(value > 0) || !Number.isFinite(timestamp) || timestamp <= 0) return false;
    const previous = this.points[this.points.length - 1];
    if (previous && timestamp < previous.at) return false;
    if (tradeId != null && previous?.tradeId === tradeId) return false;
    this.points.push({ at: timestamp, price: value, tradeId });
    const cutoff = this.now() - MAX_BUFFER_MS;
    this.points = this.points.filter((point) => point.at >= cutoff).slice(-100_000);
    return true;
  }

  priceAtOrBefore(targetAt, maxAgeMs = this.maxTickAgeMs) {
    const target = Number(targetAt);
    const maxAge = Number(maxAgeMs);
    if (!Number.isFinite(target) || !Number.isFinite(maxAge) || maxAge < 0) return null;
    for (let index = this.points.length - 1; index >= 0; index -= 1) {
      const point = this.points[index];
      if (point.at > target) continue;
      const ageMs = target - point.at;
      if (ageMs > maxAge) return null;
      return { price: point.price, at: point.at, ageMs };
    }
    return null;
  }

  twapAt(targetAt, windowMs = this.windowMs) {
    const target = Number(targetAt);
    const duration = Number(windowMs);
    if (!Number.isFinite(target) || !Number.isFinite(duration) || duration <= 0) return null;
    const start = target - duration;
    const points = this.points.filter((point) => point.at <= target);
    let seed = null;
    for (const point of points) {
      if (point.at <= start) seed = point;
      else break;
    }
    if (!seed) return null;
    const latest = points[points.length - 1];
    if (!latest || target - latest.at > this.maxTickAgeMs) return null;

    let cursor = start;
    let price = seed.price;
    let weightedPriceMs = 0;
    for (const point of points) {
      if (point.at <= start) continue;
      if (point.at > target) break;
      weightedPriceMs += price * (point.at - cursor);
      cursor = point.at;
      price = point.price;
    }
    weightedPriceMs += price * (target - cursor);
    return {
      price: weightedPriceMs / duration,
      at: target,
      windowStart: start,
      windowMs: duration,
      lastTradeAt: latest.at,
      lastTradeAgeMs: Math.max(0, target - latest.at),
      sampleCount: points.filter((point) => point.at >= start).length,
      source: 'COINBASE_BTC_USD_60S_TWAP_PROXY',
    };
  }

  snapshot() {
    const latest = this.points[this.points.length - 1] || null;
    return {
      status: this.status,
      source: 'Coinbase BTC-USD trades (proxy, not Chainlink)',
      connectedAt: this.connectedAt,
      reconnectCount: this.reconnectCount,
      sampleCount: this.points.length,
      lastTradeAt: latest?.at ?? null,
      lastTradeAgeMs: latest ? Math.max(0, this.now() - latest.at) : null,
      lastPrice: latest?.price ?? null,
      error: this.error,
    };
  }

  scheduleReconnect() {
    if (!this.running || this.reconnectTimer) return;
    const delay = Math.min(15_000, 1000 * (2 ** Math.min(this.reconnectAttempt, 4)));
    this.reconnectAttempt += 1;
    this.reconnectCount += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  stop() {
    this.running = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState < 2) {
      try { socket.close(); } catch {}
    }
    this.status = 'STOPPED';
  }
}

CoinbaseTwapFeed.constants = { STREAM_URL, PRODUCT_ID, MAX_BUFFER_MS };

module.exports = CoinbaseTwapFeed;
