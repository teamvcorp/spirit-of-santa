# Gift shop pages, pictures and the monthly price check (owner 2026-12-26)
"gift shop has no pagination" · "we will eventually have thousands of toys" · "cron job to do price check monthly before we
order, that's all we need" · "track products with no image, they need to be checked to correct image"

## Families: gift browser
- `kidsFavoritesPage(query)` (@repo/wishlists/favorites): 24 a page (`FAVORITES_PER_PAGE`), sorted and cut IN the database.
  "Most wished" reads one tiny row per gift to order them, then only the page's cards. The order uses the PUBLIC count (below the minimum = 0).
- One pager for Elf Shop gifts and partner-store gifts; a page past the end shows the last page. No 300 limit any more.

## Admin: /shop
- 25 a page (`adminShopPage`), search by name (`?q`), order: hidden by a price check → shared → not shared.
- "N shared gifts have no picture · Show them" (`?picture=none`). Each row: Add / Change the picture (`setShopPicture`): a link from the
  gift's OWN store (exact allowed hosts, size and time limits, re-encoded, stored by us), or blank = the picture named in the toy list.
  "Add the pictures from my list" does it for the gifts on that page. Always needs the "we have permission" tick. Audit `shop.picture` (no link).
- The old file is not deleted when a picture changes: last season's copy of the item points at the same file.

- "Edit name and age" on each row (owner 2026-12-27): `setShopDetails` (name, Spanish name, age; age may be "not set"). Audit `shop.edit`.

## Prices (weekly since 2026-12-26, owner: "change prices to weekly check so we cover more")
- Every gift ON THE ORDER LIST is read about once a week, January 1 until the December pay-up ends (`orderCheckSince`, `ORDER_CHECK_EVERY_DAYS` 7),
  by its own nightly job: family `/api/cron/prices`, 01:00 / 03:00 / 05:00 UTC, before the money job emails the list on the 1st.
- 5 gifts at a time (`ORDER_CHECK_PARALLEL`), 240 s and at most 60 page reads a run (`SOFT_PRICE_LOOKUPS_PER_RUN`): up to 180 reads a night, about
  1,000 different toys a week at best (estimate: a read takes 10-30 s; not measured live). Copies of one toy share one reading.
- Cost (estimate, not measured): one read is up to ~20,000 page tokens, so roughly 5-10 cents. Only gifts on the order list cost anything.
- KEPT: the check when a child has enough Christmas Magic to fund a gift. That one stays in the money job (`only: "funding"`).
- Never read: gifts with an offer from `UNREADABLE_RETAILERS` (Amazon, Walmart, Macy's, Nordstrom, Belk: their pages refuse our reader) and
  gifts already flagged for the admin.
- **"Check price" mark** (`OrderProduct.look`): Fulfilment's order list and the monthly email (⚠) mark every toy whose price nobody read in the
  last 8 days, plus all of the "never read" ones above.
- What hides a gift: a page that can't be read on two DIFFERENT days (`soft.triedAt`). Trouble of the AI service itself (HTTP error, no connection,
  `too_many_requests`) never counts (`aiBusy`); 5 of those end the run.

Test: `scripts/e2e/browser-shop-pages.ts <familyUrl> <adminUrl> [screenshots]` (1,500 toys, any date).
