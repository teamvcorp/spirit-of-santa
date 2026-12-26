import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanPageProduct,
  cleanPageText,
  cleanPageUrl,
  LINK_CODE_ALPHABET,
  LINK_CODE_LENGTH,
  LINK_CODE_RE,
  linkFromPaste,
  linkNamesProduct,
  normalizeLinkCode,
  pageRequestInputSchema,
  parsePagePrice,
  showLinkCode,
  titleFromUrl,
} from "../src/page-requests.ts";

test("page link: any https shop; search words, tags and sessions dropped, product ids kept", () => {
  assert.deepEqual(cleanPageUrl("https://Little-Toy-Shop.co.uk/toys/train?utm_source=x&q=my+name&variant=42#reviews"), {
    url: "https://little-toy-shop.co.uk/toys/train?variant=42",
    host: "little-toy-shop.co.uk",
  });
  assert.equal(cleanPageUrl("https://shop.com/p.php?id=77&session=abc")?.url, "https://shop.com/p.php?id=77");
  // A product id must look like an id, never free text.
  assert.equal(cleanPageUrl("https://shop.com/p?id=mia%20smith%40mail.com")?.url, "https://shop.com/p");
});

test("page link: shops that name the product in the query keep it; search and cart pages are refused", () => {
  for (const u of ["https://shop.com/product.php?product=12", "https://shop.com/?p=9", "https://shop.com/view?prod_id=3", "https://www.bestbuy.com/site/x/1.p?skuId=6501234"]) assert.equal(cleanPageUrl(u)?.url, u);
  assert.equal(cleanPageUrl("https://shop.com/toys?p=mia")?.url, "https://shop.com/toys"); // a word is not a product id
  for (const url of ["https://www.walmart.com/search?q=lego", "https://www.amazon.com/s?k=toy", "https://www.bestbuy.com/site/searchpage.jsp?st=toy", "https://shop.com/", "https://shop.com/cart/"]) assert.equal(cleanPageProduct({ url }), null, url);
  assert.ok(cleanPageProduct({ url: "https://shop.com/?p=9" }));
});

test("page link: may the cleaned link alone mean 'the same present'?", () => {
  const names = (raw: string) => linkNamesProduct(raw, cleanPageUrl(raw)!.url);
  assert.equal(names("https://shop.com/view.php?thing=12"), false);
  for (const raw of ["https://shop.com/x", "https://shop.com/view.php?id=12&thing=1", "https://shop.com/wooden-train-set?ref=a", "https://www.walmart.com/ip/12345678?ref=a"]) assert.equal(names(raw), true, raw);
});

test("page link: cleaning twice changes nothing (the database checks this)", () => {
  for (const u of ["https://shop.com", "https://shop.com/a b/ü?id=7&ID=8", "https://www.barnesandnoble.com/w/x/123?ean=9780000000002&st=AFF"]) {
    const once = cleanPageUrl(u)!.url;
    assert.equal(cleanPageUrl(once)?.url, once);
  }
});

test("page link: private, odd and unsafe addresses are refused", () => {
  const bad = [
    "http://shop.com/a", "javascript:alert(1)", "data:text/html,x", "file:///c:/x", "ftp://shop.com/a",
    "https://user:pw@shop.com/a", "https://shop.com:8443/a", "https://localhost/a", "https://intranet/a",
    "https://127.0.0.1/a", "https://2130706433/a", "https://0x7f.1/a", "https://169.254.169.254/latest", "https://[::1]/a",
    "https://router.local/a", "https://api.internal/a", "https://shop.com./a", "not a link", "", null, 5,
    `https://shop.com/${"a".repeat(600)}`,
  ];
  for (const u of bad) assert.equal(cleanPageUrl(u), null, String(u));
});

test("page text: invisible and direction-changing characters out, length by whole characters", () => {
  const hidden = String.fromCodePoint(0x200b, 0x202e, 0x0000, 0x0007);
  assert.equal(cleanPageText(`  Toy${hidden}\n\t Train  `, 50), "Toy Train");
  assert.equal(cleanPageText("🚂🚂🚂", 4), "🚂🚂");
  assert.equal(cleanPageText("🚂🚂🚂", 3), "🚂"); // never half a character
  assert.ok(cleanPageText("🎁".repeat(100), 80).length <= 80); // the database counts .length
  assert.equal(cleanPageText("<b>Hi</b>", 50), "<b>Hi</b>"); // stays plain text; React escapes it
  assert.equal(cleanPageText({ a: 1 }, 50), "");
});

test("page price: US dollars in whole cents, or nothing", () => {
  for (const [raw, cents] of [["19.99", 1999], ["$1,299.99", 129_999], ["$ 5", 500], ["USD 5.5", 550], ["19.99 USD", 1999], ["0.29", 29]] as const) assert.equal(parsePagePrice(raw), cents, raw);
  for (const raw of ["", "0", "-5", "$10 - $20", "19,99", "1.999", "free", "1e3", "99999999", "12,34.00", null, 19.99]) assert.equal(parsePagePrice(raw), null, String(raw));
  assert.equal(parsePagePrice("19.99", "usd"), 1999);
  assert.equal(parsePagePrice("19.99", "EUR"), null);
});

