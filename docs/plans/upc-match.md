# Barcode match against the Elf Shop: instant add (owner 2026-12-25)

Judge plan from the design pass (3 code maps, 3 designs, 1 judge). Builder: follow this; verify each fact in code before relying on it.

## Approach
FINAL PLAN (judge). Read-only pass: I read the code, ran nothing, edited nothing.

DISPUTED FACTS, CHECKED IN THE CODE
- Engine hook: `addToList` passes `onAdded: null`, and the hook runs only for a private item (`if (photo && onAdded)`, packages/wishlists/src/engine.ts). A public-item add therefore has no in-transaction hook today. The kid's own tap on a Kids' favorite writes no audit row at all.
- `FavoriteGate` receives `{ session, kidId, itemId, now }`, so a gate can read the parent's Snap consent inside the engine's transaction with no engine change.
- `favoriteGate` checks only the kill switch and "active public listing". It does not check consent.
- No barcode today: `Item` has no barcode field, `approvePhotoGift` does not select `ai.upc`, `addToShopSchema` has no barcode input.
- Jan 1 copy: `carryOverFields` and the select in catalog-rollover.ts:246 are explicit field lists. A new field is lost on Jan 1 unless added to both.
- Email: `notifyParent` is module-private and needs a request row. Its item read has no private-item filter.
- No import cycle: photo-gift-admin.ts does not import photo-gifts.ts, so a new snap-match.ts may import both elf-shop.ts and photo-gift-admin.ts.
- Mode: `mode` ("barcode" | "product") is client-sent and audit-only today.
- Terms: `TERMS_VERSION` is "2026-12-25" on this branch AND on main, so the Terms change needs a new value ("2026-12-25b"; the "b" suffix has precedent).
- Timing: the season is frozen today (no snaps), and from Dec 26 every snap is an early snap. The engine refuses every add outside phase "open". So the instant add cannot fire in production before Jan 1. What matters for go-live is binding barcodes and carrying them over Jan 1.

DECISION
1. INSTANT ADD, as the owner decided. No confirm tap. Why this is safe enough: the GS1 check digit catches every single wrong digit, and a misread must also equal a number an admin bound. The real risk is a wrong binding, so the guards sit there.
2. NO ENGINE CHANGE. The add is the existing `addToList` with a stricter gate. Cost: the `photo_gift.match` audit row is written right after the add, not in its transaction. That is still more than the ordinary favorite tap records today. The wish row is the record.
3. ONE new optional field, `Item.upc`, on public house items only. No new index, no new status, no new collection, no new dependency.
4. Binding is admin-only, three ways: a new explicit tick on the approve form, an optional box on "Add to shop", and Set / Clear per item on /shop (the remedy for a wrong binding and the way to give existing items a number).
5. One barcode on at most one public item per season, enforced in code. The match needs EXACTLY one hit.

MATCH FLOW (in `submitSnap`, after the AI answer, before step 5)
Runs only when: barcode button, checked barcode present, season phase open, not an early snap.

| Result | What happens |
|---|---|
| Added | No request row. Audit row, parent gets the existing `photoGiftAdded` email, child sees a fixed line. |
| Already listed (engine says so, or the child has a request with the same barcode) | Fixed line, nothing stored. |
| Not enough backed Magic / over parent's max / list full | Nothing stored. Fixed line plus a link to the existing gift page, which already explains why and has the Add button. |
| No match, two hits, hidden/archived/sold out, any error before the add | Falls through to today's `pending_admin` request, unchanged. |

BUILD ORDER FOR TODAY
- Part A (needed for go-live): field, carry-over, the three binding paths, admin UI.
- Part B (inert until Jan 1, small): the match, child copy, Terms line.
- If time runs out, ship A alone. Nothing in A changes behaviour for children.

NOT IN THIS SLICE: merging a second retailer into one listing as another offer; parking an early snap against the public item; a separate on/off switch; any new UPCitemdb use.

AI cost: the identify call is not saved (it is what reads the barcode). Saved: the admin step, the "Find it" search, the UPCitemdb lookup and one private Item per child.

## Steps
### docs\plans\upc-match.md
NEW, written FIRST (house rule: plan before change). Contents: owner decision 2026-12-25; the verified facts; Part A / Part B; the outcome table; the binding rules; the early-window fact (nothing fires before Jan 1); the follow-ups; the open questions; owner checklist (no db:sync-indexes for this slice; Terms sentence to confirm).

### packages\db\src\models\item.ts
Next to `productKey` (line 214) add `upc: { type: String, match: PHOTO_AI_UPC_RE }` (import PHOTO_AI_UPC_RE from @repo/lib/photo-gifts if not already imported). Comment: PUBLIC house items only; set only by an admin action (approve tick, Add to shop, /shop Set); same number at every retailer; the Snap match key; never links to a child. Add NO index. Add a comment at the index block: the lookup rides `{ storeId, seasonYear, status }`; a partial `{ seasonYear, upc }` index is a later option and would need db:sync-indexes.

### packages\db\src\models\audit-log.ts
Add two actions to AUDIT_ACTIONS: `"photo_gift.match"` (after `photo_gift.submit`) and `"shop.barcode"` (after `shop.offer`). Comments: details hold ids, enums and booleans only, never the barcode number.

### packages\lib\src\photo-gifts.ts
1. `approvePhotoGiftSchema`: add `bindBarcode: z.boolean().optional().default(false)`. The number is never in the form.
2. `addToShopSchema`: add `upc: z.string().trim().max(20).optional().transform((v) => (v ? v : undefined))`, and in its superRefine add an issue when `v.upc && !checkedBarcode(v.upc)`. Callers store `checkedBarcode(v.upc)` (digits only), not the raw text.
3. New `shopBarcodeSchema = z.object({ itemId: OBJECT_ID_RE string, upc: z.string().trim().max(20), seenUpc: z.string().trim().max(20) })`. Empty `upc` = clear; non-empty must pass `checkedBarcode`. `seenUpc` = what the admin saw (empty = none).
4. New pure `mayMatchBarcode({ mode, phase, open, early, upc }): string | null` = the checked number only when `mode === "barcode" && phase === "open" && open && !early`, else null. Update the SNAP_MODES comment: mode is no longer audit-only; the "product" button always skips the shortcut, which is the careful side, so trusting this client value is safe.

### packages\families\src\elf-shop.ts
1. New `barcodeHolder(session, { houseId, seasonYear, upc, exceptItemId? })`: `Item.findOne({ storeId: houseId, seasonYear, upc, ...PUBLIC() })` (any status; `_id: trusted({ $ne })` when excepting) -> id or null.
2. New `bindBarcodeInSession(session, { itemId, houseId, seasonYear, upc, adminId, via: "approve" | "shop", requestId? })` -> `"bound" | "kept" | "taken"`. Item already has a `upc` -> kept (never overwrite). Another public item holds it -> taken. Else `Item.updateOne({ _id: itemId, upc: trusted({ $exists: false }) }, { $set: { upc } }, { session, runValidators: true })`; modifiedCount 1 -> audit `shop.barcode` `{ op: "set", via, requestId? }` in the session -> bound; else kept. It must never throw on a conflict.
3. `shareApprovedInSession`: new optional `upc?: string` in `v`; return type gains `barcode?: "bound" | "kept" | "taken"`. Call the helper after the create and after the refresh. Not for `kept_unshared`.
4. `addToShop`: `const upc = v.upc ? checkedBarcode(v.upc) : null`. Before the picture fetch, if `upc` and `barcodeHolder` finds an item -> new error `"barcodeTaken"` (add to AddToShopResult). Create with `...(upc ? { upc } : {})`. Add `barcode: Boolean(upc)` to the `shop.add` audit details.
5. New `setShopBarcode(adminId, raw)`: Zod `shopBarcodeSchema`; house public item only (same shape as `setFavoriteShared`); the stored value must equal `seenUpc` else `changed`; for a set, `barcodeHolder` on another item -> `barcodeTaken`; one transaction: compare-and-set on the old value (`upc: seen` or `trusted({ $exists: false })`), `$set` or `$unset`, audit `shop.barcode` `{ op: "set" | "clear", via: "shop" }`. Season = the item's own `seasonYear`.
6. New `findShopItemByBarcode(houseId, seasonYear, upc)`: `Item.find({ storeId: houseId, seasonYear, status: "active", upc, inventory: trusted({ $gt: 0 }), ...PUBLIC() }).select("_id").limit(2)`; return the id only when exactly ONE row.

