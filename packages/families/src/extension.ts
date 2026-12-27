/**
 * The browser add-on "Request from Santa" (docs/plans/browser-extension.md): linking a browser and proving who is
 * calling. SERVER-ONLY. What a linked browser may DO is submitPageRequest (./page-requests.ts), nothing else.
 *
 *   parent (PIN) makes a one-time code → types it into the add-on → linkBrowser stores the add-on's PUBLIC key
 *   each time the add-on opens: newChallenge → it signs → newToken (10 minutes, one browser) → submitPageRequest
 *
 * Teaching note: why sign a challenge instead of saving a password-like token in the browser? Anything saved on disk
 * can be copied by another program and used elsewhere for months. The add-on's private key can't be read out, only
 * used to sign, and each challenge works once, so a copied message is worthless.
 *
 * SECURITY rules kept here: secrets are stored only as hashes; every call re-checks the browser's row, the parent and
 * the family, so Unlink, a switched-off account and a deleted child count from the next call; nothing is logged.
 */
import "server-only";
import { createHash, createHmac, createPublicKey, randomBytes, randomInt, verify } from "node:crypto";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { sessionPurposeKey } from "@repo/auth/purpose-key";
import { hitRateLimit, ipKey, takeRateLimit } from "@repo/auth/rate-limit";
import { AuditLog, connectDb, ensureLock, ExtensionDevice, ExtensionLinkCode, Family, Kid, takeLock, trusted, User, withTransaction, type DbSession } from "@repo/db";
import { normalizeObjectId } from "@repo/lib/ids";
import {
  EXTENSION_AUTH_PER_IP_HOUR,
  EXTENSION_CHALLENGE_SECONDS,
  EXTENSION_CODE_MINUTES,
  EXTENSION_CODES_PER_HOUR,
  EXTENSION_DEVICE_IDLE_DAYS,
  EXTENSION_DEVICES_PER_FAMILY,
  EXTENSION_LINK_TRIES,
  EXTENSION_TOKEN_MINUTES,
} from "@repo/lib/limits";
import { extCodeInputSchema, extSignText, LINK_CODE_ALPHABET, LINK_CODE_LENGTH, normalizeLinkCode, pageRequestsLock, type ExtensionDeviceLabel } from "@repo/lib/page-requests";
import { hasCurrentSnapConsent, type SnapConsentRecord } from "@repo/lib/photo-gifts";
import { calendarDateIn, isoDay, startOfDayInZone } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";

const MINUTE_MS = 60_000;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const codeHash = (code: string) => createHmac("sha256", sessionPurposeKey("sos/ext-link-code/v1")).update(code).digest("hex");
/** The START of a day, so the row never tells at what time the browser was used (+1: at least the full number of days). */
const idleUntil = (now: Date) => startOfDayInZone(isoDay(calendarDateIn(new Date(now.getTime() + (EXTENSION_DEVICE_IDLE_DAYS + 1) * DAY_MS))));
/** Linked browsers that still count. An expired row may wait for its automatic deletion and must not fill a place. */
const linkedCount = (familyId: string, now: Date, session: DbSession) => ExtensionDevice.countDocuments({ familyId, expiresAt: trusted({ $gt: now }) }).session(session);

/** Of these children, the ones the add-on may ask for: this family's, registered, Snap a Gift on (current wording). */
async function allowedKids(familyId: string, kidIds: string[], session?: DbSession): Promise<{ id: string; displayName: string }[]> {
  const q = Kid.find({ _id: trusted({ $in: kidIds }), familyId, archivedAt: null, "registration.status": "registered" }).select("displayName photoGifts").sort({ createdAt: 1 });
  const rows = await (session ? q.session(session) : q).lean<{ _id: unknown; displayName: string; photoGifts?: SnapConsentRecord }[]>();
  return rows.filter((k) => hasCurrentSnapConsent(k.photoGifts)).map((k) => ({ id: String(k._id), displayName: k.displayName }));
}

// ── The parent's side (the CALLER checks the PIN) ───────────────────────────────────────────────────────────────────

