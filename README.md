# Polymarket trend desk — paper bot

The active strategy is a **paper-only** cross-margin simulator. It does not sign transactions or place real orders, and startup refuses to run when `LIVE_TRADING=true`.

## Strategy

- Scan eligible crypto perpetuals every **5 seconds**; refresh closed candle history only at 5-minute and 15-minute boundaries.
- Use Hyperliquid public 15-minute candles for both trend and entry signals. Confirm swing pivots only after **two completed candles on each side**. UP requires the latest two swing highs and lows to both rise; DOWN requires both to fall. Mixed structure means no initial entry.
- Use the latest confirmed 15-minute swing high and low as the range. A long rejection requires a completed 15-minute candle to wick below the swing low and close back above it; a short rejection is the mirror image. Initial entries must align with the 15-minute structure.
- Place the stop **0.1 × 15-minute ATR beyond the rejection candle’s wick**. Lock the opposite confirmed 15-minute swing as the target when entering; close the position at its first touch.
- After a target exit, wait for a fresh rejection at that boundary, then reverse direction even if the 15-minute structure has not changed. After a stop-out, only re-enter on a new rejection while the original 15-minute bias remains valid. Stale, incomplete, or gapped candle history cannot trigger entries.
- One position per instrument. At $5,000 closed net equity, each entry starts at **$125 initial margin**, or about **$625 notional at 5× leverage**. After a position fully closes, the next unit is `$625 × (closed net equity / $5,000)` with **no size cap or floor**. Only closed P&L after entry/exit fees and funding changes this balance; open positions are never resized. The shared cross-margin account allows at most **10 long and 10 short positions**. Base estimated stop-risk limits are **$25 per position** and **$250 total** at $5,000, and both scale by the same equity multiplier without a separate cap or floor.
- One position per instrument. At $5,000 closed net equity, each entry starts at **$125 initial margin**, or about **$625 notional at 5× leverage**. After a position fully closes, the next unit is `$625 × (closed net equity / $5,000)` with **no size cap or floor**. Only closed P&L after entry/exit fees and funding changes this balance; open positions are never resized. The shared cross-margin account allows at most **10 long and 10 short positions**. Base estimated stop-risk limits are **$25 per position** and **$250 total** at $5,000, and both scale by the same equity multiplier without a separate cap or floor.
- Entries require enough current book depth to sweep the complete unit; no partial unit is invented. Triggered exits sweep fresh opposing-side depth and any unfilled exit remainder stays active until closed.
- Taker fees are deducted using the public fee schedule, with the documented tier-0 crypto estimate when the live fee endpoint omits crypto. Funding is estimated at the published hourly settlement time using the latest available rate and mark.
- Cross-margin availability is shared across all positions; insufficient free margin blocks new entries. This paper model does not reproduce exchange liquidation, insurance, or auto-deleveraging.

## Data-source boundary

Polymarket's public ticker feed supplies execution marks, funding, and order books; it does not provide the historical candles used by this strategy. Hyperliquid supplies 5-minute/15-minute candles and reference prices. The two venues can diverge; the dashboard labels both sources and fills are modeled from Polymarket books. An instrument without a matching reference symbol or at least 5× supported leverage is excluded.

## Trade setup panel

The dashboard derives a read-only trade plan from the same 15-minute trend and rejection checks used by the paper strategy. Confirmed plans show a current Polymarket mark as an entry reference, the 0.1× 15-minute ATR wick stop, the opposite-swing target, and estimated risk/reward after modeled taker fees. Waiting plans do not invent a stop before a rejection wick exists. The setup is not a calibrated probability or a separate order; estimates exclude funding and slippage, and actual paper fills still use a fresh Polymarket book sweep.

## History and verification

The active ledger is `top-movers-paper-v5.json` on the Railway `/data` volume. A one-time reset request archives the current ledger with its request ID before starting fresh at $5,000; the archive is retained and the active file is replaced. The reset marker persists so restarts do not reset it again. The fresh ledger uses a $625 notional unit, then compounds from closed net results.

Run `npm test` for the strategy-specific tests. The dashboard is served at `/`; `/api/state` is read-only and `/api/healthz` reports service health.