### packages\families\src\photo-gift-admin.ts
1. `approvePhotoGift`: add `ai.upc` to the select at line 368. `const bindUpc = !reprice && v.bindBarcode && v.exactMatch && v.shareFavorite ? checkedBarcode(req.ai?.upc) : null`. Pass `...(bindUpc ? { upc: bindUpc } : {})` to `shareApprovedInSession`. Add `barcodeBound: favorite?.barcode ?? "none"` to the `photo_gift.approve` audit details and return it on ApproveResult so the form can show a note.
2. Extract the body of `notifyParent` (line 823) into exported `emailParentGift({ familyId, kidId, itemId, template, idempotencyKey })`. `notifyParent` reads the request and calls it with today's key (`template/reqId/itemId`), so existing emails are unchanged.
3. No change to `tryAddReady`, the retry, parent Yes/No or `closeRequest`.

### packages\families\src\snap-match.ts
NEW, with teaching comments. Imports elf-shop.ts, photo-gift-admin.ts (`emailParentGift`), `addToList` + `FavoriteGate` from @repo/wishlists/engine, `getHouseStoreId`, `hasCurrentSnapConsent`.

`snapMatchGate(upc): FavoriteGate` (READ-ONLY, all reads with `ctx.session`): `favoriteGate(ctx)` AND `Item.exists({ _id: ctx.itemId, upc })` AND `hasCurrentSnapConsent` of `Kid.findById(ctx.kidId).select("photoGifts")`.

`tryBarcodeMatch(parent, { kidId, upc, seasonYear, now })` returns `{ kind: "added"; waitingForPrice: boolean } | { kind: "listed" } | { kind: "inShop"; itemId: string } | null` (null = use the normal path).
- In ONE try/catch that returns null: house store id; `findShopItemByBarcode`; pre-check `PhotoGiftRequest.exists({ kidId, seasonYear, "ai.upc": upc, status: trusted({ $in: ["pending_admin", "pending_parent", "ready_needs_magic", "added"] }) })` -> listed; then `addToList(parent, kidId, itemId, now, { favoriteGate: snapMatchGate(upc) })`.
- Map the answer: ok -> added; `alreadyListed` -> listed; `notEnoughMagic` | `overParentMax` | `cap` -> inShop; anything else -> null.
- IMPORTANT: everything AFTER a successful add has its OWN try/catch and can never turn the answer into null (a null would create a duplicate request). After the add: `AuditLog.create({ actorUserId: parent.id, action: "photo_gift.match", targetType: "kid", targetId: kidId, details: { itemId, outcome, seasonYear, barcode: true, wishListItemId? } })` for added, listed and inShop; for added also `emailParentGift` with key `photoGiftAdded/match/<wishListItemId>`.

### packages\families\src\photo-gifts.ts
`SnapResult` ok branch becomes `{ ok: true; match?: { kind: "added" | "listed" | "inShop"; itemId?: string; waitingForPrice?: boolean } }`.

In `submitSnap`, after the reject branch and before step 5: `const state = await getSeasonState(now); const win = snapSeason(state, now); const upc = mayMatchBarcode({ mode, phase: state.phase, open: win.open, early: win.early, upc: result.fields.upc });` If `upc`, call `tryBarcodeMatch(parent, { kidId, upc, seasonYear: state.year, now })`; a non-null answer returns `{ ok: true, match }`. `itemId` is included only for inShop. The daily counters keep their hit (a paid AI call happened). null -> step 5 unchanged.

Update the header comment and the `mode` parameter comment.

### packages\stores\src\elf-shop-carry.ts
Add `upc?: string | null` to CarrySource and `upc?: string` to CarriedItem. In `carryOverFields`, after `productKey`: `...(src.upc ? { upc: src.upc } : {})`. Add "barcode" to the "Copied AS IS" comment.

### packages\stores\src\catalog-rollover.ts
Add `upc` to the select string at line 246. Without it the Jan 1 copy drops every barcode.

### packages\wishlists\src\favorites.ts
`adminShopItems` / `ShopRow`: select and return `upc` (string or null) so /shop can show it. No other change in this package. engine.ts is NOT touched.

### apps\admin\app\[locale]\photo-gifts\actions.ts
Read `bindBarcode: formString(fd, "bindBarcode") === "yes"`, echo it in the values, pass only the boolean to `approvePhotoGift`. Carry `barcodeBound` from the result into the action state.

### apps\admin\app\[locale]\photo-gifts\forms.tsx
Under the `shareFavorite` checkbox (line 136), only when the row has `ai.upc` (pass it as a prop from page.tsx): an UNTICKED checkbox `bindBarcode` with label `PhotoGifts.bindBarcode` showing the number. After approve, show `barcodeBound.kept` / `barcodeBound.taken` as a note when the outcome is not `bound` / `none`.

### apps\admin\app\[locale]\photo-gifts\page.tsx
Pass `r.ai.upc` to the approve form (the form only displays it; the server reads the number from the request).

### apps\admin\app\[locale]\shop\actions.ts
1. `addToShopAction`: add `upc: formString(fd, "upc").trim().slice(0, 20)` to AddShopValues and pass it to `addToShop`; add `"barcodeTaken"` to AddShopState error.
2. New `setShopBarcodeAction`: `requireRole(authOptions, "admin")`, read `id`, `upc`, `seenUpc`, call `setShopBarcode`, `refresh()`. State errors: invalid, changed, barcodeTaken, notFound.

### apps\admin\app\[locale]\shop\forms.tsx
1. Add to shop form (after `imageUrl`, line 112): optional TextField `upc` (inputMode numeric, maxLength 20, hint `Shop.barcodeHint`).
2. New `BarcodeForm({ id, upc })`: shows the current number; one text box + Set, and a Clear button when a number exists; hidden `id` and `seenUpc`. Same useActionState pattern as `ShareButton`.

### apps\admin\app\[locale]\shop\page.tsx
In each public item row render `<BarcodeForm id={row.id} upc={row.upc} />` next to the offer tools.

