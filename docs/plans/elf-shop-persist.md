# Elf Shop: add any time, items persist year to year (owner 2026-12-22)

**Status:** BUILT 2026-12-22 on local branch `elf-shop-persist` (not pushed). See "As built" at the end and docs/CODEMAP.md "Elf Shop: add any time".

## Owner request
"Build it so I can add items during the freeze and they should persist year to year unless I delete."

## Rules
1. **Add any time.** Admin "Add to shop" (addShopItem in packages/families/src/elf-shop.ts) no longer needs the season
   to be "open": it also works while frozen (Dec 1-25), closed (Dec 26-31) and resetting. Children still can't put
   anything on a wish list outside the open season (unchanged rules elsewhere); the item is simply ready for when it opens.
2. **Persist.** On Jan 1 the catalog copy (packages/stores/src/catalog-rollover.ts) also copies the Elf Shop's PUBLIC
   items (admin-added + shared Kids' favorites) into the new season. NEVER the private one-child photo-gift items.
   An item the admin deleted/archived is not copied. A hidden/flagged item (price re-check) is copied still hidden, so
   it never reappears for families without the admin re-pricing it.
3. An item added while the season is closed/resetting after the copy already ran must still end up in the new season
   (decide by reading the code: add it to the season it will be shown in, or make the copy idempotent and re-runnable).
4. Same product never listed twice in a season (existing unique index favorite_product_1 on {seasonYear, productKey}).
5. Pictures: copies share the Blob file; a picture is deleted only when no item uses it (check the MY_SANTA cleanup in
   packages/families/src/photo-gift-cleanup.ts does not delete a picture a carried-over item still uses).
6. Admin copy EN+ES: the Shop page says items stay year to year until deleted, and (outside the open season) that new
   items show to families when the season opens.

## As built (2026-12-22)
- Rule 1: `addToShop` writes into the current season year whatever the phase (pure `shopAddSeason`, @repo/stores/elf-shop-carry).
- Rule 2: `copyElfShopCatalog` (@repo/stores/catalog-rollover), money cron step 5d, Jan 1 - Mar 31, pure `carryOverFields`.
- Rule 3: Dec adds are in year N and get copied; Jan 1 adds go straight into N+1 (the copy skips a product already listed).
- Rule 4: existing unique index, plus the upsert key `copiedFromItemId` and the house store marker `catalogCopiedYear`. No new index.
- Rule 5: no change needed: the clean-up checks every item of every season before deleting a file.
- Rule 6: `Shop.addAnyTime` + `Shop.staysNote` (EN + ES).
- "Delete" = "Stop sharing" (archived): not copied, and a copy un-shared in the new season never comes back.
- Price-check date is carried as it is: an item with an old check waits for the daily re-check (or a re-price) before families see it.
- Open for the owner: nothing re-checks RECALLS on a schedule (only when adding / re-pricing). Carried-over items therefore keep their original recall check. Want a yearly "confirm recall check" step?
- Tests: unit 15, E2E scripts/e2e/browser-elf-shop-persist.ts 63/63.

## Review fixes (2026-12-22)
- /shop is honest about timing: "Waiting for a price check: N", a per-item marker, and reworded notes (families see a carried-over item after the automatic daily price check, a few each day, or at once after a re-price). Re-check cap and the 14-day rule unchanged.
- The copy can never mark a year done with an item missing (throws instead).
- Missed January - March: admin button "Copy last season's Elf Shop items now" on /shop (audited with the admin).
- Audit row carries the whole season's total; test-only limited runs never mark or audit.
- Tests: unit 17, E2E 77/77, page audit 300/300.
- Still open (owner): scheduled recall re-check.
