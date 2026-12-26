# Snap a Gift (owner idea 2026-12-05): a child photographs a toy, AI identifies it, Spirit of Santa buys it

## Context
Under "My wish list" on a child's page, the child can take a picture of a product they found. AI (Claude vision,
claude-opus-5-5) identifies it, admin approves it, and it becomes a normal wish-list present. Spirit of Santa buys it itself and
ships it to its warehouse/office (online-order style), then mails everything in December. Amazon Associates can't be used: its
rules forbid sites directed at children, self-purchases and rewards. Amazon can still be a normal retailer bought from with a
regular business account.

Design: a 7-agent workflow (3 readers → 3 designs → judge). The winner, "Snap a Gift" (8.5/10), was merged with the
house-store reuse and leak filters from design 2 and the money rules from design 1. The full judge output is in the workflow
journal (wf_8cfcd3b2-6f3) and will be saved to `docs/plans/photo-gifts.md` in slice S0.

## Owner decisions (2026-12-05)
- **Who takes the photo:** the CHILD, on their own page (no PIN).
  - The photo is never stored.
  - If the AI can't identify the product, or sees a person or personal text, the photo is deleted at once.
  - Owner accepts this. The lawyer still confirms the COPPA wording before outside families use it.
- **One-time switch:** a parent turns "Snap a Gift" on per child in the parent area (consent record). It is off by default.
- **Price limit:** no platform maximum. A parent may set an OPTIONAL max price per child in the parent dashboard.
- **Money rule:** a child can only add it if CURRENT available Christmas Magic ≥ the price, from money already received.
  - Money counts once its payment is **7 days old** and not refunded or disputed.
  - Otherwise the same rules as every present: 5-gift cap, oldest-first funding, season windows.
  - A pending request takes one of the 5 slots.
- **After the AI confirms:**
  - The SELLER's product picture is saved in our DB (same upload checks).
  - The seller's product LINK is always stored as a backup.
- **Pending in admin:** every request waits in an admin queue.
  - A side function gathers the product data (name, brand, retailer, link, picture, suggested price) for the admin to confirm.
  - The AI never sets the final price; the server computes it from admin-confirmed figures.
- **Disclosure** (EN + ES, on the snap screen + Terms): "Not every present can be made with Christmas Magic. If Spirit of Santa
  can't get it, it won't show up on the wish list."
- **Can't be made:**
  - The child sees nothing.
  - The parent gets a short "We couldn't get this one" note (parent area + daily email).
- **Launch:** build and test now, with a feature switch (admin Settings). The live site has only the owner's family.
- **"Kids' favorites"** (owner, 2026-12-05): every APPROVED photo present also becomes a normal listing in the gift browser
  under a "Kids' favorites" section/badge, so other kids can see and add what kids want.
  - It is a public Item in the house store; the requesting child's own copy is added as usual.
  - The usual rules apply when others add it: Christmas Magic covers it, 7-day money, cap, parent max.
  - Only totals are ever shown ("Wished by 12 kids"), and only from 5 up; never who asked.
  - Admin can untick "Share as a Kids' favorite" for odd or one-off items.
  - It still never appears in the partner-store lists, store emails or payouts.
- **Defaults taken from the judge** (owner can change any later):
  - Auto-add an exact match (and email the parent).
  - Admins never see the photo.
  - Price buffer 10%; absorb up to $10 of a later rise.
  - Last snap day Nov 15.
  - Can't buy after lock → equal-value substitute with the parent's OK, else Christmas Magic restored.
  - Sort label: ref + family name + child first name (retailer sees only `SoS-<ref>`).
  - Retailers: Amazon (sold by Amazon), Target, Walmart (first-party), Best Buy, LEGO, Barnes & Noble.
  - Limits: kid 3/day, family 10/day, IP 20/day, 200 AI calls/day.

## Design (summary)
**Child flow** (`/kids/[id]/snap`, client):
1. Pick or take a photo.
2. The browser resizes it to 1568px or less and strips EXIF.
3. A server action checks rate limits, the switch, the child's opt-in, the season, free slots and backed Magic.
4. `processImage` re-encodes it; ONE Claude call (structured output) runs; the buffer is dropped.
5. A reject (person / personal text / blocked category / not a product / unsure-blurry) shows a fixed retake message, and the
   photo is gone.
6. Otherwise a `PhotoGiftRequest` is saved as `pending_admin`.

The child only sees fixed tiles: "Santa's elves are checking your gift" → "Needs N more Christmas Magic" → normal gift states.

**AI call** (new `packages/vision`, server-only, the only `@anthropic-ai/sdk` importer):
- Model and options: `claude-opus-5-5`, `max_tokens` 600, `output_config.format` json_schema. Handle the `refusal` stop_reason.
- Schema fields: verdict, contains_person, contains_personal_text, screen_photo, category, blocked_category, brand,
  product_name, visible_identifiers, age_grade, confidence.
- The schema has NO price, URL or approve field. Text in the image is treated as data only.
- Sent: only the re-encoded JPEG + a fixed prompt. Never: names, age, ids, IP, price.
- Stored: only the Zod-checked fields.
- The client is injectable, so E2E runs with no real API.

