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

## Prices
- The daily whole-shop check is gone. From the **21st** of each month (`ORDER_CHECK_FROM_DAY`), and in the December pay-up days, the daily money
  job reads each gift ON THE ORDER LIST once (`orderCheckSince`), so Fulfilment shows today's price before the order on the 1st.
- KEPT: the check when a child has enough Christmas Magic to fund a gift (a gift is never secured on an old price).
- Never read by the monthly check: gifts already flagged for the admin, and gifts with any offer from `UNREADABLE_RETAILERS` (Amazon, Walmart, Macy's, Nordstrom, Belk). Their pages refuse our reader, and two failures
  would hide the gift. Check those prices by eye when buying.
- Limit: one page at a time, 90 s a day (about 6 gifts), so about 60 different products a month. Raise it when orders get bigger.

Test: `scripts/e2e/browser-shop-pages.ts <familyUrl> <adminUrl> [screenshots]` (1,500 toys, any date).
