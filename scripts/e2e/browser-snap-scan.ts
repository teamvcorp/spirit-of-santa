/**
 * Real-browser E2E (Edge): the LIVE BARCODE SCANNER and the "what to fix" answers (owner 2026-12-26). The browser's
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
import { connectDb, Family, Kid, PhotoGiftRequest, PlatformSettings, RateLimit, User } from "@repo/db";
import { submitSnap } from "@repo/families/photo-gifts";
import { PHOTO_GIFTS_CONSENT_VERSION } from "@repo/lib/photo-gifts";
import { FAKE_UPC, FAKE_VISION_WIDTHS as W, fakeVisionClient } from "@repo/vision";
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
const LIMITS = { key: { $regex: "^(upclookup:|snap:ip:0:0:0:0::)" } };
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

  // 2. A picture without a readable barcode: the answer says what to fix, and the try comes back.
  await p0.locator(tid("snap-input-barcode")).setInputFiles({ name: "a.jpg", mimeType: "image/jpeg", buffer: await sharp({ create: { width: W.unclear, height: 400, channels: 3, background: "#999" } }).jpeg().toBuffer() });
  await p0.locator(tid("snap-error")).waitFor({ timeout: 60_000 });
  check("bad picture: 'turn the box over and look for the stripes'", (await p0.locator(tid("snap-error")).getAttribute("data-hint")) === "no_barcode" && (await p0.locator(tid("snap-error")).innerText()).includes("Turn the box over"));
  check("a picture we asked to retake doesn't use up a try", (await p0.locator(tid("snap-left")).getAttribute("data-left")) === "3");
  await p0.locator(tid("snap-input")).setInputFiles({ name: "b.jpg", mimeType: "image/jpeg", buffer: await sharp({ create: { width: W.unclear, height: 400, channels: 3, background: "#999" } }).jpeg().toBuffer() });
  await p0.locator(`${tid("snap-error")}[data-hint="blurry"]`).waitFor({ timeout: 60_000 });
  check("blurry present: 'hold still'", (await p0.locator(tid("snap-error")).innerText()).includes("Hold still"));
  await browsers[0]!.close();

  // 3. The barcode comes into view: it snaps by itself and the number reaches the admin queue.
  const p1 = await open(await cameraFile(dir, "box.y4m", true));
  const t0 = Date.now();
  await p1.click(tid("snap-scan-open"));
  // The fake database doesn't know this number: nothing is saved, the child is asked for a picture right away.
  await p1.locator(tid("snap-need-picture")).waitFor({ timeout: 60_000 });
  check(`auto-snap without a tap (${Date.now() - t0} ms); unknown barcode: asked for a picture NOW, nothing saved`, (await p1.locator(tid("snap-need-picture")).getAttribute("data-upc")) === UPC && (await PhotoGiftRequest.countDocuments({ kidId: K })) === 0 && (await p1.locator(tid("snap-error")).count()) === 0);
  if (shots) await p1.screenshot({ path: path.join(shots, "scan-3-need-picture.png") });
  const pic = async (w: number) => ({ name: "p.jpg", mimeType: "image/jpeg", buffer: await sharp({ create: { width: w, height: 400, channels: 3, background: "#999" } }).jpeg().toBuffer() });
  await p1.locator(tid("snap-input")).setInputFiles(await pic(W.unclear));
  await p1.locator(`${tid("snap-error")}[data-hint="blurry"]`).waitFor({ timeout: 60_000 });
  check("a blurry picture there: says what to fix and still remembers the barcode", (await p1.locator(tid("snap-need-picture")).getAttribute("data-upc")) === UPC);
  await p1.locator(tid("snap-input")).setInputFiles(await pic(W.ok));
  await p1.locator(tid("snap-sent")).waitFor({ timeout: 60_000 });
  const req = await PhotoGiftRequest.findOne({ kidId: K }).lean();
  check("the admin gets BOTH: the product's name and the scanned number", req?.status === "pending_admin" && req.ai?.upc === UPC && req.ai.productName === "City Fire Station", JSON.stringify(req?.ai));
  check("the camera view is gone after the scan", (await p1.locator(tid("snap-scanner")).count()) === 0);
  await browsers[1]!.close();

  // 4. No camera / not allowed: a friendly line, and the picture way is still there.
  const p2 = await open(null);
  await p2.click(tid("snap-scan-open"));
  await p2.locator(tid("snap-scan-no-camera")).waitFor({ timeout: 30_000 });
  check("camera not allowed: friendly line + the picture button", (await p2.locator(tid("snap-input-barcode")).isEnabled()));

  check("no missing texts and no script errors on any screen", missing.length === 0, missing.join(" | ").slice(0, 300));

  // 5. The server checks the number itself (a Server Action is a public endpoint).
  const parent = { id: String(user._id), familyId: String(fam._id) };
  const noAi = { beta: { messages: { create: () => Promise.reject(new Error("the scanner must never call the AI")) } } } as unknown as ReturnType<typeof fakeVisionClient>;
  const bad = await submitSnap(parent, K2, { scanned: "673419340527" }, { ip, client: noAi, mode: "barcode" });
  const junk = await submitSnap(parent, K2, { scanned: "<script>" }, { ip, client: noAi, mode: "barcode" });
  check("made-up numbers are refused, nothing stored", !bad.ok && bad.error === "badPhoto" && !junk.ok && (await PhotoGiftRequest.countDocuments({ kidId: K2 })) === 0);
  // (Before the "known" step: that one leaves a request whose answer is reused for the same number.)
  const down = await submitSnap(parent, K2, { scanned: FAKE_UPC.good }, { ip, client: noAi, mode: "barcode", lookup: async () => ({ kind: "unavailable" }) });
  check("barcode database down: asked for a picture too, never saved unidentified", !down.ok && down.error === "needPicture" && down.upc === FAKE_UPC.good && (await PhotoGiftRequest.countDocuments({ kidId: K2 })) === 0);
  const good = await submitSnap(parent, K2, { scanned: FAKE_UPC.good }, { ip, client: noAi, mode: "barcode" });
  const goodReq = await PhotoGiftRequest.findOne({ kidId: K2 }).lean();
  check("a known number: stored at once with what the database says, no AI call", good.ok && goodReq?.ai?.upc === FAKE_UPC.good && goodReq.ai.upcTitle === "Robot Builder Kit 500" && goodReq.ai.upcCheckedAt instanceof Date);
  const again = await submitSnap(parent, K, { scanned: FAKE_UPC.good }, { ip, client: noAi, mode: "barcode", lookup: () => Promise.reject(new Error("must reuse the earlier answer")) });
  check("the same number again: the earlier answer is reused, no second lookup", again.ok);
  const other = await submitSnap({ id: String(user._id), familyId: String(new mongoose.Types.ObjectId()) }, K2, { scanned: UPC }, { ip, client: noAi, mode: "barcode" });
  check("another family's child: not found", !other.ok && other.error === "notFound");
} finally {
  for (const b of browsers) await b.close().catch(() => undefined);
  await PlatformSettings.collection.deleteOne({ key: "platform" });
  if (saved) await PlatformSettings.collection.insertOne(saved);
  await RateLimit.collection.deleteMany(LIMITS);
  if (savedLookups.length) await RateLimit.collection.insertMany(savedLookups);
  if (famId) {
    await PhotoGiftRequest.deleteMany({ familyId: famId });
    await Kid.deleteMany({ familyId: famId });
    await Family.deleteOne({ _id: famId });
    await RateLimit.collection.deleteMany({ key: { $in: [...kidIds.map((k) => `snap:kid:${k}`), `snap:family:${String(famId)}`] } });
  }
  if (userId) await User.deleteOne({ _id: userId });
  await rm(dir, { recursive: true, force: true });
  await mongoose.disconnect();
}
report();
