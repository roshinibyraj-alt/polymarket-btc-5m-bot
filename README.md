# Polymarket BTC 5-minute Supertrend paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- The active signal uses completed, UTC-aligned Binance BTCUSDT 30-second candles aggregated from 30 closed one-second bars, with TradingView-style Supertrend, ATR length `10`, and factor `3`.
- For the first entry in an eligible five-minute window, buy exactly `300` shares on the active 30-second Supertrend side (`BUY` → UP; `SELL` → DOWN) only when all shares can be paper-filled at or below `$0.40`. If the signalled side is above `$0.40`, wait for its ask to fall while the signal remains active.
- Never sell positions because of an intra-window signal change. On each new opposite 30-second signal, calculate a recovery buy on that side without the `$0.40` cap. The size targets the current window's modeled deficit if the new side wins at resolution.
- Keep all positions open through the five-minute window and settle them at official market resolution. Recovery entries require enough fresh visible ask depth and paper cash to meet the full modeled target; when the projected window P&L is already nonnegative for that outcome, no additional recovery stake is needed. There is no extra profit target.
- After deployment or restart, wait for the next full five-minute window instead of entering a window already in progress.

## Signals and audit

- The dashboard shows only the active 30-second indicator, its paper account, current window, and audit history.
- `/api/state` and `/api/dashboard-state` expose the active indicator, chart candles, signal markers, active window, and position state.
- `/api/audit` preserves decision-time 30-second signal candles and paper entry/exit fills.
- Dashboard audit rows label initial versus recovery entries and include the recovery target and modeled window result.
- Binance BTCUSDT is not Polymarket's Chainlink settlement source. Supertrend can whipsaw in choppy markets; paper results do not guarantee live execution or profit.

## Paper ledger

Starting capital remains `$10,000`. Removing the shadow strategy permanently deletes its shadow-only trades, open simulation position, equity samples, signals, and window audits. The active account's cash, history, open positions, and reset marker are preserved.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, Supertrend state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window signal and trade events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
