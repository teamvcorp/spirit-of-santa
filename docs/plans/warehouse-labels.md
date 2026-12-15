# Numbered gift refs + warehouse labels sorted by state (owner 2026-12-15)

## Why
- **Refs can collide.** Today a gift's ref is the last 6 hex characters of its id (`orderRef`,
  packages/wishlists/src/fulfilment.ts:50). Ids come from many server instances, so two gifts can share a ref (about
  3% at 1,000 gifts, roughly a coin flip at 5,000). Two boxes could then be swapped in the warehouse.
- **Owner wants:** numbered codes per season, and warehouse labels sorted by STATE, then family A–Z, with the FULL
  address printed on the label.

## Design
1. **Numbered ref per Christmas** (single source in packages/wishlists):
   - Format `YY-NNNN`, e.g. `26-0042`. The retailer order note becomes `SoS-26-0042`.
   - Given once, when a gift becomes an order (the moment it's fully funded/locked, wherever that transition lives).
     It uses an atomic counter (`findOneAndUpdate` with `$inc` on a per-season counter doc, inside the same
     transaction), stored on the WishListItem as `ref`.
   - It never changes.
   - 4 digits are padded but can grow past 9999 (`26-12345`).
   - **Older gifts without a `ref`** keep showing their old 6-character code (fallback to `orderRef`), so labels
     already printed still match.
   - **Used everywhere the ref shows today:** fulfilment lists, store order emails/lists (partner stores too), "to buy
     online", sort labels, and the retailer note.
   - The ref says nothing about the child.
2. **Warehouse labels** (admin /fulfilment/labels):
   - **Sorted** by state (A–Z), then family name (A–Z), then child, then ref.
   - Each label shows:
     - the ref and `SoS-` note;
     - family name and child's first name;
     - the item;
     - the FULL delivery address;
     - the existing surprise / account-deleted notes.
   - A family with no address yet shows "Address not given yet" and sorts at the end. A family whose address can't be
     read shows "Address unreadable: ask the parent".
   - **Privacy and safety** (child's name + home address on paper):
     - addresses are decrypted only through the existing `deliveryAddresses(adminId, familyIds)` (fulfilment.ts):
       admin role, audited `family.address_view`, never logged;
     - the page is admin-only (MFA) and `no-store`;
     - the intro line says: "These labels show home addresses: keep printed sheets in the warehouse and shred spares."
   - **Lawyer packet:** add a line about printing addresses with children's first names.
3. Docs: CODEMAP fulfilment section, memory reuse-map (ref helper), EN+ES copy (glossary + back-translate).

## Verification
- Unit tests: the counter is unique under concurrent funding, the format and padding are right, older gifts fall back,
  and the sort order is right (state, family, child, ref; missing addresses last).
- E2E (dev DB): fund two gifts → refs `YY-0001`/`YY-0002`. The labels page shows addresses sorted by state, a family
  with no address comes last, and audit rows are written. The store order email shows the new ref.
- lint, check-types, test; all three production builds; push main.

## Status (2026-12-15): BUILT on local branch `warehouse-labels` (not pushed)
- Ref assigned in `allocateForKid` (packages/wishlists/src/engine.ts), the only fully-funded transition (partner + house
  gifts), via `nextGiftRef` (packages/wishlists/src/gift-ref.ts) on the new `Counter` model; display helper `giftRef`
  (packages/lib/src/gift-ref.ts) used by store Orders + digest email, admin fulfilment, labels, SoS- note.
- **Owner step:** run `npm run db:sync-indexes` against production once (new unique partial index on
  `wishlistitems.ref`; the `counters` collection is created on the first funded gift).
- Labels: up to 1,000 gifts read (oldest bought first), addresses decrypted + audited, sorted in memory (state, family,
  child, ref; unreadable, then missing, then deleted families last). Above 1,000 the page says so and the sort covers
  the 1,000 shown.
- Labels decrypt addresses for house gifts still held until December too (the owner asked for the address on every
  label); lawyer packet 5c has the question.
- Tests (first commit): unit 13 new (+1 model), DB counter script 9/9, E2E browser-warehouse-labels 28/28.
- Review fixes (one fix commit on top, after the rebase onto eb3a836):
  1. lost/stale counter: seeded outside the transaction from the highest ref used that season (numeric, `$max`, never
     backwards); no upsert inside; missing counter or duplicate ref → re-sync + `TransactionRetry` (driver retries);
  2. family id tie-break after the family name (same-name families never interleave);
  3. "Address as of {date}" on each label (or "Printed {date}") + intro line "check the address on the To send page";
  4. explicit `Cache-Control: no-store` for the admin fulfilment routes (next.config.ts);
  5. ES "domicilio" → "dirección" (glossary), all new ES strings back-translated again;
  6. the address-view audit row is written BEFORE the once-a-day slot is used (a failed insert never hides a view).
  Tests: counter script 14/14, labels E2E 31/31, label-sort unit 6, regressions + turbo 47/47 (CODEMAP).
- Not done here: production builds + push (owner/caller decides).
