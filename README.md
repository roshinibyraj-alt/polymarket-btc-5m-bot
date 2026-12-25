# Polymarket BTC 5-minute candle recovery paper bot

Paper only. The service does not sign or submit live orders and refuses to start when `LIVE_TRADING=true`.

## Strategy

- Watch BTC 5-minute UP/DOWN markets.
- Use the Binance BTCUSDT 1-minute kline WebSocket for live candle updates. Binance's public REST kline endpoint only seeds recent closed candles on startup.
- In each Polymarket 5-minute window, only the first and second 1-minute candle closes can trigger independently: a GREEN candle buys UP, a RED candle buys DOWN, and a doji does not trigger. For example, two green closes can trigger UP twice; a green first close followed by a red second close can trigger UP then DOWN.
- Block signal creation and entry when the source candle is more than 90 seconds past its close. The dashboard reports WebSocket health and the latest closed candle's age; the audit records the exact source candle and blocked stale matches.
- Each eligible candle trigger independently uses a full all-in paper FOK budget, including modeled fees: `$100` base, `$200` while recovering, or `$500` after cumulative recovery P&L reaches `-$700`. The full selected budget must be executable from the visible ask depth.
- Candle #1 and #2 are independent opportunities; each can create at most one trigger in its window.
- Take profit when a fresh best bid reaches `$0.99`; the paper strategy credits a synthetic `$1/share`. This is a paper accounting rule, not a claim of a guaranteed live fill.
- If a new position does not hit TP by window close, record a provisional `$0` payout for recovery sizing and keep the position pending official resolution. Use `$200` per trigger until net recovery P&L reaches `+$100`; if it reaches `-$700`, use `$500` until net recovery P&L reaches `+$200`. Official settlement replaces the provisional result and recalculates the recovery tier.
- Positions opened before this recovery release keep their existing ledger entries and remain under official-resolution handling.

## Data and accounting limits

- Binance BTCUSDT candles are a reference signal source, not Polymarket's Chainlink settlement feed.
- The dashboard shows recent closed one-minute candles as green/red directional marks, Binance WebSocket health, trigger status, next stake tier, recovery progress, TP events, provisional outcomes, and settlement adjustments.
- Each stake is an all-in paper-order budget. Fees use the market's reported schedule. Market FOK fills require enough visible asks for the full budget; simulated fills and results do not guarantee live execution.
- Positions and resolved P&L are paper records, not evidence of future profitability.

## Paper ledger

Starting capital is `$10,000`. The active persistent ledger remains at `/data/btc-5m-ask-drop-50sh-paper-v1.json` for continuity.

This strategy update does not archive or reset the ledger. The reset marker below is retained from the prior reset and remains unchanged:

```
PAPER_RESET_APPROVAL=polymarket-btc5m-binance-1m-samecolor-first-second-200-allin-reset-20261224-v1
```

- Only the current Binance first-two-candle strategy ID and reset marker recorded in `clob-dip-strategy-bot.js` are accepted when restoring the ledger. Unknown strategy state, unreadable files, or an unexpected marker cause the service to hold without writing or trading.
- Existing history, open positions, equity samples, and reset marker are preserved across this strategy change.
- Shadow-comparison state is removed with the old ledger; this strategy does not maintain shadow variants.

## Run and verify

- `npm start` starts the service; `npm test` runs the test suite.
- `/api/healthz`: health and paper mode.
- `/api/state` and `/api/dashboard-state`: strategy, Binance feed, ledger, open positions, current window, signals, and reset marker.
- `/api/audit`: signal and fill audit by window.
- `/api/live-quotes`: fresh Polymarket CLOB book summaries.
