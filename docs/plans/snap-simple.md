# Snap a Gift, simplified (owner 2026-12-26) — APPROVED 2026-12-26
Owner: "assume the gift is not in the list of current products but should be skimmed to not have duplicate data, then check UPC if
available, then request they add gift from browser addon. the picture search is becoming too complex and expensive, let's clean it up
and simplify: search our db, then upc, then request url from browser addon, we can populate info from that"

## The child's flow (one page, three steps, stops at the first hit)
1. **Search** by name: the existing gift search (kids/[id]/gifts: `listFavorites` + catalog). Found → the normal Add button.
2. **Barcode**: the live phone scanner (@repo/lib/barcode-scan, no AI), or type the digits. Server: Elf Shop match → on the list
   (`tryBarcodeMatch`, unchanged) → earlier requests → UPCitemdb (`identifyUpc`). Known → request, as today.
3. **Link**: unknown or no barcode → "Request from Santa" button on a computer (extension), "Paste a link" on a phone or tablet
   (phones can't run the extension). Both make a PageRequest → parent approves → admin queue. The extension fills in name, price,
   picture and barcode. A pasted link gives shop + product number, and a name guessed from the link that the child can correct
   (our server never opens a child's link).

## Duplicate check on every request (barcode or link), before anything is saved
barcode → Elf Shop · `productKey` → Elf Shop, then the private "Toys to check" list (admin sees name/price/picture already filled in)
· this child's open requests. Similar NAME only = a hint for the admin, never an automatic match (wrong toy risk).

## Removed
- Child: picture of the present, gallery/screenshot, picture of the barcode, "needPicture", every picture hint and message.
- Server: `identifyProduct`, `decide`, IDENTIFY_*/BARCODE_* schemas, picture upload + re-encode for snaps, the 200-a-day AI limit.
- The AUTOMATIC store search (`autoSearchRequest`, `rowsToSearch`): the most expensive part. The admin keeps a "Search stores" button
  for a barcode request without a link; a link request never needs it.
- Opt-in, privacy, terms and FAQ text about pictures (EN + ES). New opt-in wording = new version = parents opt in again.
## Kept
Old requests already in the queue stay workable. Soft-price checks (`recheckListing`) are a separate AI use: they protect the
price before money is spent. Limits, slots, Christmas Magic, admin safety checks: unchanged.

## Steps
1. Bring in E1 (branch browser-extension: link rules, PageRequest, erase, export, clean-up).
2. "Paste a link" + parent approve/decline + hand-off to the admin queue (E3 + E4 of browser-extension.md).
3. New three-step child page; duplicate check; admin queue shows link + shop + page price; shop not on our list → "add this shop".
4. Remove the picture code, messages and automatic search. Same release as 2 + 3, so a child never meets a dead end.
5. Tests, review, build. Production needs `npm run db:sync-indexes` (PageRequest) BEFORE the release.
6. Then the extension (E2, E5, E6): needs store accounts, store review and the lawyer's answer.

## Open question
ANSWERED by the owner 2026-12-26: "yes build it, paste a link can go live now so can addon" (both go live without waiting for the lawyer).

## As built (2026-12-26)
Steps 1-5 done on branch snap-simple; paste-a-link is part of it. Also in this release: the gift shop can be looked at all year
(owner: "visible year round, just not allowed to add to list until unlocked"); see CODEMAP "Gift shop visible all year".
Different from the plan: "shop not on our list → add this shop" is not a button. The admin sees the link and shop name and buys or declines.
PageRequest works without `npm run db:sync-indexes` (duplicates are checked inside the family lock); the indexes make it faster and
are the second safety net. Left: step 6, the browser add-on.
