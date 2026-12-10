// Deed helpers H5 (compliance + security sweep): no-database tests for the shared rules added in this slice.
//  1. A helper's name may not carry a web or email address: it is the one typed value in the invite email, which goes
//     to an address the parent typed (anti-phishing). Ordinary names, initials and punctuation still pass.
//  2. The lock names are ONE list: @repo/families/erase must take exactly the locks @repo/deeds takes (and the existing
//     E2E clean-ups delete these names), so pin them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEED_HELPER_LOCKS, helperInviteInputSchema, looksLinkLike } from "../src/deed-offers.ts";

const KID = "a".repeat(24);

test("helper name: link-like text is refused (invite email anti-phishing)", () => {
  for (const bad of ["Visit evil.com", "www.prize", "http://x", "HTTPS://X.Y", "bit.ly/abc", "rose@example", "Win at prizes.xyz", "go to shop.io now"]) {
    assert.ok(looksLinkLike(bad), `should refuse: ${bad}`);
    assert.equal(helperInviteInputSchema.safeParse({ displayName: bad, kidIds: [KID] }).success, false, bad);
  }
});

test("helper name: ANY ending + look-alike dots/slashes are refused (H5 review fix: no ending allow-list)", () => {
  // Endings the old list missed, fullwidth dot / slash / @ (NFKC folds them), the ideographic full stop, an IDN ending.
  const bad = ["Claim gift at prize.de", "santa-gifts.shop", "go to win.ca", "refund.store now", "gift\uFF0Ecom", "gift\u3002com", "gift\uFF61com", "\uFF48\uFF54\uFF54\uFF50\uFF1A\uFF0F\uFF0Fx", "rose\uFF20example", "x.xn--p1ai"];
  for (const s of bad) {
    assert.ok(looksLinkLike(s), `should refuse: ${s}`);
    assert.equal(helperInviteInputSchema.safeParse({ displayName: s, kidIds: [KID] }).success, false, s);
  }
});

test("helper name: real names pass (initials, dots, apostrophes, accents)", () => {
  for (const ok of ["Grandma Rose", "J. Smith", "St. Mary's coach", "Mr. O'Neil", "Abuela María", "Coach J.R.", "Dr. Li", "Sr. Núñez", "A.J. Lee", "Mrs. Smith-Jones"]) {
    assert.equal(looksLinkLike(ok), false, `should pass: ${ok}`);
    assert.equal(helperInviteInputSchema.safeParse({ displayName: ok, kidIds: [KID] }).success, true, ok);
  }
});

test("lock names are stable (erase takes the same locks the deed flows take)", () => {
  assert.equal(DEED_HELPER_LOCKS.kidRequests(KID), `kid-requests:${KID}`);
  assert.equal(DEED_HELPER_LOCKS.helperOffers(KID), `helper-offers:${KID}`);
  assert.equal(DEED_HELPER_LOCKS.familyHelpers(KID), `family-helpers:${KID}`);
});