export type LinkCodeResult = { ok: true; code: string } | { ok: false; error: "notFound" | "kids" | "tooMany" | "limit" };

/** A new one-time code. It replaces the family's older one, so at most one code works at a time. */
export async function makeLinkCode(parent: Parent, raw: unknown, now = new Date()): Promise<LinkCodeResult> {
  const parsed = extCodeInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "kids" };
  const fid = await ownFamilyId(parent);
  if (!fid) return { ok: false, error: "notFound" };
  if (!(await hitRateLimit(`ext:code:${fid}`, EXTENSION_CODES_PER_HOUR, 3600))) return { ok: false, error: "limit" };
  const { kidIds, label } = parsed.data;
  // randomInt = no "modulo bias": every character is equally likely.
  const code = Array.from({ length: LINK_CODE_LENGTH }, () => LINK_CODE_ALPHABET[randomInt(LINK_CODE_ALPHABET.length)]).join("");
  const lock = pageRequestsLock(fid);
  await ensureLock(lock);
  return withTransaction(async (session): Promise<LinkCodeResult> => {
    await takeLock(lock, session);
    if ((await allowedKids(fid, kidIds, session)).length !== kidIds.length) return { ok: false, error: "kids" };
    if ((await linkedCount(fid, now, session)) >= EXTENSION_DEVICES_PER_FAMILY) return { ok: false, error: "tooMany" };
    await ExtensionLinkCode.deleteMany({ familyId: fid }, { session });
    await ExtensionLinkCode.create([{ familyId: fid, createdByUserId: parent.id, kidIds, label, codeHash: codeHash(code), expiresAt: new Date(now.getTime() + EXTENSION_CODE_MINUTES * MINUTE_MS) }], { session });
    return { ok: true, code };
  });
}

export type LinkedBrowser = { id: string; label: ExtensionDeviceLabel; kidNames: string[]; linkedAt: Date; lastUsedOn: string | null };

/** The family's linked browsers, oldest first (parent page: the children's first names). */
export async function listBrowsers(parent: Parent, now = new Date()): Promise<LinkedBrowser[]> {
  const fid = await ownFamilyId(parent);
  if (!fid) return [];
  const [rows, kids] = await Promise.all([
    ExtensionDevice.find({ familyId: fid, expiresAt: trusted({ $gt: now }) }).sort({ createdAt: 1 }).limit(EXTENSION_DEVICES_PER_FAMILY).select("label kidIds createdAt lastUsedOn").lean<{ _id: unknown; label: ExtensionDeviceLabel; kidIds: unknown[]; createdAt: Date; lastUsedOn?: string }[]>(),
    Kid.find({ familyId: fid, archivedAt: null }).select("firstName").lean<{ _id: unknown; firstName: string }[]>(),
  ]);
  const names = new Map(kids.map((k) => [String(k._id), k.firstName]));
  return rows.map((r) => ({ id: String(r._id), label: r.label, kidNames: r.kidIds.flatMap((k) => names.get(String(k)) ?? []), linkedAt: r.createdAt, lastUsedOn: r.lastUsedOn ?? null }));
}

/** Remove a browser: its row holds the key and the token, so it stops working at once. */
async function removeBrowser(familyId: string, id: string, actorUserId: string, by: "parent" | "browser"): Promise<boolean> {
  return withTransaction(async (session) => {
    if ((await ExtensionDevice.deleteOne({ _id: id, familyId }, { session })).deletedCount !== 1) return false;
    await AuditLog.create([{ actorUserId, action: "extension.unlink", targetType: "extension_device", targetId: id, details: { by } }], { session });
    return true;
  });
}

export async function unlinkBrowser(parent: Parent, rawId: string): Promise<boolean> {
  const id = normalizeObjectId(rawId);
  const fid = await ownFamilyId(parent);
  return !!id && !!fid && removeBrowser(fid, id, parent.id, "parent");
}

// ── The add-on's side (public API; bodies already checked by the strict schemas) ────────────────────────────────────

export type LinkBrowserResult = { ok: true; deviceId: string } | { ok: false; error: "badCode" | "limit" | "tooMany" };

