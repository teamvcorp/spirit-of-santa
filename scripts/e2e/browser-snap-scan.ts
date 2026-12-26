/**
 * Real-browser E2E (Edge): the LIVE BARCODE SCANNER (owner 2026-12-26). The browser's
 * camera is a small video file we draw here (a tilted, noisy box with real UPC stripes). Runs in any phase in which the
 * snap page is open, the closed week included. *_dev database only; the family dev server needs SOS_FAKE_VISION=1.
 *
 *   node --conditions=react-server --env-file=apps/family/.env.local --env-file=apps/admin/.env.local \
 *        scripts/e2e/browser-snap-scan.ts http://localhost:3010 [folder for phone screenshots]
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import sharp from "sharp";
import { hashSecret } from "@repo/auth/password";
import { connectDb, Family, Kid, PageRequest, PhotoGiftRequest, PlatformSettings, RateLimit, User } from "@repo/db";
import { submitSnap } from "@repo/families/photo-gifts";
import { PHOTO_GIFTS_CONSENT_VERSION } from "@repo/lib/photo-gifts";
import { FAKE_UPC } from "@repo/vision";
import { makeChecks } from "./lib.ts";

const [base, shots] = process.argv.slice(2);
if (!base) throw new Error("usage: browser-snap-scan.ts <familyUrl> [screenshot folder]");
const { check, report } = makeChecks();
const mongoose = await connectDb();
if (!mongoose.connection.name.endsWith("_dev")) throw new Error("refusing: not a *_dev database");

const UPC = "673419340526";
const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const inv = (s: string) => [...s].map((c) => (c === "0" ? "1" : "0")).join("");
const bits = `101${[...UPC.slice(0, 6)].map((d) => L[+d]).join("")}01010${[...UPC.slice(6)].map((d) => inv(L[+d]!)).join("")}101`;
const box = (stripes: boolean) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="#7d6b57"/><g transform="rotate(6 640 360)"><rect x="180" y="60" width="920" height="600" fill="#efece4"/>${stripes ? [...bits].map((b, i) => (b === "1" ? `<rect x="${380 + i * 5.4}" y="230" width="5.4" height="250" fill="#151515"/>` : "")).join("") : ""}<text x="380" y="540" font-size="44" font-family="Arial">PC Model G15 S/N 7HX92K3</text></g></svg>`;
/** One-picture video in Y4M, the raw format Chromium accepts as a fake camera. */
async function cameraFile(dir: string, name: string, stripes: boolean) {
  const { data } = await sharp(Buffer.from(box(stripes))).blur(0.8).greyscale().raw().toBuffer({ resolveWithObject: true });
  const frame = Buffer.concat([Buffer.from("FRAME\n"), data, Buffer.alloc((1280 * 720) / 2, 128)]);
  const file = path.join(dir, name);
  await writeFile(file, Buffer.concat([Buffer.from("YUV4MPEG2 W1280 H720 F10:1 Ip A1:1 C420mpeg2\n"), frame, frame, frame]));
  return file;
}

