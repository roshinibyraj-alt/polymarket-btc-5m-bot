# Polymarket BTC 5-minute independent-side paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- UP and DOWN are evaluated independently from live Polymarket CLOB books. The strategy does not use a BTC spot feed or directional indicator.
- On a side without an active recovery cycle, buy exactly 50 shares when its best ask is between `$0.70` and `$0.72`, inclusive.
- Each side can re-enter when it qualifies again, after its previous position on that side has closed.
- Sell available visible bids when that position side's best bid reaches `$0.50` or lower.
- At `4:30` elapsed in the five-minute window, stop new entries. Sell any open position whose best bid is below `$0.90`, regardless of profit or loss. Positions at or above `$0.90` remain for settlement, but the bot keeps checking and sells if the bid later falls below `$0.90`.
- Track recovery separately for UP and DOWN. After a stop, size that side's next entry to cover its remaining stopped losses plus `$10` net if the position wins and settles at `$1.00`, accounting for estimated entry fees and the visible ask ladder. Later realized wins reduce the required recovery shares; further losses increase them. Require enough visible depth and paper cash for the entire calculated order; never partially enter. Recovery sizing does not guarantee the position will win or reach settlement.

## Dashboard and audit

- The mobile-first dashboard shows live CLOB bid/ask prices, per-side entry state, current-window entry counts, open positions, recovery progress, cutoff timing, paper P&L, and recent trade history.
- `/api/state` and `/api/dashboard-state` expose the active strategy, CLOB prices, account, current window, and reset marker.
- `/api/audit` returns persisted per-window entry, exit, and recovery events.
- `/api/live-quotes` returns fresh Polymarket CLOB book summaries.
- The paper simulator uses visible book depth and estimates fees. Simulated fills and returns do not guarantee live execution or profit.

## Paper ledger

Starting capital is `$10,000`. The approved reset archives the existing active paper ledger before creating a fresh account. The archive retains all prior trades and positions; the new history and per-side recovery state start empty.

## Run and verify

- `npm start` starts the service; `npm test` runs the test suite.
- `/api/healthz` reports health and paper mode.
