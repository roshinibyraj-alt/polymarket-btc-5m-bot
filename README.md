# Polymarket BTC 5-minute Binance side-reversed paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- Watch BTC 5-minute UP/DOWN markets.
- Use the Binance BTCUSDT 1-minute kline WebSocket for live candle updates. Binance's public REST kline endpoint only seeds recent closed candles on startup.
- In each Polymarket 5-minute window, only the first and second 1-minute candle closes can trigger independently: a GREEN candle buys UP, a RED candle buys DOWN, and a doji does not trigger. For example, two green closes can trigger UP twice; a green first close followed by a red second close can trigger UP then DOWN.
- Block signal creation and entry when the source candle is more than 90 seconds past its close. The dashboard reports WebSocket health and the latest closed candle's age; the audit records the exact source candle and blocked stale matches.
- Each eligible candle signal may fill once while current (until the next 1-minute candle closes or the 5-minute market ends), with no ask-price ceiling.
- Each eligible candle requests up to `$200` total spend, including modeled taker fees. There is no Polymarket entry-price filter. The paper bot fill-or-kill sweeps visible asks at any price, and fills only when the full budget is available; otherwise the signal waits for enough visible depth until it expires.
- Candle #1 and #2 are independent opportunities; each can create at most one trigger in its window.
- There is no intrawindow stop-loss or take-profit. Positions remain open to official market resolution and settle at `$1/share` for the winning side or `$0/share` otherwise, less entry fees.

## Data and accounting limits

- Binance BTCUSDT candles are a reference signal source, not Polymarket's Chainlink settlement feed.
- The dashboard shows recent closed one-minute candles as green/red directional marks, Binance WebSocket health, signal timestamps/status, Polymarket asks, entries, paper fills, and window audit.
- The `$200` all-in value is a maximum paper-order budget, not a guaranteed fill. Fees use the market's reported fee schedule. The simulation uses visible book depth and cannot guarantee live execution.
- Positions and resolved P&L are paper records, not evidence of future profitability.

## Paper ledger

Starting capital is `$10,000`. The active persistent ledger remains at `/data/btc-5m-ask-drop-50sh-paper-v1.json` for continuity; the reset archives the old contents before replacing the active ledger.

This release archives the current Binance first-two-candle ledger, then starts a fresh `$10,000` ledger with no prior active trades or open positions. The archived JSON remains on the persistent volume outside the active ledger namespace. This reset is approved for 46 closed trades and 2 open paper positions; if those counts change before startup, the bot pauses without archiving or resetting. The reset approval is one-time and idempotent:

```
PAPER_RESET_APPROVAL=polymarket-btc5m-binance-1m-samecolor-first-second-200-allin-reset-20261224-v1
```

- Only the current Binance first-two-candle strategy ID and reset marker recorded in `clob-dip-strategy-bot.js` are eligible for this reset. Unknown strategy state, unreadable files, or an unexpected marker cause the service to hold without writing or trading.
- The previous ledger is copied to its archive before the new ledger and reset marker are written. The marker prevents a later restart from resetting the new ledger again.
- Shadow-comparison state is removed with the old ledger; this strategy does not maintain shadow variants.

## Run and verify

- `npm start` starts the service; `npm test` runs the test suite.
- `/api/healthz`: health and paper mode.
- `/api/state` and `/api/dashboard-state`: strategy, Binance feed, ledger, open positions, current window, signals, and reset marker.
- `/api/audit`: signal and fill audit by window.
- `/api/live-quotes`: fresh Polymarket CLOB book summaries.
