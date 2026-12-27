# Elf Shop soft prices: highest validated retailer price (owner 2026-12-25)

**Changed 2026-12-26:** the routine check of the whole shop is replaced by a monthly check of the gifts we are about to buy (docs/plans/shop-pages.md).

**Status:** P1 built (offers, pure price rule, the daily check, admin screens, buffer setting). P2 built (the engine
follows the soft price until fully funded, "checking the price" wait + priority check, pay-up checks before it charges,
freeze hold, the 14-day gate removed, margin watch on "to buy"; E2E `scripts/e2e/browser-soft-funding.ts`). P3 - P4 follow.
Local branch `soft-prices`. Slices P1 -> P4, each built and tested.

## Owner request
"Price should be soft, meaning that it may change. We should write the function to save the highest validated price
from our suppliers, which for now would be Amazon or Walmart or other major retailers; this is how we will build the
Elf Shop. If and when major brands sign up, those gifts have their own pipeline." Then: "go with your suggestions.
When a list has enough points to fund a gift, prompt for a price check."

## Scope
ONLY house-store ("Elf Shop") items: admin-added items, Kids' favorites, and one-child photo gifts. Partner stores and
brands keep their own pipeline (their items, their prices, store app): NOT touched.

## Rules (owner-approved 2026-12-25)
1. **Several retailers per item.** An Elf Shop item holds a list of retailer offers (retailer, product link, last
   validated price parts: retail + tax/shipping, checked-at, verdict). Admin can add/remove offers. Existing items
   start with their one current link as the only offer (migration without a data script if possible: read old shape).
2. **Our price = the HIGHEST validated offer + the existing buffer rule.** One pure function is the single source
   (`softPrice(offers, ...)`), server-side only. Points are always recomputed server-side from cents
   (DOLLARS_PER_POINT in packages/lib/constants.ts; never hard-code).
