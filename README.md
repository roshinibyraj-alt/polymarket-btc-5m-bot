# Polymarket BTC fixed-$250 desk — paper bot

The active strategy is a **paper-only** BTC perpetual simulator. It does not sign transactions or place live orders. Startup rejects `LIVE_TRADING=true`.

## Strategy

- Use only the Polymarket `BTC-USD` perpetual. Trigger decisions from its fresh mark price; simulate fills by sweeping fresh visible Polymarket book depth.
- Anchor a round at the current mark and wait for the first **$250 BTC move**. A rise opens one long; a fall opens one short. There is never an opening hedge.
- The first position uses **1% of closed net equity as margin** on that single side. At $5,000 equity that is $50 margin and about $2,500 notional at 50×.
- The gap never changes with candle volatility; the bot does not request candle data for gap calculation.
- When a position is open, the **$250** take-profit and adverse-reversal levels stay anchored to the active leg's entry mark. A $250 favorable move is necessary but not sufficient to exit.
- On each $250 adverse reversal, close the old side at simulated executable book prices, then open the opposite side at **twice the active unit count**. Never retain both LONG and SHORT exposure. Continue only while fresh book depth, shared cross margin, and the BTC 50× risk tier permit it; if blocked, leave the existing side open.
- Close all remaining legs together only when projected net P&L for the whole round, including realized and floating P&L, accumulated fees, funding, and executable exit costs, is at least **0.25% of current gross BTC notional**. If the target is not met, keep the round open and continue the existing reversal rules. After the round closes, immediately start the opposite round.
- Estimate target P&L against accumulated fees, executable exit fees/depth, current-book slippage, and one funding interval. The **2× cost comparison is advisory only**; it never blocks entries or reversals.
- At the $250 favorable target, close/restart only if projected whole-round net P&L clears the **0.25% of current gross notional** floor. If the exit does not qualify, keep the active side open and continue the reversal rules.
- Recalculate the 1% base after take-profit completes a round, using **closed net equity after realized P&L, fees, and funding**. A reversal stays within the same round; floating P&L never changes the base.
- The bot uses paper-only 50× shared cross margin. It blocks new exposure when the BTC risk tier or available margin cannot support it. There is no separate stop, liquidation simulation, or guarantee of capital protection.

## Costs, dashboard, and history

Taker fees use the published fee schedule, with the documented tier-0 crypto estimate when the live fee endpoint omits crypto. Funding uses the last observed rate and published settlement time. The paper fill model sweeps displayed order-book depth; estimated slippage is not a guarantee of executable live fills.

The colorful, mobile-first dashboard puts account value and the current round first. It shows the fixed $250 gap, active side and unit count, target/reversal levels, live combined round net versus the required target, the advisory 2× cost estimate, paper fills, fees/funding, and an estimated net-equity curve sampled every 30 seconds. The curve includes floating P&L and estimated exit fees; sizing uses closed net equity only.

The active paper ledger remains `top-movers-paper-v5.json` on Railway’s `/data` volume. Migration preserves the balance, fills, trade history, and reset/archive marker. If the existing round contains both directions, the active direction stays open and the opposite direction is paper-closed using fresh book depth. This adds ordinary close-fill records; it does not reset or archive history.

Run `npm test` for the test suite. The dashboard is at `/`; `/api/state` is read-only and `/api/healthz` reports service health.
