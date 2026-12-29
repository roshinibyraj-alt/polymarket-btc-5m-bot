# Polymarket BTC 5-minute Supertrend paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- The active signal uses completed, UTC-aligned Binance BTCUSDT 10-second candles aggregated from 10 closed one-second bars, with TradingView-style Supertrend, ATR length `10`, and factor `3`.
- Wait at least `5` seconds after an eligible five-minute window opens, then follow the active 10-second Supertrend signal (`BUY` → UP; `SELL` → DOWN).
- Use a flat `$150` all-in entry budget on every window, including fees. There is no drawdown-based stake increase.
- After the five-second window delay, wait for the signal side's ask to reach `$0.35` or below, then buy that same signal side using asks at or below `$0.35`. If Supertrend changes before entry, cancel the pending side and require the new signal side to qualify again. Require enough visible depth to spend the full $150 all-in budget; do not partially fill.
- Do not sell during the window. Hold to official resolution, with no stop-loss, take-profit, or additional entry after a signal flip.
- After deployment or restart, wait for the next full five-minute window instead of entering a window already in progress.

## Signals and audit

- The dashboard shows only the active 10-second indicator, its paper account, current window, and audit history.
- `/api/state` and `/api/dashboard-state` expose the active indicator, chart candles, signal markers, active window, and position state.
- `/api/audit` preserves decision-time 10-second signal candles and their ten source bars, plus paper entry/exit fills.
- The dashboard shows the signal-following entry mapping, `$0.35` signal-side ask limit, flat `$150` stake, five-second wait, resolution-only exit, and UP/DOWN average entry prices.
- Binance BTCUSDT is not Polymarket's Chainlink settlement source. Supertrend can whipsaw in choppy markets; paper results do not guarantee live execution or profit.

## Paper ledger

Starting capital is `$10,000`. The approved reset archives the existing active paper ledger before creating the fresh account; the reset marker records the archive name and prior trade/position counts. The new active history and UP/DOWN average entry prices start empty.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, Supertrend state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window signal and trade events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