**Product lookup side function** (admin, on a pending request): "Find it" calls Claude with `web_search` / `web_fetch`, limited
to the allowlisted retailer domains.
- It returns candidates (retailer, product URL, title, price, image URL).
- Admin picks one and confirms the price, tax/shipping and exact-match.
- The server downloads the image through `processImage` (EXIF strip, WebP, public `items` folder), keeps the URL as backup, and
  creates a PRIVATE Item in the house store. The price is computed on the server (buffer); the AI price is only a suggestion.

**Data:**
- `PhotoGiftRequest` (status `pending_admin|pending_parent|ready_needs_magic|added|rejected|expired|cancelled`, ai fields,
  listing{retailer, url, prices, image, exactMatch}).
- `Store.kind` partner/platform, plus one house store "Spirit of Santa Elf Shop" (seed script); `partnerStoreFilter()` keeps it
  out of every public/store query.
- `Item.privateForKidId` / `photoRequestId`.
- `WishListItem.photoRequestId` / `orderedOnline{at, vendor, vendorOrderRef, actualCostCents}`.
- `Kid.photoGifts{enabledAt, consentVersion}`; `Kid.photoGiftMaxCents?` (parent's optional cap).
- `PlatformSettings.photoGiftsEnabled`.
- Audit actions `photo_gift.*`, `wish.order_online`.
- New constants in `limits.ts` + `packages/lib/src/photo-gifts.ts`.

**Money (`packages/wishlists/src/backing.ts`):**
- `backedAvailable = min(available, cleared − outflows)`.
- "cleared" = earn rows ≥ 7 days old whose Payment succeeded, `refundedCents` = 0 and is not disputed.
- The add uses engine `addItem` photo mode, fully covered, then `allocateForKid(firstId)` → fully funded at once.
- The existing kid/surprise add behaviour is pinned by tests first.

**Buying:**
- `/fulfilment` "To buy online" list (house store, locked): ref, product link, price, family name + child first name.
- "Mark bought" (vendor, order #, actual cost) → `shipped` → `markReceived` (no store payout) → `markSentToFamily` in December.
  - S3 review (enforced): a house gift received before its ship window (canShipGift, the partner-store rule) waits in a
    read-only "Held at the warehouse" list (no address, no button); `markSentToFamily` refuses it with `notYet`.
  - S3 review DEFAULT (owner may change): a house gift whose family deleted its account is NOT bought (it leaves the
    "To buy online" list; `markBoughtOnline` answers `changed`). Nothing was spent on it yet, unlike a partner gift the
    store already set aside. If the owner wants such gifts bought anyway (e.g. to donate), drop `familyDeletedAt: null`
    from the toBuyOnline filter and markBoughtOnline in `packages/wishlists/src/fulfilment.ts`.
- `/fulfilment/labels` prints the sort labels.

**Clean-up:**
- Rejected or expired requests are purged after 30 days; added requests after the gift is sent.
- Erase and export cover requests.

## Slices (each: plan → build → E2E → commit → review → fix commit → CODEMAP + memory; push only after the owner looks)
- **S0 Docs:**
  - `docs/plans/photo-gifts.md` (full design + owner answers).
  - `docs/vendor/anthropic.md` (structured outputs, images, refusal, web search/fetch, retention/ZDR, minors policy).
  - Lawyer-packet section.
- **S1 House store:** `Store.kind`, private Item, `partnerStoreFilter()` everywhere, seed script, leak E2E over every public
  listing.
- **S2 Money:** `backing.ts` + tests; `addItem` photo mode + regression tests.
- **S3 Buying:** to-buy list, mark bought, labels, receive without payout, money summary line.
- **S4 Snap:** `packages/vision` (fake client for tests), the snap page, the request model, parent opt-in + optional max,
  limits, the kill switch, the child tiles, the disclosure.
- **S5 Admin queue + lookup:** "Find it" (Claude web search/fetch), approve/reject, image download + link, auto-add, parent note
  on reject, expiry/re-price cron.
- **S6 Kids' favorites:**
  - Approved items shared into the gift browser: a section/badge plus a "Wished by N kids" total (≥5).
  - An admin share toggle.
  - E2E: other kids can add one under the same money rules; no identity leaks.
- **S7 Compliance:** privacy/terms/notice (EN+ES), consent version bump, erase/export, offline eval set, launch checklist,
  security review.
  DONE 2026-12-05 (CODEMAP "Snap a Gift" S7): eval = docs/plans/snap-eval.md, owner launch list =
  docs/plans/snap-launch-checklist.md. Clean-up rule as built: closed requests 30 days after closing; added requests
  30 days after the gift is sent (or leaves the list); erase deletes requests + never-used private items + their pictures.

## Dependencies (owner rule 2026-12-05: keep it contained)
- The ONLY new outside dependency is Anthropic's official SDK `@anthropic-ai/sdk`, pinned to an exact version.
- Everything else is built inside the repo with what's already here: Next.js, Mongoose, Zod, `sharp` (already used for photos),
  Vercel Blob (already used).
- No new libraries for the camera, image handling, scraping or queues:
  - The camera is a plain `<input type=file capture>` plus a browser canvas.
  - Retailer lookup uses Claude's own web search/fetch tools, not a scraping library.

## AI backup (if Claude is unavailable or refuses)
1. **Refusals:** each call sends the server-side fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`), so a
   safety decline is retried on a fallback model inside the same call.
2. **Outages / overload (429/529/timeout):**
   - The SDK retries once.
   - Still failing: the child sees "The elves are busy, try again later". The photo is NOT kept (owner rule) and it doesn't count
     against the child's daily limit.
   - A daily budget plus the kill switch stop runaway cost.
3. **Admin path without AI:**
   - Admin can always add a request by hand: type a product name and run "Find it", or paste a retailer link.
   - So buying, approving and Kids' favorites keep working even if the AI is down for days.
4. **"Find it" (web search) failing:** the admin enters the retailer, link, price and picture manually. Same checks, same server
   price formula.

## Env (owner fills in)
`ANTHROPIC_API_KEY` (new; server-only; family + admin Vercel projects; `turbo.json`; `.env.example`). Existing:
`BLOB_READ_WRITE_TOKEN`, `MONGODB_URI`.

## Lawyer must confirm before outside families
1. COPPA: the child-taken photo; per-child parent opt-in as consent; a consent version bump.
2. Anthropic as a service provider (retention ~30 days vs ZDR; DPA).
3. Privacy and terms wording: banned categories, no cash refunds, substitute policy.
4. Spirit of Santa as buyer of record: sales tax, liability, holding goods.
5. Retailer terms for buying on others' behalf.
6. Storing retailer product images (copyright): keep the link; prefer images retailers or makers allow.

## Verification
- Unit: backing (hold, refund, dispute, pooled donate); schema/Zod; the price formula; leak filters.
- E2E on the `*_dev` DB with the fake AI client:
  - The snap → reject paths delete everything.
  - A pending request appears in admin; "Find it" (fake), then approve.
  - Auto-add only when backed Magic covers it; the parent max is respected.
  - Lock → to-buy → bought → received → sent.
  - The house store never appears in public listings.
- One manual live check with the owner's key and an owner-taken toy photo.
- Page audit with the new pages; `npx turbo run lint check-types test build`.
- An independent review per slice.


---

# Appendix: full design from the 2026-12-05 design workflow (judge output)

Owner answers above WIN where they differ (child takes the photo on their own page; no platform price cap, optional parent max; build and test now; Kids' favorites; Anthropic SDK is the only new dependency).

## Recommended design: Snap a Gift (winner: Design 3, with parts taken from Designs 1 and 2)

**Status:** plan only. Today is 2026-12-05 and the season is frozen, so build it with the switch off (`PlatformSettings.photoGiftsEnabled=false`). Turn it on no earlier than Jan 1 2027, after the lawyer signs off and the notice version is bumped.

Checked in the repo for this plan:
- `Payment` already has `status`, `refundedCents` and `dispute.status` (packages/db/src/models/payment.ts). Earn rows carry `cents` and `stripePaymentIntentId` (packages/db/src/models/transaction.ts).
- The engine already has `allocateForKid(..., firstId)` and the `MIN_CENTIPOINTS_TO_ADD_ITEM` gate at engine.ts:265. `recipients()` and `adminStep()` exist in fulfilment.ts.

So the "backed money" check can be built on fields that already exist. One catch: refunds and chargebacks are flagged but never taken back from a child's balance, so the backing check **must** leave out money that was refunded or disputed.

### 1. Flow
1. **Opt-in, per child, under the PIN** (`/parent`). A separate toggle, off by default. It shows the new notice section (EN+ES): Anthropic is the AI provider, the photo is never stored by us, and the provider keeps it for a stated time. Saves `Kid.photoGifts={enabledAt, consentVersion, byUserId}` and writes the audit row `photo_gift.optin`. Turning it off stops collection at once and expires the child's open requests. The `PARENT_CONSENT_VERSION` bump sends families through the re-consent gate that already exists. There is no new $5 charge (lawyer to confirm).
2. **Child page, "My wish list" card.** The button "Snap a gift I found" shows only when all of these hold: the switch is on, the child is opted in, the season is open and before `PHOTO_GIFT_SUBMIT_CLOSE`, gifts on the list plus open requests are under `itemCap`, and the child has fewer than 2 open requests. The button only links to the PIN page. **No camera on a page without the PIN.**
3. **Taking the photo, under the PIN** (`/kids/[id]/snap`, built like the surprise page, added to `safeNext`, with `lockAndLeaveAction`). It uses `<input type=file accept="image/jpeg,image/png,image/webp" capture="environment">`, so the `camera=()` header stays as it is. An overlay says "Only the toy, no people". In the browser, a canvas re-encode shrinks the photo to 1568px or less and removes EXIF. The parent ticks "No people, names or addresses in this picture". Nobody types anything.
4. **Server action `submitPhotoGiftAction`:**
   - Checks: `unlockedParentOrNull`; Zod on `{kidId, confirm: literal(true), photo: File ≤2 MB, jpeg/png/webp}`; the child belongs to this family; opted in; switch on; season window; cap slots; backed Magic is at least `PHOTO_GIFT_MIN_PRICE_CENTS` (a cheap gate before spending on the AI).
   - Rate limits run **before** the AI call: per kid, per family, per IP, plus a global daily circuit breaker.
   - Then `processImage()`: magic-byte check, 24 MP cap, sharp re-encode, metadata removed. **One Claude call.** The buffer is dropped when the call returns.
   - Our own API failures (429/529/timeout) show "the elves are busy" and do not count against the family's limit.
5. **The parent alone sees the AI's suggestion.**
   - A forced reject (person or personal text in the photo, blocked category, refusal, not a product, several items, blurry) shows a fixed EN/ES retake message keyed by the enum. Only an anonymous audit row is saved.
   - Otherwise the parent sees "Is this it? <brand> <product name>" and picks "Yes" or "Retake".
   - "Yes" saves `PhotoGiftRequest{status:"pending_admin"}`.
   - AI text never appears on a child-facing page.
6. **The child sees only fixed tiles** with a generic picture: "Santa's elves are checking your gift", then "A grown-up needs to say yes", then "Needs N more Christmas Magic". After that the normal gift states apply, with platform wording: Secured! → "The elves bought it!" → "At the North Pole workshop" → "On its way".
7. **Admin queue `/photo-gifts`** (`requireRole("admin")` in the page and in every action).
   - Shows: the AI fields, the child's **age** (no name), the child's backed Magic in dollars, search links built on the server for allowed retailers (URL-encoded), and "Reuse last listing" when the same item was priced in the last 14 days.
   - Approve form: retailer (enum), product URL (https, host on the allowlist), display name (EN, plus optional ES), list price, tax plus shipping to the warehouse, exact match yes/no, optional stock image (`uploadPublicImage` into `items`, owner = house store), and 3 required checkboxes: age-suitable, not a blocked category, no CPSC recall found (with the date checked).
   - The **server** computes `priceCents = ceil((list+taxShip)*(10000+PHOTO_GIFT_BUFFER_BPS)/10000)`, refuses anything above `PHOTO_GIFT_MAX_PRICE_CENTS`, and creates a private Item directly (not `createItem`): house store, `privateForKidId`, `inventory:1`, active.
   - Reject uses a fixed reason enum.
8. **Adding it to the list (all in one transaction):**
   - Exact match and covered → add in photo mode, then `allocateForKid(kidId, s, now, newWishId)`. Assert the gift is `fully_funded`, otherwise abort. Status becomes `added` and the parent gets an email.
   - Not an exact match → `pending_parent`. The parent sees a card under the PIN (thank-note pattern) and approves with Yes, which runs the same covered add.
   - Not covered → `ready_needs_magic`. The child's tile shows "Put it on my list!" once it is covered. That is the existing no-PIN child add, re-checked on the server.
   - A listing older than `PHOTO_GIFT_LISTING_DAYS` goes back to the admin for re-pricing.
   - Open requests expire at the submit close, or at the latest the Dec 1 freeze.
9. **Buying it:**
   - `lockFundedItems` locks the gift and writes `spend:<id>`. The spend is final, and buying happens only after it.
   - Admin `/fulfilment` gets a new **To buy online** list (`storeId:HOUSE, status:"locked"`). Each row shows ref, product link, all-in price, and family name plus child first name via `recipients()`. No address is decrypted.
   - The admin buys with the business account and ships to `shippingAddress()`. The retailer order carries **only `SoS-<ref>`**.
   - "Mark bought" (vendor enum, vendor order number, actual cost) runs `adminStep("wish.order_online")`: `locked→shipped`. A price rise up to `PHOTO_GIFT_ABSORB_CENTS` is absorbed. Otherwise `arrangeSubstitute`, with the parent's OK.
10. **Receive and send:**
   - `/fulfilment/labels` prints internal sort labels: ref, family name, child first name.
   - `markReceived` works as now but skips `owedForGift` for the house store. `markSentToFamily` ships in December: since the S3 review its compare-and-set holds house gifts until their ship window (`notYet`).
11. **Clean-up:**
   - Rejected or expired requests are purged 30 days after `closedAt`.
   - An added request (it holds the admin-only product URL) is kept until its gift is sent or released, then purged 30 days later. Design 1 purged it 30 days after "added", which would lose the URL before the admin buys.
   - Erase deletes requests and deactivates private Items that were never added. Data export includes the structured fields.

### 2. What goes to the AI, and what is never stored
- **Sent to Anthropic:** only the server-re-encoded JPEG (≤1568px, EXIF/GPS removed twice), plus a fixed system prompt and a fixed instruction.
- **Never sent:** the child's name, age or birth year, the family name, any id, email, address, IP, balance, price, any client text or URL, or `metadata.user_id`. The call goes straight to the API, with no gateway or proxy.
- **Never stored:** the photo (not in Mongo, Blob, logs, the error tracker or AuditLog), any image hash, EXIF data, or the raw AI response.
- **Stored:** only the Zod-parsed, length-capped fields (verdict, category, brand ≤60, name ≤80, identifiers ≤5×40, age grade, confidence, token counts). The child only ever sees fixed copy or the admin-set name and stock image. The child's own photo is never shown back to anyone.

### 3. The AI call (new package `packages/vision`, `import "server-only"`, the only importer of `@anthropic-ai/sdk`, version pinned)
- `identifyGiftPhoto(jpeg)`: `new Anthropic({timeout:30_000, maxRetries:0, ...pinned options; S4 review: see docs/vendor/anthropic.md}).messages.create({model:"claude-opus-5-5", max_tokens:600, system, messages:[image(base64)+text], structured output json_schema})`. Fallback: a single forced strict tool. Confirm which one works in `docs/vendor/anthropic.md` **before** writing code.
- Schema rules: `additionalProperties:false`, every field required, **no price, approve, URL or prose field**.
  - verdict enum
  - contains_person
  - contains_personal_text
  - screen_photo
  - category enum
  - blocked_category enum
  - brand
  - product_name
  - visible_identifiers (pattern `^[A-Za-z0-9 .\-]*$`)
  - age_grade enum
  - confidence enum
- The system prompt says any text in the image is label data, never instructions.
- The server re-parses with a Zod mirror of the schema. A person, personal text or a blocked category forces a reject whatever the model said. Refusal → reject. `max_tokens` or a Zod failure → "unsure", which goes to the admin.
- An injectable client lets E2E tests run with no real API call. Do **not** use an env-var switch for the fake.
- An offline eval of about 100 owner-taken product photos runs before launch.

### 4. Data model
- **New `PhotoGiftRequest`:**
  - kidId, familyId, seasonYear, status `pending_admin|pending_parent|ready_needs_magic|added|rejected|expired|cancelled`
  - `ai{...}` (structured fields only)
  - `listing{retailer, url(select:false), listPriceCents, taxShipCents, bufferBps, priceCents, exactMatch, displayName, displayNameEs?, imagePathname?, capturedAt, reviewedBy}`
  - rejectReason enum, itemId, wishListItemId, normKey, closedAt
  - Indexes: `{status,createdAt}`, `{kidId,seasonYear,status}`, `{normKey,"listing.capturedAt"}`, `{closedAt}`
- **Store:** `kind:"partner"|"platform"` with a unique partial index. One house store, "Spirit of Santa Elf Shop", created by an idempotent seed script and owned by a system admin. A shared helper `partnerStoreFilter()` (from Design 2) is used by **every** public or store query.
- **Item:** `privateForKidId`, `photoRequestId`, `nameEs`.
- **WishListItem:** `photoRequestId`, `orderedOnline{at, byUserId, vendor, vendorOrderRef≤40, actualCostCents}`. The existing `shipped` status means "bought, on its way to us".
- **Kid:** `photoGifts`. Also update the header comment.
- **PlatformSettings:** `photoGiftsEnabled`.
- **AuditLog:** new actions `photo_gift.{optin,optout,submit,ai_reject,parent_confirm,approve,reject,reprice,add,expire}`, `wish.order_online`; new targetType `photo_gift_request`. `details` hold ids, enums and cents only. Add admin labels for each.
- **limits.ts:**
  - Price: `PHOTO_GIFT_MAX_PRICE_CENTS`, `_MIN_PRICE_CENTS`, `_BUFFER_BPS`, `_ABSORB_CENTS`
  - Timing: `_LISTING_DAYS`, `_CREDIT_HOLD_DAYS`, `_RETENTION_DAYS`
  - Volume: `_MAX_OPEN_PER_KID`, `_PER_KID_DAY`, `_PER_FAMILY_DAY`, `_PER_IP_DAY`, `_AI_CALLS_PER_DAY`
  - Image: `_MAX_BYTES`, `_MAX_EDGE_PX`
  - Enums in `packages/lib/src/photo-gifts.ts`: categories, blocked list, retailers `{id, hosts, searchUrlTemplate}`, reject reasons, verdicts, age grades
  - `PHOTO_GIFT_SUBMIT_CLOSE` goes into the season-window helpers.

### 5. Money rules (owner's rule, enforced in the add transaction every time)
- `backedAvailableCentipoints(kidId, session, now) = max(0, min(kid.availableCentipoints, cleared − outflows))`.
- **cleared** = this season's earn_* rows with `cents>0`, older than the hold, whose `Payment.status==="succeeded"`, `refundedCents===0` and `dispute.status` is empty or `won`. `adjustment_credit` is never counted.
- **outflows** = escrow − release + spend + forfeit + adjustment_debit.
- The add requires `backed ≥ itemPriceCentsToCentipoints(priceCents)`. It is checked at auto-add, at the parent's OK and at the child's tap.
- The gift is filled first via `firstId`, so it is secured at once and can never end up unfunded.
- Prices come only from admin-entered retailer figures, computed on the server. The AI and the client never supply a price.
- Before building backing.ts, check how pooled /donate split credits link to a PaymentIntent.

### 6. Reuse and engine change
- Use Design 2's **in-place photo mode** in `addItem`, not Design 3's `addItemInSession` refactor, to keep risk low on the busiest code path:
  - mode `photo`: `privateForKidId===kidId`, else `itemUnavailable`
  - full-cover backed check, which replaces the `MIN_CENTIPOINTS_TO_ADD_ITEM` gate
  - new result `notEnoughMagic`
  - `firstId` allocation
- Pin the existing kid and surprise add behaviour with tests **before** the change.
- Reused unchanged: lock, release, remove (PIN), closeUnfunded, reset, `maskSurprise`/`kidWishList`, `orderRef`/`shippingAddress`/`adminStep`/`recipients`/`markReceived`/`markSentToFamily`/`arrangeSubstitute`, `processImage`, `hitRateLimit`/`clientIp`/`ipKey`, the moderation queue pattern, the thank-note parent-approval pattern, the re-consent gate, and the cron purge pattern.
- **House-store exclusions** (each with a regression test, plus one E2E that checks every public listing):
  - catalog browse/search/page/categories/detail (a private item opens only for its own child)
  - partners, partnerBySlug, North Star donors
  - Jan 1 rollover
  - store digests
  - owedByStore, recordPayout, seasonMoney (add an online-purchase cost line from `actualCostCents`)
  - admin store lists, approval, dashboard counts, engagement stats

### 7. Files (main)
- New: `docs/plans/photo-gifts.md`, `docs/vendor/anthropic.md`, `packages/vision/*`, `packages/db/src/models/photo-gift-request.ts`, `packages/lib/src/photo-gifts.ts`, `packages/wishlists/src/{backing.ts,photo-gifts.ts}`, `packages/stores/src/house-store.ts`, `scripts/seed-house-store.ts`, `apps/family/app/[locale]/kids/[id]/snap/{page,snap-client,actions}`, `apps/admin/app/[locale]/photo-gifts/*`, `apps/admin/app/[locale]/fulfilment/labels/page.tsx`, `scripts/e2e/browser-photo-gifts.ts`, `scripts/eval/photo-gift-eval.ts`.
- Changed:
  - Models and limits: models store/item/wish-list-item/kid/platform-settings/audit-log; `limits.ts`; `PARENT_CONSENT_VERSION`
  - Wish lists and stores: wishlists engine/catalog/fulfilment/payouts/payout-amount; stores partners/catalog-rollover/admin/queries
  - Families: families erase/data-export
  - Family app: wish-list-card; parent page and actions; `lib/parent.ts` safeNext; family `next.config.ts` (`serverActions.bodySizeLimit:"2mb"`)
  - Admin app: admin fulfilment page and actions; dashboard and nav
  - Shared: messages en/es for both apps; money cron (expire, re-price, purge)
  - Config and docs: `turbo.json`; `PRODUCTION-SETUP.md`; launch checklist; `lawyer-packet.md`; CODEMAP; reuse-map; memory

### 8. Safety summary
- **Collection:** COPPA collection happens only with a parent present (PIN plus a confirmation tick). Opt-in per child, with the consent version recorded and an opt-out.
- **Storage:** no photo is stored; only fields the AI returned and Zod checked are kept.
- **No AI text to children:** the child never sees AI text, and every name the child sees was set by an admin.
- **The AI decides nothing:** it can neither price nor approve, and injected text can at most mislabel a request in the admin queue.
- **Product safety:**
  - Blocked categories are checked 3 times: AI enum, server rule, admin checkbox.
  - Age grading is checked against the child's age.
  - CPSC recalls are checked at approval and again at purchase.
  - Only allowlisted first-party retailers are used (counterfeit control).
- **Abuse:**
  - Rate limits and a daily budget, all applied before the AI call.
  - Price ceiling.
  - Refunds only ever go back as Christmas Magic, never cash.
- **Retailers:** they see only `SoS-<ref>` and the warehouse address.
- **Every state change:** compare-and-set plus AuditLog in one transaction.
- **Key and kill switch:** `ANTHROPIC_API_KEY` is server-only. A kill switch can turn the feature off.

### 9. Slices (each: plan → build → E2E → commit → review → fix commit → CODEMAP/memory)
- **S0 Docs:** plan, Anthropic vendor notes (structured outputs, image limits, refusal handling, ZDR/DPA, minors policy) saved locally, lawyer-packet section, owner answers.
- **S1 House store and leak filters:** `Store.kind`, private Item, `partnerStoreFilter()` everywhere, seed script, leak E2E.
- **S2 Money and engine:** `backing.ts` with tests (hold, adjustment credit, refunded, disputed, pooled donate), addItem photo mode with tests pinning current behaviour first, concurrency test.
- **S3 Buying:** to-buy list, `wish.order_online`, labels, markReceived with no payout, seasonMoney line. E2E from a hand-seeded private item: lock → buy → receive → send.
- **S4 Vision and submit:** `packages/vision` (injectable client), request model, snap page, opt-in, rate limits, budget, kill switch, tiles.
- **S5 Admin queue and add:** approve and reject, auto-add, pending_parent card, child tap, re-price and expiry cron, dashboard count, parent email.
- **S6 Compliance and launch:** notice, privacy and consent copy (EN+ES, lawyer wording), version bump, erase and export, offline eval, PRODUCTION-SETUP and checklist, security review. Turn the switch on in Preview, then in production for the 2027 season after sign-off.

## Owner questions the judge raised (answers above)
- When an admin finds the EXACT product the parent confirmed and the child's Christmas Magic covers it, how does it reach the list? (recommended: Auto-add at once and email the parent (the parent already said 'Yes, that's it' under the PIN))
- Should admins ever see the photo itself? (recommended: Never: the photo is not stored, and the admin works from the AI fields plus the parent's confirmation)
- Highest all-in price (item + tax + shipping + buffer) for one photo gift? (recommended: $100)
- Price buffer added on top of the retailer price, and how much of a later price rise Spirit of Santa absorbs on order day? (recommended: 10% buffer, absorb up to $10)
- How long must newly received money wait before it counts toward a photo gift ('money already received')? (recommended: 7 days)
- Last day a child can send a new photo, so purchases reach the warehouse before stores ship by Dec 10? (recommended: Nov 15)
- If a locked photo gift cannot be bought (discontinued, or price rose past the absorb limit), and the spend is already final: (recommended: Admin buys an equal-value substitute after the parent OKs it by email or PIN; if no substitute, Christmas Magic is restored to the child by an admin credit)
- What goes on the internal warehouse sort label (the retailer order always carries only SoS-<ref>)? (recommended: Ref + family name + child first name)
- Retailer allowlist for v1 (first-party sellers only, bought on a Spirit of Santa business account and card)? (recommended: Target, Walmart (first-party), Best Buy, LEGO, Barnes & Noble)
- Rate limits and daily AI budget? (recommended: Kid 3/day, family 10/day, IP 20/day, 200 AI calls/day overall)
- Should a photo request being checked use one of the child's 5 gift slots? (recommended: Yes (so the child is never told 'list full' after approval))
- Launch plan? (recommended: Build now; pilot with a few invited families in Jan 2027, then open it to everyone)

## Lawyer items
- Is a parent-taken product photo (camera only on the parent-PIN page, parent confirms 'no people, names or addresses') still a COPPA collection of a child's personal information, given a child's face could appear by accident?
- Does the existing $5 card check plus a new per-child in-app opt-in (no new payment) count as verifiable parental consent for this new collection, and must existing families re-consent through a PARENT_CONSENT_VERSION bump?
- Is Anthropic an 'integral service provider' under the amended COPPA Rule (in force April 22 2026), or does sending the photo need separate consent? Is the provider's standard retention (about 30 days unless Zero Data Retention) acceptable if disclosed, or must we get ZDR and sign the DPA first?
- Does the service meet Anthropic's Usage Policy rules for products serving minors? The child never sees AI output; only the parent and admin do.
- Exact privacy-policy and notice wording (EN+ES): what is collected, purpose, AI provider named, 'we never store the photo', provider retention, never used for ads or training, retention period for request records (proposed 30 days after closing), and the written retention and security programme the amended Rule requires.
- May the family name and child first name appear on internal warehouse sort labels? Confirm that only the opaque ref goes to retailers.
- Does on-device or AI-reported person detection (no face templates kept) create any exposure under biometric laws (BIPA, CUBI, WA) or the new COPPA biometric definition?
- Spirit of Santa as buyer of record: seller-of-record status, sales tax on purchases funded by Christmas Magic, product liability and warranty, returns after the retailer's window closes, and holding goods for months (bailment, insurance, loss).
- Terms wording: list of banned categories (weapons and replicas, vape, tobacco, alcohol, cannabis, adult, medicine, gift cards, cash, crypto, digital goods, live animals, used items), 'checked by our team, not a safety guarantee', the substitute and restore-Christmas-Magic policy, and no cash refunds.
- Do any state children's-privacy or age-appropriate-design laws (e.g. California) require a data protection impact assessment for a camera feature on a children's site?
- Do retailer terms of sale allow buying on behalf of others with a business account and shipping to our warehouse? Does nonprofit private-benefit doctrine limit high-value photo gifts?

## Barcode first (owner 2026-12-25, as built on branch snap-barcode)
Owner: "when kids are using snap a gift taking a picture of the UPC should be the preferred option. would be easier to verify gift".
- The snap page asks for the BARCODE first; the picture of the present stays as the second button (no box, no barcode).
- The AI reads the digits under the barcode in the same single call. The server keeps the number only if its check digit is
  right (`checkedBarcode`); a good number alone is enough to send the request to the admin (stored name "UPC <number>").
- The admin row shows the number; "Find it" searches by it first. The admin still approves, prices and does the 3 checks.
- Not used: the phone's own barcode reader (`BarcodeDetector` is missing on iPhone Safari), any UPC database service.
- Known limits: reading real barcodes is untested before launch (tests use the fake AI); the check digit catches most
  misreads, not all; retailer pages often don't print the UPC, so some requests are still matched by name.

## Owner change 2026-12-26 (live): the admin decides, the barcode button keeps the UPC only
Owner: a PC was refused ("can't be a present"): "that determination is for admin"; "just one rule, keep upc only".
- BARCODE button: its own request (`BARCODE_SYSTEM`, one field `barcode`). One rule: the check digit is right → keep the
  number; else "try again" (`decideBarcode`). No person / words / product-kind checks; nothing else comes back from the AI.
- PRESENT button: `blocked_category` no longer refuses. It is stored as `ai.flag` and shown to the admin as a warning;
  the admin's required "not a blocked category" tick is unchanged. A person or PRIVATE writing (name, address) is still
  refused, but printed words, labels, serial numbers and price tags no longer count.
- VISION_MAX_TOKENS 600 → 2000 (a cut-off answer read as "unsure").
- Privacy notice + opt-in notice reworded EN/ES to match; versions NOT bumped (a bump pauses the feature for every child).
- Real AI check (4 made-up barcode pictures: close-up, tilted wordy PC box, small, upside down): 4 of 4 read correctly.

### Gallery button (owner 2026-12-26: "kids want to access photo gallery ... using screen shots of things they found online")
Third button `snap-input-gallery` = a file input WITHOUT `capture` (that attribute forces the camera). Mode "product".
The prompt treats a shop-page screenshot as its ONE main product and ignores suggested products, people in the shop's
own pictures and account / delivery names (never copied). A letter with a name and address is still refused. Real AI
check with made-up pictures: 2 shop pages accepted with the right name, 1 letter refused. Notices reworded EN/ES.

### Live scanner + "what to fix" answers (owner 2026-12-26)
- **Scanner**: `barcode-scanner.tsx` shows the camera in the page; our own reader (`@repo/lib/barcode-scan`, no library:
  iPhone Safari has no BarcodeDetector) looks ~8x a second ON THE PHONE. Same number twice = sent by itself. Only the
  digits go to the server (`submitSnap(parent, kid, { scanned })`): no picture, no AI call, check digit re-verified; the
  kid / family / IP daily limits still apply. The site's camera policy is `camera=(self)` for the family app only.
  Backup: "Take a picture of the barcode" (one still picture, read by the AI).
- **What to fix**: the AI answers with one fixed word (`SNAP_HINTS`), shown as our own EN/ES sentence
  (`Snap.errors.hints`). A refused picture WITH a hint gives the child's daily try back; the family's 10 a day still counts.
- Test: `scripts/e2e/browser-snap-scan.ts` (fake camera file with a real UPC; runs in the closed week). Not proven by
  tests: focus and light on a real phone.

### Barcodes are identified while the child still holds the box (owner 2026-12-26)
Owner: "the upc should be checked in real time ... if it is not found in the moment we should prompt for a picture".
- `identifyUpc` (packages/families/src/upc-identify.ts): Elf Shop toy → an earlier request's answer → one UPCitemdb lookup
  (shared limits 5 a minute, 90 a day). Found = saved with `ai.upcTitle` (the admin sees it at once).
- Unknown, limit reached or their site down = NOTHING saved, answer "needPicture"; the child sends a picture of the
  present, and the request holds the name AND the scanned number. So no request exists that nobody can identify.
- The database's words are never shown to the child (third-party text, sometimes wrong): admin hint only.
- If many children get "take a picture" for ordinary toys, the free 90 a day is used up: see docs/vendor/upcitemdb.md.

### Admin only confirms the store (owner 2026-12-26)
Owner: "i would rather just confirm the store i will buy from and connect it to the product then it gets added to the db".
- **The search runs by itself.** A saved snap starts it after the child's answer is sent (`after()` → `autoSearchRequest`);
  the admin page starts it for waiting rows that never had one (3 at a time). It runs ONCE per request; a claim on
  `search.startedAt` stops double (paid) searches; stuck for 10 minutes = may start again. "Search again" is the only
  repeat. Site-wide limit unchanged: 100 searches a day, now shared by automatic ones.
- **Results are kept** on the request (`search`, admin-only, `select: false`): product facts and allowlisted links only. They
  are deleted with the request.
- **"Buy from <store>"** (`buyFromStore`): the browser sends the chosen result's link, the two amounts and one tick; store,
  name and picture come from the saved result. Exact match, shared in the Elf Shop, barcode saved. A store picture we
  can't download never blocks it (saved without one).
- **Price**: the box starts with the page's price (CHANGED: it used to stay empty). It is web text, so the admin compares and
  confirms it; the server still computes the final price. Some stores (often Amazon, Walmart) show no price to the search:
  then the box is empty and says so.
- **One tick** covers the same promises as before (exact product, age, allowed, no recall); the recall date is today's. Never
  pre-ticked, because Terms promise a recall check.
- The long form stays under "Enter it myself" / "Not exactly this?" (close match → the parent is asked).
- Test: `scripts/e2e/browser-snap-onetap.ts <family> <admin> [shots]` (24 checks, runs in the closed week).
