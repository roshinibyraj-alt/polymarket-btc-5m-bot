# Polymarket BTC 5-minute Coinbase candle-pattern paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- Watch BTC 5-minute UP/DOWN markets.
- Read closed Coinbase BTC-USD 1-minute candles from the public REST endpoint. An unfinished candle, stale response, missing candle, or doji cannot create a signal.
- On each newly closed candle while a Polymarket 5-minute window is open, evaluate its last two and three candle colors:
  - `RED → GREEN` or `RED → RED → GREEN` signals UP.
  - `GREEN → RED` or `GREEN → GREEN → RED` signals DOWN.
- The two-candle and three-candle patterns are independent. When both match the same candle close, both create their own trigger and can each fill if the corresponding ask and depth conditions are met.
- Block signal creation and entry when the source candle is more than 90 seconds past its close. The dashboard reports the latest closed candle's age, and the audit records blocked stale-candle matches.
- Each pattern signal may fill once while current (until the next 1-minute candle closes or the 5-minute market ends), and only when the matching Polymarket best ask is strictly below `$0.30`.
- Each signal requests up to `$200` total spend, including modeled taker fees. The paper bot fill-or-kill sweeps only visible asks below `$0.30`. It fills only when the full budget is available; otherwise the signal waits for visible depth until it expires. It does not sweep asks at `$0.30` or higher.
- No entry-count or intrawindow time cutoff applies. Distinct closed-candle patterns can trigger separate positions; UP and DOWN signals are independent.
- There is no intrawindow stop-loss or take-profit. Positions remain open to official market resolution and settle at `$1/share` for the winning side or `$0/share` otherwise, less entry fees.

## Data and accounting limits

- Coinbase BTC-USD candles are a reference signal source, not Polymarket's Chainlink settlement feed.
- The dashboard shows recent closed one-minute candles as green/red directional marks, plus Coinbase feed status, signal timestamps/status, Polymarket asks, entries, paper fills, and window audit.
- The `$200` all-in value is a maximum paper-order budget, not a guaranteed fill. Fees use the market's reported fee schedule. The simulation uses visible book depth and cannot guarantee live execution.
- Positions and resolved P&L are paper records, not evidence of future profitability.

## Paper ledger

Starting capital is `$10,000`. The persistent ledger remains at `/data/btc-5m-ask-drop-50sh-paper-v1.json` so the migration can safely recognize and clear the currently deployed paper strategy's state.

This release permanently clears the previous ask-drop strategy ledger and starts a new `$10,000` ledger. It does not archive prior history or preserve old open positions. The reset approval is one-time and idempotent:

```
PAPER_RESET_APPROVAL=polymarket-btc5m-coinbase-1m-pattern-under30-200-allin-reset-20261224-v1
```

- Only the previous strategy ID and reset marker recorded in `clob-dip-strategy-bot.js` are eligible for this clear. Unknown strategy state, unreadable files, or an unexpected marker cause the service to hold without writing or trading.
- The fresh ledger and new reset marker are written before market scanning. The old ledger side files are permanently deleted, and the marker prevents a later restart from clearing the new ledger again.
- Shadow-comparison state is removed with the old ledger; this strategy does not maintain shadow variants.

## Run and verify

- `npm start` starts the service; `npm test` runs the test suite.
- `/api/healthz`: health and paper mode.
- `/api/state` and `/api/dashboard-state`: strategy, Coinbase feed, ledger, open positions, current window, signals, and reset marker.
- `/api/audit`: signal and fill audit by window.
- `/api/live-quotes`: fresh Polymarket CLOB book summaries.
