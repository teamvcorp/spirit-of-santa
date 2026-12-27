# Snap a Gift: launch checklist (S7, 2026-12-05)

> **2026-12-26:** steps about photos, the AI photo check, its daily cap or the offline eval no longer apply (docs/plans/snap-simple.md).

Everything the OWNER must do before switching Snap a Gift on for families. Collected from slices S1-S6 (docs/CODEMAP.md
"Snap a Gift") and the plan (docs/plans/photo-gifts.md). The code is built and tested with the kill switch OFF.
Plan says: switch on no earlier than Jan 1 2027, after the lawyer signs off.

Tick in order. The kill switch is the LAST step.

## 1. Vercel environment variables (per project; Production + Preview)
| Variable | family | admin | store | Why |
| --- | --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | yes (done by owner, S4) | **yes** | no | family: the child's snap; admin: "Find it" + the daily re-check runs in the family cron |
| `MY_SANTA_READ_WRITE_TOKEN` + `MY_SANTA_STORE_ID` (connect the MY_SANTA Blob store, prefix `MY_SANTA`) | **yes (connect; S7)** | yes (connected 2026-12-15) | no (keeps the ORIGINAL store, default `BLOB_*` names) | admin saves the seller's product picture; the family cron + "delete child/account" delete unused ones (S7); the store id lets gift pages SHOW them. The store must be PUBLIC (owner 2026-12-15, docs/vendor/vercel-blob.md) |
| `FAMILY_APP_URL` | n/a | **yes** | yes | links in parent emails sent from admin actions |
| `SOS_FAKE_VISION` | **never** | **never** | **never** | dev-only fake AI; refused in production and on Vercel anyway |

- [ ] family `ANTHROPIC_API_KEY` (server-only, never `NEXT_PUBLIC_`)
- [ ] Check the MY_SANTA Blob store is **PUBLIC** (Storage → that store → Settings). Private = uploads fail.
- [ ] family: DELETE the hand-typed `MY_SANTA_READ_WRITE_TOKEN`, then Storage → the MY_SANTA store → Connect Project →
      family, prefix `MY_SANTA`, Production + Preview (adds the token AND `MY_SANTA_STORE_ID`; S7 picture deletes + showing them)
- [ ] admin `ANTHROPIC_API_KEY`, the MY_SANTA connection (`MY_SANTA_READ_WRITE_TOKEN` + `MY_SANTA_STORE_ID`), `FAMILY_APP_URL`
- [ ] store `FAMILY_APP_URL` = `https://www.spiritofsanta.com` (needed for store gift links; MISSING in the 2026-12-15 env check)
- [ ] Redeploy family + admin after adding variables.

## 2. Anthropic Console
- [ ] **Spend limit** on the organization / workspace (the app also caps: 200 photo calls/day, 100 "Find it"/day,
      20 re-checks/run).
- [ ] **Web search enabled** for the organization (Console privacy settings): "Find it" and Add to shop need it
      (web fetch is used by the re-check).
- [ ] **ZDR / DPA decision** (with the lawyer, item 4 below): standard API retention is ~30 days unless Zero Data
      Retention is arranged. If ZDR is required, arrange it BEFORE the switch; then update the Privacy Policy
      sentence "may keep a request for a short time" (new PRIVACY_VERSION + PHOTO_GIFTS_CONSENT_VERSION).
- [ ] A separate API key per app (family / admin) so one can be revoked alone.

## 3. Production database (in this order)
- [x] `npm run db:sync-indexes` (S1 `kind_1` unique partial, S4 PhotoGiftRequest incl. the `purgeAt` TTL index, S6
      `favorite_product_1` unique + productKey indexes, S7 review `pendingfiledeletes` collection + its indexes: create
      it BEFORE the first child is deleted so the erase transaction never has to create a collection). The TTL index
      is what deletes closed requests on time; the daily job (S7) is only a backup.
- [x] `npm run db:seed-house-store` (creates "Spirit of Santa Elf Shop"; refuses without the index). Both done 2026-12-26.