### apps\admin\messages\en.json
- PhotoGifts.bindBarcode: "Barcode {upc} is on this exact product (same size and edition). Later pictures of this barcode go straight onto a child's wish list, with no check."
- PhotoGifts.barcodeBound.kept: "The shop item already has a barcode. It was not changed." / .taken: "This barcode is already on another Elf Shop item. It was not saved."
- Shop.barcode: "Barcode (UPC)"; Shop.barcodeHint: "12 or 13 digits from the box. Children who snap this barcode get this toy at once."; Shop.barcodeSet: "Save barcode"; Shop.barcodeClear: "Remove barcode"; Shop.errors.barcodeTaken: "This barcode is already on another Elf Shop item."; Shop.errors.barcodeInvalid: "That is not a valid barcode number."
- Audit labels beside lines 539-550: photo_gift.match "Snap a Gift: barcode matched an Elf Shop gift"; shop.barcode "Elf Shop: barcode set or removed".

### apps\admin\messages\es.json
The same keys, written from docs/i18n/es-glossary.md ("Tienda de los duendes", "lista de deseos", "código de barras") and back-translated to check. Example: bindBarcode "El código de barras {upc} es exactamente de este producto (mismo tamaño y edición). Las próximas fotos de este código van directo a la lista de deseos del niño, sin revisión." Keep EN and ES keys in step.

### apps\family\app\[locale]\kids\[id]\snap\actions.ts
`SnapState` gains `match?: { kind: "added" | "listed" | "inShop"; itemId?: string; waitingForPrice?: boolean }`. On `r.ok` return `{ status: "done", match: r.match, nonce }`. The Zod schema is unchanged: no barcode and no item id ever comes from the form.

### apps\family\app\[locale]\kids\[id]\snap\snap-form.tsx
In the done Alert (lines 86-92) add `data-match={state.match?.kind ?? ""}` on the span and pick the words:
- no match -> `sent` (today)
- added -> `matchAdded`, or `matchAddedPrice` when waitingForPrice; link back to the wish list
- listed -> `matchListed`; link back
- inShop -> `matchInShop` + Link to `/kids/${kidId}/gifts/${state.match.itemId}` with `matchSee`
Fixed words only; no product name on this screen.

### apps\family\messages\en.json
Snap (near line 1089):
- matchAdded: "Santa's elves know this present! It is on your wish list."
- matchAddedPrice: "Santa's elves know this present! It is on your wish list. They are checking the price."
- matchListed: "This present is already on your wish list or on its way."
- matchInShop: "Santa's elves know this present! It is in the Elf Shop."
- matchSee: "See it"

Terms, Snap a Gift body (line 770): replace "Our team checks every request." with "Our team checks every present before it can go on a wish list. A present our team already checked and put in the Elf Shop can go on the list straight away when a child sends a picture of its barcode." and change "before we approve a present" to "before we approve a present or add it to the Elf Shop".

### apps\family\messages\es.json
The same keys in Spanish per the glossary, back-translated to check. Suggested:
- matchAdded: "¡Los duendes de Santa conocen este regalo! Ya está en tu lista de deseos."
- matchAddedPrice: "¡Los duendes de Santa conocen este regalo! Ya está en tu lista de deseos. Están revisando el precio."
- matchListed: "Este regalo ya está en tu lista de deseos o viene en camino."
- matchInShop: "¡Los duendes de Santa conocen este regalo! Está en la Tienda de los duendes."
- matchSee: "Verlo"
The same two Terms edits at line 770.

### packages\lib\src\family.ts
Set `TERMS_VERSION = "2026-12-25b"` (main already ships "2026-12-25") and prepend a note to its comment: Snap a Gift section, barcode match of an Elf Shop present, pending lawyer review, display-only. Do NOT change PRIVACY_VERSION or PHOTO_GIFTS_CONSENT_VERSION: a match stores less than the notice describes, and a consent bump would pause every opt-in.

### packages\lib\test (the existing photo-gifts test file)
Add unit cases for `mayMatchBarcode`, the `upc` rule in `addToShopSchema`, `shopBarcodeSchema`, and `approvePhotoGiftSchema` defaulting `bindBarcode` to false. Find the existing test file for packages/lib/src/photo-gifts.ts first and add to it.

### packages\stores\test\elf-shop-carry.test.ts
Add cases: an item with `upc` is carried with it; an item without has no `upc` key; private and archived items still return null.

### scripts\e2e\browser-snap-favorites.ts
EXTEND this script (it already has the *_dev guard at :58, Season + settings save/restore, mkFamily / mkKid / credit, addToShop seeding, an open season, clean-up by tag). Add a "BARCODE MATCH" section using `FAKE_UPC.good` and the 311-wide fake barcode picture on `snap-input-barcode`. At the section start AND in `finally`: `Item.collection.updateMany({ upc: FAKE_UPC.good }, { $unset: { upc: "" } })`, because the fake number is fixed and browser-snap, browser-snap-admin and ux-snap-walk snap width 311 on the shared dev database. Cases are in the tests list.

### docs\CODEMAP.md
New section "BARCODE MATCH" after "BARCODE FIRST": `Item.upc` and its three writers; `bindBarcodeInSession` / `setShopBarcode` / `barcodeHolder`; `findShopItemByBarcode` (exactly one); `mayMatchBarcode`; `snapMatchGate`; `tryBarcodeMatch` outcomes; `emailParentGift`; the two audit actions; the carry-over fields. Gotchas: never fires in the early window or the freeze; `mode` is now load-bearing; nothing after a successful add may return null; no unique index, so two items sharing a number means no match; never store a public itemId on a request. Then update memory (snap-a-gift.md, reuse-map.md, project-status.md) per the always-update rule.

## Data changes
ONE new optional field: `Item.upc` (String, 12 or 13 digits, PHOTO_AI_UPC_RE; stored value always comes out of `checkedBarcode`).
- Lives only on PUBLIC house items. Carries no child or request id.
- Writers (all admin acts): the approve form's new `bindBarcode` tick (needs exactMatch + shareFavorite + approve mode; the number is read on the server from `PhotoGiftRequest.ai.upc`), "Add to shop", and Set / Clear on /shop.
- Never overwritten automatically. Changing or clearing is an explicit, audited admin action with compare-and-set.
- Carried as is by the Jan 1 copy (`carryOverFields` + the select in catalog-rollover.ts).
- No migration, no backfill: existing items have none and never match until an admin binds one.

TWO new audit actions: `photo_gift.match` (targetType kid; details itemId, outcome, seasonYear, barcode true, wishListItemId when added) and `shop.barcode` (targetType item; details op, via, requestId). Never the barcode number.

Schema inputs: `approvePhotoGiftSchema.bindBarcode` (boolean, default false), `addToShopSchema.upc` (optional), new `shopBarcodeSchema`.

Result types: `SnapResult` / `SnapState` gain an optional `match`; `shareApprovedInSession` and `ApproveResult` gain the binding outcome; `AddToShopResult` gains `barcodeTaken`; `ShopRow` gains `upc`.

NOT changed: PhotoGiftRequest, WishListItem, the wish-list engine, statuses, collections. A matched snap stores NO request row; the wish row is an ordinary Kids' favorite row (`photoRequestId` unset), so export, erase and the retention clean-up need no change.

Versions: `TERMS_VERSION` -> "2026-12-25b". PRIVACY_VERSION and PHOTO_GIFTS_CONSENT_VERSION unchanged.

## New indexes
None. Nothing is added to the owner's pending `npm run db:sync-indexes` on production (still owed for the two earlier partial indexes, unrelated to this slice).