test("page product: blanks are fine; a picture is kept only from that retailer's own hosts", () => {
  assert.deepEqual(cleanPageProduct({ url: "https://tinytoys.shop/x" }), { url: "https://tinytoys.shop/x", host: "tinytoys.shop", productKey: null, title: "", priceCents: null, upc: null, imageUrl: null });
  const amazon = cleanPageProduct({ url: "https://www.amazon.com/Toy/dp/B000000001/ref=sr_1?keywords=toy", title: "Toy", price: "12.00", currency: "USD", barcode: "036000291452", image: "https://m.media-amazon.com/images/I/1.jpg" })!;
  assert.equal(amazon.productKey, "amazon:/dp/b000000001");
  assert.equal(amazon.upc, "036000291452");
  assert.equal(amazon.imageUrl, "https://m.media-amazon.com/images/I/1.jpg");
  for (const image of ["https://evil.com/1.jpg", "https://target.scene7.com/1.jpg", "https://169.254.169.254/", "https://m.media-amazon.com.evil.com/1.jpg"]) {
    assert.equal(cleanPageProduct({ url: "https://www.amazon.com/dp/B000000001", image })!.imageUrl, null, image);
  }
  assert.equal(cleanPageProduct({ url: "https://tinytoys.shop/x", image: "https://m.media-amazon.com/1.jpg" })!.imageUrl, null);
  assert.equal(cleanPageProduct({ url: "https://tinytoys.shop/x", barcode: "036000291453" })!.upc, null); // wrong check digit
  assert.equal(cleanPageProduct({ url: "http://tinytoys.shop/x" }), null);
});

test("message shape: extra fields refused (no points, status or family can be sent)", () => {
  const ok = { kidId: "a".repeat(24), clientRequestId: "3f2b8c1e-5d47-4a90-8b6e-1c2d3e4f5a6b", url: "https://shop.com/a" };
  assert.equal(pageRequestInputSchema.safeParse(ok).success, true);
  assert.equal(pageRequestInputSchema.safeParse({ ...ok, title: null, price: null }).success, true);
  for (const extra of [{ points: 5 }, { status: "approved" }, { familyId: "b".repeat(24) }]) assert.equal(pageRequestInputSchema.safeParse({ ...ok, ...extra }).success, false);
  assert.equal(pageRequestInputSchema.safeParse({ ...ok, kidId: { $ne: null } }).success, false);
  assert.equal(pageRequestInputSchema.safeParse({ ...ok, clientRequestId: "1" }).success, false);
});

test("link code: typed any way, look-alikes refused, alphabet and pattern agree", () => {
  assert.equal(normalizeLinkCode(" abcd-2345 "), "ABCD2345");
  assert.equal(normalizeLinkCode("abcd 2345"), "ABCD2345");
  for (const bad of ["ABCD234", "ABCD23456", "ABCD234O", "ABCD2341", "ABCD234I", "ABCDL345", "", null, "A".repeat(100)]) assert.equal(normalizeLinkCode(bad), null, String(bad));
  assert.equal(showLinkCode("ABCD2345"), "ABCD-2345");
  for (let c = 33; c < 127; c++) {
    const ch = String.fromCharCode(c);
    assert.equal(LINK_CODE_RE.test(ch.repeat(LINK_CODE_LENGTH)), LINK_CODE_ALPHABET.includes(ch), ch);
  }
});

test("the link is found in what a share button copies", () => {
  assert.equal(linkFromPaste("Look at this! LEGO set https://a.co/d/abc123 on Amazon"), "https://a.co/d/abc123");
  assert.equal(linkFromPaste("http://shop.com/toy"), "https://shop.com/toy");
  assert.equal(linkFromPaste("www.target.com/p/toy/-/A-1"), "https://www.target.com/p/toy/-/A-1");
  for (const bad of ["a red bike", "", null, "bike.", "javascript:alert(1)"]) assert.equal(linkFromPaste(bad), "", String(bad));
});

test("a name is guessed from the link; ids alone give nothing", () => {
  assert.equal(titleFromUrl("https://www.target.com/p/lego-city-fire-station-60320/-/A-123"), "Lego City Fire Station 60320");
  assert.equal(titleFromUrl("https://www.walmart.com/ip/Robot-Builder-Kit/555"), "Robot Builder Kit");
  assert.equal(titleFromUrl("https://shop.com/toys/wooden_train_set.html"), "Wooden Train Set");
  assert.equal(titleFromUrl("https://www.lego.com/en-us/product/fire-station-60320"), "Fire Station 60320");
  for (const u of ["https://www.amazon.com/dp/B0ABCDEF12", "https://shop.com/", "https://shop.com/en-us/", "https://shop.com/%E0%A4%A"]) assert.equal(titleFromUrl(u), "", u);
});
