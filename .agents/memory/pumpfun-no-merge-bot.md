---
name: Pumpfun BTC independent box ladder
description: Current root paper strategy with independent UP/DOWN limit ladders and retained TP/SL.
---

## Root strategy: independent BTC 5m boxes

The root BTC bot uses two independent paper-only boxes, UP and DOWN. Each ready box posts one resting limit buy at the start of an open five-minute window. Both start at $0.40 for 100 shares; no candle, fractal, model, or directional signal selects the side.

Each side advances only from its own completed filled position. A win resets that side to $0.40 and 100 shares. A loss steps its price down by $0.05 through $0.35, $0.30, $0.25, $0.20 and $0.15. A loss at $0.15 wraps to $0.40 and doubles that side's shares. A win at any rung resets both its price and shares. Unfilled orders expire at the window end and do not advance the ladder. Partial fills count as a position; a TP/SL close cancels any unfilled remainder.

If a prior position on one side is still awaiting official resolution, that side waits before placing its next rung rather than guessing its outcome. The other box can continue independently. Orders are not resized to fit available capital; if the shared paper account cannot fund all ready boxes, those ready orders are skipped and the reason is shown.

## Retained exits and paper execution

Keep paper-only operation. The existing own-side best-bid exits remain: bid at least $0.99 models a $1/share TP; bid at most $0.01 models a $0/share SL. Otherwise, hold for official resolution. Exit fees remain zero as in the existing paper model.

Maker-limit fills are simulated only from fresh subsequent displayed ask depth strictly below the posted limit, at the fixed limit price. Partial fills are tracked, unchanged depth is not reused, and public snapshots cannot reveal queue priority. Entry maker fee is modeled as zero; do not assume rebate income. Missing or null bids are not prices and must not trigger a stop.

The /shadow bot and its ledger are separate: a root-strategy replacement or root-ledger reset must not alter /shadow unless the user explicitly asks for that route.

## Original-market expiry

Expired paper lots must keep retrying their original outcome token/market when a fresh closing mark is missing. A newly fetched original-token bid is a recovery mark, not a historical close; confirmed binary market resolution can redeem its exact payout when the book is gone. If neither source is available, show pending settlement rather than inventing a fill. Never use the next window's same-named side to settle an old position.

**Why:** Old lots remained open after their last bid arrived outside the five-second expiry freshness limit and polling switched to the new market. Substituting a new window's price would fabricate P&L.

**How to apply:** Keep recovery source labels and fee treatment explicit; confirmed outcome redemption is not a CLOB sale.

## PostgreSQL timestamp arithmetic

Millisecond epoch values need explicit 64-bit typing in PostgreSQL arithmetic and comparisons; otherwise an untyped parameter combined with integer literals may be inferred as a 32-bit integer and overflow.

**Why:** The production learning endpoint failed when it compared epoch-millisecond timestamps, despite the stored columns being BIGINT.

**How to apply:** Cast timestamp parameters and arithmetic constants to BIGINT; keep a regression test for large epoch values.
