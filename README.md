# Polymarket BTC 5-minute Supertrend paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- The active signal uses completed, UTC-aligned Binance BTCUSDT 30-second candles aggregated from 30 closed one-second bars, with TradingView-style Supertrend, ATR length `10`, and factor `3`.
- Wait at least `5` seconds after an eligible five-minute window opens, then make one initial paper entry on the active 30-second Supertrend side (`BUY` → UP; `SELL` → DOWN).
- The initial order uses `$150` total including fees. Every visible ask used must be at or below `$0.50`; require enough depth to use the full budget rather than making a partial entry. If the signal or qualifying depth is unavailable, keep waiting while the signal remains active.
- Do not sell or add positions after an intra-window signal change. Keep the initial position open through the five-minute window and settle at official market resolution. No recovery entries or extra profit target are used.
- After deployment or restart, wait for the next full five-minute window instead of entering a window already in progress.

## Signals and audit

- The dashboard shows only the active 30-second indicator, its paper account, current window, and audit history.
- `/api/state` and `/api/dashboard-state` expose the active indicator, chart candles, signal markers, active window, and position state.
- `/api/audit` preserves decision-time 30-second signal candles and paper entry/exit fills.
- The dashboard shows the `$150` all-in budget, `$0.50` initial cap, five-second wait, and resolution-only position handling. Existing historical records remain available.
- Binance BTCUSDT is not Polymarket's Chainlink settlement source. Supertrend can whipsaw in choppy markets; paper results do not guarantee live execution or profit.

## Paper ledger

Starting capital remains `$10,000`. Removing the shadow strategy permanently deletes its shadow-only trades, open simulation position, equity samples, signals, and window audits. The active account's cash, history, open positions, and reset marker are preserved.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, Supertrend state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window signal and trade events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