/** One-time code + public key → a linked browser. Only WRONG codes use up the network's tries. */
export async function linkBrowser(input: { code: string; publicKey: { x: string; y: string } }, ip: string, now = new Date()): Promise<LinkBrowserResult> {
  await connectDb();
  // Counted first and given back on success, so many guesses at the same moment can't slip past the limit.
  const attempt = await takeRateLimit(`ext:link:${ipKey(ip)}`, EXTENSION_LINK_TRIES, 15 * 60);
  if (!attempt.ok) return { ok: false, error: "limit" };
  const code = normalizeLinkCode(input.code);
  // A point that isn't on the curve would make every later check throw: refuse it here.
  if (!code || !publicKeyOf(input.publicKey)) return { ok: false, error: "badCode" };
  const match = { codeHash: codeHash(code), expiresAt: trusted({ $gt: now }) };
  const found = await ExtensionLinkCode.findOne(match).select("familyId").lean<{ familyId: unknown }>();
  if (!found) {
    // The add-on's window closed (or the internet dropped) before our answer arrived: the code is used up, but the
    // browser IS linked. The same new key within the code's lifetime gets the same answer again. Safe without a code: a
    // device id alone opens nothing, only the owner of the private key can sign in with it.
    const mine = await ExtensionDevice.findOne({ "publicKey.x": input.publicKey.x, "publicKey.y": input.publicKey.y, createdAt: trusted({ $gt: new Date(now.getTime() - EXTENSION_CODE_MINUTES * MINUTE_MS) }) }).select("_id").lean<{ _id: unknown }>();
    if (!mine) return { ok: false, error: "badCode" };
    await attempt.undo();
    return { ok: true, deviceId: String(mine._id) };
  }
  const fid = String(found.familyId);
  const lock = pageRequestsLock(fid);
  await ensureLock(lock);
  const r = await withTransaction(async (session): Promise<LinkBrowserResult> => {
    await takeLock(lock, session);
    // Taking the code = deleting it: of two browsers typing the same code, only one gets the row.
    const row = await ExtensionLinkCode.findOneAndDelete(match, { session }).lean<{ kidIds: unknown[]; createdByUserId: unknown; label: ExtensionDeviceLabel }>();
    if (!row) return { ok: false, error: "badCode" };
    const by = String(row.createdByUserId);
    if (!(await activeParent(by, fid, session))) return { ok: false, error: "badCode" };
    const kids = await allowedKids(fid, row.kidIds.map(String), session);
    if (kids.length === 0) return { ok: false, error: "badCode" };
    if ((await linkedCount(fid, now, session)) >= EXTENSION_DEVICES_PER_FAMILY) return { ok: false, error: "tooMany" };
    const [d] = await ExtensionDevice.create([{ familyId: fid, linkedByUserId: by, kidIds: kids.map((k) => k.id), label: row.label, publicKey: input.publicKey, expiresAt: idleUntil(now) }], { session });
    await AuditLog.create([{ actorUserId: by, action: "extension.link", targetType: "extension_device", targetId: String(d!._id), details: { kids: kids.length } }], { session });
    return { ok: true, deviceId: String(d!._id) };
  });
  if (r.ok) await attempt.undo();
  return r;
}

function publicKeyOf({ x, y }: { x: string; y: string }) {
  try {
    return createPublicKey({ key: { kty: "EC", crv: "P-256", x, y }, format: "jwk" });
  } catch {
    return null;
  }
}

/** The parent who linked the browser: still active, still this family's owner, family not being deleted. */
async function activeParent(userId: string, familyId: string, session?: DbSession): Promise<boolean> {
  const user = User.exists({ _id: userId, role: "parent", status: "active", familyId });
  const fam = Family.exists({ _id: familyId, ownerUserId: userId, deletionRequestedAt: null });
  if (session) return !!(await user.session(session)) && !!(await fam.session(session));
  return !!(await user) && !!(await fam);
}

const live = (now: Date) => ({ revokedAt: null, expiresAt: trusted({ $gt: now }) });
const authLimit = (ip: string) => hitRateLimit(`ext:auth:${ipKey(ip)}`, EXTENSION_AUTH_PER_IP_HOUR, 3600);

