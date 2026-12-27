# Toys to check: a private admin list (owner 2026-12-26, "build the private admin list")

**Why.** The owner's research file (docs/2027toys.csv: 476 toys, 10 stores) must get into the admin without families
seeing unchecked toys. Our Terms promise a recall check, 97 toys have no age, prices are one-day sale prices.

**How it works**
1. Admin → Elf Shop → **Toys to check** → upload the .csv. The server reads it (no web request, no AI) and saves one row
   per product. Uploading again (fall 2027) refreshes price/stock and adds new toys; it never undoes an admin's choice.
2. Each row shows the file's facts and a link to the store page. The admin opens the page, corrects price / age / name if
   needed, ticks ONE box (right toy, in stock and sold by the store itself, allowed (age is optional: "age is a parental choice", owner); no recall check since 2026-12-26, see toy-bulk-add.md) and presses
   "Add to the shop". That runs the existing `addToShop` (same schema, price formula, audit): one door into the shop.
3. "Set aside" hides a toy we don't want; it can be brought back.

**Rules**
- Private: only /shop/to-check reads the collection. Nothing here is ever shown to families or children.
- The file is DATA from outside: size + row limits, text cleaned, store links must be on that store's own host.
- Store picture: a separate tick, never pre-ticked (the file says: get permission before showing the pictures).
- Six new stores in PHOTO_GIFT_RETAILERS: Macy's, Nordstrom, Belk, FAO Schwarz, Kohl's, Disney Store. This also lets
  the store search, the price check and Snap a Gift buying use them (checked 2026-12-26: Anthropic's web search accepts
  all six; it refuses a whole request when one listed site blocks it, so test before adding another store).
- FAO's pictures sit on Shopify's shared picture host, so only FAO's own folder there is allowed (imagePrefixes).
- `_id` = the product key, so "one row per product" needs no extra index (nothing to run on production).

**Not done here:** pictures on the list itself (our security policy only shows our own pictures), Spanish toy names.
