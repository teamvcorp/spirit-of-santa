import assert from "node:assert/strict";
import { test } from "node:test";
import { isRetailerImageUrl, isRetailerProductUrl, productKey } from "../src/photo-gifts.ts";
import { ageGradeFromText, decodeToyList, parseCsv, parseToyList, shortToyName, TOY_NOT_ORDERABLE, TOY_WORDS_TO_LOOK_AT } from "../src/toy-list.ts";

const HEAD = "Store,Product,Age (as listed),Price,Regular price,Sold by,Buy link,Image link,Availability 12/26/2026";

test("CSV: quoted commas, doubled quotes, line breaks, Excel's mark, CRLF", () => {
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x, ""y""\nz",2\r\n\r\n'), [["a", "b"], ['x, "y"\nz', "2"]]);
});

test("age: the youngest number wins, months are under 3, no number is never guessed", () => {
  const cases: [string, string][] = [["3+", "3_5"], ["6 Months+", "0_2"], ["18 months - 5 years", "0_2"], ["From birth", "0_2"], ["1.5-3 years", "0_2"], ["Not under 3 (small parts)", "3_5"], ["13+ Years, 18+, 6-8 Years, 9-12 Years, Adults", "6_8"], ["9+", "9_12"], ["14+", "13_plus"], ["Adults and teens", "13_plus"], ["36 months+", "3_5"], ["36+ months", "3_5"], ["3 years (36 months) and up", "3_5"], ["48 months - 8 years", "3_5"], ["12-36 months", "0_2"], ["9 mos +", "0_2"], ["Check page", "unknown"], ["", "unknown"]];
  for (const [text, want] of cases) assert.equal(ageGradeFromText(text), want, text);
});

test("rows: facts kept, unknown stores and repeats reported, bad links dropped", () => {
  const r = parseToyList(
    [
      HEAD,
      `Macy's,"Plane, big",3+,29.99,39.99,Macy's,https://www.macys.com/shop/product/plane?ID=27934400,https://slimages.macysassets.com/a.tif,Available`,
      `Macy's,Same plane,3+,29.99,,Macy's,https://macys.com/shop/product/other-words?ID=27934400,,Available`,
      `Corner Shop,Ball,3+,5,,x,https://corner.example/ball,,Available`,
      `Walmart,Robot,Check page,free,,Star Stop6,https://www.walmart.com.evil.io/ip/123456,http://169.254.169.254/x,In stock`,
      `Amazon,Bear,3+,10,,Check on Amazon,https://amzn.to/3W2YzXg,,Check on Amazon`,
    ].join("\n"),
  );
  assert.ok(r.ok);
  assert.deepEqual(r.skipped, [{ line: 3, why: "duplicate" }, { line: 4, why: "store" }]);
  const [plane, robot, bear] = r.rows;
  assert.equal(plane!.key, "macys:/id/27934400");
  assert.deepEqual([plane!.name, plane!.priceCents, plane!.regularCents, plane!.thirdParty], ["Plane, big", 2999, 3999, false]);
  assert.deepEqual([robot!.productUrl, robot!.imageUrl, robot!.priceCents, robot!.thirdParty, robot!.key], [null, null, null, true, "walmart:name:robot"]);
  assert.deepEqual([bear!.productUrl, bear!.thirdParty], [null, false]);
});

test("a file saved by Excel: accents survive, its date style is read, missing columns are named", () => {
  const excel = Uint8Array.from([80, 111, 107, 0xe9, 109, 111, 110]).buffer; // "Pokémon" in Windows-1252
  assert.equal(decodeToyList(excel), "Pokémon");
  assert.equal(decodeToyList(new TextEncoder().encode("Pokémon").buffer), "Pokémon");
  const r = parseToyList("Store,Product,Price,Buy link,Date checked\nLEGO,Set,5,,1/6/2027");
  assert.ok(r.ok && r.rows[0]!.checkedOn === "2027-01-06");
  assert.ok(r.absent.includes("ageGrade") && r.absent.includes("imageUrl") && !r.absent.includes("checkedOn"));
});

test("file shape: missing columns, no rows, too many rows", () => {
  assert.deepEqual(parseToyList("a,b\n1,2"), { ok: false, error: "columns" });
  assert.deepEqual(parseToyList(""), { ok: false, error: "columns" });
  assert.deepEqual(parseToyList(HEAD), { ok: false, error: "empty" });
  assert.deepEqual(parseToyList(HEAD + "\nx".repeat(2001)), { ok: false, error: "tooMany" });
});

test("the six new stores: one product = one key, however it is linked", () => {
  const same = (a: string, b: string, key: string) => assert.deepEqual([productKey(a), productKey(b)], [key, key]);
  same("https://www.nordstrom.com/s/some-toy/9296428", "https://www.nordstrom.com/s/9296428?color=red", "nordstrom:/s/9296428");
  same("https://www.belk.com/p/game/320407564122NTBK.html", "https://belk.com/p/other/320407564122NTBK.html?x=1", "belk:/p/320407564122ntbk");
  same("https://faoschwarz.com/products/pink-unicorn", "https://www.faoschwarz.com/collections/plush/products/pink-unicorn", "fao:/products/pink-unicorn");
  same("https://www.kohls.com/product/prd-3403085/grinch.jsp", "https://www.kohls.com/product/prd-3403085/x.jsp?a=b", "kohls:/prd/3403085");
  same("https://www.disneystore.com/woody-toy-15-417133588648.html", "https://www.disneystore.com/w-417133588648.html", "disneystore:/417133588648");
  assert.equal(isRetailerProductUrl("https://www.macys.com.evil.io/shop/product/x?ID=1"), false);
});

test("group add: names a person should look at, without catching harmless ones", () => {
  for (const n of ["NERF Elite Blaster", "Toy Gun Set", "Water Beads Kit", "Magnet Balls 100", "E-Gift Card", "Tablet (Renewed)", "Live Butterfly Garden"]) assert.equal(TOY_WORDS_TO_LOOK_AT.test(n), true, n);
  for (const n of ["LEGO BB-8 Astromech Droid", "Little Live Pets Puppy", "Magnetic Tiles", "Swordfish Plush", "Gingerbread House"]) assert.equal(TOY_WORDS_TO_LOOK_AT.test(n), false, n);
  for (const n of ["In store only", "Check stores", "Backorder", "Out of stock"]) assert.equal(TOY_NOT_ORDERABLE.test(n), true, n);
  for (const n of ["In stock", "Available", "See product page", ""]) assert.equal(TOY_NOT_ORDERABLE.test(n), false, n);
  const long = shortToyName("Wonder ".repeat(60));
  assert.ok(long.length <= 200 && long.endsWith("Wonder"));
});

test("FAO pictures: only FAO's own folder on the shared Shopify host", () => {
  const ok = "https://cdn.shopify.com/s/files/1/2284/6393/products/a.jpg";
  assert.equal(isRetailerImageUrl(ok, "fao"), true);
  assert.equal(isRetailerImageUrl(ok, "macys"), false);
  for (const bad of ["https://cdn.shopify.com/s/files/1/9999/0001/a.jpg", "https://cdn.shopify.com/s/files/1/2284/6393/../../9999/a.jpg", "https://cdn.shopify.com/s/files/1/2284/6393/%2e%2e/%2e%2e/9999/a.jpg", "https://cdn.shopify.com/s/files/1/2284/6393/..%2f..%2f9999/a.jpg", "https://cdn.shopify.com.evil.io/s/files/1/2284/6393/a.jpg"]) assert.equal(isRetailerImageUrl(bad, "fao"), false, bad);
});
