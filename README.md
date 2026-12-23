# Polymarket BTC 5-minute ask-drop paper bot

Paper only. It does not sign transactions or send live orders, and refuses to start when `LIVE_TRADING=true`.

## Strategy

- UP and DOWN are independent.
- Wait 30 seconds after the window opens, then buy exactly 50 shares of a side when its best ask is at least $0.60 and at least $0.05 below its one-second-old reference. The reference is that side's latest quote at least 1 second and at most 3 seconds older than the current one (exchange time), so several smaller falls within that second add up, and a rise and fall back inside it does not count. There is no upper entry-price cap.
- With no quote in that age range there is no trigger, and the current quote serves as a baseline once it is 1 second old. A qualifying drop restarts the baseline at the triggering quote, whether it entered or was skipped.
- Any number of entries and exits per side in a window.
- No new entries from 4:00 after the window opens.
- All lots share one take-profit trigger: best bid ≥ $0.99. Paper proceeds are credited as $1.00 per share, while taker fees are computed from actual bid fills. The $1.00 credit is a paper accounting assumption, not actual proceeds.
- Hard stop: best bid ≤ $0.40. A stop starts a global 10-second entry cooldown for both sides. Exits continue during cooldown and after the entry cutoff.
- A lot still open at window end settles at the official market result.

## Fill model

- Entries are fill-or-kill for all 50 shares across visible asks. Taker fees are charged in cash on top. An entry is skipped if depth or paper cash cannot cover it.
- Take profit sells only into bids at or above $0.99. A triggered stop sells into any bid and stays triggered until the lot is closed.
- Displayed size used by a paper fill is not reused by another lot.
- A tick is distinct when the exchange timestamp, best bid or best ask changes. Quotes older than 3 seconds are ignored. After a reconnect or a new window, the first quote received is only a baseline.

## Paper history

Starting capital is `$10,000`. The ledger is `/data/btc-5m-ask-drop-50sh-paper-v1.json`.

### Reset status

This strategy update preserves the existing paper ledger, history, open positions, and reset marker; it does not clear or archive them. The previously completed one-time permanent clear used this approval value:

```
PAPER_RESET_APPROVAL=polymarket-btc5m-band10-50-reset-20261223-v1
```

The marker makes the earlier clear idempotent. Do not change it to apply this strategy update. The reset routine remains documented below for reference only; this strategy update does not invoke it.

- Only a ledger with the current strategy ID and the previous reset marker (`polymarket-btc5m-floor60-sl07-tp14-cutoff240-reset-20261223-v1`) is cleared. Anything else, including an unreadable file or an older strategy's ledger on its own, is left untouched and the bot pauses.
- On that start, before any scan, the fresh ledger is atomically written over the old one with the new marker and the cleared closed-trade and open-lot counts. The ledger's own archive and temp files are then deleted, and the clear is marked complete. No archive is made. An interrupted clear is finished on the next start.
- The marker stops the clear from repeating, even with the variable still set. Other files on the volume are left alone.
- Older code that does not recognize the reset marker can leave the ledger untouched and pause.

## Run and verify

- `npm start` starts the service; `npm test` runs the tests.
- `/api/state`, `/api/dashboard-state`: paper state. `/api/audit`: per-window triggers, fills and exits (last 288 windows). `/api/healthz`: health.