3. **"Validated" = all of:** the page is the exact same product, in stock, sold by the retailer itself (not a
   third-party marketplace seller), from an allow-listed major retailer, and the read is recent. An offer that fails
   is ignored for the price (and shown to the admin with the reason). No validated offer at all -> the item is hidden
   for admin review (as today when a price can't be confirmed).
4. **Automatic moves within a limit.** A re-check may move our price up or down by at most 20% (one constant in
   packages/lib/limits.ts) from the last ADMIN-confirmed price without a human. Beyond that the item is hidden
   (flagged) for admin review and the old price stays. Every automatic change is audited (old/new cents, no links
   needed beyond what audits already hold).
5. **A child already saving for the gift:** the amount still needed follows the soft price (up or down) until the
   gift is fully funded. The parent is told when it goes UP (existing daily parent summary email; no new channel;
   never a push to the child). Points already allocated are never taken back by a price drop that over-funds: decide
   from the engine how surplus re-flows (existing surplus rules) and state it.
6. **A fully funded (secured/locked) gift keeps its price. Always.**
7. **Price check at the moment of funding (owner 2026-12-25).** When a child's points are enough to fully fund an
   Elf Shop gift and the item's last validated check is older than a short "funding freshness" window (one constant),
   the gift does NOT lock on the old price: it waits in a visible "checking the price" state, a PRIORITY price check
   is queued for that item (ahead of the routine daily re-check, still inside the paid-lookup cap), and:
   - check OK and still covered -> the gift funds and locks at the validated price;
   - price went up within the limit -> price updates, the gift needs a little more (parent told);
   - beyond the limit / no validated offer -> hidden for admin review; the admin queue shows "a child is waiting".
   The paid AI lookup never runs inside a database transaction.
8. **This replaces the 14-day "price freshness" add gate** for Elf Shop items and photo gifts with the soft-price
   rule (routine re-check cadence + the funding check). Early (Dec 26-31) snaps need no second manual pricing in
   January: the funding check does it. Safety attestations + recall check rules are NOT changed.
9. **Cost control:** each offer read is a paid AI lookup. Keep one per-run cap and time budget (constants); priority
   (funding) checks first, then oldest-checked. `SOS_FAKE_VISION=1` style fake for tests. No new dependencies.
10. **Admin UI:** item form lists offers (add/remove link), shows each offer's last verdict and price, our computed
    price, "waiting for a price check", "a child is waiting", and flagged-beyond-limit review (accept new price /
    keep / stop sharing). EN + ES.
11. **Family copy:** gift pages say the Christmas Magic needed can change a little until the gift is fully funded,
    and show "checking the price" while rule 7 waits. EN + ES. Terms: one sentence if a current sentence promises a
    fixed price (lawyer packet line).

## Slices
- **P1 model + pure pricing + admin offers:** offers on the item, softPrice + validation + limit as pure tested
  functions, admin add/remove offers, routine re-check reads every offer and applies rules 2-4 (no engine change yet).
- **P2 engine:** needed amount follows the soft price until funded; funding check (rule 7) with the priority queue;
  locked gifts keep their price; parent summary line; replaces the 14-day gate.
- **P3 compliance + polish:** Terms/lawyer line, family copy, CODEMAP, page audit, security pass.

## Owner additions (2026-12-25, same day)
Design rule for both: the amount a gift needs is computed ONCE, server-side:
**needed = price (Elf Shop: soft price; partner store: the store's price) + wrap fee (if the family's switch is on)**.

### A. Margin protection
Owner: "we don't have enough margin to pay around; if there were millions of kids we would lose our ass."
Spirit of Santa must never absorb retailer price moves or lookup costs at scale.
1. Never lock an Elf Shop gift below (current highest validated price + buffer). The funding check is the gate; if a
   check cannot be completed the gift WAITS, it never locks on an unverified price. Pay-up: check first, then take
   the payment for the verified amount.
2. Buffer: one admin-set default in PlatformSettings (percent + a minimum in cents; audited; bounds), used by the
   single pricing function. No hard-coded buffer.
3. Remaining exposure = time between "locked" and "we bought it". Admin "to buy" queue shows per Elf Shop gift: funded
   price, days since locked, latest validated price if newer; oldest / most drifted first; loud line when the current
   price is above what was funded. Daily-job counter of gifts locked more than N days and not bought. A locked gift is
   NEVER reopened and families are never charged after lock.
4. Lookup cost scales with ITEMS, not children: shared listings are checked once for everyone; a funding check is
   skipped when the item was validated within the funding-freshness window; per-run caps stay (limits.ts).
5. Report honestly every path where we can still lose money on a gift, with the size of the exposure.

### B. Gift wrapping fee (slice P4, own commit)
Owner: "on parent page we need mark up for wrapping gifts; parents can toggle this on or off; default on, adding
3 dollars per gift, but let that amount be set and changed in admin."
- PlatformSettings.giftWrapCents (admin Settings, audited, default 300, 0-2000; 0 = not offered, switch hidden).
- Per-FAMILY switch on the parent page (PIN), default ON for existing and new families.
- Every gift (partner + Elf Shop + surprises): all pass through our warehouse.
- The fee is part of what the gift needs (points from the server constant). Wrap choice + fee are SNAPSHOTTED when the
  gift becomes fully funded; later changes only touch gifts not yet fully funded.
- The fee is OURS: never in store payouts, never in the retailer price or buffer; own line in the admin money summary;
  never on a tax receipt.
- Warehouse labels + admin fulfilment lists show WRAP / NO WRAP from the snapshot.
- Family copy shows the wrapping part of the needed amount. EN + ES. Lawyer packet: one line.

## Design (settled from the code, 2026-12-25) - working notes, finalised in "As built"
Facts found in the code:
- An item's price in Christmas Magic = its price in cents (1 cent = 1 centipoint, `itemPriceCentsToCentipoints`).
  A wish row SNAPSHOTS `costCentipoints` when added. Elf Shop gifts (Kids' favorites + photo gifts) could only be
  added when BACKED Magic covered the whole price and were fully funded in the same transaction, so before this work
  no Elf Shop row was ever "active" (saving). Old rows are therefore all funded/locked: no backfill.
- The daily job is the only place paid page reads run; it never ran inside a transaction.

Model:
- `Item.offers[]` {retailer, url, key, listPriceCents, taxShipCents, checkedAt, verdict, lastSeenCents} and
  `Item.soft` {confirmedCents, confirmedAt, checkedAt, priorityAt, pendingCents, flagReason, flaggedAt, failCount}.
  Old items (no offers): read as ONE offer from retailer/productUrl + favorite.* (or the request's listing).
- `WishListItem`: soft (price follows the item until funded), priceCents (price part), wrapCents/wrap (P4),
  priceCheckSince (rule 7 wait). cost = points(priceCents + wrapCents), recomputed in allocateForKid only.
Pure rules: packages/lib/src/soft-price.ts (validateOffer, softPrice, softMove, checkOutcome).

Engine (P2): allocateForKid = (1) sync cost of ACTIVE rows (soft: item's current price; all: wrap), release surplus
if a drop over-funds (ledger "release", then normal oldest-first flow); (2) plan; (3) a row reaching funded == cost
completes, EXCEPT a soft row whose item is not fresh (checkedAt older than SOFT_PRICE_FUNDING_FRESH_HOURS, flagged or
not active): it keeps its Magic in escrow, status stays "active", priceCheckSince is set and Item.soft.priorityAt
queues the check. After a check, `settleItemRows(itemId)` re-runs allocateForKid for each waiting child.
Locked/fully funded rows are never touched (sync reads status "active" only).

Season edges:
- Automatic UP moves only while families can still add Magic (open, or frozen while pay-up has not ended). After
  that an up move is flagged for the admin instead (old price stays; "a child is waiting").
- closeUnfunded (Dec 4) SKIPS covered rows waiting for a check (counted, loud). At the Dec 26 close they drop like
  any unfinished gift (counted separately, loud): the Jan 1 reset zeroes spare Magic anyway.
- Pay-up: the price is checked INLINE (outside any transaction) before Checkout is created when the item's check is
  older than SOFT_PRICE_PAYUP_FRESH_HOURS; no fresh price = no payment taken.

## As built (P1 - P3, 2026-12-25)
Code map: docs/CODEMAP.md section "Elf Shop soft prices". Decisions, each with its reason:
1. **Offers on the item, old items need no data script.** `Item.offers[]` (max 4). An item made before this work has
   one link and one price and is read as ONE offer (`offersOfItem`); a child's private photo gift takes its retail +
   tax/shipping from its request. If those parts are unknown the offer is "unchecked" and the first check hides the
   item for the admin: fail closed, never a guessed price.
2. **One pure pricing function** (`softPrice`): highest valid offer (retail + tax/shipping) + the admin's buffer
   (percent + minimum cents, PlatformSettings, bounds 3% - 50% and $0 - $50, audited). No buffer number in code
   except the defaults used until an admin saves one (10%, $0).
3. **"Sold by the retailer" unknown = not valid.** The page read must say so; a page that doesn't tell fails closed.
4. **20% limit measured from the last ADMIN-confirmed price**, not from yesterday's price, so many small automatic
   steps can never add up to more than 20% without a person.
5. **The "checking the price" state is an "active" row with all its Magic in escrow** plus `priceCheckSince`. No new
   status value: every existing rule for unfinished gifts (remove, cap, ledger checks) keeps working unchanged.
6. **Adding still needs BACKED Magic for the whole price** (existing rule, unchanged). So a gift only "needs a little
   more" after a price check found a rise while it was waiting or after an admin accepted a higher price.
7. **Margin rule:** a gift is secured only on a price validated within 36 h (`SOFT_PRICE_FUNDING_FRESH_HOURS`). The
   check for a waiting gift is PRIORITY in the next run (and is inline, at once, in pay-up). Lookups are per ITEM:
   while an item is fresh every child locks on it with no page read.
8. **Pay-up:** price checked (fresh within 12 h) BEFORE the Stripe session is made; the amount is the missing part at
   the checked price. 12 h + the 23.5 h a Checkout page can stay open is inside the 36 h window, so the paid gift locks (and if it ever were not, the gift waits for its check; it is never lost).
9. **Season edges (safest reading of rule 7 at the freeze):** no automatic rise in the last 24 h of pay-up or after it
   (nobody could react): flagged for the admin instead. A gift held only by OUR check or an admin review is not
   dropped at the end of pay-up (`heldForPrice`, loud); at the Dec 26 close it drops like every unfinished gift
   (`droppedWhileHeld`, loud).
10. **Un-sharing an item is refused while children's gifts wait on it** (`childrenWaiting`); the admin first settles
    the price (keep / accept), or removes the gifts. "Keep" is allowed for any flag (a person takes the difference);
    "accept" only when there is a pending validated price.
11. **Rule 8:** the 14-day gate is gone everywhere it blocked an add or hid an item. The admin's manual re-price of an
    old photo listing stays as an option. Safety attestations and the recall-check date are unchanged.
12. **Private photo gifts** get no routine check (cost: one per child): checked only when a child waits, and a fresh
    check of the same product (the public listing) is reused for free.
13. **Parent notice of a rise:** one line per child in the existing daily summary email. No new channel.
14. **To-buy queue + counter:** funded price, days since secured, the current price when it rose after (loud),
    most-drifted first; the daily job logs `[cron] MARGIN WATCH` (counts only) for gifts secured more than
    `LOCKED_NOT_BOUGHT_ALERT_DAYS` (14) days ago and not bought. A locked gift is never reopened or charged again.
No backfill: before this work an Elf Shop gift was fully funded in the same transaction that added it, so no "active"
Elf Shop row exists. Two new partial indexes (see the code map); owner step `npm run db:sync-indexes`.

## As built (P4 gift wrapping fee, 2026-12-25)
1. **One formula:** needed = price (soft price for Elf Shop, store price for partner) + wrapping part (the admin fee
   when the family's switch is on, else 0). `packages/lib/src/gift-cost.ts`, used by the engine, the pages and the reports.
2. **Default ON = "missing means on":** no backfill. Existing families and new ones both read as on; only an explicit
   `giftWrap: false` is off. The fee unset = $3.00; 0 = not offered (switch hidden, save refused).
3. **Snapshot at fully funded:** `wrap` + `wrapCents` are written while the row is active and never again once it is
   fully funded. Rows funded BEFORE this feature have no `wrap` value and read as NO WRAP (nobody paid for it).
4. **Fee in Christmas Magic:** $3.00 = 3 Christmas Magic (the same cents-to-Magic identity as prices). At $1.50 per
   Christmas Magic that is $4.50 of giving per wrapped gift. DECIDED (owner 2026-12-25: "4.50 is fine"): stays as built.
5. **At deploy** every unfinished gift of a family with wrapping on needs 3 more Christmas Magic (the next settle or
   the daily sweep applies it). A gift sitting exactly at its price is then no longer "about to be funded".
6. **Turning OFF** releases the wrapping Magic of unfinished gifts by the existing surplus rule (it flows to the
   child's next gift, in order); a gift that is thereby covered becomes fully funded without wrapping.
7. **Surprises** are ALWAYS wrapped and ALWAYS carry the fee, whatever the family's switch says. DECIDED (owner
   2026-12-25: "yes to surprise gifts"); built in "Owner decisions on gift wrap" below. (P4 as first built followed
   the family's switch.)
8. **Parent's spending limit per gift** still compares the PRICE only (the fee is not part of the product's price).
9. **Adding an Elf Shop gift** needs backed Christmas Magic for price + wrapping (the existing "whole amount" rule).
10. **Fee change by the admin:** saved + audited, then unfinished gifts are re-synced (15 s budget in the request, the
    daily sweep finishes). No new index: the re-sync finds rows by `wrapOfCents` with an aggregate over ACTIVE rows of
    the open season (existing indexes).
11. **Not built:** the family data download does not list the wrap choice; store-facing funding % counts the whole
    amount a gift needs (price + wrapping).
12. **No fee change from the freeze until the season reopens (safety, not in the owner's list):** the admin form
    refuses a NEW fee while the season is frozen (`wrapFrozen`). Parents are then paying to complete gifts at the amount
    shown to them; a new fee under a payment on its way could leave a paid gift short, and it would drop off.
13. **Tests:** unit 6 (gift-cost), E2E `browser-gift-wrap.ts` 61 checks. Other gift E2Es run with the fee at 0 through
    `noGiftWrap()` (scripts/e2e/lib.ts) so their amounts stay plain prices.

## Review fixes (2026-12-26, one commit) - THE FROZEN RULE
**Design decision (coordinator, simplest safe rule):** ONCE THE SEASON IS FROZEN (Dec 1) THE AMOUNT AN EXISTING ACTIVE
GIFT NEEDS NEVER GOES UP, from a price rise, an admin action or a wrap change. Drops still apply. A rise seen while
frozen is flagged for the admin and applies only to gifts added later / next season; our buffer and the existing $10
absorb rule carry it. **This replaces** "As built" P1-P3 items 8 (pay-up checks the price first) and 9 (rises allowed
until 24 h before pay-up ends), the held-while-flagged part of item 9, and P4 item 12's reason (the admin fee guard
stays as an extra).
- **Where:** one pure decision `amountMayChange(current, computed, frozen)` in `@repo/lib/gift-cost`, asked by the
  engine for every active row (so EVERY path is covered: check job, accept, re-price, add/remove offer, wrap switch,
  wrap fee). While frozen a covered Elf Shop gift is secured at its stored amount (no fresh check: it could only raise).
- **H1 (paid pay-up ending short):** fixed by the rule. E2E: Checkout opened, price rises (flagged), admin accepts,
  payment lands, gift fully funded at the amount shown.
- **M2 / L10:** pay-up never looks at the item (flag, hidden, stale): it charges the stored amount. Accept / re-price /
  add offer change the ITEM; existing active rows do not rise while frozen (server rule in the engine).
- **M3:** the parent can not switch wrapping ON while frozen (`frozen`, message EN+ES); OFF works.
- **M4:** Snap a Gift amounts are price + wrapping: child tile, parent Yes/No + waiting list (with a note), admin queue.
- **M5:** no inline page read in pay-up at all; cheap refusals first, then settle, then charge. The inline daily budget
  is now only the admin's "Check prices now". **Kill switch off** = no page reads; existing gifts: in the open season a
  covered Elf Shop gift waits visibly; from the freeze on it is secured at its stored amount; unfinished ones can be
  paid up. A covered gift is never dropped while frozen.
- **M6:** `settleKid` runs before the amount for every kind of gift (stale wrapping amounts included).
- **M7:** a page that did not load never lowers the price (`checkOutcome` + `currentCents`): retry, then flag.
- **L8:** comments corrected: Family / PlatformSettings are only read by the engine, so an allocation already running
  when a switch / fee is saved may complete a gift on the value from a moment before (consistent on the gift itself).
  No write conflict added (it would make all of a family's allocations collide).
- **L9:** approving a photo gift that REFRESHES an existing public listing now settles the children on it.
- **L11 (note):** after a rise, a top-up is filled from ANY available Christmas Magic (not only "backed" Magic), and
  the parent's `photoGiftMaxCents` is checked when the gift is added only, not when its price later rises. Accepted:
  the rise is bounded (20% without a person) and the gift is already on the list.
- **L12:** "accept" keeps the reading's own date (the flag day) as the check date and queues a priority check when it
  is too old to secure a gift on. "Keep" still counts as checked now (a person looked).
- **L13 (note, scale only):** `closeUnfunded` reads the first 5,000 active rows by id; held rows stay in that window.
  Fine while held gifts are few (they are secured within a day); revisit if `heldForPrice` is ever in the thousands.
- **L14:** the "price went up" note is cleared when the price part comes down again.
- **L15:** wishlist-engine / browser-family-wishlist / browser-family-surprise change the shared dev settings inside
  their try/finally.
- **Open-season surprise "fund now" on an Elf Shop item** also charges the stored amount without a page read: if a
  later check finds a rise before it is secured, it needs a little more and the parent can pay again (nothing drops
  in the open season). Owner's earlier "check first, then charge" is therefore fully replaced, not only in December.
- **Margin exposure added by the rule (accepted):** existing gifts keep the price last synced before the freeze; a
  retailer rise after Dec 1 on a gift not yet secured is ours (buffer first, then up to `PHOTO_GIFT_ABSORB_CENTS` on
  buying day; above that the admin's purchase is refused and a person decides).
- Removed constants: `SOFT_PRICE_PAYUP_FRESH_HOURS`, `SOFT_PRICE_NO_RISE_HOURS_BEFORE_PAYUP_END`. Terms sentence
  replaced (TERMS_VERSION: see "Review fixes 2"). No new index, no backfill, no new dependency.

## Owner decisions on gift wrap (2026-12-25, owner: "4.50 is fine on is fine yes to surprise gifts")
1. **The fee stays as built.** The admin setting $3.00 = 3 Christmas Magic, which costs a giver $4.50. No change.
2. **Default ON for existing families is fine.** No change, no backfill. (Whether existing parents need a notice
   first stays a question for the lawyer: lawyer packet §5g.)
3. **A surprise gift is ALWAYS wrapped and ALWAYS carries the fee**, whatever the family's wrap switch says. A fee of
   0 (wrapping not offered) still means no fee.

### As built (decision 3)
- **One rule:** `giftIsWrapped(familyGiftWrap, settingCents, surprise)` and `wrapCentsFor(.., surprise)` in
  `packages/lib/src/gift-cost.ts`. `wrapForFamily` (`packages/wishlists/src/wrap.ts`) returns the answers for
  both kinds of gift; callers pick with `wrapOfGift(wrapNow, row.surprise)`.
- **Engine:** the add (`addItem`, surprise) and the sync of unfinished gifts (`allocateForKid`) use the per-gift
  answer, so one family can hold a surprise with wrapping next to its own gifts without.
- **Frozen rule holds:** an existing unfinished surprise of a switch-OFF family would need 3 more; while the season
  is frozen the sync skips that rise (`amountMayChange`). It rises at the next sync in an open season (from Jan 1
  only new-season rows exist, so in practice: surprises added from now on). No backfill, no script.
- **Warehouse:** `giftReadsWrap(row)` = the snapshot OR a surprise. Admin /fulfilment and sort labels show WRAP for
  every surprise, also one funded before this rule or kept at its amount by the frozen rule (we wrap those without
  the fee: a surprise only works wrapped). With the fee at 0 a surprise still reads WRAP for the same reason.
- **Family pages:** surprise list says surprises are always wrapped and what it adds (`Surprise.alwaysWrapped`);
  the surprise gift page shows price + wrapping (`Surprise.wrapPart`, amount from `getGiftWrap().surpriseWrapCents`);
  the parent wrap card says the choice does not apply to surprise gifts (`Parent.wrapSurpriseNote`). Terms
  `sections.points` gained one sentence (EN + ES); TERMS_VERSION: see "Review fixes 2".
- **Honest limits:** switching the family switch OFF never lowers a surprise. The "Gift wrapping fees" money line
  counts a surprise's fee like any other (wrap = true, wrapCents > 0).
- **Tests:** `packages/lib/test/gift-cost.test.ts` (two new tests); `scripts/e2e/browser-gift-wrap.ts` section 7b
  (switch OFF: surprise needs price + fee, frozen rule, /fulfilment WRAP, parent pages).

## Review fixes 2 (2026-12-25, second independent review of the frozen rule + surprise wrap; one commit)
**Decision (M1): every "frozen" rule of this plan means the DECEMBER freeze by its DATE** (`isDateFrozen` in
`packages/lib/src/season.ts`: phase frozen and not the admin's emergency force-freeze). In a force-freeze the engine
keeps its open-season rules. Decided per case:
- lock a covered Elf Shop gift without a fresh price check: date freeze only (the finding);
- "no existing gift ever needs more": date freeze only too. Reason: if rises were skipped in a force-freeze while a
  fresh check is still required, a gift would be secured BELOW the price that check just validated (margin rule);
- price checks may raise a price by themselves in a force-freeze (`risesAllowed`), as in an open season;
- parent wrap switch ON and a new admin wrap fee: refused in the date freeze only (in a force-freeze the engine
  applies them, so refusing would be untrue). Both are allowed again in the closed week; the messages now say so.
- **M2:** in the date freeze only the FRESHNESS test is waived. `frozenLockKind(item)` (`@repo/lib/soft-price`):
  item shown, or flagged only price_jump / fetch_failed (also when that flag hid the public listing) → secured and one
  taken from stock as always; item deleted / archived / draft / hidden by an admin (`hiddenAt`) / flagged
  out_of_stock, no_valid_offer, over_price or anything unknown → secured with `needsSubstitute: true` and NO stock
  taken (admin "Needs a substitute" list: a person decides).
- **L1:** the frozen rule is applied PER PART (`syncedParts` in `@repo/lib/gift-cost`): price part and wrapping part
  each min(stored, new) while date-frozen. A price drop is no longer lost when a wrapping rise waits on the same row.
  When the wrapping rise is not applied, the row keeps its stored wrap flag and `wrapOfCents`.
- **L3:** `wrapForFamily` reads the family and the fee one after the other (one operation at a time on a
  transaction session).
- **L4:** copy made true: `Parent.errors.wrapFrozen` ("once wish lists are no longer frozen"), admin
  `Settings.errors.wrapFrozen`, `Shop.dueNote`, `Shop.dueRow`, `Shop.waitingCheck`, `Shop.childWaiting`,
  `PhotoGifts.stale` (EN + ES); new `Parent.wrapFreezeNote` on the wrap card.
- **L5:** `getGiftWrap().fromNextSeason` (date freeze or closed) shows `Parent.wrapNextSeason` on the wrap card.
- **L6:** ONE Terms version for the whole branch: `TERMS_VERSION = "2026-12-25"` (main last used 2026-12-12). Set it
  to the real release date at push time if that differs. Changelog entry for the surprise sentence added.
- **L7:** a check that ends in "try again" saves the offers whose pages DID load and marks their read date on the
  item (`Item.soft.partialAt`, new plain Date field, NO index, no backfill); the next run uses exactly those
  readings (same date, definitive verdict, inside the freshness window) and pays only for the page that failed.
- **L2 (scale only, no change):** rows the frozen rule skips stay "stale" for the whole freeze, so the daily sweep opens a no-op transaction per such child each day; `staleWrapKidIds` has no sort and a 5,000 limit, so above 5,000 such children the same ones come back each run. Revisit before that scale (sort + cursor).
- **L8 (naming only, no change):** pay-up error code `priceCheck` (packages/families/src/payup.ts) now means "settling the gift's amount failed, nothing was charged"; the message shown is correct.
- **Tests:** unit: isDateFrozen (season), syncedParts with the reviewer's numbers (gift-cost), frozenLockKind
  (soft-price). E2E: browser-soft-funding (force-freeze does not secure; out-of-stock item → substitute, no stock),
  browser-gift-wrap (all freezes are real freeze dates; force-freeze keeps ON working; card notes),
  browser-soft-prices (partial failure → 1 page read on the next run).
- **Note for E2Es:** scripts that open the dev season with only a future freezeDate rely on the default close date;
  in the closed week (Dec 26 - 31) they will find the season closed and refuse or fail until Jan 1.
