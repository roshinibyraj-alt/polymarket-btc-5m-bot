# Polymarket BTC 5-minute momentum paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Momentum strategy

- Collect paired Polymarket UP/DOWN book quotes and Binance BTCUSDT prices throughout each five-minute window. Require fresh quotes and a fresh Binance feed.
- Wait for 30 seconds of paired samples before evaluating entries.
- Average each rolling group of five consecutive paired UP/DOWN midpoint ticks. Use the latest five-tick mean to classify a lagging token below `$0.40` and a leader above `$0.60`.
- Fit the lagging-minus-leading price gap over the rolling five-tick averages across the window. Require the accumulated slope and the latest 30-second slope to point toward a crossover. Entry ask and depth checks still use the live book, not the average.
- Scale the slope by how well the latest 30 seconds persist relative to the accumulated in-window trend. Project the remaining movement with a 60-second half-life so momentum decays instead of continuing linearly forever.
- Use Binance BTCUSDT's return from window open through the current evaluation as a direction check. If the BTC move is at least `0.01%` against the candidate side, skip the entry; smaller moves are treated as neutral.
- Enter at most once per window, only when the projected lagging-side gap overtakes the current leader before the five-minute close. The lagging side's best ask must still be below `$0.40`.
- Use a `$100` all-in paper market FOK, including modeled fees. Require visible asks for the full amount; do not partially fill.
- Do not use a recovery ladder, take-profit, or stop-loss. Hold to official market resolution.

## Signals and audit

- `/api/state` and `/api/dashboard-state` expose the current lagging/leading sides, current gap, accumulated and recent slopes, persistence factor, decayed projection, estimated crossover time, Binance BTC direction, and skip reason.
- `/api/audit` includes the paired UP/DOWN quote samples collected throughout each window, plus evaluation and entry evidence.
- Binance BTCUSDT is a reference signal, not Polymarket's Chainlink settlement source. Paper projections and fills do not guarantee live execution or results.

## Paper ledger

Starting capital is `$10,000`. The accepted reset archives the previous ledger before starting the new strategy. The reset is one-time and count-guarded: the service holds without changing data if the previous strategy, reset marker, closed-trade count, or open-position count differs from the confirmed state.

## Run and verify

- `npm start` starts the service; `npm test` runs the suite.
- `/api/healthz` reports health and paper mode.
- `/api/state` and `/api/dashboard-state` return strategy, books, momentum state, ledger, open positions, current window, and reset marker.
- `/api/audit` returns persisted per-window quote samples and momentum evaluations.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
