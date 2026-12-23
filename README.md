# Polymarket BTC 5-minute ask-drop paper bot

Paper only. It does not sign transactions or send live orders, and refuses to start when `LIVE_TRADING=true`.

## Strategy

- UP and DOWN are independent.
- Buy exactly 50 shares of a side when its best ask falls by at least $0.05 from the immediately preceding distinct fresh quote tick, and the current best ask is at least $0.35.
- Any number of entries and exits per side in a window.
- No new entries from 3:00 after the window opens.
- Each lot exits on its own: take profit when best bid ≥ its average entry + $0.05; hard stop when best bid ≤ $0.20. Exits continue after the entry cutoff.
- A lot still open at window end settles at the official market result.

## Fill model

- Entries are fill-or-kill for all 50 shares across visible asks; no price limit above the best ask. Taker fees are charged in cash on top. An entry is skipped if depth or paper cash cannot cover it.
- Take profit sells only into bids at or above the lot's target. A triggered stop sells into any bid and stays triggered until the lot is closed.
- Displayed size used by a paper fill is not reused by another lot.
- A tick is distinct when the exchange timestamp, best bid or best ask changes. Quotes older than 3 seconds are ignored. After a reconnect or a new window, the first tick is only a baseline.

## Paper history

Starting capital is `$10,000`. The ledger is `/data/btc-5m-ask-drop-50sh-paper-v1.json`.

If a previous strategy's ledger exists and this one does not, the bot **pauses** (no trading, no writes) until `PAPER_RESET_APPROVAL` is set:

- `archive`: copy the previous ledger to an `.archive-*` file, keep the originals, start at $10,000.
- `clear`: start at $10,000, then permanently delete previous ledgers and archives.

The variable has no effect once the new ledger exists.

## Run and verify

- `npm start` starts the service; `npm test` runs the tests.
- `/api/state`, `/api/dashboard-state`: paper state. `/api/audit`: per-window triggers, fills and exits (last 288 windows). `/api/healthz`: health.
