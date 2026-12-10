/**
 * Single-use email links (verify email, reset password, invites). SERVER-ONLY.
 * Storage model + rationale: packages/db/src/models/action-token.ts.
 *
 *   const { raw } = await createActionToken("reset_password", { email, userId });
 *   link = `${baseUrl}/reset-password?token=${raw}`;
 *   ...
 *   const token = await consumeActionToken(raw, "reset_password"); // null if bad/used/expired
 */
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { ActionToken, trusted, type ActionTokenPurpose } from "@repo/db";
import { DEED_REQUEST_CONFIRM_HOURS } from "@repo/lib/limits";

/** How long each kind of link works. */
export const TOKEN_TTL_MS: Record<ActionTokenPurpose, number> = {
  verify_email: 24 * 60 * 60 * 1000,
  reset_password: 60 * 60 * 1000,
  invite_owner: 7 * 24 * 60 * 60 * 1000,
  invite_rep: 7 * 24 * 60 * 60 * 1000,
  news_confirm: 7 * 24 * 60 * 60 * 1000,
  store_signup: 14 * 24 * 60 * 60 * 1000,
  store_gift: 7 * 24 * 60 * 60 * 1000,
  invite_helper: 7 * 24 * 60 * 60 * 1000,
  // Deed helpers H3: the SAME window confirmRequestEmail accepts (one constant), so a link never outlives its request.
  deed_request_confirm: DEED_REQUEST_CONFIRM_HOURS * 60 * 60 * 1000,
};

/** Purposes whose row (and its email address) is deleted as soon as the link expires (owner 2026-11-19). */
const PURGE_AT_EXPIRY: ReadonlySet<ActionTokenPurpose> = new Set(["store_signup"]);

/** 32 random bytes, base64url: 43 URL-safe characters, 256 bits of entropy. */
const RAW_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const hashToken = (raw: string) => createHash("sha256").update(raw, "utf8").digest("hex");

/** Ids may be ObjectIds or strings; stored as ObjectIds (Mongoose casts the string form). */
type Id = { toString(): string } | null | undefined;
type TokenTarget = {
  /** Required for every purpose except invite_helper (a parent's "Invite by text" link has no address yet). */
  email?: string;
  userId?: Id;
  storeId?: Id;
  createdByUserId?: Id;
  /** invite_helper only: which family invites, and the FamilyHelper row the link activates. */
  familyId?: Id;
  helperId?: Id;
  /** deed_request_confirm only: the public request the link confirms. */
  offerId?: Id;
  /** news_confirm only (see the ActionToken model). */
  newsSource?: "public" | "donor" | "tip" | "helper" | "requester";
  locale?: "en" | "es";
  newsConsentVersion?: string;
};
const idString = (v: Id) => (v == null ? undefined : String(v));

/**
 * Make a new link token. Older UNUSED tokens of the same purpose for the same email are
 * cancelled first, so only the newest email's link works (fewer live secrets in inboxes).
 */
export async function createActionToken(
  purpose: ActionTokenPurpose,
  target: TokenTarget,
  /** false = keep older links working; call cancelOtherTokens() once the new email is sent. */
  opts: { cancelOlder?: boolean } = {},
): Promise<{ raw: string; id: string }> {
  const email = target.email?.trim().toLowerCase() || undefined;
  // Fail loudly in code, not in the database: only a helper invite may go without an address, and it must name its helper.
  if (!email && purpose !== "invite_helper") throw new Error(`createActionToken(${purpose}): email required`);
  if (purpose === "invite_helper" && (target.helperId == null || target.familyId == null)) throw new Error("createActionToken(invite_helper): familyId + helperId required");
  if (purpose === "deed_request_confirm" && target.offerId == null) throw new Error("createActionToken(deed_request_confirm): offerId required");
  const now = new Date();
  if (opts.cancelOlder !== false) await cancelOtherTokens(purpose, { email, storeId: target.storeId, helperId: target.helperId, offerId: target.offerId });
  const raw = randomBytes(32).toString("base64url");
  const doc = await ActionToken.create({
    purpose,
    tokenHash: hashToken(raw),
    ...(email ? { email } : {}),
    userId: idString(target.userId),
    storeId: idString(target.storeId),
    createdByUserId: idString(target.createdByUserId),
    familyId: idString(target.familyId),
    helperId: idString(target.helperId),
    offerId: idString(target.offerId),
    ...(target.newsSource ? { newsSource: target.newsSource } : {}),
    ...(target.locale ? { locale: target.locale } : {}),
    ...(target.newsConsentVersion ? { newsConsentVersion: target.newsConsentVersion } : {}),
    expiresAt: new Date(now.getTime() + TOKEN_TTL_MS[purpose]),
    ...(PURGE_AT_EXPIRY.has(purpose) ? { purgeAt: new Date(now.getTime() + TOKEN_TTL_MS[purpose]) } : {}),
  });
  return { raw, id: String(doc._id) };
}

