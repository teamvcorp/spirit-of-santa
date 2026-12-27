/**
 * Real-browser E2E (Edge) for the admin's private "Toys to check" list (docs/plans/toy-list.md): upload → check → add
 * to the Elf Shop, set aside, upload again. *_dev database only. No AI call and no picture download from the browser part.
 *
 *   admin dev server on :3002, then:
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-toy-list.ts http://localhost:3002 [a real list .csv] [folder for screenshots]
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { chromium } from "playwright-core";
import { AuditLog, connectDb, Item, ShopCandidate, trusted, User } from "@repo/db";
import { importToyList, publishReady, publishToy, setToyAside } from "@repo/families/shop-candidates";
import { ensureHouseStore } from "@repo/stores/house-store";
import { createMfaAdmin, makeChecks } from "./lib.ts";

const [base, realFile, shots] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-toy-list.ts <adminUrl> [list.csv] [screenshot folder]");
const { check, report } = makeChecks();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
await Item.init();
await ensureHouseStore();
const started = new Date();
const tag = `zq${randomBytes(4).toString("hex")}`;
const num = String(10_000_000 + (parseInt(randomBytes(3).toString("hex"), 16) % 80_000_000));
const HEAD = "Store,Product,Brand,Age (as listed),Price,Regular price,Sold by,Buy link,Image link,2027 outlook,Date checked";
const row = (store: string, name: string, age: string, price: string, soldBy: string, link: string) => `${store},"${name}",${tag},${age},${price},,${soldBy},${link},,Strong,2026-12-26`;
const kohls = (n: number) => `https://www.kohls.com/product/prd-${num}${n}/toy.jsp`;
const list = (price: string) =>
  [HEAD, row("Kohl's", `${tag} Train, red`, "3+", price, "Kohl's", kohls(1)), row("Kohl's", `${tag} Bear`, "Check page", "10.00", "Kohl's", kohls(2)), row("Walmart", `${tag} Robot`, "6+", "20", "Some Seller", `https://www.walmart.com/ip/${num}9`), row("Amazon", `${tag} Board`, "8+", "30", "Check on Amazon", "https://amzn.to/abc"), row("Corner Shop", `${tag} Nope`, "3+", "5", "x", "https://corner.example/x"), ...Array.from({ length: 26 }, (_, i) => row("Kohl's", `${tag} Filler ${i}`, "3+", "5", "Kohl's", kohls(100 + i)))].join("\r\n");
const id1 = `kohls:/prd/${num}1`;
const admin = await createMfaAdmin(`e2e-toys-${tag}@spiritofsanta.test`);
const problems: string[] = [];
const browser = await chromium.launch({ channel: "msedge" });
try {
  const p = await (await browser.newContext({ viewport: { width: 1100, height: 1000 } })).newPage();
  p.setDefaultTimeout(20_000);
  p.on("console", (m) => m.type() === "error" && /MISSING_MESSAGE|FORMATTING|ydrat/.test(m.text()) && problems.push(m.text()));
  p.on("pageerror", (e) => problems.push(e.message));
  await p.goto(`${base}/shop/to-check`);
  // The page frame streams first, the redirect follows: look at everything the server sent before it, too.
  const raw = await (await fetch(`${base}/shop/to-check`)).text();
  await p.waitForURL(/signin/).catch(() => {});
  check("signed out: sent to sign-in, nothing shown", p.url().includes("signin") && !raw.includes('data-testid="toy') && (await p.locator('[data-testid="toy-list"]').count()) === 0, p.url());
  await p.goto(`${base}/signin`);
  await p.waitForTimeout(2500);
  await p.fill('[name="email"]', admin.email);
  await p.fill('[name="password"]', admin.password);
  await p.fill('[name="code"]', await admin.nextCode());
  await p.click("main:visible button[type=submit]");
  await p.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 20_000 });

  const main = p.locator("main:visible");
  const open = async (q = "") => {
    await p.goto(`${base}/shop/to-check${q}`);
    await main.locator('[data-testid="toy-total"]').waitFor({ timeout: 20_000 });
    // Buttons are enabled once React has taken over the page; clicking a panel before that is a false alarm.
    await main.locator('[data-testid="toy-upload"] button:not([disabled])').waitFor({ state: "attached" });
  };
  const upload = async (file: Parameters<ReturnType<typeof p.locator>["setInputFiles"]>[0]) => {
    const form = main.locator('[data-testid="toy-upload"]');
    if (!(await form.isVisible())) await main.locator('[data-testid="toy-upload-card"] summary').click();
    await form.locator('input[type="file"]').setInputFiles(file);
    await form.locator("button:enabled").click();
    await form.locator('[role="status"], [role="alert"]').first().waitFor({ timeout: 20_000 });
    return (await form.innerText()).replace(/\s+/g, " ");
  };
  const csv = (text: string) => ({ name: "toys.csv", mimeType: "text/csv", buffer: Buffer.from(text) });

  await open();
  check("a wrong file is explained", (await upload(csv("a,b\n1,2"))).includes("needs the columns"));
  await open();
  const first = await upload(csv(list("24.99")));
  check("upload: 30 toys saved, the unknown store's line is named", first.includes("30 new, 0 refreshed") && /same product twice\): 6\./.test(first), first);
  check("audited with counts only", JSON.stringify((await AuditLog.findOne({ actorUserId: admin.id, action: "shop.list_import" }).lean())?.details) === JSON.stringify({ added: 30, updated: 0, skipped: 1 }));
  check("nothing went into the shop", (await Item.countDocuments({ name: trusted({ $regex: tag }) })) === 0);

  await open(`?q=${tag}`);
  check("25 on a page, then the rest", (await main.locator('[data-testid="toy"]').count()) === 25);
  // Set 3 aside first: "Next" must then show the 5 toys nobody has seen, not skip over 3 of them.
  const early = await main.locator('[data-testid="toy"]').evaluateAll((els) => els.slice(10, 13).map((e) => e.getAttribute("data-id")!));
  for (const id of early) await setToyAside(admin.id, id, true);
  await main.locator('[data-testid="toy-next"]').click();
  await main.locator('[data-testid="toy-first"]').waitFor();
  check("Next shows every toy not seen yet, also after some were set aside, and keeps the search", (await main.locator('[data-testid="toy"]').count()) === 5 && (await main.locator('[data-testid="toy-next"]').count()) === 0);
  for (const id of early) await setToyAside(admin.id, id, false);
  await open(`?q=${tag}&store=walmart`);
  check("another seller than the store is called out", (await main.locator('[data-testid="toy-third-party"]').innerText()).includes("Some Seller"));
  await open(`?q=${encodeURIComponent(".*")}&status[$ne]=x&store=evil&after=-4:$x`);
  check("odd addresses are harmless", (await main.locator('[data-testid="toy-total"]').innerText()).length > 0);

  // Check and add.
  await open(`?q=${tag}&store=kohls`);
  const toy = (id: string) => main.locator(`[data-testid="toy"][data-id="${id}"]`);
  await toy(id1).locator("summary").click();
  const form = toy(id1).locator('[data-testid="toy-form"]');
  check("the tick is never pre-ticked; price and age come from the list", !(await form.locator('[name="checked"]').isChecked()) && (await form.locator('[name="listPrice"]').inputValue()) === "24.99" && (await form.locator('[name="ageGrade"]').inputValue()) === "3_5");
  if (shots) await p.screenshot({ path: path.join(shots, "toys-form.png") });
  await form.locator("button:enabled").click();
  check("no tick: the form does not go", (await ShopCandidate.findById(id1).lean())?.status === "new" && (await form.count()) === 1);
  await form.locator('[name="checked"]').check();
  await form.locator("button:enabled").click();
  await toy(id1).locator('[data-testid="toy-added"]').waitFor({ timeout: 20_000 });
  const saved = await ShopCandidate.findById(id1).lean();
  const item = await Item.findById(saved?.itemId).lean();
  check("one confirm: it is a public Elf Shop gift, price made by the server", saved?.status === "added" && item?.status === "active" && item.retailer === "kohls" && item.productKey === id1 && item.ageGrade === "3_5" && item.priceCents >= 2499 && !item.photo, JSON.stringify({ s: saved?.status, c: item?.priceCents }));

  // Age is the parent's choice (owner): a toy without one can be added.
  const id2 = `kohls:/prd/${num}2`;
  await toy(id2).locator("summary").click();
  check("no age in the list: nothing guessed, 'No age set' is fine", (await toy(id2).locator('[name="ageGrade"]').inputValue()) === "unknown");
  const good = { id: id2, title: "Bear", listPriceCents: 1000, taxShipCents: 0, ageGrade: "unknown", usePicture: false, checked: true };
  const refused = async (v: Record<string, unknown>) => (await publishToy(admin.id, { ...good, ...v })).ok === false;
  check("the server refuses: no tick, a made-up age, free, extra fields", (await refused({ checked: false })) && (await refused({ ageGrade: "any" })) && (await refused({ listPriceCents: 0 })) && (await refused({ retailer: "amazon" })));
  const board = (await ShopCandidate.findOne({ name: `${tag} Board` }).lean())!;
  check("a toy without a link needs the store's own link", (await refused({ id: board._id })) && (await refused({ id: board._id, productUrl: "https://www.amazon.com.evil.io/dp/B0ABCDEFGH" })));
  const both = await Promise.all([publishToy(admin.id, good), publishToy(admin.id, good)]);
  check("two admins at once: one gift only", both.filter((r) => r.ok).length === 1 && (await Item.countDocuments({ productKey: id2 })) === 1, JSON.stringify(both));

  // ── "Ready to add": a whole group at the list's prices (docs/plans/toy-bulk-add.md).
  const gid = (n: number) => `kohls:/prd/${num}${n}`;
  const g = (n: number, name: string, price = "24.99", soldBy = "Kohl's") => row("Kohl's", `${tag}g ${name}`, "3+", price, soldBy, kohls(n));
  await importToyList(admin.id, [HEAD, g(501, "Truck", "25.99"), g(502, "Kite"), g(503, "LEGO BB-8 Live Pets"), g(504, "Foam Blaster"), g(505, "Resold Bear", "24.99", "Some Shop")].join("\n"));
  const bulk = (v: object) => publishReady(admin.id, { ids: [gid(501)], usePicture: false, checked: true, ...v });
  check("the group add refuses: no tick, no toys, too many, a price from the browser", !(await bulk({ checked: false })).ok && !(await bulk({ ids: [] })).ok && !(await bulk({ ids: Array.from({ length: 51 }, (_, i) => gid(600 + i)) })).ok && !(await bulk({ priceCents: 1 })).ok);
  const sneaky = await bulk({ ids: [gid(504), gid(505)] });
  check("a blaster or another seller's toy can't be added as a group", sneaky.ok && sneaky.added === 0);
  await open(`?status=ready&q=${tag}g`);
  const ready = main.locator('[data-testid="toy-ready"]');
  const one = (n: number) => ready.locator(`[data-testid="ready-toy"][data-id="${gid(n)}"]`);
  check("the Ready page: ticked toys at the list's price; nothing else is ticked", (await ready.locator('[data-testid="ready-toy"]').count()) === 3 && (await one(501).innerText()).includes("$25.99") && (await one(501).locator('[name="id"]').isChecked()) && !(await ready.locator('[name="checked"]').isChecked()) && !(await ready.locator('[name="usePicture"]').isChecked()));
  if (shots) await p.screenshot({ path: path.join(shots, "toys-ready.png"), fullPage: true });
  await one(502).locator('[name="id"]').uncheck();
  await ready.locator('[name="checked"]').check();
  await ready.locator("button:enabled").click();
  await main.locator('[data-testid="toy-ready-done"]').waitFor({ timeout: 60_000 });
  const groupItem = await Item.findOne({ productKey: gid(501) }).lean();
  check("one click: the ticked toys are in the shop, the unticked one is not", (await main.locator('[data-testid="toy-ready-done"]').innerText()).includes("2 toys are in the shop") && groupItem?.status === "active" && groupItem.priceCents >= 2599 && (await Item.countDocuments({ productKey: gid(502) })) === 0 && (await ShopCandidate.findById(gid(502)).lean())?.status === "new");
  const trail = await AuditLog.findOne({ action: "shop.add", targetId: String(groupItem?._id) }).lean<{ details?: { recallCheckedOn?: unknown } }>();
  check("the record says no recall check was made", trail !== null && trail.details?.recallCheckedOn === null, JSON.stringify(trail?.details));

  // Set aside, bring back.
  await open(`?q=${tag}&store=kohls`);
  const id3 = `kohls:/prd/${num}100`;
  await toy(id3).locator('[data-testid="toy-aside"] button:enabled').click();
  await toy(id3).locator('[data-testid="toy-moved"]').waitFor({ timeout: 20_000 });
  check("set aside", (await ShopCandidate.findById(id3).lean())?.status === "skipped");

  // The same list again: facts change, choices don't.
  const again = await importToyList(admin.id, list("19.99"));
  const after = await ShopCandidate.find({ _id: trusted({ $in: [id1, id3] }) }).sort({ _id: 1 }).lean();
  check("uploading again refreshes prices and keeps every choice", again.ok && again.added === 0 && again.updated === 30 && after.find((x) => x._id === id1)?.priceCents === 1999 && after.find((x) => x._id === id1)?.status === "added" && after.find((x) => x._id === id3)?.status === "skipped");
  check("…and never touches the price in the shop", (await Item.findById(saved?.itemId).lean())?.priceCents === item?.priceCents);
  check("bring back works once", (await setToyAside(admin.id, id3, false)) && !(await setToyAside(admin.id, id3, false)));

  check("bring back is refused when the toy is already on the list to check", !(await setToyAside(admin.id, "kohls:/nope", false)));
  // A list without some columns leaves those facts alone; a link that arrives later keeps the decision.
  await setToyAside(admin.id, board._id, true);
  const asin = `B0${tag.slice(2).toUpperCase()}`;
  await importToyList(admin.id, `Store,Product,Price,Buy link\nAmazon,${tag} Board,31,https://www.amazon.com/dp/${asin}\nKohl's,"${tag} Bear",11,${kohls(2)}`);
  const moved = await ShopCandidate.find({ name: `${tag} Board` }).lean();
  check("a link that arrives later: still one row, still set aside", moved.length === 1 && moved[0]!.status === "skipped" && moved[0]!._id === `amazon:/dp/${asin.toLowerCase()}`, JSON.stringify(moved.map((m) => [m._id, m.status])));
  check("a list without a brand column keeps the saved brand", (await ShopCandidate.findById(id2).lean())?.brand === tag);
  await Item.updateOne({ _id: saved?.itemId }, { $set: { status: "archived" } });
  await open(`?q=${tag}&status=added`);
  check("an un-shared shop item is said to be un-shared", (await toy(id1).locator('[data-testid="toy-in-shop"]').innerText()).includes("not shared"));

  if (realFile) {
    await open();
    const t0 = Date.now();
    const text = await upload(realFile);
    check(`the real list uploads (${Date.now() - t0} ms)`, /Done: \d+ new/.test(text) && !text.includes("could not be used"), text.slice(0, 160));
    await open();
    if (shots) await p.screenshot({ path: path.join(shots, "toys-list.png") });
  }
  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto(`${base}/es/shop/to-check?q=${tag}`);
  await main.locator('[data-testid="toy"]').first().waitFor({ timeout: 20_000 });
  check("Spanish, on a phone, no sideways scrolling", (await main.innerText()).includes("Juguetes por revisar") && (await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)));
  // React first: a screenshot before it runs hides the caret and causes a false hydration warning.
  await p.locator("main:visible button:enabled").first().waitFor();
  if (shots) await p.screenshot({ path: path.join(shots, "toys-phone-es.png") });
  check("no page errors, no missing texts", problems.length === 0, problems.slice(0, 3).join(" | ").replace(/\s+/g, " ").slice(0, 1500));
} finally {
  await browser.close();
  // Only what this run created: its own rows (and the real list's, when it was not there before) and its own items.
  await ShopCandidate.deleteMany({ createdAt: trusted({ $gte: started }) });
  await Item.deleteMany({ name: trusted({ $regex: tag }) });
  await Item.deleteMany({ productKey: trusted({ $in: [id1, `kohls:/prd/${num}2`] }) });
  await User.deleteOne({ _id: admin.id });
  await mongoose.disconnect();
}
process.exit(report());
