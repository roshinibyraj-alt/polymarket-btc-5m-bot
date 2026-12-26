# Polymarket BTC 5-minute Supertrend paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- The active signal uses completed, UTC-aligned Binance BTCUSDT 30-second candles aggregated from 30 closed one-second bars, with TradingView-style Supertrend, ATR length `10`, and factor `3`.
- At each new five-minute Polymarket window, buy exactly `300` shares on the active 30-second Supertrend side (`BUY` → UP; `SELL` → DOWN). Require a fresh matching CLOB book and enough visible ask depth for the full 300-share paper FOK.
- When the opposite 30-second Supertrend marker prints inside a window, immediately sell available bids for that window's position. Retry any unsold remainder as fresh bid updates arrive. Do not enter the newly indicated side until the next five-minute window.
- Hold any shares not sold on a flip until official market resolution. No recovery sizing is used.
- After deployment or restart, wait for the next full five-minute window instead of entering a window already in progress.

## Signals and audit

- The dashboard shows only the active 30-second indicator, its paper account, current window, and audit history.
- `/api/state` and `/api/dashboard-state` expose the active indicator, chart candles, signal markers, active window, and position state.
- `/api/audit` preserves decision-time 30-second signal candles and paper entry/exit fills.
- Binance BTCUSDT is not Polymarket's Chainlink settlement source. Supertrend can whipsaw in choppy markets; paper results do not guarantee live execution or profit.

## Paper ledger

Starting capital remains `$10,000`. Removing the shadow strategy permanently deletes its shadow-only trades, open simulation position, equity samples, signals, and window audits. The active account's cash, history, open positions, and reset marker are preserved.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, Supertrend state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window signal and trade events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