/** Atomically mark a valid token used and return it; null if malformed, used or expired. */
export async function consumeActionToken(raw: unknown, purpose: ActionTokenPurpose) {
  if (typeof raw !== "string" || !RAW_TOKEN_RE.test(raw)) return null;
  const now = new Date();
  return ActionToken.findOneAndUpdate(
    // usedAt: null in the FILTER makes "check unused + mark used" one atomic step, so two
    // simultaneous clicks can't both succeed. trusted(): our own $gt (see sanitizeFilter).
    { tokenHash: hashToken(raw), purpose, usedAt: null, expiresAt: trusted({ $gt: now }) },
    { $set: { usedAt: now } },
    { returnDocument: "after" },
  ).lean();
}

/** Look at a token WITHOUT using it (e.g. to show "invite from X" before accepting). */
export async function peekActionToken(raw: unknown, purpose: ActionTokenPurpose) {
  if (typeof raw !== "string" || !RAW_TOKEN_RE.test(raw)) return null;
  return ActionToken.findOne({
    tokenHash: hashToken(raw),
    purpose,
    usedAt: null,
    expiresAt: trusted({ $gt: new Date() }),
  }).lean();
}

/**
 * Cancel unused tokens of `purpose` for this email, except `keepId`. Invites are scoped to
 * the same store: one store's invite must never cancel another store's pending invite to the
 * same person (review finding 2026-11-05).
 * Helper invites (H2) are scoped to the HELPER row instead (they may have no email, and one person may help two
 * families): only that helper's older links die.
 * Good-deed request confirm links (H3) are scoped to the REQUEST: one person may ask for deeds for up to
 * DEED_REQUESTS_PER_EMAIL_PER_DAY children a day, and each request's link must keep working.
 */
export async function cancelOtherTokens(
  purpose: ActionTokenPurpose,
  target: { email?: string; storeId?: Id; helperId?: Id; offerId?: Id },
  keepId?: string,
): Promise<void> {
  const keep = keepId ? { _id: trusted({ $ne: keepId }) } : {};
  if (purpose === "deed_request_confirm") {
    if (target.offerId == null) return;
    await ActionToken.updateMany({ offerId: idString(target.offerId), purpose, usedAt: null, ...keep }, { $set: { usedAt: new Date() } });
    return;
  }
  if (purpose === "invite_helper") {
    if (target.helperId == null) return;
    await ActionToken.updateMany({ helperId: idString(target.helperId), purpose, usedAt: null, ...keep }, { $set: { usedAt: new Date() } });
    return;
  }
  const email = target.email?.trim().toLowerCase();
  if (!email) return;
  const scoped = (purpose === "invite_rep" || purpose === "invite_owner") && target.storeId != null;
  await ActionToken.updateMany(
    {
      email,
      purpose,
      usedAt: null,
      ...(scoped ? { storeId: idString(target.storeId) } : {}),
      ...keep,
    },
    { $set: { usedAt: new Date() } },
  );
}

/** Mark one token used (e.g. its email could not be sent). */
export async function voidToken(id: string): Promise<void> {
  await ActionToken.updateOne({ _id: id }, { $set: { usedAt: new Date() } });
}