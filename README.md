# Polymarket BTC 5-minute Supertrend paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- The active signal uses completed, UTC-aligned Binance BTCUSDT 10-second candles aggregated from 10 closed one-second bars, with TradingView-style Supertrend, ATR length `10`, and factor `3`.
- Wait at least `5` seconds after an eligible five-minute window opens, then buy opposite the active 10-second Supertrend signal (`BUY` → DOWN; `SELL` → UP).
- The initial order buys the side opposite the active Supertrend signal, uses `$150` total including fees, and only consumes asks strictly below `$0.30`. Require enough fresh visible depth below that cap to fill the full budget; do not partially fill or sweep above the cap. If the opposite side or qualifying depth is unavailable, keep waiting until the five-minute window ends.
- Do not sell or add positions after an intra-window signal change. Keep the initial position open through the five-minute window and settle at official market resolution. No recovery entries or extra profit target are used.
- After deployment or restart, wait for the next full five-minute window instead of entering a window already in progress.

## Signals and audit

- The dashboard shows only the active 10-second indicator, its paper account, current window, and audit history.
- `/api/state` and `/api/dashboard-state` expose the active indicator, chart candles, signal markers, active window, and position state.
- `/api/audit` preserves decision-time 10-second signal candles and their ten source bars, plus paper entry/exit fills.
- The dashboard shows the opposite signal-to-entry mapping, `$150` all-in budget, strict `<$0.30` ask cap, five-second wait, UP/DOWN average entry prices, and resolution-only position handling.
- Binance BTCUSDT is not Polymarket's Chainlink settlement source. Supertrend can whipsaw in choppy markets; paper results do not guarantee live execution or profit.

## Paper ledger

Starting capital is `$10,000`. The approved reset archives the existing active paper ledger before creating the fresh account; the reset marker records the archive name and prior trade/position counts. The new active history and UP/DOWN average entry prices start empty.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, Supertrend state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window signal and trade events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
