# /donate open all year (owner 2026-12-12)

## Why
The owner's ads send people to /donate. From Dec 1 to Dec 31 the page only says "Community gifts aren't open right now",
so the paid clicks are lost.

Owner: "sign up is separate, donations can be for specific zipcode or just general funds, it needs to be open year round".

## Today
- `donationWindow()` (packages/payments/src/community.ts) is open only in season phase "open" (Jan 1 to Dec 1).
- `<SeasonGate>` hides the page Dec 26–31 (and during the Jan 1 reset).
- A gift is a held Payment (`purpose: "donation"`, `fulfilment: "held"`, optional `zip`). The Dec 1 split shares
  `cleanHeldDonations(seasonYear)` equally among registered kids, after the platform fee. At season end, anything
  left unsplit for that seasonYear is retained.
- `seasonYear` is the calendar year the gift was made. So a Dec 12 2026 gift would join the already-split 2026 pool
  and be stranded.

## Design
1. **One rule: `donationPoolYear(now, season)`** (pure, unit-tested; single source next to the season helpers).
   Before this season's freeze, the gift goes to this season (year Y). From the freeze onward (frozen, closed,
   Dec 26–31) it goes to NEXT season (Y+1). On Jan 1, a resetting season gets its own year. The webhook stamps the
   Payment's `seasonYear` from this rule, computed when the checkout was created and carried in metadata, and the
   server re-checks it. That way the split, season end, receipts and admin totals already file it under the right
   pool.
2. **`donationWindow()` is always open.** It returns `{ open: true, poolYear, shareAt }`, where `shareAt` is the
   freeze day of `poolYear`.
   - A Stripe checkout made before the freeze must still finish before the freeze (unchanged). One that would cross
     the freeze is refused and the donor starts again. Simplest: expires_at = min(freeze, 23.5 h), as today.
   - After the freeze, the next freeze is many months away, so it's 23.5 h.
   - The kill switch and the required admin settings (fee %, charity legal name) still apply.
3. **The /donate page stays outside `<SeasonGate>` for the giving form.** Other closed-season pages are unchanged.
   - From the freeze on, the copy says: "This Christmas's gifts are already on their way. Gifts you give now go to
     kids next Christmas and are shared out on {next Dec 1}."
   - "Raised" shows the total for the pool being collected.
   - Both options stay: all kids (general) or one ZIP.
4. **The store gift link and founding-partner store gifts** follow the same pool rule.
5. **Receipts:** the tax receipt is dated the day the gift was made (the tax year is unchanged). Its wording names
   the Christmas the gift is for when that is next season. Donor acknowledgment text: check and update only if it
   says gifts are taken only before Dec 1.
6. **Admin:** donation lists and totals show the pool year. Next season's held total is visible during December.
7. **Legal copy** (Terms/Privacy EN+ES): update any sentence that says donations close Dec 1. Mark it pending lawyer.
8. **Spanish:** follow docs/i18n/es-glossary.md and back-translate to check.

## Not changing
- News sign-up stays separate (owner).
- Equal split, platform fee, ZIP pools, the share-out date and the season calendar for families and stores.

## Verification
- Unit tests for `donationPoolYear` at the boundaries: Nov 30 23:59 CT, Dec 1 00:00, Dec 26, Dec 31, Jan 1 reset,
  and admin-moved freeze dates.
- Webhook test: a December gift gets `seasonYear` Y+1, the Y split ignores it, and the Y+1 split includes it.
- E2E on *_dev:
  - frozen-season donate page shows the next-Christmas copy;
  - test-mode checkout succeeds and the Payment `seasonYear` is Y+1;
  - the open season is unchanged.
- lint, check-types, test; all three production builds.

## Owner additions (2026-12-12)
- **Labels:** "Give Christmas Magic to the whole program" (the default) and "Give Christmas Magic to kids near me".
  "Near me" means that exact ZIP code, not a radius.
- **ZIP prefill** (a suggestion the donor can edit):
  - a signed-in parent's saved Family.zip;
  - otherwise, the Vercel `x-vercel-ip-postal-code` header (US only).
  - No browser GPS, which would need an outside reverse-geocoding service. The guessed ZIP is never stored unless
    the donor submits it.
- **"Whole program" = GENERAL FUND** (owner chose it):
  - unrestricted; Spirit of Santa uses it for operations or kids' gifts;
  - not auto-split; no platform fee;
  - shown separately in admin.
- **Older all-kids gifts** (made before this change, no ZIP) keep the equal split they were promised.
- **Store gift links** are unchanged.
- **Lawyer:** restricted (ZIP) vs unrestricted (general) gifts; receipt wording; holding December ZIP gifts about
  12 months.

## Status (2026-12-12): BUILT on local branch `donate-year-round` (not pushed)
lint/check-types/test 47/47 tasks green. E2E on the _dev DB: `browser-donate-year-round.ts` 42/42 and
`browser-family-closed.ts` 27/27 (family dev server only). Production builds were NOT run (not allowed in that session).

## Decisions made while building (read before changing donations)
- **The rule** `donationPoolYear(at, season)` (packages/lib/src/season.ts): Chicago day < this season's freeze date ->
  this year; otherwise next year. Uses the freeze DATE (admin can move it), never the force-freeze switch. On Jan 1
  (resetting) `season.year` is already the new year, so a Jan 1 gift is the new season's. Throws if handed a season
  from another year (programming error).
- **`donationPool(now)`** (packages/stores/src/season.ts) = poolYear, nextChristmas flag, shareAt (the pool year's
  freeze day), paused (= emergency force-freeze). `donationWindow()` is open in EVERY phase except that pause.
