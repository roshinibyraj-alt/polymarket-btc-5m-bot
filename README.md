# Polymarket BTC 5-minute Supertrend paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- The active signal uses completed, UTC-aligned Binance BTCUSDT 10-second candles aggregated from 10 closed one-second bars, with TradingView-style Supertrend, ATR length `10`, and factor `3`.
- Wait at least `5` seconds after an eligible five-minute window opens, then buy opposite the active 10-second Supertrend signal (`BUY` → DOWN; `SELL` → UP).
- Use a `$150` all-in entry budget by default. Track the realized paper-balance high-water mark; when realized balance is at least `$400` below that peak, use `$300` all-in per entry until balance recovers to the peak, then return to `$150`.
- After the five-second window delay, wait for the active Supertrend signal side's ask to reach `$0.35` or below, then arm the opposite side and wait for its ask to reach `$0.70` or below. If Supertrend changes before entry, cancel that pending side and require the new signal side to qualify again. Use only asks at or below `$0.70`; if full visible depth cannot spend the active all-in budget including fees, keep waiting without a partial entry.
- Stop by selling at available bids when the bought side's best bid reaches `$0.30`; otherwise hold to official resolution. Do not sell or add positions after a signal change, and do not use recovery entries or an extra profit target.
- After deployment or restart, wait for the next full five-minute window instead of entering a window already in progress.

## Signals and audit

- The dashboard shows only the active 10-second indicator, its paper account, current window, and audit history.
- `/api/state` and `/api/dashboard-state` expose the active indicator, chart candles, signal markers, active window, and position state.
- `/api/audit` preserves decision-time 10-second signal candles and their ten source bars, plus paper entry/exit fills.
- The dashboard shows the opposite signal-to-entry mapping, `$0.35` signal-side trigger, `$0.70` opposite-side ask cap, the current `$150`/`$300` all-in stake mode and high-water mark, five-second wait, stop, and UP/DOWN average entry prices.
- Binance BTCUSDT is not Polymarket's Chainlink settlement source. Supertrend can whipsaw in choppy markets; paper results do not guarantee live execution or profit.

## Paper ledger

Starting capital is `$10,000`. The approved reset archives the existing active paper ledger before creating the fresh account; the reset marker records the archive name and prior trade/position counts. The new active history and UP/DOWN average entry prices start empty.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, Supertrend state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window signal and trade events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
