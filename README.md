# Polymarket crypto movers — paper bot

The active strategy is a **paper-only** cross-margin simulator. It does not sign transactions or place real orders, and startup refuses to run when `LIVE_TRADING=true`.

## Strategy

- Scan eligible Polymarket crypto perpetuals every **5 seconds**.
- Rank 24-hour percentage change using Hyperliquid's public perpetual-market reference feed. Short the top 10 gainers and long the bottom 10 performers; the bottom group can still be positive if every eligible market rose.
- Use the same reference feed's **14 fully closed 5-minute candles** to calculate ATR. At the Polymarket entry VWAP, set a fixed stop at **1× ATR** and a fixed take-profit at **2× ATR**. This is a gross 2:1 price-distance ratio before fees and funding.
- Use Polymarket marks to monitor exits and fresh Polymarket order books to simulate fills. An open position is not closed merely because it leaves the top-10 list; it remains open until its stop or target triggers.
- One position per instrument. Each entry targets **$125 initial margin**, or about **$625 notional at 5× leverage**. The shared $5,000 cross-margin account allows at most 40 open units and will skip a new entry if shared free margin is insufficient.
- Entries require enough current book depth to sweep the complete unit; no partial unit is invented. Once a stop or target triggers, available depth is swept and any unfilled exit remainder stays active until closed.
- Taker fees are deducted using the public fee schedule, with the documented tier-0 crypto estimate when the live fee endpoint omits crypto. Funding is estimated at the published hourly settlement time using the latest available rate and mark.
- Cross-margin availability is shared across all positions; insufficient free margin blocks new entries. This paper model does not reproduce exchange liquidation, insurance, or auto-deleveraging.

## Data-source boundary

Polymarket's public ticker feed supplies marks and funding, but does not expose 24-hour percentage change or historical 5-minute candles. The bot therefore uses Hyperliquid for rankings and ATR, matches symbols to eligible Polymarket crypto perpetuals, and uses Polymarket data for simulated execution and exit marks. The two venues can diverge; the dashboard labels both sources. An instrument without a matching reference symbol or at least 5× supported leverage is excluded.

## History and verification

The active ledger is `top-movers-paper-v1.json` on the Railway `/data` volume. On the first start of this strategy, the prior `independent-btc-eth-grid-v2.json` ledger is copied to an archive named with the reset request ID; the old file is not deleted. The new ledger starts at $5,000 and persists the reset marker so restarts do not reset it again.

Run `npm test` for the strategy-specific tests. The dashboard is served at `/`; `/api/state` is read-only and `/api/healthz` reports service health.
