// Snap a Gift S5: the pure admin-queue rules (price formula, seller-picture fence, approve input, search domains).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PHOTO_GIFT_BUFFER_BPS, PHOTO_GIFT_LISTING_DAYS, PHOTO_GIFT_RECALL_CHECK_DAYS } from "../src/limits.ts";
import {
  ADMIN_REJECT_REASONS,
  approvePhotoGiftSchema,
  isListingStale,
  isRetailerImageUrl,
  MAX_ONLINE_COST_CENTS,
  photoGiftPriceCents,
  PHOTO_GIFT_REJECT_REASONS,
  recallCheckIsRecent,
  retailerSearchDomains,
} from "../src/photo-gifts.ts";
import { DAY_MS } from "../src/time.ts";

test("price: ceil((retail + tax/shipping) × 1.10), whole cents, no float drift", () => {
  assert.equal(PHOTO_GIFT_BUFFER_BPS, 1000);
  assert.equal(photoGiftPriceCents(9999, 800), 11879); // 10799 × 1.1 = 11878.9 → up
  assert.equal(photoGiftPriceCents(2500, 0), 2750); // exact: no rounding up
  assert.equal(photoGiftPriceCents(1, 0), 2); // 1.1 → 2 (always up, never down)
  assert.equal(photoGiftPriceCents(1000, 0, 0), 1000);
  // Values where 1.1 × n in floating point lands just above/below an integer.
  for (let n = 1; n < 20_000; n += 7) assert.equal(photoGiftPriceCents(n, 0), Math.ceil((n * 11) / 10 - 1e-9));
  assert.throws(() => photoGiftPriceCents(10.5, 0));
  assert.throws(() => photoGiftPriceCents(-1, 0));
});

test("seller pictures: https on THIS retailer's own hosts only (SSRF fence)", () => {
  assert.equal(isRetailerImageUrl("https://m.media-amazon.com/images/I/abc.jpg", "amazon"), true);
  assert.equal(isRetailerImageUrl("https://www.lego.com/cdn/cs/set/assets/x.png", "lego"), true);
  assert.equal(isRetailerImageUrl("https://target.scene7.com/is/image/Target/x", "target"), true);
  for (const bad of [
    "http://m.media-amazon.com/x.jpg", // not https
    "https://m.media-amazon.com:8443/x.jpg", // port
    "https://user:pw@m.media-amazon.com/x.jpg", // credentials
    "https://m.media-amazon.com.evil.example/x.jpg", // look-alike
    "https://169.254.169.254/latest/meta-data", // cloud metadata
    "https://localhost/x.png",
    "https://127.0.0.1/x.png",
    "https://target.scene7.com/x.jpg", // another retailer's CDN
    "javascript:alert(1)",
    "",
    `https://m.media-amazon.com/${"a".repeat(1000)}`,
  ])
    assert.equal(isRetailerImageUrl(bad, "amazon"), false, bad);
});

test("search domains: bare retailer domains (subdomains covered by the API), no duplicates", () => {
  assert.deepEqual(retailerSearchDomains(), ["amazon.com", "target.com", "walmart.com", "bestbuy.com", "lego.com", "barnesandnoble.com", "macys.com", "nordstrom.com", "belk.com", "faoschwarz.com", "kohls.com", "disneystore.com"]);
});

test("reject reasons: admin choices are a subset of all reasons", () => {
  for (const r of ADMIN_REJECT_REASONS) assert.ok((PHOTO_GIFT_REJECT_REASONS as readonly string[]).includes(r));
  for (const r of PHOTO_GIFT_REJECT_REASONS) assert.match(r, /^[a-z_]+$/); // PhotoGiftRequest.rejectReason pattern
});

