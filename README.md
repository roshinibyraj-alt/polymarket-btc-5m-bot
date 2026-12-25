# Polymarket BTC 5-minute Supertrend paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- Calculate TradingView-style Supertrend from complete UTC-aligned three-minute candles aggregated from Binance BTCUSDT one-minute OHLC bars, using ATR length `10` and factor `3`.
- At each new five-minute Polymarket window, buy exactly `300` shares on the active Supertrend side (`BUY` → UP; `SELL` → DOWN). Require a fresh matching CLOB book and enough visible ask depth for the full 300-share paper FOK.
- When the opposite Supertrend marker prints inside a window, immediately sell available bids for that window's position. Retry any unsold remainder as fresh bid updates arrive. Do not enter the newly indicated side until the next five-minute window.
- Hold any shares not sold on a flip until official market resolution. No recovery sizing is used.
- After deployment or restart, wait for the next full five-minute window instead of entering a window already in progress.

## Signals and audit

- The dashboard plots three-minute candles, the Supertrend line, and BUY/SELL flip markers. Marker details include timestamp, aggregated OHLC, the three exact source bars, ATR, band values, and source metadata.
- `/api/state` and `/api/dashboard-state` expose the current indicator, chart candles, signal markers, active window, and position state.
- `/api/audit` preserves decision-time signal candles and paper entry/exit fills.
- Binance BTCUSDT is not Polymarket's Chainlink settlement source. Supertrend can whipsaw in choppy markets; paper results do not guarantee live execution or profit.

## Paper ledger

Starting capital is `$10,000`. This release uses a one-time permanent clear of the previously confirmed paper ledger. It is count-guarded: the service holds without changing data if the previous strategy, reset marker, closed-trade count, or open-position count differs from the confirmed state.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, Supertrend state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window signal and trade events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
