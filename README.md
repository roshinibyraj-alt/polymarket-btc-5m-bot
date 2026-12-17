# Polymarket BTC 5-minute Tail Sweeper

This service runs a paper-only implementation of the Tail Sweeper strategy for BTC Up/Down 5-minute markets. It does not sign transactions or send live orders, and it rejects startup when `LIVE_TRADING=true`.

## Strategy

- At 120, 60, and 30 seconds before each 5-minute market ends, independently compare the current rolling 60-second BTC-USD TWAP with the 60-second TWAP at the market's start.
- Choose UP when the current TWAP is equal to or above the opening TWAP; choose DOWN when it is below. Each checkpoint may choose a different side.
- Sweep visible Polymarket asks as a simulated taker entry, with a maximum all-in budget of `$25` per checkpoint, including the market's taker fee. The three checkpoints can use up to `$75` per window, subject to available paper cash and visible depth.
- Hold every filled position to the market's official resolution. There is no take-profit, stop-loss, martingale, or side cancellation.
- If a fresh TWAP, supported market, or executable ask is missing at a checkpoint, record a skip rather than substituting a different price source.
- Read the market's fee schedule from Gamma when available and apply `shares × fee rate × price × (1 - price)` to each simulated fill.

## Signal source and limitation

The service uses Coinbase BTC-USD trade ticks to calculate a rolling time-weighted average. That is an explicitly labeled proxy, not the Chainlink TWAP Polymarket uses to settle. The bot requires the target market metadata to describe Chainlink 60-second TWAP settlement, and it shows the proxy source in the dashboard. It skips a checkpoint if the opening or current proxy TWAP is unavailable or stale.

## Dashboard and paper history

The mobile-first dashboard shows cash and realized results first, the active market's UP/DOWN asks and TWAP comparison, checkpoint decisions, open positions, settled trades, entry fees, and the settled-equity curve.

The starting paper capital remains `$1,000`. The new ledger is `/data/btc-5m-tail-sweeper-paper-v1.json`. On first startup, the previous limit/martingale ledger is copied to an archive and a fresh ledger is created. Later restarts reuse the Tail Sweeper ledger and do not reset it again.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` returns paper state; `/api/healthz` reports service health.

The bot uses public Polymarket Gamma/CLOB endpoints for market discovery, order-book fills, and official settlement. Coinbase's public BTC-USD trade stream provides the labeled proxy signal data.
