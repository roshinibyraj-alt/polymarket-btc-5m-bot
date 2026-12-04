# Polymarket BTC hedge desk — paper bot

The active strategy is a **paper-only** BTC perpetual simulator. It does not sign transactions or place live orders. Startup rejects `LIVE_TRADING=true`.

## Strategy

- Use only the Polymarket `BTC-USD` perpetual. Trigger decisions from its fresh mark price; simulate fills by sweeping fresh visible Polymarket book depth.
- Start each round immediately when a fresh mark, a valid trailing BTC range, and enough book depth are available. Open one long and one short together.
- Set total initial margin to **1% of closed net equity**, split equally between the two sides. At $5,000 closed equity that is $25 margin per side, about $1,250 notional per side at 50×.
- Estimate the gap as **half** the high-low range of the latest 15 minutes of Hyperliquid BTC 5-minute candles, rounded up to the market's price tick. Lock that dollar gap at round start; it stays fixed through all adds and reversals.
- On the first one-gap move from the round anchor, close the opposing hedge and add one base unit in the move direction. At one gap against the active side, close it and open the opposite side at twice the previous unit count. Continue doubling only while the fresh book, shared cross margin, and BTC 50× risk tier permit it.
- If a doubled reversal is unaffordable or the BTC risk tier no longer supports 50×, leave the current position open and wait for its fixed-gap target. There is no separate stop. When the active side reaches its target one gap in its direction, close the round and immediately try to start a fresh paired round at the current mark.
- Recalculate the base margin only when a round closes, using **closed net equity after realized P&L, fees, and funding**. Floating P&L never changes the base size.
- Taker fees use the published fee schedule, with the documented tier-0 crypto estimate when the live fee endpoint omits crypto. Funding uses the last observed rate and published settlement time. The paper model does not simulate liquidation, insurance, or auto-deleveraging.

The BTC market currently advertises 50× only below its $250,000 risk-tier threshold; higher tiers require lower leverage. The bot blocks new exposure when its chosen 50× setting is no longer supported, rather than silently lowering leverage.

## Dashboard and history

The dashboard shows the live round, locked gap, entry/target/reversal levels, side sizes, realistic paper fills, fees/funding, and an estimated net-equity curve sampled every 30 seconds. The curve includes floating P&L and estimated exit fees; compounding uses closed net equity only.

The active paper ledger remains `top-movers-paper-v5.json` on Railway’s `/data` volume. The strategy reset marker archives the previous ledger before starting a fresh $5,000 account. A strategy-parameter upgrade migrates the active round in place and preserves its open positions, fills, balance, and reset marker; it does not archive or reset history. A fresh round may create two opening records immediately after an explicit reset; those are new-strategy fills, not retained history.

Run `npm test` for the test suite. The dashboard is at `/`; `/api/state` is read-only and `/api/healthz` reports service health.
