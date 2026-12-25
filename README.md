# Polymarket BTC 5-minute momentum paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Momentum strategy

- Collect Binance BTCUSDT spot updates during each five-minute window. Require a fresh Binance feed.
- Wait 30 seconds after the window opens before evaluating entries.
- Compare the mean of the latest five distinct Binance spot updates with the preceding five. A rising mean selects UP; a falling mean selects DOWN; an exactly flat comparison does not trigger.
- Use the selected side's current Polymarket best ask only as the price gate; it must be below `$0.50`. Polymarket midpoint movement, token-price slopes, crossover projections, and candle colors do not affect the signal.
- Require a fresh candidate-side order book for execution.
- Each side may enter multiple times in a window, one `$100` all-in paper market FOK per qualifying signal. After an entry, that side must stop qualifying because its Binance direction changes or its ask reaches `$0.50` or higher, then qualify again before re-entry. Require visible asks for the full amount; do not partially fill.
- Do not use a recovery ladder, take-profit, or stop-loss. Hold to official market resolution.

## Signals and audit

- `/api/state` and `/api/dashboard-state` expose the latest and previous Binance five-tick means, mean direction, candidate side, live candidate ask, per-side re-entry latches, and skip reason.
- `/api/audit` includes decision-time Binance spot ticks and timestamps, any fresh UP/DOWN quotes observed with those samples, and entry evidence.
- Binance BTCUSDT is a reference signal, not Polymarket's Chainlink settlement source. Paper fills do not guarantee live execution or results.

## Paper ledger

Starting capital is `$10,000`. The accepted reset archives the previous ledger before starting the new strategy. The reset is one-time and count-guarded: the service holds without changing data if the previous strategy, reset marker, closed-trade count, or open-position count differs from the confirmed state.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, momentum state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window Binance samples and momentum evaluations.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
