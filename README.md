# Polymarket trend desk — paper bot

The active strategy is a **paper-only** cross-margin simulator. It does not sign transactions or place real orders, and startup refuses to run when `LIVE_TRADING=true`.

## Strategy

- Scan eligible crypto perpetuals every **5 seconds**; refresh closed candle history only at 5-minute and 15-minute boundaries.
- Use Hyperliquid public candles for trend signals. The 15-minute trend is UP when EMA20 is above EMA50 and EMA20 is higher than three closed candles earlier; DOWN is the inverse. Otherwise the bot waits.
- Enter in the 15-minute direction only after a closed 5-minute candle breaks the previous **five-bar high or low**. The reference price must remain through the breakout and no more than **0.5 ATR** beyond it; stale, incomplete, or gapped candle history cannot trigger entries.
- Start with a **1.5 × 5-minute ATR** protective stop. At **+1R net**, move to fee-adjusted breakeven and trail by **1 ATR**. Close if a closed 5-minute candle crosses the 5-minute EMA20 against the position. There is no fixed take-profit, so the stop can trail a continuing trend.
- One position per instrument. At $5,000 closed net equity, each entry starts at **$125 initial margin**, or about **$625 notional at 5× leverage**. After a position fully closes, the next unit is `$625 × (closed net equity / $5,000)` with **no size cap or floor**. Only closed P&L after entry/exit fees and funding changes this balance; open positions are never resized. The shared cross-margin account allows at most **10 long and 10 short positions**. Base estimated stop-risk limits are **$25 per position** and **$250 total** at $5,000, and both scale by the same equity multiplier without a separate cap or floor.
- Entries require enough current book depth to sweep the complete unit; no partial unit is invented. Triggered exits sweep fresh opposing-side depth and any unfilled exit remainder stays active until closed.
- Taker fees are deducted using the public fee schedule, with the documented tier-0 crypto estimate when the live fee endpoint omits crypto. Funding is estimated at the published hourly settlement time using the latest available rate and mark.
- Cross-margin availability is shared across all positions; insufficient free margin blocks new entries. This paper model does not reproduce exchange liquidation, insurance, or auto-deleveraging.

## Data-source boundary

Polymarket's public ticker feed supplies execution marks, funding, and order books; it does not provide the historical candles used by this strategy. Hyperliquid supplies 5-minute/15-minute candles and reference prices. The two venues can diverge; the dashboard labels both sources and fills are modeled from Polymarket books. An instrument without a matching reference symbol or at least 5× supported leverage is excluded.

## History and verification

The active ledger is `top-movers-paper-v4.json` on the Railway `/data` volume. On first start, the prior v3 ledger is copied to an archive named with the reset request ID; the old file is not deleted. The new ledger starts at $5,000 with a $625 notional unit, then compounds from closed net results. The reset marker persists so restarts do not reset it again.

Run `npm test` for the strategy-specific tests. The dashboard is served at `/`; `/api/state` is read-only and `/api/healthz` reports service health.
