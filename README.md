# Polymarket BTC 5-minute ask-drop paper bot

Paper only. It does not sign transactions or send live orders, and refuses to start when `LIVE_TRADING=true`.

## Strategy

- UP and DOWN are independent.
- Buy exactly 50 shares of a side when its best ask is at least $0.05 below its one-second-old reference, and the current best ask is at least $0.60. The reference is that side's latest quote at least 1 second and at most 3 seconds older than the current one (exchange time), so several smaller falls within that second add up, and a rise and fall back inside it does not count.
- With no quote in that age range there is no trigger, and the current quote serves as a baseline once it is 1 second old. A qualifying drop restarts the baseline at the triggering quote, whether it entered or was skipped.
- Any number of entries and exits per side in a window.
- No new entries from 4:00 after the window opens.
- Each lot exits on its own: take profit when best bid ≥ its average entry + $0.14; stop when best bid ≤ its average entry − $0.07. Thresholds are on price; fees are not part of them but are deducted from net P&L. Exits continue after the entry cutoff.
- An average entry above $0.86 puts the target above $1. The target is not capped and the entry is not blocked: the lot is held to official settlement unless its stop triggers.
- The thresholds are computed from each lot's stored entry price, so lots already open at deploy time follow them too. A stop already triggered stays triggered.
- A lot still open at window end settles at the official market result.

## Fill model

- Entries are fill-or-kill for all 50 shares across visible asks; no price limit above the best ask. Taker fees are charged in cash on top. An entry is skipped if depth or paper cash cannot cover it.
- Take profit sells only into bids at or above the lot's target. A triggered stop sells into any bid and stays triggered until the lot is closed.
- Displayed size used by a paper fill is not reused by another lot.
- A tick is distinct when the exchange timestamp, best bid or best ask changes. Quotes older than 3 seconds are ignored. After a reconnect or a new window, the first quote received is only a baseline.

## Paper history

Starting capital is `$10,000`. The ledger is `/data/btc-5m-ask-drop-50sh-paper-v1.json`.

### One-time permanent clear

This release clears the current paper history and starts again at `$10,000`. Until this exact variable is set, the bot **pauses** (no scan, no trading, no settlement, no writes):

```
PAPER_RESET_APPROVAL=polymarket-btc5m-floor60-sl07-tp14-cutoff240-reset-20261223-v1
```

Set it before, or together with, the deploy. While paused, open lots are not managed.

- Only a ledger with the current strategy ID and the previous reset marker (`polymarket-btc5m-ask-drop-50sh-20261223-v1`) is cleared. Anything else, including an unreadable file, is left untouched and the bot pauses.
- On that start, before any scan, the fresh ledger is atomically written over the old one with the new marker and the cleared closed-trade and open-lot counts. The ledger's own archive and temp files are then deleted, and the clear is marked complete. No archive is made. An interrupted clear is finished on the next start.
- The marker stops the clear from repeating, even with the variable still set. Other files on the volume are left alone.
- Code from before this release refuses to start on the new ledger, so a rollback leaves it untouched but does not run.

## Run and verify

- `npm start` starts the service; `npm test` runs the tests.
- `/api/state`, `/api/dashboard-state`: paper state. `/api/audit`: per-window triggers, fills and exits (last 288 windows). `/api/healthz`: health.