test("approve input: link must match the retailer; picture on its hosts; typo guard on the total", () => {
  const ok = {
    retailer: "lego",
    productUrl: "https://www.lego.com/en-us/product/fire-station-60320",
    title: "LEGO City Fire Station",
    titleEs: "",
    listPriceCents: 9999,
    taxShipCents: 800,
    imageUrl: "https://www.lego.com/cdn/x.png",
    exactMatch: true,
    shareFavorite: true,
    mode: "approve",
    ageSuitable: true,
    notBlocked: true,
    recallCheckedOn: "2026-12-05",
  };
  const p = approvePhotoGiftSchema.safeParse(ok);
  assert.equal(p.success, true);
  assert.equal(p.success && p.data.titleEs, undefined); // blank Spanish name = none
  // Barcode tick (docs/plans/upc-match.md): left out = false, so an old tab or another caller never binds a barcode.
  assert.equal(p.success && p.data.bindBarcode, false);
  const ticked = approvePhotoGiftSchema.safeParse({ ...ok, bindBarcode: true });
  assert.equal(ticked.success && ticked.data.bindBarcode, true);
  // Only a boolean is accepted: the form can never smuggle a barcode NUMBER in through this field.
  assert.equal(approvePhotoGiftSchema.safeParse({ ...ok, bindBarcode: "036000291452" }).success, false);
  assert.equal(approvePhotoGiftSchema.safeParse({ ...ok, bindBarcode: "yes" }).success, false);
  const bad = (patch: Record<string, unknown>) => approvePhotoGiftSchema.safeParse({ ...ok, ...patch }).success;
  assert.equal(bad({ retailer: "target" }), false); // LEGO link under Target
  assert.equal(bad({ productUrl: "https://www.lego.com.evil.example/p" }), false);
  assert.equal(bad({ imageUrl: "https://m.media-amazon.com/x.jpg" }), false); // Amazon picture for a LEGO gift
  assert.equal(bad({ imageUrl: "http://www.lego.com/x.png" }), false);
  assert.equal(bad({ imageUrl: "" }), true); // no picture is fine
  assert.equal(bad({ listPriceCents: 0 }), false);
  assert.equal(bad({ listPriceCents: 10.5 }), false);
  assert.equal(bad({ taxShipCents: -1 }), false);
  assert.equal(bad({ listPriceCents: MAX_ONLINE_COST_CENTS }), false); // + 10% buffer > typo guard
  assert.equal(bad({ title: "x" }), false);
  assert.equal(bad({ exactMatch: "yes" }), false);
  // S5 review: the 3 attestations are required (ticked = true, nothing else) and a recall-check day is a real day.
  assert.equal(bad({ ageSuitable: false }), false);
  assert.equal(bad({ ageSuitable: undefined }), false);
  assert.equal(bad({ notBlocked: "yes" }), false);
  assert.equal(bad({ recallCheckedOn: "" }), false);
  assert.equal(bad({ recallCheckedOn: "2026-13-40" }), false);
  // A form rendered for one mode can't be replayed as another; a re-price names the item it replaces.
  assert.equal(bad({ mode: "force" }), false);
  assert.equal(bad({ mode: "reprice" }), false);
  assert.equal(bad({ mode: "reprice", seenItemId: "0123456789abcdef01234567" }), true);
  assert.equal(bad({ mode: "reprice", seenItemId: "{\"$ne\":1}" }), false);
});

test("recall check day: today or the last PHOTO_GIFT_RECALL_CHECK_DAYS days (season time zone), never the future", () => {
  const now = new Date("2026-11-10T18:00:00Z"); // Nov 10 in the season zone
  assert.equal(recallCheckIsRecent("2026-11-10", now), true);
  assert.equal(recallCheckIsRecent("2026-11-03", now), PHOTO_GIFT_RECALL_CHECK_DAYS >= 7);
  assert.equal(recallCheckIsRecent("2026-11-02", now), PHOTO_GIFT_RECALL_CHECK_DAYS >= 8);
  assert.equal(recallCheckIsRecent("2026-11-11", now), false); // tomorrow
  assert.equal(recallCheckIsRecent("nope", now), false);
});

test("listing stale: older than PHOTO_GIFT_LISTING_DAYS, or no date at all", () => {
  const now = new Date("2026-11-20T12:00:00Z");
  assert.equal(isListingStale(new Date(now.getTime() - PHOTO_GIFT_LISTING_DAYS * DAY_MS + 1000), now), false);
  assert.equal(isListingStale(new Date(now.getTime() - PHOTO_GIFT_LISTING_DAYS * DAY_MS - 1000), now), true);
  assert.equal(isListingStale(null, now), true);
  assert.equal(isListingStale(undefined, now), true);
});
