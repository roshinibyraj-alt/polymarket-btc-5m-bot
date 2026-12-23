# Polymarket BTC 5-minute ask-drop paper bot

Paper only. It does not sign transactions or send live orders, and refuses to start when `LIVE_TRADING=true`.

## Strategy

- UP and DOWN are independent.
- Buy exactly 50 shares of a side when its best ask is at least $0.05 below its one-second-old reference, and the current best ask is at least $0.35. The reference is that side's latest quote at least 1 second and at most 3 seconds older than the current one (exchange time), so several smaller falls within that second add up, and a rise and fall back inside it does not count.
- With no quote in that age range there is no trigger, and the current quote serves as a baseline once it is 1 second old. A qualifying drop restarts the baseline at the triggering quote, whether it entered or was skipped.
- Any number of entries and exits per side in a window.
- No new entries from 3:00 after the window opens.
- Each lot exits on its own: take profit when best bid ≥ its average entry + $0.05; hard stop when best bid ≤ $0.20. Exits continue after the entry cutoff.
- A lot still open at window end settles at the official market result.

## Fill model

- Entries are fill-or-kill for all 50 shares across visible asks; no price limit above the best ask. Taker fees are charged in cash on top. An entry is skipped if depth or paper cash cannot cover it.
- Take profit sells only into bids at or above the lot's target. A triggered stop sells into any bid and stays triggered until the lot is closed.
- Displayed size used by a paper fill is not reused by another lot.
- A tick is distinct when the exchange timestamp, best bid or best ask changes. Quotes older than 3 seconds are ignored. After a reconnect or a new window, the first quote received is only a baseline.

## Paper history

Starting capital is `$10,000`. The ledger is `/data/btc-5m-ask-drop-50sh-paper-v1.json`.

### One-time permanent clear

While `/data/btc-5m-directional-indicator-paper-v1.json` exists and the new ledger does not, the bot **pauses** (no scan, no trading, no writes) until this exact variable is set:

```
PAPER_RESET_APPROVAL=polymarket-btc5m-ask-drop-50sh-20261223-v1
```

On that start, before any scan, it writes a fresh $10,000 ledger with a reset marker, permanently deletes the old ledger (and its own archive/temp files), then marks the reset complete. No archive is made. An interrupted delete is finished on the next start; a completed reset never deletes again. Other files on the volume are left alone.

## Run and verify

- `npm start` starts the service; `npm test` runs the tests.
- `/api/state`, `/api/dashboard-state`: paper state. `/api/audit`: per-window triggers, fills and exits (last 288 windows). `/api/healthz`: health.
