# Polymarket BTC rolling-gap desk — paper bot

The active strategy is a **paper-only** BTC perpetual simulator. It does not sign transactions or place live orders. Startup rejects `LIVE_TRADING=true`.

## Strategy

- Use only the Polymarket `BTC-USD` perpetual. Trigger decisions from its fresh mark price; simulate fills by sweeping fresh visible Polymarket book depth.
- Anchor a round at the current mark and wait for the first move of one measured gap. A rise opens one long; a fall opens one short. There is never an opening hedge.
- The first position uses **1% of closed net equity as margin** on that single side. At $5,000 equity that is $50 margin and about $2,500 notional at 50×.
- Measure the gap as **half** the high-low range of the latest 15 minutes of Hyperliquid BTC 5-minute candles, rounded up to the market tick. Recalculate every 5 minutes.
- When a position is open, use the refreshed gap to move both the take-profit and adverse-reversal levels, anchored to the active leg's entry mark. A one-gap favorable move is necessary but not sufficient to exit.
- On each adverse one-gap reversal, keep every existing leg open and add the opposite side at twice the active leg's unit count. Continue only while fresh book depth, shared cross margin, and the BTC 50× risk tier permit it. If blocked, leave every existing leg unchanged.
- Close all remaining legs together only when projected net P&L for the whole round, including realized and floating P&L, accumulated fees, funding, and executable exit costs, is at least **0.25% of current gross BTC notional**. If the target is not met, keep the round open and continue the existing reversal rules. After the round closes, immediately start the opposite round.
- Before a new position or refreshed target is accepted, estimate target P&L across **all retained round legs** against accumulated fees, executable exit fees/depth, current-book slippage, and one funding interval. Require whole-round gross target P&L to be at least **2× all-in estimated costs**.
- If the cost gate fails, hold new entries, reversals, and gap/target changes; keep the current target frozen. While paused, still check that frozen target with a fresh full-depth sweep, and close/restart only if projected whole-round net P&L clears the **0.25% of current gross notional** floor. If the exit does not qualify, keep the legs open and paused. If there is no position yet, the intended direction remains pending.
- Recalculate the 1% base after take-profit completes a round, using **closed net equity after realized P&L, fees, and funding**. A reversal stays within the same round; floating P&L never changes the base.
- The bot uses paper-only 50× shared cross margin. It blocks new exposure when the BTC risk tier or available margin cannot support it. There is no separate stop, liquidation simulation, or guarantee of capital protection.

## Costs, dashboard, and history

Taker fees use the published fee schedule, with the documented tier-0 crypto estimate when the live fee endpoint omits crypto. Funding uses the last observed rate and published settlement time. The paper fill model sweeps displayed order-book depth; estimated slippage is not a guarantee of executable live fills.

The dashboard shows every retained leg, the active side and unit size, rolling gap and refresh time, target/reversal levels, live combined round net versus its required target, the 2× cost check, current pause state, paper fills, fees/funding, and an estimated net-equity curve sampled every 30 seconds. The curve includes floating P&L and estimated exit fees; sizing uses closed net equity only.

The active paper ledger remains `top-movers-paper-v5.json` on Railway’s `/data` volume. This strategy update preserves the current open BTC position, quantity, fills, balance, trade history, and reset/archive marker. It does not reset or archive history; retained legs are saved and restored as separate positions.

Run `npm test` for the test suite. The dashboard is at `/`; `/api/state` is read-only and `/api/healthz` reports service health.
