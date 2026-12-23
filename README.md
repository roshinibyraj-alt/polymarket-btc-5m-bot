# Polymarket BTC 5-minute Directional Indicator

This service runs a paper-only, Binance-informed directional indicator for Polymarket BTC Up/Down 5-minute markets. It does not sign transactions or send live orders, and it rejects startup when `LIVE_TRADING=true`.

## Strategy

- The weighted indicator approximates the published TradingView description using Binance BTCUSDT trade and candle data. It selects the higher-scoring direction.
- Enter only when the conservative modeled probability exceeds the visible CLOB ask plus the market fee and a five-point uncertainty haircut.
- Each fresh directional side change can trigger once, with an independent limit of five UP entries and five DOWN entries per five-minute window. Brief no-signal gaps and edge fluctuations do not retrigger the same side.
- There is no separate `$0.10` entry-price floor; the probability, fee, fresh-quote, and depth checks still apply.
- Each eligible UP or DOWN entry targets the full share quantity affordable under the same flat `$50` total-cost cap, including fees. It is all-or-none: if the complete target cannot fill within visible positive-edge depth and the cap, the entry is skipped with no partial position.
- Hold positions to official market settlement. No wallet or live order is used.

## Signal source and limitation

Polymarket's exact-window Chainlink price-to-beat reference supplies the official opening value. Binance BTCUSDT spot and volume are movement proxies, not Chainlink settlement ticks. This is an approximation of the TradingView description, not an exact Pine Script port or a proven profitable model.

## Dashboard and paper history

The mobile-first dashboard shows settled balance, realized P&L, the current indicator and UP/DOWN CLOB asks, open positions, settled trades, and the paper-equity curve.

The target starts at `$10,000`. Railway stores its active ledger at `/data/btc-5m-directional-indicator-paper-v1.json`. The flat-$50 reset marker performs a one-time permanent clear of the active ledger and known legacy archives, then starts a fresh `$10,000` paper ledger. Later releases and restarts preserve that ledger.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/dashboard-state` return paper state; `/api/healthz` reports service health.

The bot uses public Polymarket Gamma/CLOB endpoints for market discovery, order-book fills, fee data, and official settlement. Binance public BTCUSDT trades and one-minute candles provide the labeled proxy signal data. Coinbase candles no longer affect sizing or entry eligibility.
