# Polymarket BTC rolling-gap desk — paper bot

The active strategy is a **paper-only** BTC perpetual simulator. It does not sign transactions or place live orders. Startup rejects `LIVE_TRADING=true`.

## Strategy

- Use only the Polymarket `BTC-USD` perpetual. Trigger decisions from its fresh mark price; simulate fills by sweeping fresh visible Polymarket book depth.
- Anchor a round at the current mark and wait for the first move of one measured gap. A rise opens one long; a fall opens one short. There is never an opening hedge.
- The first position uses **1% of closed net equity as margin** on that single side. At $5,000 equity that is $50 margin and about $2,500 notional at 50×.
- Measure the gap as **half** the high-low range of the latest 15 minutes of Hyperliquid BTC 5-minute candles, rounded up to the market tick. Recalculate every 5 minutes.
- When a position is open, use the refreshed gap to move both the take-profit and adverse-reversal levels, anchored to the active position's entry mark. A profitable gap exit closes the current position and immediately starts a new round in the opposite direction.
- If price moves one current gap against the active side, close it and open the opposite side at twice the previous unit count. Continue doubling only while fresh book depth, shared cross margin, and the BTC 50× risk tier permit it. If blocked, leave the current position unchanged.
- Before a new position or refreshed target is accepted, estimate gross target P&L against entry/exit taker fees, current-book slippage, and one funding interval. Require gross target P&L to be at least **2× all-in estimated costs**.
- If the cost gate fails, pause trading and freeze the open position and its existing target/reversal levels. The position remains exposed; no exit, reversal, add, or new entry occurs until a viable gap returns. If there is no position yet, the intended direction remains pending.
- Recalculate the 1% base after take-profit completes a round, using **closed net equity after realized P&L, fees, and funding**. A reversal stays within the same round; floating P&L never changes the base.
- The bot uses paper-only 50× shared cross margin. It blocks new exposure when the BTC risk tier or available margin cannot support it. There is no separate stop, liquidation simulation, or guarantee of capital protection.

## Costs, dashboard, and history

Taker fees use the published fee schedule, with the documented tier-0 crypto estimate when the live fee endpoint omits crypto. Funding uses the last observed rate and published settlement time. The paper fill model sweeps displayed order-book depth; estimated slippage is not a guarantee of executable live fills.

The dashboard shows the active side, rolling gap and refresh time, target/reversal levels, the 2× cost check, current pause state, paper fills, fees/funding, and an estimated net-equity curve sampled every 30 seconds. The curve includes floating P&L and estimated exit fees; sizing uses closed net equity only.

The active paper ledger remains `top-movers-paper-v5.json` on Railway’s `/data` volume. This strategy upgrade migrates the current open BTC position in place and preserves its quantity, fills, balance, trade history, and reset/archive marker. It does not reset or archive history. Unsafe legacy states with multiple open positions are rejected rather than silently flattened.

Run `npm test` for the test suite. The dashboard is at `/`; `/api/state` is read-only and `/api/healthz` reports service health.
