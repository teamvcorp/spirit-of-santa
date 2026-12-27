/** The add-on's promises that a small edit could break without anyone noticing. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cleanPageUrl, isProductPage } from "../../../packages/lib/src/page-url.ts";

const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const messages = (l: string) => JSON.parse(read(`static/_locales/${l}/messages.json`)) as Record<string, { message: string }>;

test("English and Spanish have the same texts, and every text the code uses exists", () => {
  const [en, es] = [messages("en"), messages("es")];
  assert.deepEqual(Object.keys(es), Object.keys(en));
  const code = read("src/popup.ts");
  const keys = Object.keys(en);
  for (const [, k] of code.matchAll(/\bt\("([a-zA-Z_]+)"/g)) assert.ok(keys.includes(k!), k);
  for (const k of keys.filter((x) => !x.startsWith("error_") && x !== "description")) assert.ok(code.includes(`"${k}"`), `unused: ${k}`);
  for (const k of /KNOWN = \[([^\]]+)\]/.exec(code)![1]!.matchAll(/"(\w+)"/g)) assert.ok(keys.includes(`error_${k[1]}`), k[1]);
  assert.ok(en.description!.message.length <= 132 && es.description!.message.length <= 132, "store limit");
});

test("permissions stay at the two we promised parents", () => {
  const build = read("build.mjs");
  assert.match(build, /permissions: \["activeTab", "scripting"\]/);
  assert.doesNotMatch(build, /host_permissions|content_scripts|background/);
});

test("page text is never put on screen as HTML", () => {
  assert.doesNotMatch(read("src/popup.ts"), /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
});

test("the server's sign text and the add-on's are the same", () => {
  const server = /`(sos-ext-v1[^`]*)`/.exec(readFileSync(new URL("../../../packages/lib/src/page-requests.ts", import.meta.url), "utf8"))![1]!;
  const ours = /`(sos-ext-v1[^`]*)`/.exec(read("src/api.ts"))![1]!;
  assert.equal(ours.replace(/l\.|c\./g, ""), server);
});

test("search words don't leave the browser", () => {
  assert.equal(cleanPageUrl("https://shop.com/toy?id=12&q=my+name#x")?.url, "https://shop.com/toy?id=12");
  for (const u of ["https://shop.com/", "https://shop.com/search/my+words", "https://www.ebay.com/sch/i.html", "https://www.amazon.com/s", "https://www.barnesandnoble.com/s/gift%20for%20mia", "https://shop.com/cart"]) assert.equal(isProductPage(u), false, u);
  for (const u of ["https://www.nordstrom.com/s/bear/123", "https://shop.com/view.php?id=12", "https://shop.com/research/kit"]) assert.equal(isProductPage(u), true, u);
});
