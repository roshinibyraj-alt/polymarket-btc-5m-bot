# Polymarket BTC 5-minute Directional Indicator

This service runs a paper-only, Binance-informed directional indicator for Polymarket BTC Up/Down 5-minute markets. It does not sign transactions or send live orders, and it rejects startup when `LIVE_TRADING=true`.

## Strategy

- The weighted indicator approximates the published TradingView description using Binance BTCUSDT trade and candle data. It selects the higher-scoring direction.
- Enter only when the conservative modeled probability exceeds the visible CLOB ask plus the market fee and a five-point uncertainty haircut.
- Each fresh directional side change can trigger once, with an independent limit of five UP entries and five DOWN entries per five-minute window. Brief no-signal gaps and edge fluctuations do not retrigger the same side.
- There is no separate `$0.10` entry-price floor; the probability, fee, fresh-quote, and depth checks still apply.
- Each trigger's all-in spend cap, including fees, is sized from the previous closed Coinbase BTC-USD five-minute candle: green gives UP `$100` and DOWN `$50`; red reverses those caps. A doji or unavailable/misaligned candle keeps both sides at the original `$50` cap. Available cash and visible positive-edge ask depth can reduce the fill.
- Hold positions to official market settlement. No wallet or live order is used.

## Signal source and limitation

Polymarket's exact-window Chainlink price-to-beat reference supplies the official opening value. Binance BTCUSDT spot and volume are movement proxies, not Chainlink settlement ticks. This is an approximation of the TradingView description, not an exact Pine Script port or a proven profitable model.

## Dashboard and paper history

The mobile-first dashboard shows settled balance, realized P&L, the current indicator and UP/DOWN CLOB asks, open positions, settled trades, and the paper-equity curve.

The target starts at `$10,000`. Railway stores its active ledger at `/data/btc-5m-directional-indicator-paper-v1.json`. On a deliberate reset, the previous target ledger is copied to an archive and a fresh `$10,000` ledger is created. Later restarts restore the new ledger without resetting it.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/dashboard-state` return paper state; `/api/healthz` reports service health.

The bot uses public Polymarket Gamma/CLOB endpoints for market discovery, order-book fills, fee data, and official settlement. Binance public BTCUSDT trades and one-minute candles provide the labeled proxy signal data; Coinbase's public BTC-USD five-minute candles affect stake size only, not direction or entry eligibility.