- The match lookup and `barcodeHolder` filter on `storeId` + `seasonYear` (+ `status`) first, so they ride the existing index `{ storeId: 1, seasonYear: 1, status: 1 }` (item.ts:245) and scan only that season's house items (hundreds at most). The lookup runs once per barcode snap.
- The duplicate pre-check on PhotoGiftRequest rides the existing `{ kidId: 1, seasonYear: 1, status: 1 }` index.
- "One barcode, one public item per season" is enforced in code, not by a unique index, on purpose: a unique-index loss inside `approvePhotoGift` is reported to the admin as the misleading "changed". If two admins bind the same number to two items at the same moment, both can succeed; the match then finds two rows and fails closed to the admin queue until one is cleared on /shop.
- Later option if the shop grows to many thousands of items: a NON-unique partial `{ seasonYear: 1, upc: 1 }` index, which would then need db:sync-indexes.

## Safety rules
- A barcode reaches a shop item only by an explicit admin act: the approve tick (with exactMatch AND shareFavorite, approve mode only), Add to shop, or Set on /shop. Never from a close match, a re-price, the AI alone, UPCitemdb, or a child's snap.
- At approval the number is read on the server from PhotoGiftRequest.ai.upc and must pass checkedBarcode. The form sends only a boolean. Admin-typed numbers go through Zod + checkedBarcode and are stored as digits only.
- A bound barcode is never overwritten automatically. One number sits on at most one public item per season (checked in the binding transaction). Set / Clear on /shop is a compare-and-set on the value the admin saw, with an audit row in the same transaction.
- The match needs EXACTLY one active, public, in-stock house item of the OPEN season. Zero or two rows, hidden (flagged price) or archived (un-shared) = no match = the normal admin queue.
- The match runs only for the barcode button, only when the season phase is open and the snap is not an early snap. Frozen season, Dec 26-31 and the Jan 1 reset: skipped entirely, nothing added, no Christmas Magic moves.
- The barcode only SELECTS an existing admin-priced listing. It never sets a price, link, name or approval. The barcode comes from the server's checkedBarcode result; no barcode or item id is accepted from the snap form.
- The add is the existing engine path (addToList). The wish-list engine is not edited. Every money rule stays the engine's: backed Christmas Magic covers price + wrapping, the parent's max, slots, one product one slot, price freshness (36 h) before a gift locks.
- The gate runs inside the engine's transaction and is read-only: kill switch on, item still an active public listing, item still carries this barcode, AND the parent's current Snap consent (the ordinary favorite gate does not check consent).
- Fail closed: any error BEFORE the add falls through to the normal pending_admin request, so a match bug never loses a snap. Nothing AFTER a successful add may fall through (that would create a duplicate request); the audit write and the email each have their own try/catch.
- Daily limits stay reserved before the AI call and a matched snap keeps its hit (a paid AI call happened).
- The child sees fixed words only on the snap screen. Name and picture appear only on the existing gift page and wish list, from the admin-typed Item. Never ai.productName, ai.brand or UPCitemdb text.
- The parent is told: a matched add sends the existing photoGiftAdded email with its own idempotency key. The email never fails the snap.
- Audit rows carry ids, enums and booleans only, never the barcode number. A matched snap stores no request, no barcode number and no AI fields about the child. The public item never links back to the child who first snapped it.
- Every Mongoose filter operator ($in, $exists, $ne, $gt) is wrapped in trusted(); the upc equality is a plain validated string. Every new input has a Zod schema. New admin Server Actions call requireRole(authOptions, "admin") like the other shop actions.
- The feature stays behind the existing Snap a Gift kill switch (still off in production) and is inert until an item carries a barcode. Clearing a barcode on /shop stops matches for that toy at once.
- No new third-party dependency. No new index. E2E only on *_dev databases, and the script unsets the fixed fake barcode at its start and in finally.

## Tests
- Unit, packages/lib: mayMatchBarcode returns the number only for mode barcode + phase open + open + not early + a check-digit-valid 12/13-digit number; null for product mode, frozen, closed, resetting, early, bad check digit, missing upc.
- Unit, packages/lib: addToShopSchema accepts no upc and a valid one (spaces and dashes allowed), rejects 11 or 14 digits, letters, all zeros and a wrong check digit; shopBarcodeSchema the same, with empty upc meaning clear; approvePhotoGiftSchema defaults bindBarcode to false.
- Unit, packages/stores/test/elf-shop-carry.test.ts: carryOverFields copies upc when present, omits the key when absent, still returns null for private or archived items.
- E2E, extend scripts/e2e/browser-snap-favorites.ts (*_dev guard; unset FAKE_UPC.good at section start and in finally). Binding 1: approve a barcode request with exactMatch + shareFavorite + bindBarcode -> the public item carries upc, a shop.barcode audit row exists with no number in it, the child's private item has no upc.
- E2E binding 2: the same approval without the tick, or with exactMatch off, or without sharing -> no upc anywhere.
- E2E binding 3: an item that already has a number keeps it (kept); a second item cannot take a number another public item holds (taken at approve, barcodeTaken at Add to shop and at /shop Set).
- E2E binding 4: /shop Set, change and Clear work with compare-and-set; a stale seenUpc answers changed.
- E2E match 1 (added): season open, item bound, kid with backed Magic snaps the 311-wide picture with the barcode button -> one wish row on the PUBLIC item, zero new PhotoGiftRequest rows, one photo_gift.match audit row (outcome added, no number), form shows data-match=added, one photoGiftAdded email.
- E2E match 2 (inShop): no backed Magic -> no wish row, no request, data-match=inShop, the link opens the gift page with its notEnoughMagic hint. Same for a price above the parent's max.
- E2E match 3 (listed): snap the same barcode twice -> second answer data-match=listed, still one wish row. Also: the child has an open request with the same ai.upc -> listed, no add.
- E2E match 4 (fall through to a normal pending_admin request): item hidden; item archived; barcode cleared; two items carry the number (stamp the second with Item.collection.updateOne); the present button (mode product) with the same picture.
- E2E match 5 (consent and switch): parent opted out or kill switch off -> the existing refusal, no add.
- E2E match 6 (stale price): soft.checkedAt older than 36 h -> added with waitingForPrice, form shows the 'checking the price' line.
- E2E early window: in scripts/e2e/browser-snap-early.ts add one case: season closed with a bound item -> normal pending_admin request for year+1, no wish row, no Magic moved.
- Jan 1 copy: in scripts/e2e/browser-elf-shop-persist.ts add one assertion: copyElfShopCatalog on a bound item -> the copy has the same upc.
- Regression, re-run on the dev database AFTER the extended script: browser-snap.ts, browser-snap-admin.ts, browser-snap-early.ts, browser-elf-shop-persist.ts, snap-money.ts, ux-snap-walk.ts. Their 311-wide barcode snaps must still create a pending_admin request, which proves no barcode was left bound.
- Regression: the ordinary Kids' favorite tap (addGiftAction) and tryAddReady behave as before (engine untouched; notifyParent sends the same key as before the extraction).
- Typecheck and lint across the monorepo (SnapResult / SnapState / ShopRow / ApproveResult changes reach three apps). EN and ES message keys in step for the family and admin apps; Spanish back-translation recorded in docs/plans/upc-match.md.
- Not run by me: this was a read-only planning pass. None of the above has been executed.

