# Polymarket BTC 5-minute paper bot

This service simulates one BTC Up/Down binary position per 5-minute window. It is paper-only: it does not sign transactions or submit real orders, and startup rejects `LIVE_TRADING=true`.

## Strategy

- After one minute, begin monitoring fresh best asks for UP and DOWN through the rest of the window.
- When exactly one side reaches a best ask of at least `$0.70`, place a simulated resting buy limit at `$0.70` on that side. If neither side qualifies before the window ends, skip the window. If both unexpectedly qualify, skip to avoid two-sided exposure.
- Confirm a buy only when the visible best ask reaches `$0.69` or lower. A confirmed resting-limit fill is recorded at the `$0.70` order price; visible ask depth determines whether the fill is partial or complete.
- Place a simulated resting take-profit sell at `$0.99`. Confirm it only when visible bid depth is available at `$0.99` or higher, and credit `$1.00` per filled share. No taker fees or maker rebates are applied to these modeled resting orders.
- Start with `$1,000`. The base stake is 1% of closed capital as a dollar amount, converted to shares at the `$0.70` entry limit. Reduce it to available cash if needed.
- Count filled windows that end without a take-profit. Two consecutive misses triple the current size multiplier; each later pair of misses triples it again. Unfilled windows do not count.
- A take-profit resets the consecutive-miss counter, but it does not reset the multiplier or round. Keep the round open until cumulative realized round P&L is positive and every position in that round has closed. Then reset the multiplier and calculate the next base stake from updated closed capital.
- Cancel unfilled entry orders at window end. Positions without a take-profit remain open until the market’s official resolution is available.

## Dashboard and history

The mobile-first dashboard shows cash, closed capital, realized P&L, the active round and sizing, current UP/DOWN asks, open positions, recent trades, and the closed-equity curve. It identifies the execution mode as paper-only.

The new strategy uses a separate ledger at `/data/btc-5m-limit-martingale-paper-v1.json`. At the approved strategy reset, the prior active ledger is archived before the new `$1,000` paper ledger is initialized. The dashboard displays archive counts when available.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` provides the current paper state, and `/api/healthz` reports service health.

The bot uses Polymarket's public Gamma/CLOB market and order-book data for market discovery, visible-book fill simulation, and final settlement checks. No wallet credentials are required.
