# Polymarket BTC 5-minute Supertrend paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- The active signal uses completed, UTC-aligned Binance BTCUSDT 10-second candles aggregated from 10 closed one-second bars, with TradingView-style Supertrend, ATR length `10`, and factor `3`.
- Wait at least `5` seconds after an eligible five-minute window opens.
- When the signal side's best ask reaches `$0.35` or below, arm the opposite side (`BUY` → DOWN; `SELL` → UP). Buy exactly `300` shares of that opposite side only when its ask is at or below `$0.55`. If Supertrend changes before entry, cancel the pending side and require the new signal side to qualify again.
- Require full visible depth for all `300` shares and enough paper cash to cover actual fill cost plus fees. Do not partially fill. The dollar cost varies with the executed ask prices; the share size stays flat.
- After entry, ignore Supertrend flips. Sell available visible bids if the held side's best bid reaches or falls below `$0.30`; otherwise hold to official resolution.
- After deployment or restart, wait for the next full five-minute window instead of entering a window already in progress.

## Signals and audit

- The dashboard shows only the active 10-second indicator, its paper account, current window, and audit history.
- `/api/state` and `/api/dashboard-state` expose the active indicator, chart candles, signal markers, active window, and position state.
- `/api/audit` preserves decision-time 10-second signal candles and their ten source bars, plus paper entry/exit fills.
- The dashboard shows the opposite-side entry mapping, `$0.35` signal-side trigger, `$0.55` opposite-side ask cap, flat `300`-share size, `$0.30` stop, and UP/DOWN average entry prices.
- Binance BTCUSDT is not Polymarket's Chainlink settlement source. Supertrend can whipsaw in choppy markets; paper results do not guarantee live execution or profit.

## Paper ledger

Starting capital is `$10,000`. The approved reset archives the existing active paper ledger before creating the fresh account; the reset marker records the archive name and prior trade/position counts. The new active history and UP/DOWN average entry prices start empty.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, Supertrend state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window signal and trade events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
