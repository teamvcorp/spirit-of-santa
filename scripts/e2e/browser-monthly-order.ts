/**
 * E2E for the monthly order list (docs/plans/monthly-order.md): the grouped list, the email (printed, never sent, outside
 * production) and the card on admin Fulfilment. *_dev database only; any season (the dates are passed in).
 *
 *   admin dev server on :3002, then:
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-monthly-order.ts http://localhost:3002 [folder for screenshots]
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import mongooseLib from "mongoose";
import { chromium } from "playwright-core";
import { connectDb, Item, PlatformSettings, User, WishListItem } from "@repo/db";
import { ensureHouseStore } from "@repo/stores/house-store";
import { orderList, sendOrderReminder } from "@repo/wishlists/order-list";
import { createMfaAdmin, makeChecks } from "./lib.ts";

const [base, shots] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-monthly-order.ts <adminUrl> [screenshot folder]");
if (process.env.NODE_ENV === "production" || process.env.EMAIL_DEV_SEND === "true") throw new Error("refusing: this run must only print emails");
const { check, report } = makeChecks();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");
const tag = randomBytes(4).toString("hex");
const oid = () => new mongooseLib.Types.ObjectId();
const houseId = new mongooseLib.Types.ObjectId((await ensureHouseStore()).storeId);
const saved = await PlatformSettings.collection.findOne({ key: "platform" });
const itemIds: mongooseLib.Types.ObjectId[] = [];
const wishIds: mongooseLib.Types.ObjectId[] = [];
const mk = async (name: string, retailer: string, key: string, wish: Record<string, unknown> = {}, storeId = houseId) => {
  const itemId = oid();
  const _id = oid();
  await Item.collection.insertOne({ _id: itemId, storeId, seasonYear: 2027, name: `${name} ${tag}`, priceCents: 2500, inventory: 1, status: "active", privateForKidId: oid(), retailer, productKey: `${key}-${tag}`, createdAt: new Date(), updatedAt: new Date() });
  // 28.00 = 25.00 for the gift + 3.00 wrapping: the order list must show the gift's part only.
  await WishListItem.collection.insertOne({ _id, kidId: oid(), familyId: oid(), itemId, storeId, seasonYear: 2027, priceCents: 2500, wrapCents: 300, costCentipoints: 2800, fundedCentipoints: 2800, status: "locked", lockedAt: new Date(), fullyFundedAt: new Date(), familyDeletedAt: null, createdAt: new Date(), updatedAt: new Date(), ...wish });
  itemIds.push(itemId);
  wishIds.push(_id);
  return _id;
};
/** Run and catch what the dev mailer prints. */
const run = async (iso: string, opts?: { payUpSettled?: boolean }) => {
  const out: string[] = [];
  const real = console.info;
  console.info = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    return { r: await sendOrderReminder(new Date(iso), opts), mail: out.filter((o) => o.includes("template=ordersDue")) };
  } finally {
    console.info = real;
  }
};
const admin = await createMfaAdmin(`e2e-order-${tag}@spiritofsanta.test`);
const browser = await chromium.launch({ channel: "msedge" });
const problems: string[] = [];
try {
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $unset: { orderReminder: "" } });
  const bought = await mk("Castle", "lego", "lego:/product/1");
  await mk("Castle", "lego", "lego:/product/1"); // another child's own item of the same product
  await mk("Robot", "kohls", "kohls:/prd/1");
  // Castle and Robot were never checked → marked. A gift read this week is not; the same week at Amazon always is.
  const soft = (iso: string) => ({ checkedAt: new Date(iso), failCount: 0 });
  await mk("Fresh", "kohls", "kohls:/prd/9");
  await mk("Blocked", "amazon", "amazon:B0TESTLOOK");
  await Item.collection.updateMany({ _id: { $in: itemIds.slice(-2) } }, { $set: { soft: soft("2027-02-27T05:00:00Z") } });
  await mk("Unfunded", "kohls", "kohls:/prd/2", { status: "active" });
  await mk("Gone", "kohls", "kohls:/prd/3", { familyDeletedAt: new Date() });
  await mk("Partner", "kohls", "kohls:/prd/4", {}, oid());

  const mine = async () => (await orderList()).stores.flatMap((s) => s.products.filter((p) => p.name.includes(tag)).map((p) => `${s.store}|${p.name.split(" ")[0]}|${p.quantity}|${p.cents}`)).sort();
  check("grouped by product; only funded, unbought gifts of ours; no wrapping fee", JSON.stringify(await mine()) === JSON.stringify(["Amazon|Blocked|1|2500", "Kohl's|Fresh|1|2500", "Kohl's|Robot|1|2500", "LEGO|Castle|2|5000"]), JSON.stringify(await mine()));

  check("mid-month: nothing is sent", (await run("2027-02-15T08:00:00Z")).r === "notDue");
  // Nobody can be reached → not marked, so the next day tries again.
  const key = process.env.RESEND_API_KEY;
  const env = process.env as Record<string, string | undefined>;
  const nodeEnv = env.NODE_ENV;
  delete env.RESEND_API_KEY; // no key = nothing can really be sent
  env.NODE_ENV = "production";
  const errors = console.error;
  console.error = () => {};
  const down = await run("2027-03-01T08:00:00Z").finally(() => {
    console.error = errors;
    if (nodeEnv === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = nodeEnv;
    if (key !== undefined) env.RESEND_API_KEY = key;
  });
  check("email down: reported as failed and not marked as sent", typeof down.r === "object" && down.r.sent === 0 && down.r.failed > 0 && !(await PlatformSettings.findOne({ key: "platform" }).lean())?.orderReminder?.period);

  const first = await run("2027-03-02T08:00:00Z");
  const mail = first.mail.find((m) => m.includes(admin.email)) ?? "";
  check("next day: every admin gets February's list", typeof first.r === "object" && first.r.period === "2027-02" && first.r.failed === 0 && first.mail.length === (await User.countDocuments({ role: "admin", status: "active" })), JSON.stringify(first.r));
  check("the email names products, quantities and amounts, and links to Fulfilment", mail.includes("February 2027 is closed") && mail.includes(`2 × Castle ${tag} ($50.00)`) && mail.includes(`1 × Robot ${tag} ($25.00)`) && mail.includes("/fulfilment"), mail.slice(0, 600));
  check("the email marks the gifts whose price nobody checked this week", mail.includes(`⚠ 2 × Castle ${tag}`) && mail.includes(`⚠ 1 × Blocked ${tag}`) && mail.includes(`1 × Fresh ${tag}`) && !mail.includes(`⚠ 1 × Fresh ${tag}`) && /Toys marked ⚠: \d+/.test(mail), mail.slice(0, 900));
  const looks = async (iso: string) => (await orderList(new Date(iso))).stores.flatMap((s) => s.products.filter((x) => x.look && x.name.includes(tag)).map((x) => x.name.split(" ")[0])).sort().join();
  check("a price older than a week is marked too", (await looks("2027-03-02T08:00:00Z")) === "Blocked,Castle,Robot" && (await looks("2027-03-12T08:00:00Z")) === "Blocked,Castle,Fresh,Robot", await looks("2027-03-02T08:00:00Z"));
  check("not twice for the same month", (await run("2027-03-03T08:00:00Z")).r === "alreadySent");
  check("the final December list waits for the share-out", (await run("2027-12-04T08:00:00Z", { payUpSettled: false })).r === "waitingForPayUp");
  const final = await run("2027-12-05T08:00:00Z");
  check("then goes out as the last order, with the ship-by day", typeof final.r === "object" && final.r.period === "2027-final" && (final.mail[0] ?? "").includes("last order for this Christmas") && (final.mail[0] ?? "").includes("December 10"), (final.mail[0] ?? "").slice(0, 400));
  await User.updateOne({ _id: admin.id }, { $set: { locale: "es" } });
  const es = (await run("2028-01-01T08:00:00Z")).mail.find((m) => m.includes(admin.email)) ?? "";
  check("Spanish admin: Spanish list", es.includes("Ya cerró diciembre de 2027") && es.includes(`2 × Castle ${tag}`), es.slice(0, 400));
  await User.updateOne({ _id: admin.id }, { $set: { locale: "en" } });
  await WishListItem.collection.updateOne({ _id: bought }, { $set: { status: "shipped" } });
  check("a bought gift leaves the list", (await mine()).includes("LEGO|Castle|1|2500"));

  const p = await (await browser.newContext({ viewport: { width: 1100, height: 900 } })).newPage();
  p.setDefaultTimeout(25_000);
  p.on("console", (m) => m.type() === "error" && /MISSING_MESSAGE|FORMATTING|ydrat/.test(m.text()) && problems.push(m.text().slice(0, 300)));
  p.on("pageerror", (e) => problems.push(e.message));
  await p.goto(`${base}/signin`);
  await p.locator("main:visible button[type=submit]:enabled").waitFor();
  await p.fill('[name="email"]', admin.email);
  await p.fill('[name="password"]', admin.password);
  await p.fill('[name="code"]', await admin.nextCode());
  await p.click("main:visible button[type=submit]");
  await p.waitForURL((u) => !u.pathname.includes("signin"));
  await p.goto(`${base}/fulfilment`);
  const card = p.locator('main:visible [data-testid="order-list"]');
  await card.waitFor();
  await card.locator("summary", { hasText: "Kohl's" }).click();
  check("admin Fulfilment shows the same list by store", (await card.innerText()).includes(`Robot ${tag} ($25.00)`) && /Monthly order: \d+ gifts?, \$/.test(await card.innerText()), (await card.innerText()).slice(0, 200));
  check("the page marks them and counts them", (await card.locator("li", { hasText: `Robot ${tag}` }).locator('[data-testid="order-look"]').count()) === 1 && Number(await card.locator('[data-testid="order-looks"]').getAttribute("data-count")) >= 3);
  if (shots) await p.screenshot({ path: path.join(shots, "order.png") });
  check("no page errors, no missing texts", problems.length === 0, problems.join(" | "));
} finally {
  await browser.close();
  await WishListItem.collection.deleteMany({ _id: { $in: wishIds } });
  await Item.collection.deleteMany({ _id: { $in: itemIds } });
  await User.deleteOne({ _id: admin.id });
  if (saved?.orderReminder) await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { orderReminder: saved.orderReminder } });
  else await PlatformSettings.collection.updateOne({ key: "platform" }, { $unset: { orderReminder: "" } });
  await mongoose.disconnect();
}
process.exit(report());