## Open questions for the owner
- Matched toy but the child cannot add it right now (not enough backed Christmas Magic is the common case for a new snap; also over the parent's max). The plan stores nothing and sends the child to the toy's Elf Shop page. The other choice is today's admin request, which remembers the wish and retries daily but makes the duplicate private copy you want gone. Which do you want?
- A matched present is added with no confirm tap, as you decided. It is filled first and normally secured at once, and the Terms say a secured gift cannot be removed. Guards are the admin-only binding with its own tick and the exactly-one rule. Do you accept that, or do you want the child to see the toy and tap once first?
- A match has no per-child 'age suitable' tick and no fresh recall check. It relies on the checks made when the toy was listed, the same footing as today's tap on a Kids' favorite. Accept knowingly?
- The Terms sentence 'Our team checks every request' must change (new wording is in the plan) and TERMS_VERSION becomes 2026-12-25b. The section is already marked pending lawyer review. OK to ship the new sentence today?
- Existing Elf Shop items have no barcode. Do you want an admin to type them in on /shop before Jan 1, or let them fill in as barcode approvals come in during the closed week?
- Nothing can match before Jan 1 (frozen today, early snaps from tomorrow). If time is short today, is it OK to ship the binding half (Part A) for go-live and the instant add (Part B) before Jan 1?

## As built (Part A) (2026-12-25, branch upc-match)

Built: Part A only. An admin can save a barcode number on a PUBLIC Elf Shop item, three ways; the Jan 1 copy keeps
it. Nothing a child or a parent sees changed. Part B is NOT built (see "Not built" below).

### What was built
- `Item.upc` (optional, `PHOTO_AI_UPC_RE`, no index) + a comment at the index block. `packages/db/src/models/item.ts`
- Audit actions `shop.barcode` (written) and `photo_gift.match` (in the enum and the admin labels only; Part B writes it).
- `@repo/lib/photo-gifts`: `approvePhotoGiftSchema.bindBarcode` (boolean, default false), `addToShopSchema.upc`
  (optional, must pass `checkedBarcode`), new `shopBarcodeSchema` (blank = clear; parses to clean digits or null),
  `BARCODE_INPUT_MAX` (20).
- `@repo/families/elf-shop`: `barcodeHolder`, `barcodeHolders` (for the admin queue), `bindBarcodeInSession`
  (bound | kept | taken; never throws), `shareApprovedInSession({ upc })` returns `barcode`, `addToShop` (`barcodeTaken`;
  checked before the picture download and again inside the transaction), `setShopBarcode` (compare-and-set on
  `seenUpc`, one transaction with the audit row).
- `@repo/families/photo-gift-admin` `approvePhotoGift`: reads `ai.upc` from the STORED request; binds only for a first
  approval with exactMatch + shareFavorite + the tick; `ApproveResult.barcodeBound`; the same enum in the approve audit row.
- Jan 1 copy: `carryOverFields` + the select in `copyElfShopCatalog`.
- `@repo/wishlists/favorites` `ShopRow.upc` (re-checked with `checkedBarcode` on the way out).
- Admin UI: the tick on the approve form (only when the request has a barcode, never pre-ticked), the "already saved
  on an Elf Shop item" line on the queue row, the optional box on "Add to shop", and Save / Remove per item on /shop.
- EN + ES admin messages (see the table below).

### Where the plan was wrong or was changed (the code was followed)
1. **A note on the approve form after approving is almost never seen.** The plan says to show `barcodeBound.kept` /
   `.taken` on the form after approve. Reading the page code: a successful approval moves the request out of the
   "waiting" list, so its form is removed from the page with its state. The note is still rendered (it costs nothing),
   but the admin is really told in two other places: a NEW line on the queue row BEFORE deciding ("This barcode is
   already saved on an Elf Shop item: <name>", `barcodeHolders`) and the number shown on /shop. Not observed in a
   browser as a failing case; this is from reading the code.
2. **The plan's wording promised Part B.** "Later pictures of this barcode go straight onto a child's wish list, with
   no check" and "Children who snap this barcode get this toy at once" are not true until Part B ships. The text now
   says what is true today: the number "will be used to recognise this toy from a picture of its barcode". When Part B
   ships, these two strings (PhotoGifts.bindBarcode, Shop.barcodeHint / barcodeRowHint) should be made exact again.
3. **Two more outcomes than the plan's three.** `barcodeBound` also has `skipped` (the tick was set but exactMatch or
   sharing was not, or the request has no barcode, or it is a re-price) and `unshared` (the product's public listing is
   un-shared, so the approval leaves it alone). Without them a ticked box that saved nothing would look like "none".
4. **Error names.** The plan put `barcodeInvalid` only under Shop.errors. The /shop row form reads `Shop.rowErrors`, so
   both `barcodeTaken` and `barcodeInvalid` exist in both groups. The Add form checks the number in the action first so
   a mistyped barcode gets its own message instead of the whole-form "invalid".
5. **`setShopBarcode` returns ok without writing** when the number is unchanged or a clear finds nothing to clear (no
   audit row for a no-op). The plan did not say.
6. **The persist E2E had a check that found the re-price box as "the last `<details>` in the row".** The new barcode
   box is now the last one, so that check failed on the first run. Fixed by naming both boxes
   (`shop-reprice-details`, `shop-barcode-details`) and pointing the check at the right one.
7. **E2E placement.** The plan put every case in browser-snap-favorites.ts with the fixed fake number. As built:
   browser-snap-admin.ts tests the tick in the browser with the fixed number (its fake barcode database only knows that
   one) and unbinds it at the start and in `finally`; browser-snap-favorites.ts section 8b uses random valid numbers
   (`mkUpc` in scripts/e2e/lib.ts) on its own products, so nothing is left to clean up by number.
8. Plan facts checked and found right: the two explicit field lists of the Jan 1 copy; `approvePhotoGift` did not
   select `ai.upc`; `addToShopSchema` had no barcode input; `giftDetail` projects named fields only, so `upc` cannot
   reach a family page (also proven in the E2E).

### Not built (on purpose: Part B)
`mayMatchBarcode`, `findShopItemByBarcode`, `snap-match.ts` (`snapMatchGate`, `tryBarcodeMatch`), `emailParentGift`,
the `submitSnap` change, `SnapResult.match` / `SnapState.match`, the child copy (family en/es), the Terms sentences,
`TERMS_VERSION`, the SNAP_MODES comment, the browser-snap-early.ts case. No file of the family app was touched.

### Known limits (accepted by the plan)
- "One number, one public item per season" is enforced in code. Two admins saving the same number on two different
  items in the same instant can both succeed. Part B must therefore require EXACTLY one holder.
- The Jan 1 copy can bring a number into a season where an admin already typed the same number on another item on
  Jan 1 before the copy ran: again two holders, visible on /shop.
- An un-shared item still holds its number until an admin removes it there.

### Spanish (written from docs/i18n/es-glossary.md; back-translation)
| Key | Spanish | Back-translation |
|---|---|---|
| PhotoGifts.bindBarcode | Guardar el código de barras {upc} en el artículo de la Tienda de los duendes. Márcalo solo si comparaste el número con la página del producto y es exactamente este producto (mismo tamaño y edición): servirá para reconocer este juguete en una foto de su código de barras. Necesita las dos casillas de arriba. | Save barcode {upc} on the Elf Shop item. Tick it only if you compared the number with the product page and it is exactly this product (same size and edition): it will serve to recognise this toy in a picture of its barcode. Needs the two boxes above. |
| PhotoGifts.barcodeHeld | Este código de barras ya está guardado en un artículo de la Tienda de los duendes: {name}. | This barcode is already saved on an Elf Shop item: {name}. |
| PhotoGifts.barcodeBound.skipped | El código de barras no se guardó: para eso hacen falta las dos casillas, "exactamente lo que muestra la foto" y "Compartir como favorito de los niños". | The barcode was not saved: for that both boxes are needed, "exactly what the picture shows" and "Share as a Kids' favorite". |
| PhotoGifts.barcodeBound.unshared | El código de barras no se guardó: este producto no está compartido en la Tienda de los duendes. Vuelve a compartirlo en la página Tienda de los duendes y guarda allí el código de barras. | The barcode was not saved: this product is not shared in the Elf Shop. Share it again on the Elf Shop page and save the barcode there. |
| PhotoGifts.barcodeBound.kept | El artículo de la Tienda de los duendes ya tiene un código de barras. No se cambió. | The Elf Shop item already has a barcode. It was not changed. |
| PhotoGifts.barcodeBound.taken | Este código de barras ya está en otro artículo de la Tienda de los duendes. No se guardó. | This barcode is already on another Elf Shop item. It was not saved. |
| Shop.barcode | Código de barras (UPC) | Barcode (UPC) |
| Shop.barcodeHint | Opcional. Los 12 o 13 dígitos que están debajo de las rayas de la caja. Solo si es exactamente este producto (mismo tamaño y edición). | Optional. The 12 or 13 digits under the stripes on the box. Only if it is exactly this product (same size and edition). |
| Shop.barcodeRowHint | Los 12 o 13 dígitos que están debajo de las rayas de la caja. Solo para exactamente este producto (mismo tamaño y edición). | The 12 or 13 digits under the stripes on the box. Only for exactly this product (same size and edition). |
| Shop.barcodeNow / barcodeNone | Código de barras: {upc} / No hay ningún código de barras guardado. | Barcode: {upc} / There is no barcode saved. |
| Shop.barcodeSet / barcodeClear | Guardar código de barras / Quitar código de barras | Save barcode / Remove barcode |
| Shop.barcodeTitle / barcodeTitleSet | Código de barras: ninguno / Código de barras: guardado | Barcode: none / Barcode: saved |
| barcodeTaken (rowErrors + errors) | Este código de barras ya está en otro artículo de la Tienda de los duendes. Quítalo allí primero. | This barcode is already on another Elf Shop item. Remove it there first. |
| barcodeInvalid (rowErrors + errors) | Ese no es un número de código de barras válido. Escribe los 12 o 13 dígitos tal como están impresos. | That is not a valid barcode number. Type the 12 or 13 digits just as they are printed. |
| Audit.photo_gift_match | Foto de un regalo: el código de barras coincidió con un regalo de la Tienda de los duendes | Snap a Gift: the barcode matched an Elf Shop gift |
| Audit.shop_barcode | Tienda de los duendes: código de barras guardado o quitado | Elf Shop: barcode saved or removed |

Glossary terms used: "Tienda de los duendes", "código de barras", "artículo", "Foto de un regalo", "favorito de los
niños", "agregar" (not used here, and "añadir" is not used either), tú forms throughout.

### Verified (all run on this branch; E2E on the *_dev database only, one script at a time)
- `npx turbo run check-types lint test --output-logs=errors-only`: 51 of 51 tasks successful.
- `scripts/e2e/browser-snap-admin.ts`: 103 pass, 0 fail.
- `scripts/e2e/browser-snap-favorites.ts`: 119 pass, 0 fail (run twice, the second time after the last page change).
- `scripts/e2e/browser-elf-shop-persist.ts`: 80 pass, 0 fail (first run 79 pass, 1 fail: point 6 above, then fixed).
- After the runs the dev database held 0 items with a barcode.

### Not tested
- Two admins saving the same number at the same instant (the accepted race above) has no test.
- The `barcode-bound` note on the approve form (point 1) has no browser check.
- A re-price with the tick (`skipped`) is covered by the code path only, not by a test case.
- browser-snap.ts, browser-snap-early.ts, snap-money.ts, ux-snap-walk.ts, browser-page-audit were NOT re-run (the task
  named three scripts). No production build was run.
- Nothing was run against production. No `db:sync-indexes` is needed for this slice.

### Review fixes (Part A) (2026-12-26, same branch)
- **(a) One canonical stored form.** The same barcode can be written as a 12-digit UPC-A or as a 13-digit EAN-13
  ("0" + the UPC-A). Everything compares plain strings, so two spellings would have looked like two products.
  `checkedBarcode` now returns the 12-digit form for a 13-digit number that starts with "0" (the check digit still
  holds: weights are counted from the right, a leading 0 adds nothing). EAN-13 not starting with 0 and ISBN-13 are
  unchanged. Callers checked: `addToShopSchema` / `shopBarcodeSchema` (parse → canonical), `seenUpc` (an echo of a
  stored, canonical value: its shape check still fits), `barcodeHolder(s)`, `approvePhotoGift` (re-checks `ai.upc`),
  `@repo/vision` `decide()` (stores canonical `ai.upc` and the "UPC <number>" name), `lookupUpc` (canonical number in
  the URL; UPCitemdb accepts 12 or 13 digits), `ShopRow.upc`, the fixed fake number (12 digits, unchanged), `mkUpc`
  (starts with "2", unchanged). `carryOverFields` now runs the same check, so the Jan 1 copy canonicalises an old value.
  Data: only *_dev ever held a barcode. A dev item saved BEFORE this fix as "0…" (13 digits) shows on /shop in its
  12-digit form and its first save/remove answers "changed" (the echo no longer equals the stored text): re-type it
  after removing the field by hand, or ignore it (after the E2E runs the dev database holds no such item).
- **(b) `barcodeTaken` names the holding item** (service result `holder` → action state → "…already on another Elf
  Shop item: {name}. Remove it there first." EN + ES, both message groups).
- **(c) The tick's outcome after approval.** Chosen: read it back from the approval's audit row (the smaller CORRECT
  option: a line before deciding cannot know "unshared" or "kept", they depend on the link the admin types). The
  queue shows `barcode-note` on the row the request moved to (waiting for a parent / for Christmas Magic / closed in
  the last 7 days). The audit row holds the enum only. The in-form note stays (it costs nothing).
- **(d) /shop barcode box keeps what was typed** when a save is refused (`BarcodeState.typed`).
- **(e) Jan 1 copy backfill.** See `copyElfShopCatalog` "BARCODE BACKFILL": rules, audit, the one known limit (a number
  removed between two partial runs of one year comes back on the next run).
- **(f) Browser E2E for the "Add to shop" box** (browser-snap-favorites.ts 8b: wrong check digit message, taken message
  with the holder's name, spaces stored as digits; the item is removed with the run's tagged items).
- Not fixed, on purpose: two admins saving one number in the same instant (accepted; Part B needs exactly one holder).
- Spanish: barcodeTaken = "Este código de barras ya está en otro artículo de la Tienda de los duendes: {name}.
  Quítalo allí primero." (back-translation: "This barcode is already on another Elf Shop item: {name}. Remove it
  there first.")

- Verified (2026-12-26, *_dev database, one script at a time): `npx turbo run check-types lint test`: 51 of 51;
  browser-snap-admin.ts 103 pass / 0 fail; browser-snap-favorites.ts 128 / 0; browser-elf-shop-persist.ts 86 / 0;
  browser-snap.ts 71 / 0. Not tested: the two-admins race (accepted).

### Owner checklist
- Nothing to run on production for Part A (no new index, no migration).
- Decide whether admins type barcodes on existing items on /shop before Jan 1, or let approvals fill them in.
- When Part B ships: make the two admin texts of point 2 exact again. (Done in Part B, see below.)

## As built (Part B) (2026-12-26, local branch upc-match-b, from 45930ba)

Owner's rule (2026-12-25, verbatim): "whena toy is added to the gift shop it stays there, snap gift follow same rules
as others if points are availit goes on there wish list when paids it get ordered and sent to santa warehouse."
Built as: a snapped barcode that matches a toy already in the Elf Shop is an ORDINARY Elf Shop gift for that child.
Same Christmas Magic, slot, parent-maximum, price and secure rules as the child tapping "Add" on that Kids' favorite.
No confirm tap, no admin step, no new private item, no separate per-child safety check, no request row.

### What was built
- `@repo/lib/photo-gifts`: `mayMatchBarcode` (pure: barcode button + phase open + window open + not early + checked
  number), `barcodeMatchOutcome` + `SNAP_MATCH_KINDS` (pure: engine answer → added | listed | inShop | null), and the
  new `SNAP_MODES` comment (mode is no longer audit-only; "product" always skips the shortcut = the careful side).
- `@repo/families/elf-shop` `findShopItemByBarcode(houseId, seasonYear, upc)`: exactly ONE public holder of the
  season, and it must be active and in stock; returns the id and the item's public names.
- NEW `packages/families/src/snap-match.ts` (export `@repo/families/snap-match`): `snapMatchGate(upc)` (the ordinary
  `favoriteGate` + the item still carries the number + the child's CURRENT Snap a Gift opt-in, all read inside the
  engine's transaction), `tryBarcodeMatch` (fail closed before the add; nothing after the add can undo the answer).
- `@repo/families/photo-gift-admin`: `emailParentGift` split out of `notifyParent` (same idempotency key as before
  for the old callers).
- `submitSnap` step 4b + `SnapResult.match`; family `snap/actions.ts` (`SnapState.match`), `snap/snap-form.tsx`
  (`data-match`, `snap-match-link`).
- Copy: family `Snap.match*` (EN + ES), the Terms sentences (EN + ES), the three admin hints (EN + ES).
- `TERMS_VERSION` "2026-12-25b"; lawyer packet §5h; snap-launch-checklist §4; audit-log comment.
- The wish-list engine (`packages/wishlists/src/engine.ts`) was NOT edited. No new index, no new dependency, no
  new collection, no new status, no migration.

### Outcomes (as built)
| Result | Stored | Child sees |
|---|---|---|
| added | the wish row (ordinary favorite row on the PUBLIC item) + ONE `photo_gift.match` audit row; the parent gets the existing `photoGiftAdded` email | "Santa's elves know this present! <toy> is on your wish list now." (+ "The elves are checking the price." when the price check is old) |
| listed (already on the list, or a request with the same barcode is on its way) | nothing | "This present is already on your wish list or on its way." |
| inShop (not enough backed Christmas Magic, over the parent's maximum, list full) | nothing | "Santa's elves know this present: <toy>. It is in the Elf Shop, but it can't go on your wish list right now." + link "See the present and why" to the existing gift page |
| no match (none, two holders, hidden, un-shared, sold out, wrong button, early window, freeze, switch or consent, any error before the add) | today's `pending_admin` request, unchanged | today's "Santa's elves are checking your gift!" (or today's refusal) |

Daily picture limits count exactly as before (reserved before the AI call; a matched snap keeps its hit). The photo
is never kept.

### Where the plan was wrong or was changed (the code was followed)
1. **`getLocale()` cannot be used in the snap Server Action.** First build picked the item's name by language in the
   action; next/root-params throws inside an action, and it threw AFTER the gift was already added (found by the new
   E2E on its first run: the child would have seen an error for a successful add). Now the action returns both names
   and the client form picks with `useLocale()`. The repo already had this rule noted in parent/actions.ts.
2. **"Exactly one" is stricter than the plan's query.** The plan counted only active, in-stock holders (`limit(2)`).
   As built, ALL public holders of the season are counted whatever their status, and the single one must be active
   and in stock. So "one on sale + one un-shared item that still holds the number" = no match (the plan would have
   matched). Reason: two holders mean one binding may be wrong; a person should sort it out on /shop first.
3. **Audit row only for "added".** The plan wrote `photo_gift.match` for added, listed and inShop. The task says
   "nothing stored" for listed and inShop, so those write no audit row.
4. **The child sees the toy's name.** The plan said fixed words only. As built the line names the Elf Shop item
   (its admin-typed public name, Spanish when the admin typed one), which every family already sees in the gift
   browser. With no confirm tap, the name is how the child sees WHICH toy was added. Never AI text, never the number.
5. **"Already asked" is a little narrower than the plan.** The plan answered "listed" for any request of the child
   with the same barcode in status pending_admin / pending_parent / ready_needs_magic / added. As built an `added`
   request counts only while its wish row is still on the list, so a gift the parent removed can be snapped again.
6. **The pure decision lives in @repo/lib** (`barcodeMatchOutcome`) instead of inside snap-match.ts, so it has a
   unit test without loading the database packages.
7. **`tryBarcodeMatch` takes `mode` and the raw `upc` and reads the season itself**, so the season read is inside
   the same fail-closed try/catch (the plan read it in `submitSnap`).
8. **E2E placement.** A new script `scripts/e2e/browser-snap-match.ts` instead of extending browser-snap-favorites.ts
   and browser-snap-early.ts. It opens the season with freeze AND close date in the future (the older scripts only
   move the freeze date, which stops working on Dec 26, Central Time), and closes it on purpose for the early case.
9. **Terms wording.** The task's wording was used ("checks every product before it goes in the Elf Shop or on a wish
   list … without a new check"), not the plan's ("checks every present before it can go on a wish list …").
10. Plan facts checked and found right: `addToList` has no success hook for a public item; `FavoriteGate` gets
    `{ session, kidId, itemId, now }`; `favoriteGate` checks no consent; photo-gift-admin.ts does not import
    photo-gifts.ts (no import cycle); `notifyParent` was module-private and needs a request row; origin/main ships
    `TERMS_VERSION = "2026-12-25"`, and the constant is only printed on /terms (grep: one use in the apps).

### TERMS_VERSION "2026-12-25b": what it does to users
Nothing they have to do. The constant is used in exactly one place in the apps (`apps/family/app/[locale]/terms/page.tsx`,
the "Version …" line at the top of /terms). No user record stores an accepted Terms version, so nobody is asked to
accept again, nobody is signed out and no feature pauses. (That is different from `PHOTO_GIFTS_CONSENT_VERSION`,
which WOULD pause Snap a Gift for every child until each parent confirms; it was NOT changed.) The bump is needed
because main already shipped "2026-12-25" and the text under that number changed.

### Parent email
The plan's reuse works: a matched add sends the existing `photoGiftAdded` email ("Santa's elves found it: <toy> … on
the wish list and fully covered with Christmas Magic") through `emailParentGift`, key `photoGiftAdded/match/<wish row id>`.
Outside production it is printed, not sent; the E2E counts exactly one.

### Known limits (accepted)
- The audit row is written right after the add, not in its transaction (no engine edit). If that write fails, the
  gift stays and the failure is logged.
- If the database connection drops at the very moment the add commits, the service cannot know the gift was added
  and saves a normal request too. If an admin then approves that request with the same product link, the engine's
  "one product, one slot" rule (same product key) refuses the second add and the request is closed as already listed;
  with a different link the admin would be pricing a second copy, as for any request today. No test covers this.
- A match relies on the checks made when the toy was put in the shop (banned kinds, age, recall): no per-child
  "right for this age" tick. Owner's decision; lawyer packet §5h asks about it.
- `mode` is trusted from the browser (see `SNAP_MODES`): a forged "barcode" only helps if the picture really shows a
  barcode an admin bound.

### Spanish (written from docs/i18n/es-glossary.md; back-translation)
| Key | Spanish | Back-translation |
|---|---|---|
| Snap.matchAdded | ¡Los duendes de Santa conocen este regalo! {name} acaba de entrar en tu lista de deseos. | Santa's elves know this present! {name} has just gone onto your wish list. |
| Snap.matchAddedPrice | ¡Los duendes de Santa conocen este regalo! {name} acaba de entrar en tu lista de deseos. Los duendes están revisando el precio. | …{name} has just gn your wish list. The elves are checking the price. |
| Snap.matchListed | Este regalo ya está en tu lista de deseos o viene en camino. | This present is already on your wish list or is on its way. |
| Snap.matchInShop | ¡Los duendes de Santa conocen este regalo: {name}! Está en la Tienda de los duendes, pero por ahora no puede entrar en tu lista de deseos. | Santa's elves know this present: {name}! It is in the Elf Shop, but for now it cannot go into your wish list. |
| Snap.matchSee | Ver el regalo y por qué | See the present and why |
| Terms (sentence 1) | Nuestro equipo revisa cada producto antes de que entre en la Tienda de los duendes o en una lista de deseos. La foto de un producto que ya está en la Tienda de los duendes puede agregar ese regalo a la lista de deseos sin una nueva revisión. | Our team checks every product before it goes into the Elf Shop or onto a wish list. The picture of a product that is already in the Elf Shop can add that present to the wish list without a new check. |
| Terms (recalls) | … antes de aprobar un regalo o de agregarlo a la Tienda de los duendes. | … before approving a present or adding it to the Elf Shop. |
| admin PhotoGifts.bindBarcode (new part) | …desde ese momento, un niño que envíe una foto de este código de barras recibe este juguete en su lista de deseos de inmediato, sin revisión de un administrador (las reglas habituales de Magia Navideña y de la lista de deseos siguen aplicando). | …from that moment, a child who sends a picture of this barcode gets this toy on their wish list at once, with no check by an administrator (the usual Christmas Magic and wish-list rules still apply). |
| admin Shop.barcodeHint (new part) | …una vez guardado el número, un niño que envíe una foto de este código de barras recibe este juguete en su lista de deseos sin revisión de un administrador. | …once the number is saved, a child who sends a picture of this barcode gets this toy on their wish list with no check by an administrator. |
| admin Shop.barcodeRowHint (new part) | …mientras haya un número guardado, un niño que envíe una foto de este código de barras recibe este juguete en su lista de deseos sin revisión de un administrador. Quita el número para que eso deje de pasar. | …while a number is saved, a child who sends a picture of this barcode gets this toy on their wish list with no check by an administrator. Remove the number to make that stop. |

Glossary terms used: "los duendes de Santa", "Tienda de los duendes", "lista de deseos", "Magia Navideña", "código de
barras", "agregar" (never "añadir"), tú forms, child-friendly short sentences.

### Verified
All on the *_dev database, one script at a time, family dev server on :3010 and admin on :3002 with the fake vision
client. Machine clock 2026-12-26 00:36 - 01:03 US Eastern. The season's calendar runs on US Central time, so the runs
before 01:00 Eastern were still "December 25" for the season, and the runs after it were in the closed week.

- `npx turbo run check-types lint test --output-logs=errors-only`: 51 of 51 tasks successful (run again after the
  last code change).
- `npx turbo run build --filter=family --filter=admin --filter=store --concurrency=1`: 3 of 3 successful, with no dev
  server running.
- `scripts/e2e/browser-snap-match.ts` (new): 48 pass, 0 fail, twice: once before and once after the season's
  midnight (so also in the closed week). Its very first run found the `getLocale()` error of point 1 (3 pass, then
  "ran to the end" failed); fixed, then the two clean runs.
- Run before the season's midnight, with the final code, unchanged scripts: `browser-snap.ts` 71 pass / 0 fail;
  `browser-snap-favorites.ts` 128 / 0; `browser-snap-admin.ts` 103 / 0; `browser-snap-early.ts` 119 / 0;
  `browser-snap-privacy.ts` 68 / 0.
- After the season's midnight (the closed week) `browser-snap.ts` was started once more, unchanged: it REFUSES at
  set-up with "could not open the season + snap window in the dev DB today" (0 checks run). Why: it opens the season
  by moving only the freeze date, and from December 26 the season is "closed" by its close date. The other older snap
  scripts that open the season the same way (`browser-snap-favorites.ts`, `browser-snap-admin.ts`, and any other that
  throws "could not open the season") will refuse for the same reason until January 1. No test was weakened; the
  older scripts were not edited. That refused start left the dev gift-wrap fee switched off with its repair note
  (the script's known behaviour on a refused start); it was put back with `healGiftWrap` right after.
- After the runs the dev database held 0 items with a barcode, no Season document for 2026 (as before), the Snap a
  Gift switch as before, and none of the test families.

### Not done / not tested
- Not pushed, main not touched, nothing run against production. No `db:sync-indexes` is needed for Part B.
- `browser-snap-early.ts` did not get the plan's extra case; the early-window case is in the new script instead.
- Not re-run: `browser-elf-shop-persist.ts`, `snap-money.ts`, `ux-snap-walk.ts`, `browser-page-audit` (the task named
  five scripts; Part B does not touch the Jan 1 copy or the money engine).
- The real AI was never called (fake client only), so "the AI reads a real barcode from a real photo" is untested here.
- No test for: the audit write failing after a successful add; the lost-connection-at-commit case above; a forged
  `mode` value sent by hand (the unit test covers the rule, the browser test covers both buttons).
- The Spanish copy was written from the glossary and back-translated by the builder; no native speaker read it.
- Auto-memory files (snap-a-gift.md, reuse-map.md, project-status.md) were NOT updated by this build step.

### Owner checklist (Part B)
- Nothing to run on production (no new index, no migration). The feature stays inert until the Snap a Gift switch
  is on, the season is open (January 1) and an Elf Shop toy carries a barcode.
- Lawyer: packet §5h (the new Terms sentence; whether the parent's opt-in notice must say it too).
- Decide whether admins type barcodes on existing Elf Shop toys before January 1 (same question as Part A).
- Know the two things you accepted with this rule: no confirm tap, and no per-child age check for a matched toy.


## Review fixes (Part B, 2026-12-26)
- Terms sentence narrowed to what is checked: "every product that Spirit of Santa buys (a snapped present or one from the Elf Shop)". Partner stores' items were never checked per product by the team.
- Spanish "added" line now says "acaba de entrar en tu lista de deseos" (was nearly the same as the "already listed" line).
- A match that ends "list full" gives the child's daily try back, like the normal path (SnapMatch.listFull, server-side only).
- Not changed: browser-snap-match.ts set-up runs before its try/finally (a failed set-up can leave dev fixtures).