- **Checkout** writes `sos_pool` (year), `sos_pool_at` (open time, unix s) and `sos_designation` into Stripe metadata,
  server-side. `expires_at = min(shareAt, now + 23.5 h)`. In the last 31 minutes before a share-out the form says
  "come back after midnight" (`shareSoon`): Stripe needs at least 30 minutes of expiry.
- **Webhook** (handlers.ts `donationPoolFor` + pure `donationPoolCheck` in packages/payments/src/pool-check.ts):
  recomputes the year from the open time (`sos_pool_at`, else `sos_ack_at` for checkouts made before this change,
  else Stripe's PaymentIntent.created) and stamps THAT on `Payment.seasonYear`; the label is never trusted. Held for
  admin review (fulfilment "review", needsReview, listed on admin /donations) if: the label disagrees
  (`pool_year_mismatch`), the open time is after the payment or more than 23.5 h + 5 min before it
  (`checkout_too_old`, `opened_after_paid`), or a this-season checkout was paid after the share-out started
  (`paid_after_share_out`). A payment made BEFORE the share-out whose webhook arrives late is filed in that season's
  pool and shared by the next daily split run (existing "late gifts are never stranded" design); after Dec 25 the
  Jan 1 reset retains it (existing).
- **Designations** (packages/lib/src/donations.ts): `general` (whole program, the default), `zip` (kids near me),
  `allKids` (a store's gift-link gift without a ZIP). The webhook re-derives it from ZIP + store and holds a mismatch
  (`designation_mismatch`) or a pool label without a designation (`designation_missing`) for review. Gifts from
  before this change have NO designation field and keep their old meaning (ZIP or all kids).
- **General fund**: Payment fulfilment `"general"` (final at once). `cleanHeldDonations` only takes `"held"` AND
  `designation != general`, so the split, season-end retain and the pay-up wait never see it, and no fee is taken
  (the fee only exists in the split). Filed under its pool year for totals. Admin /donations shows general-fund
  totals by year.
- **"Given so far"** on /donate = every gift for the pool year being collected (general + ZIP + all-kids), never
  per-ZIP, never gifts held for review.
- **Receipts**: number + date use the TAX year of the gift day (getSeasonYear(donatedAt)), not the pool year.
  The email names the designation and, for a December gift to kids, the Christmas it is for.
  `DonationReceipt.seasonYear` = pool year.
- **Founding-partner badge** counts store gifts per Christmas over [Y, Y+1] (the Y+1 pool is empty until December).
- **Versions**: TERMS_VERSION and PRIVACY_VERSION 2026-12-12 (repo rule "bump with any change"; display-only, no
  re-accept). DONOR_ACK_VERSION donor-ack-2026-12-12 (the box's meaning changed for whole-program gifts).
  PARENT_CONSENT_VERSION unchanged (nothing about children changed). Lawyer: lawyer-packet §4b.
- **ZIP pre-fill** (apps/family/lib/donate-zip.ts): signed-in parent's Family.zip, else Vercel IP headers (US,
  5 digits). Never stored or logged; read inside /donate's Suspense hole.

## Review fixes (2026-12-12, two independent reviews of f815a45..702b097)
- **M1 gifts held for a check can now be released.** Before, nothing cleared needsReview and the admin list was
  read-only (max 50). Now admin /donations pages the list (25 a page) and each gift has a form: "Release to pool",
  "Count as general fund" (only with the donor's agreement for a kids gift: copy says so), "Keep held (refund in
  Stripe)". Refunded or disputed (not won) = keep only; already shared/kept money = "mark checked" only.
  **Safe choice when the gift's own pool is over** (Dec 26-31 of its season, or an older season): it is released into
  the pool being collected NOW (next Christmas), with its ZIP, and the admin is told. Never into a finished pool (it
  would be stranded, then kept by the Jan 1 season end). If its pool's share-out ran but the season is still frozen
  (Dec 1-25), it joins that pool and the next daily split run shares it (the existing late-gift rule).
  Compare-and-set on the row's updatedAt (+ fulfilment, refund, dispute, reason); audit `donation.review` with
  from/to; the receipt is created after a release (none without an acknowledgment, and it is not re-flagged).
- **M2 receipt date = payment moment** (Payment.paidAt = PaymentIntent.created), not webhook processing time. Lawyer
  question added (§4b): ACH authorization vs settlement date.
- **M3** "given so far" excludes refunded / disputed / flagged gifts (same KEPT_MONEY_MATCH as the general-fund totals
  and the split). **M4** a refund/dispute appends its reason. **M5** a won dispute can be released (M1).
- **M6** rollback warning: docs/PRODUCTION-SETUP.md §9.
- **C2** the acknowledgment unticks when the choice changes; one version per wording (donor-ack-2026-12-12g / k),
  checked by the server and the webhook. **C1, C3-C9** copy (EN+ES, back-translated; glossary rows added: todo el
  programa, niños cerca de ti, sin restricciones, fondo general, después de descontar la comisión). The hint is now
  outside the radio's label (aria-describedby).
- Every finding was confirmed in the code and fixed; none was rejected. M2 uses PaymentIntent.created (the Charge time is not in the webhook payload without an extra Stripe call).
- E2E: browser-donate-year-round.ts 64/64, browser-community-donate.ts 41/41 (admin review form; also fixed for the
  Snap a Gift second settings form and the whole-program default), browser-family-closed.ts 28/28.

## Open / not done
- The SeasonFrozen home banner still says giving is paused in December for KIDS' gift pages (correct for them; the
  Secret Santa card on home says /donate is open for next Christmas).
- The Y+1 split was not run for real (no time travel); proven via cleanHeldDonations(Y+1) + nextPoolTotals.