## 4. Lawyer (docs/legal/lawyer-packet.md §5c)
- [ ] COPPA: child-taken photo, per-child parent opt-in, is a PARENT_CONSENT_VERSION re-consent needed.
- [ ] Anthropic as service provider; retention vs ZDR; DPA.
- [ ] **Barcode match (new 2026-12-26, lawyer-packet §5h; plan docs/plans/upc-match.md Part B):** the Terms no longer
      say "Our team checks every request". New sentence: "Our team checks every product before it goes in the Elf Shop
      or on a wish list. A picture of a product that is already in the Elf Shop can put that present on the wish list
      without a new check." (Terms version `2026-12-25b`, display only). Lawyer to confirm the sentence, and whether
      the parent's opt-in notice must say it too (that would be a new opt-in version = every parent confirms again).
- [ ] Wording: Privacy "Snap a Gift" (2026-12-05), Terms "Snap a Gift" (2026-12-05), the parent's opt-in notice
      (`snap-2026-12-05b`), the snap page disclosure + "we never keep your picture" line. Any change = new version strings.
- [ ] Buyer of record: sales tax, product liability, holding goods until December, retailer terms.
- [ ] Storing retailer product pictures (copyright).
- [ ] Kids' favorites (totals only, ≥5).

## 5. Spanish review
- [ ] A native speaker reviews the ES copy: family `Snap.*`, `Gifts.favorite*`, `Privacy.sections.snap`,
      `Terms.sections.snap`, `OurData.snap*`, emails `photoGiftAdded` / `photoGiftCheck`; admin `PhotoGifts.*`, `Shop.*`.

## 6. Buying
- [ ] Amazon Business account for Spirit of Santa (owner 2026-12-05; NOT Associates: kids site + own purchases).
- [ ] Accounts at the other allowlisted retailers (Target, Walmart, Best Buy, LEGO, Barnes & Noble) with the
      warehouse/office address; order notes carry only `SoS-<ref>`.

## 7. Test before switching on
- [ ] Offline eval (docs/plans/snap-eval.md) with ~100 owner photos: **UNSAFE accepted = 0**; note accuracy here.
- [ ] One live end-to-end test on production with the owner's family and an owner-taken toy photo: snap → admin queue →
      Find it → approve → added (or waiting for Christmas Magic).
- [ ] **max_tokens check**: the live eval prints the highest output tokens vs `VISION_MAX_TOKENS` (600) and how many
      answers were cut off. Any cut-off → raise the limit and re-test.
- [ ] Check the money cron result has `snapPurge` and `photoGifts` without failures the next morning.

## 8. Switch on (LAST)
- [ ] Admin → Settings → "Snap a Gift" → on. Parents then opt in per child (current notice `snap-2026-12-05b`).
- [ ] Watch the admin queue daily (requests expire after 14 days waiting).

## Open product question (owner decision needed)
**Oldest-first funding leaves little "spare" Christmas Magic for photo gifts.** A photo gift (and a Kids' favorite)
is only added when the child's BACKED Christmas Magic (7-day-old, not refunded) covers its WHOLE price. But every
payment is first spread over the child's existing gifts oldest-first, so while ANY other gift on the list is unfinished,
the spare backed Magic is usually 0, and photo gifts wait in "Waiting for Christmas Magic" until the other gifts are
fully funded (or the request expires after 30 days).
Options:
1. **Keep** (today's rule): simple and fair to gifts already on the list; photo gifts mostly come late in the season.
2. **Photo gift takes priority**: when a photo gift is approved, move already-backed Magic from unfinished (not yet
   secured) gifts to it. Faster for the child, but other gifts go backwards (needs an engine change + parent notice).
3. **Parent top-up**: let the parent pay the missing amount by card (like surprise gifts' pay-off at the same rate),
   then it is added at once. Reuses the surprise pay-off checkout; needs a "Pay the rest" button on the waiting card.
Decide before launch; options 2 and 3 are new slices.
