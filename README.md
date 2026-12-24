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

## Forward shadow comparison

- The bot also tracks three independent paper simulations for 100 full five-minute windows. A window counts only when its market start is at or after the test start; an already-running partial window is skipped.
- `baseline99` uses the current entry rules and $0.40 stop with take-profit credited at $0.99/share.
- `entryBand8090` uses the same rules and stop, but only enters when the triggering best ask is between $0.80 and $0.90 inclusive.
- `stopDisabled` uses the current entry rules and $0.99 take-profit but has no hard stop or stop-triggered cooldown; any open lots settle at the official market result.
- Each variant has separate $10,000 paper cash, positions, depth, fees, and history. The variants cannot change active positions, active cash, active history, or submit orders. Shadow TP is credited at $0.99/share rather than the active ledger's $1.00 paper assumption.
- After the 100th window, new shadow entries stop while open lots drain to TP or official resolution. The dashboard shows progress and summary results; `/api/shadow-audit` exposes the persisted shadow records.

## Paper history

Starting capital is `$10,000`. The ledger is `/data/btc-5m-ask-drop-50sh-paper-v1.json`.

### One-time permanent clear

This release permanently clears the current paper history and starts a fresh `$10,000` ledger. It does not archive the deleted history. The exact approval value is:

```
PAPER_RESET_APPROVAL=polymarket-btc5m-fixed40-tp99-reset-20261224-v1
```

This marker makes the clear idempotent. Do not change it after deployment.

- Only the current strategy ledger with the previous marker (`polymarket-btc5m-band10-50-reset-20261223-v1`) is cleared. Anything else, including an unreadable file or a ledger from an older strategy, is left untouched and the bot pauses.
- Before scanning any markets, the fresh ledger is atomically written with the new marker and cleared trade/position counts. The ledger's archive and temp files are permanently deleted. An interrupted clear is completed before the next scan.
- The marker stops the clear from repeating, even with the variable still set. Other files on the volume are left alone.
- Older code that does not recognize the reset marker can leave the ledger untouched and pause.

## Run and verify

- `npm start` starts the service; `npm test` runs the tests.
- `/api/state`, `/api/dashboard-state`: paper state. `/api/audit`: per-window triggers, fills and exits (last 288 windows). `/api/healthz`: health.
