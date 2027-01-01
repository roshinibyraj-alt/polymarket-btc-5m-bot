# Polymarket BTC 5-minute cheap-side paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- Discover the active BTC 5-minute UP/DOWN market and read both CLOB books.
- Wait until 3:00 elapsed. Then open a new signal block every 15 seconds through 4:45; each block remains active until its next 15-second boundary.
- During an active block, immediately buy up to 300 shares of the cheaper side once its best ask is strictly above `$0.20` and strictly below `$0.40`. Equal asks and missing or stale quotes wait for the next fresh quote or block expiry.
- Simulate the buy as a taker order that consumes visible asks. The order requests 300 shares; thin depth can produce a partial fill. The trigger threshold applies to the best ask, so the average fill can exceed `$0.40` when the remaining size sits at higher asks.
- Use estimated market taker fees. Do not place a take-profit or stop-loss; hold filled shares until official market resolution.
- Each 15-second slot allows at most one buy, for at most eight entries per window. Persist active-slot state so quote updates and restarts do not duplicate an entry or discard a still-valid signal.

## Dashboard and audit

- The mobile-first dashboard shows live CLOB bid/ask prices, paper account performance, open positions, realized trades, and recent activity.
- `/api/state` and `/api/dashboard-state` expose the strategy, current window, quotes, account, and history-reset marker.
- `/api/audit` returns persisted per-window events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
- Paper fills and results are simulations; they do not guarantee live execution or profit.

## Paper ledger

The new strategy starts with `$10,000` and uses a dedicated ledger file. The previous 15-minute ledger remains untouched on persistent storage but is not loaded into the new strategy. This avoids importing old positions or allowing an older running container to overwrite the fresh ledger during deployment.

## Run and verify

- `npm start` starts the service; `npm test` runs the test suite.
- `/api/healthz` reports health and paper mode.