export type ChallengeResult = { ok: true; challenge: string } | { ok: false; error: "unlinked" | "limit" };

/** A random text to sign, good for one try within EXTENSION_CHALLENGE_SECONDS. */
export async function newChallenge(deviceId: string, ip: string, now = new Date()): Promise<ChallengeResult> {
  if (!(await authLimit(ip))) return { ok: false, error: "limit" };
  const challenge = randomBytes(32).toString("base64url");
  const r = await ExtensionDevice.updateOne({ _id: deviceId, ...live(now) }, { $set: { challengeHash: sha256(challenge), challengeExpiresAt: new Date(now.getTime() + EXTENSION_CHALLENGE_SECONDS * 1000) } });
  return r.matchedCount === 1 ? { ok: true, challenge } : { ok: false, error: "unlinked" };
}

export type TokenResult = { ok: true; token: string; kids: { id: string; name: string }[] } | { ok: false; error: "unlinked" | "badSignature" | "limit" };

/** Signed challenge → a token, plus the linked children's DISPLAY names (never first names) for the add-on's buttons. */
export async function newToken({ deviceId, challenge, signature }: { deviceId: string; challenge: string; signature: string }, ip: string, now = new Date()): Promise<TokenResult> {
  if (!(await authLimit(ip))) return { ok: false, error: "limit" };
  // Used up BEFORE the signature is checked: a challenge gets exactly one try.
  const d = await ExtensionDevice.findOneAndUpdate({ _id: deviceId, ...live(now), challengeHash: sha256(challenge), challengeExpiresAt: trusted({ $gt: now }) }, { $unset: { challengeHash: "", challengeExpiresAt: "" } })
    .select("publicKey familyId linkedByUserId kidIds")
    .lean<{ publicKey: { x: string; y: string }; familyId: unknown; linkedByUserId: unknown; kidIds: unknown[] }>();
  if (!d) return (await ExtensionDevice.exists({ _id: deviceId, ...live(now) })) ? { ok: false, error: "badSignature" } : { ok: false, error: "unlinked" };
  const key = publicKeyOf(d.publicKey);
  // "ieee-p1363" = the 64-byte form browsers make (Node's default is another one, DER).
  if (!key || !verify("sha256", Buffer.from(extSignText(deviceId, challenge)), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))) return { ok: false, error: "badSignature" };
  const fid = String(d.familyId);
  if (!(await activeParent(String(d.linkedByUserId), fid))) return { ok: false, error: "unlinked" };
  const token = randomBytes(32).toString("base64url");
  await ExtensionDevice.updateOne({ _id: deviceId }, { $set: { tokenHash: sha256(token), tokenExpiresAt: new Date(now.getTime() + EXTENSION_TOKEN_MINUTES * MINUTE_MS), lastUsedOn: isoDay(calendarDateIn(now)), expiresAt: idleUntil(now) } });
  return { ok: true, token, kids: (await allowedKids(fid, d.kidIds.map(String))).map((k) => ({ id: k.id, name: k.displayName })) };
}

export type ExtensionCaller = { deviceId: string; parent: Parent; kidIds: string[] };

/** Token → who is calling, or null. Checked against the database on every call. */
export async function callerFromToken(token: string, now = new Date()): Promise<ExtensionCaller | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  await connectDb();
  const d = await ExtensionDevice.findOne({ tokenHash: sha256(token), tokenExpiresAt: trusted({ $gt: now }), ...live(now) }).select("familyId linkedByUserId kidIds").lean<{ _id: unknown; familyId: unknown; linkedByUserId: unknown; kidIds: unknown[] }>();
  if (!d) return null;
  const parent = { id: String(d.linkedByUserId), familyId: String(d.familyId) };
  return (await activeParent(parent.id, parent.familyId)) ? { deviceId: String(d._id), parent, kidIds: d.kidIds.map(String) } : null;
}

/** "Unlink" inside the add-on. */
export const unlinkSelf = (c: ExtensionCaller) => removeBrowser(c.parent.familyId!, c.deviceId, c.parent.id, "browser");