const tag = randomBytes(4).toString("hex");
const PW = `scan pass ${tag}`;
// The barcode lookups + this computer's own daily snap counter (20 a day per address; a few runs would use it up).
const LIMITS = { key: { $regex: "^(upclookup:|(snap|page):ip:0:0:0:0::)" } };
const savedLookups = await RateLimit.collection.find(LIMITS).toArray();
await RateLimit.collection.deleteMany(LIMITS);
const saved = await PlatformSettings.collection.findOne({ key: "platform" });
const browsers: Browser[] = [];
const missing: string[] = []; // texts we forgot to write + script errors on the page
const dir = await mkdtemp(path.join(tmpdir(), "sos-scan-"));
let userId: unknown;
let famId: unknown;
const kidIds: string[] = [];
const ip = `203.0.113.${1 + (randomBytes(1)[0]! % 250)}`; // TEST-NET-3
try {
  const user = await User.create({ email: `e2e-scan-${tag}@spiritofsanta.test`, passwordHash: await hashSecret(PW), role: "parent", status: "active" });
  userId = user._id;
  const fam = await Family.create({ ownerUserId: user._id, familyName: `Scan${tag}`, parentPinHash: await hashSecret("6274"), consent: { version: "test", acceptedAt: new Date() } });
  famId = fam._id;
  await User.updateOne({ _id: user._id }, { $set: { familyId: fam._id } });
  const mkKid = async (firstName: string) => {
    const k = await Kid.create({ familyId: fam._id, firstName, birthYear: 2017, displayName: `${firstName[0]}.`, itemCap: 5, registration: { status: "registered", registeredAt: new Date(), method: "card" }, photoGifts: { enabledAt: new Date(), consentVersion: PHOTO_GIFTS_CONSENT_VERSION, byUserId: user._id } });
    kidIds.push(String(k._id));
    return String(k._id);
  };
  const K = await mkKid("Mia");
  const K2 = await mkKid("Leo");
  await PlatformSettings.collection.updateOne({ key: "platform" }, { $set: { key: "platform", photoGiftsEnabled: true } }, { upsert: true });

  const open = async (camera: string | null) => {
    const b = await chromium.launch({ channel: "msedge", args: camera ? ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-video-capture=${camera}`] : [] });
    browsers.push(b);
    const p = await (await b.newContext({ viewport: { width: 390, height: 844 }, permissions: camera ? ["camera"] : [] })).newPage();
    p.on("console", (m) => m.type() === "error" && m.text().includes("MISSING_MESSAGE") && missing.push(m.text()));
    p.on("pageerror", (e) => missing.push(e.message));
    await p.goto(`${base}/signin`);
    await p.waitForTimeout(2500);
    await p.fill('[name="email"]', user.email);
    await p.fill('[name="password"]', PW);
    await p.click("main:visible button[type=submit]");
    await p.waitForURL((u) => !u.pathname.includes("signin"), { timeout: 60_000 });
    await p.goto(`${base}/kids/${K}/snap`);
    await p.locator('main:visible [data-testid="snap-scan-open"]:enabled').waitFor({ timeout: 60_000 });
    return p;
  };
  const tid = (id: string) => `main:visible [data-testid="${id}"]`;

  // 1. No barcode in view: tips, never an error; Close stops the camera.
  const p0 = await open(await cameraFile(dir, "empty.y4m", false));
  if (shots) await p0.screenshot({ path: path.join(shots, "scan-1-page.png") });
  await p0.click(tid("snap-scan-open"));
  await p0.waitForFunction(() => ((document.querySelector('[data-testid="snap-scanner"] video') as HTMLVideoElement | null)?.videoWidth ?? 0) > 0, undefined, { timeout: 30_000 });
  await p0.locator(`${tid("snap-scan-tip")}[data-tip="closer"]`).waitFor({ timeout: 15_000 });
  check("no barcode in view: the tip changes to the next advice, nothing is sent", (await PhotoGiftRequest.countDocuments({ familyId: fam._id })) === 0);
  if (shots) await p0.screenshot({ path: path.join(shots, "scan-2-scanner.png") });
  const track = await p0.evaluateHandle(() => ((document.querySelector('[data-testid="snap-scanner"] video') as HTMLVideoElement).srcObject as MediaStream).getTracks()[0]!);
  await p0.click(tid("snap-scan-close"));
  check("Close turns the camera off", (await track.evaluate((t) => t.readyState)) === "ended" && (await p0.locator(tid("snap-scanner")).count()) === 0);

  await browsers[0]!.close();

  // 3. The barcode comes into view: it snaps by itself and the number reaches the admin queue.
  const p1 = await open(await cameraFile(dir, "box.y4m", true));
  const t0 = Date.now();
  await p1.click(tid("snap-scan-open"));
  // The fake database doesn't know this number: nothing is saved, the child is asked for the present's page right away.
  await p1.locator(tid("snap-need-link")).waitFor({ timeout: 60_000 });
  check(`auto-scan without a tap (${Date.now() - t0} ms); unknown barcode: asked for the link NOW, nothing saved`, (await p1.locator(tid("snap-need-link")).getAttribute("data-upc")) === UPC && (await PhotoGiftRequest.countDocuments({ kidId: K })) === 0 && (await p1.locator(tid("snap-error")).count()) === 0);
  if (shots) await p1.screenshot({ path: path.join(shots, "scan-3-need-link.png"), fullPage: true });
  await p1.fill('main:visible [name="url"]', "not a link at all");
  await p1.click(`${tid("snap-link-form")} button[type=submit]`);
  await p1.locator(`${tid("snap-error")}[data-error="badLink"]`).waitFor({ timeout: 60_000 });
  check("a wrong link there: says what to do, still remembers the barcode and what was typed", (await p1.locator(tid("snap-need-link")).getAttribute("data-upc")) === UPC && (await p1.inputValue('main:visible [name="url"]')) === "not a link at all");
  await p1.fill('main:visible [name="url"]', "Look! https://tinytoys.shop/p/big-red-robot?id=7&q=my+name");
  await p1.click(`${tid("snap-link-form")} button[type=submit]`);
  await p1.locator(tid("snap-sent")).waitFor({ timeout: 60_000 });
  const asked = await PageRequest.findOne({ kidId: K }).lean();
  check("the parent gets the cleaned link, a name and the scanned number; the elves nothing yet", asked?.status === "waiting" && asked.page.url === "https://tinytoys.shop/p/big-red-robot?id=7" && asked.page.title === "Big Red Robot" && asked.page.upc === UPC && (await PhotoGiftRequest.countDocuments({ kidId: K })) === 0, JSON.stringify(asked?.page));
  check("the camera view is gone after the scan", (await p1.locator(tid("snap-scanner")).count()) === 0);
  await browsers[1]!.close();

  // 4. No camera / not allowed: a friendly line, and the numbers can be typed.
  const p2 = await open(null);
  await p2.click(tid("snap-scan-open"));
  await p2.locator(tid("snap-scan-no-camera")).waitFor({ timeout: 30_000 });
  check("camera not allowed: friendly line, and the numbers can be typed", (await p2.locator('main:visible [name="upc"]').isEnabled()));

  check("no missing texts and no script errors on any screen", missing.length === 0, missing.join(" | ").slice(0, 300));

  // 5. The server checks the number itself (a Server Action is a public endpoint).
  const parent = { id: String(user._id), familyId: String(fam._id) };
  const bad = await submitSnap(parent, K2, "673419340527", { ip });
  const junk = await submitSnap(parent, K2, "<script>", { ip });
  check("made-up numbers are refused, nothing stored", !bad.ok && bad.error === "badBarcode" && !junk.ok && (await PhotoGiftRequest.countDocuments({ kidId: K2 })) === 0);
  // (Before the "known" step: that one leaves a request whose answer is reused for the same number.)
  const down = await submitSnap(parent, K2, FAKE_UPC.good, { ip, lookup: async () => ({ kind: "unavailable" }) });
  check("barcode database down: asked for the link too, never saved unidentified", !down.ok && down.error === "needLink" && down.upc === FAKE_UPC.good && (await PhotoGiftRequest.countDocuments({ kidId: K2 })) === 0);
  const good = await submitSnap(parent, K2, FAKE_UPC.good, { ip, lookup: async () => ({ kind: "found", title: "Robot Builder Kit 500", brand: "Acme Toys", category: "Toys & Games" }) });
  const goodReq = await PhotoGiftRequest.findOne({ kidId: K2 }).lean();
  check("a known number: stored at once with what the database says", good.ok && goodReq?.ai?.upc === FAKE_UPC.good && goodReq.ai.upcTitle === "Robot Builder Kit 500" && goodReq.ai.upcCheckedAt instanceof Date);
  const again = await submitSnap(parent, K, FAKE_UPC.good, { ip, lookup: () => Promise.reject(new Error("must reuse the earlier answer")) });
  check("the same number again: the earlier answer is reused, no second lookup", again.ok);
  const other = await submitSnap({ id: String(user._id), familyId: String(new mongoose.Types.ObjectId()) }, K2, UPC, { ip });
  check("another family's child: not found", !other.ok && other.error === "notFound");
} finally {
  for (const b of browsers) await b.close().catch(() => undefined);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (saved) await PlatformSettings.collection.insertOne(saved);
  await RateLimit.collection.deleteMany(LIMITS);
  if (savedLookups.length) await RateLimit.collection.insertMany(savedLookups);
  if (famId) {
    await PageRequest.deleteMany({ familyId: famId });
    await PhotoGiftRequest.deleteMany({ familyId: famId });
    await Kid.deleteMany({ familyId: famId });
    await Family.deleteOne({ _id: famId });
    await RateLimit.collection.deleteMany({ key: { $in: [...kidIds.map((k) => `snap:kid:${k}`), `snap:family:${String(famId)}`, ...kidIds.map((k) => `page:kid:${k}`), `page:family:${String(famId)}`] } });
  }
  if (userId) await User.deleteOne({ _id: userId });
  await rm(dir, { recursive: true, force: true });
  await mongoose.disconnect();
}
report();
