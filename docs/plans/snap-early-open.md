# Snap a Gift opens Dec 26 for next Christmas (owner 2026-12-25)

**Status:** BUILT 2026-12-25 on local branch `snap-early-open` (not pushed). Design decisions and tests: see "As built" at the end.

## Owner request
"Let's open up the kids' Snap a Gift each year on Dec 26 so they can start adding gifts; everything else can start
Jan 1 like we planned."

## Rules
1. **Early snap window = the closed week (Dec 26-31).** The season calendar is unchanged (open Jan 1, freeze Dec 1,
   last day Dec 25, closed Dec 26-31, reset + reopen Jan 1). Only Snap a Gift opens early.
2. **What a family can reach in the closed week** (signed in, same PIN rules): the kid selector, the child's page
   reduced to the Snap a Gift entry, the snap page, and the parent's Snap a Gift permission (opt-in / max price) page.
   Everything else keeps the closed page: deeds, wish-list browsing/adding, donations pay-up, helpers, bonus, etc.
   No Christmas Magic can be earned or spent before Jan 1.
3. **Season year.** A snap sent in the closed week belongs to the NEXT season (year + 1): its slot counts against next
   year's list, and neither the "season not open" expiry nor the "older season" expiry nor the Jan 1 reset closes it.
4. **Admin** can review, identify and price early snaps during the closed week. Nothing is added to a wish list
   before the season is open: approval of an early snap parks it as waiting (the existing "ready, needs magic" state
   or an equivalent), and the existing daily retry adds it once the season is open and backed Christmas Magic covers it.
5. **Timers.** For early snaps, the "waited too long" clocks (pending days, ready days) count from Jan 1, not from
   Dec 26, so nothing expires before children can earn magic.
6. **Unchanged:** the kill switch (admin Settings; OFF until the lawyer signs off), the parent opt-in and consent
   version, caps (open requests per child, list size), the money rules, the privacy purge dates.
7. **Copy EN+ES:** closed page says Snap a Gift is open for next Christmas (only when the switch is on and the family
   has an opted-in child); snap page says the gift goes on the list after Jan 1 once Christmas Magic covers it;
   admin queue marks early snaps "for next Christmas". Terms/Privacy only if a sentence there is now wrong.
8. CLAUDE.md "Key constants" season line gets the new rule.

## As built (2026-12-25)
- **Window** = the resolved season PHASE "closed" (Dec 26 by default; if admin moves the first closed day within
  Dec 26-31, early snapping moves with it) plus "resetting" (Jan 1 until the reset has run). Snapping stays allowed
  while resetting: a snap moves no Christmas Magic, so there is no reason for a gap between Dec 31 and the reset.
  Dec 25 and the whole December freeze still refuse.
- **Season year**: closed → year + 1; resetting → year (already the new calendar year). Slots count against that year.
- **Pure helpers** in packages/lib/src/photo-gifts.ts (snapSeason, snapSeasonPending, snapApprovalMode,
  oldestLiveSnapYear, snapClockStart, snapExpiryCutoff, snapWaitedTooLong); 8 unit tests.
- **Gate** = allow-list prop on two pages (child's page → reduced early page; snap page). Other pages and their
  server actions refuse as before.
- **Approval parks**: tryAddReady answers "parked" for an early request, so admin approve, "Try adding now" and the
  parent's Yes all leave it ready_needs_magic. The daily retry adds it once the season is open and backed magic
  covers it. ~~Price freshness (14 days from the pricing day) is a money rule and is NOT shifted: a gift priced
  Dec 27 needs a fresh price from Jan 10.~~ **Outdated 2026-12-25 (soft prices rule 8, docs/plans/soft-prices.md):**
  the 14-day gate is gone and an early snap needs NO second manual pricing. It is added in January with all its
  Magic and, because its December price check is older than 36 hours, waits in "checking the price" until the
  automatic priority price check has read the retailer's page; then it is secured at the validated price.
- **Timers** (14 days unanswered, 30 days priced) count from Jan 1 Central of the request's season.
- **No new index, no new dependency.** Kill switch, consent, caps, money rules, purge dates unchanged.
- **Tests**: scripts/e2e/browser-snap-early.ts (105 checks), unit test packages/lib/test/snap-early.test.ts.
- **Review fixes (same day, second commit)**: the public Kids' favorite listing of an early snap goes into the
  calendar season (not next season); admin queue hides last season's magic on early rows and counts days from Jan 1;
  the early page reads only the child's first name; a request dated in a future season is closed by the expiry and
  not retried; admin tip added (a price is only good for 14 days, so price from January 1; outdated by soft prices
  2026-12-25: the tip now says the price is checked again before the gift is secured); Spanish "agregar".
  E2E now 118 checks.
- **Not tested**: a literal Dec 27 server clock in the browser (the closed week is simulated with the Season
  document; services get an injected date), the real Anthropic call, a production build, the cron HTTP route.

## Owner change 2026-12-26 (live): whole child page in the closed week
Owner: "snap a gift should just be a button below the wish list component, everything should be visible". The reduced
early page (name + one card) is gone. An opted-in child now sees the NORMAL page in the closed week (Christmas Magic,
wish list, donation link, good deeds), and the Snap button sits right under the wish list card all year
(`data-testid="snap-block"`, with one "for next Christmas" line while early). The page only shows things: services
still refuse while closed, and the pages behind the other buttons (record a deed, gifts) keep the closed card.
A child without the opt-in still gets the closed card. `browser-snap-early.ts` updated (it cannot run in the real
closed week); checked on 2026-12-26 with a one-off browser run on the dev database (7 checks, phone screenshot).
