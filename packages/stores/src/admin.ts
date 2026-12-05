/**
 * Admin actions on stores. SERVER-ONLY. Called from the admin app's Server Actions, which
 * must pass the admin from requireRole(authOptions, "admin") (re-checked here too).
 *
 * Rules:
 *  - Every status change is ONE conditional update ("approve only if still pending"), so two
 *    admins clicking at once can't both act, and a stale page can't approve a store that was
 *    rejected meanwhile. Result tells the UI what happened.
 *  - Each change and its AuditLog row are written in one DB transaction.
 *  - Emails go out after the change is saved; an email failure is logged, not fatal.
 *
 * Status flow: invited → (owner accepts) approved
 *              pending → approved | rejected;  rejected → approved (second look)
 *              approved ⇄ suspended
 */
import "server-only";
import { ActionToken, AuditLog, connectDb, Item, Store, STORE_STATUSES, trusted, User, withTransaction, type AuditAction, type DbSession } from "@repo/db";
import { STORE_ITEM_LIMIT } from "@repo/lib/limits";
import { getSeasonYear } from "@repo/lib/season";
import { sendEmail } from "@repo/email";
import { localizePath } from "@repo/i18n/paths";
import { DEFAULT_LOCALE, isLocale } from "@repo/lib/locales";
import { createActionToken } from "@repo/auth/tokens";
import { slugify } from "@repo/auth/slug";
import { storeAppOrigin } from "./urls.ts";
import { partnerStoreFilter } from "./house-store.ts";
import type { InviteStoreInput } from "./schemas.ts";

export type AdminActor = { id: string; role: string };
type StoreStatus = (typeof STORE_STATUSES)[number];
/** The fields of a store we need after a transition (explicit, so types stay simple). */
type StoreBefore = { _id: { toString(): string }; name: string; status: StoreStatus; ownerUserId?: { toString(): string } | null };
export type AdminResult =
  | { ok: true; storeId?: string; emailFailed?: boolean }
  | { ok: false; error: "notFound" | "badStatus" | "emailInUse" | "ownerUnverified" | "alreadyInvited" | "declinedBefore" | "feeDue" | "feePaid" };

function assertAdmin(actor: AdminActor) {
  // Defence in depth: the Server Action already called requireRole(..., "admin").
  if (actor.role !== "admin") throw new Error("admin role required");
}

async function audit(
  session: DbSession,
  actor: AdminActor,
  action: AuditAction,
  storeId: { toString(): string },
  details: Record<string, unknown>,
) {
  await AuditLog.create([{ actorUserId: actor.id, action, targetType: "store", targetId: String(storeId), details }], { session });
}

/** Email the store owner in their language; failures are logged without addresses. */
async function emailOwner(
  ownerUserId: unknown,
  build: (link: string) => Omit<Parameters<typeof sendEmail>[0], "to" | "locale">,
  path = "/signin",
) {
  try {
    const owner = await User.findById(ownerUserId).select("email locale status").lean();
    // Only to a CONFIRMED owner: an unconfirmed address may belong to someone else, and these
    // emails contain the store name a stranger typed (review finding 2026-11-05: spam relay).
    if (!owner || owner.status !== "active") return;
    const locale = isLocale(owner.locale) ? owner.locale : DEFAULT_LOCALE;
    const link = new URL(localizePath(path, locale), storeAppOrigin()).toString();
    await sendEmail({ ...build(link), to: owner.email, locale } as Parameters<typeof sendEmail>[0]);
  } catch (err) {
    console.error("[stores] owner email failed:", err instanceof Error ? err.message : "unknown");
  }
}

/** One atomic status transition + audit row. */
async function transition(
  actor: AdminActor,
  storeId: string,
  from: StoreStatus[],
  set: Record<string, unknown>,
  action: AuditAction,
  details: Record<string, unknown> = {},
  unset: Record<string, 1> = {},
  /** Extra conditions checked in the SAME atomic update (e.g. "no partner fee due"). */
  filterExtra: Record<string, unknown> = {},
) {
  assertAdmin(actor);
  await connectDb();
  return withTransaction(async (session) => {
    const before = await Store.findOneAndUpdate(
      // status filter = the atomic guard. Values are our own constants (no user input), but
      // $in is still an operator we write, so it's marked trusted for sanitizeFilter.
      // partnerStoreFilter: the house store (Snap a Gift S1) is never approved/rejected/suspended from the queue.
      { _id: storeId, status: trusted({ $in: from }), ...partnerStoreFilter(), ...filterExtra },
      { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      { session, runValidators: true },
    )
      .select("name status ownerUserId")
      .lean<StoreBefore>();
    if (!before) return null;
    await audit(session, actor, action, before._id, { from: before.status, to: set.status ?? before.status, ...details });
    return before;
  });
}

// ── Item moderation (owner 2026-11-07): hide ONE item from families instead of suspending the whole store ──

export type AdminItemRow = { id: string; name: string; priceCents?: number; status: "draft" | "active" | "hidden"; hiddenReason?: string };
export type ItemModerationResult = { ok: true } | { ok: false; error: "notFound" | "badStatus" | "limitReached" };

/** This season's listed items of one store (drafts, active and hidden; archived ones are already off the site). */
export async function listItemsForAdmin(actor: AdminActor, storeId: string): Promise<AdminItemRow[]> {
  assertAdmin(actor);
  await connectDb();
  const rows = await Item.find({ storeId, seasonYear: getSeasonYear(), status: trusted({ $in: ["draft", "active", "hidden"] }) })
    .select("name priceCents status hiddenReason")
    .sort({ status: 1, name: 1 })
    .limit(STORE_ITEM_LIMIT * 4) // hidden items don't count toward the limit, so there can be more than 50
    .lean<{ _id: unknown; name: string; priceCents?: number; status: AdminItemRow["status"]; hiddenReason?: string }[]>();
  return rows.map((r) => ({ id: String(r._id), name: r.name, priceCents: r.priceCents, status: r.status, hiddenReason: r.hiddenReason || undefined }));
}

/**
 * Hide an ACTIVE item from families (gift browser, gift page, adding to lists, the Jan 1 copy all require
 * status "active"). Gifts already on a child's list keep funding and shipping: hiding only stops NEW listings.
 * Compare-and-set on the status (two admins can't double-act); audited with the reason (shown to the store).
 */
export async function hideItem(actor: AdminActor, itemId: string, reason: string): Promise<ItemModerationResult> {
  assertAdmin(actor);
  await connectDb();
  const hidden = await withTransaction(async (session) => {
    const before = await Item.findOneAndUpdate(
      { _id: itemId, status: "active" },
      { $set: { status: "hidden", hiddenReason: reason, hiddenAt: new Date(), hiddenByAdminId: actor.id } },
      { session, runValidators: true },
    )
      .select("storeId name")
      .lean<{ _id: unknown; storeId: unknown; name: string }>();
    if (!before) return null;
    await AuditLog.create([{ actorUserId: actor.id, action: "item.hide", targetType: "item", targetId: itemId, details: { storeId: String(before.storeId), reason } }], { session });
    return before;
  });
  if (!hidden) return { ok: false, error: (await Item.exists({ _id: itemId })) ? "badStatus" : "notFound" };
  // AFTER the commit (never email from inside a transaction that could still roll back): ask the owner for a
  // replacement, linking straight to the "replace" form (owner 2026-11-07). A failed email never undoes the hide.
  // Only when the store can act on it: still editable, and the item is from THIS season (review 2026-11-07).
  const store = await Store.findById(hidden.storeId).select("name ownerUserId status").lean<{ name: string; ownerUserId?: unknown; status: string }>();
  const current = (await Item.findById(itemId).select("seasonYear").lean<{ seasonYear: number }>())?.seasonYear === getSeasonYear();
  if (store?.ownerUserId && (store.status === "approved" || store.status === "pending") && current) {
    await emailOwner(
      store.ownerUserId,
      (link) => ({ template: "itemHidden", values: { storeName: store.name, itemName: hidden.name, reason, link } }),
      `/dashboard/items/new?replaces=${itemId}`,
    );
  }
  return { ok: true };
}

/** Show a hidden item again (back to "active"). Only admins: a store can edit a hidden item but not unhide it. */
export async function unhideItem(actor: AdminActor, itemId: string): Promise<ItemModerationResult> {
  assertAdmin(actor);
  await connectDb();
  return withTransaction(async (session): Promise<ItemModerationResult> => {
    // Showing it again counts toward the store's limit again: take the store's item lock (same as a store add) and
    // refuse at 50, e.g. when the store already added a replacement (review 2026-11-07).
    const target = await Item.findOne({ _id: itemId, status: "hidden" }).select("storeId seasonYear").session(session).lean<{ storeId: unknown; seasonYear: number }>();
    if (!target) return { ok: false, error: (await Item.exists({ _id: itemId }).session(session)) ? "badStatus" : "notFound" };
    await Store.updateOne({ _id: String(target.storeId) }, { $inc: { itemLockSeq: 1 } }, { session });
    const counted = await Item.countDocuments({ storeId: String(target.storeId), seasonYear: target.seasonYear, status: trusted({ $nin: ["archived", "hidden"] as ("archived" | "hidden")[] }) }).session(session);
    if (counted >= STORE_ITEM_LIMIT) return { ok: false, error: "limitReached" };
    const before = await Item.findOneAndUpdate(
      { _id: itemId, status: "hidden" },
      { $set: { status: "active" }, $unset: { hiddenReason: 1, hiddenAt: 1, hiddenByAdminId: 1 } },
      { session },
    )
      .select("storeId")
      .lean<{ _id: unknown; storeId: unknown }>();
    if (!before) return { ok: false, error: (await Item.exists({ _id: itemId }).session(session)) ? "badStatus" : "notFound" };
    await AuditLog.create([{ actorUserId: actor.id, action: "item.unhide", targetType: "item", targetId: itemId, details: { storeId: String(before.storeId) } }], { session });
    return { ok: true };
  });
}

async function explain(storeId: string): Promise<AdminResult> {
  // The house store answers "not found", like the admin store page does for it.
  const exists = await Store.exists({ _id: storeId, ...partnerStoreFilter() });
  return { ok: false, error: exists ? "badStatus" : "notFound" };
}

export async function approveStore(actor: AdminActor, storeId: string, discountBps: number): Promise<AdminResult> {
  // An owner who never confirmed their email can't run the store (and the daily purge would
  // delete them), so approval waits until they confirm (review finding 2026-11-05).
  await connectDb();
  const target = await Store.findOne({ _id: storeId, ...partnerStoreFilter() }).select("ownerUserId").lean();
  if (!target) return { ok: false, error: "notFound" };
  const ownerActive = target.ownerUserId ? await User.exists({ _id: target.ownerUserId, status: "active" }) : null;
  if (!ownerActive) return { ok: false, error: "ownerUnverified" };
  const before = await transition(
    actor,
    storeId,
    ["pending", "rejected"],
    { status: "approved", discountBps, reviewedByAdminId: actor.id, reviewedAt: new Date() },
    "store.approve",
    { discountBps },
    { rejectionReason: 1 },
    // Founding partner fee still due → not approved (families must not see the store yet). In the SAME update, so an
    // admin setting the fee at the same moment can't slip past it (@repo/stores/partner-fee).
    { "partnerFee.status": trusted({ $ne: "due" }) },
  );
  if (!before) {
    if (await Store.exists({ _id: storeId, "partnerFee.status": "due" })) return { ok: false, error: "feeDue" };
    return explain(storeId);
  }
  await emailOwner(before.ownerUserId, (link) => ({
    template: "storeApproved",
    values: { storeName: before.name, link },
    idempotencyKey: `store-approved/${storeId}/${Date.now()}`,
  }));
  return { ok: true };
}

export async function rejectStore(actor: AdminActor, storeId: string, reason: string): Promise<AdminResult> {
  const before = await transition(
    actor,
    storeId,
    ["pending"],
    { status: "rejected", rejectionReason: reason, reviewedByAdminId: actor.id, reviewedAt: new Date() },
    "store.reject",
  );
  if (!before) return explain(storeId);
  await emailOwner(before.ownerUserId, (link) => ({
    template: "storeRejected",
    values: { storeName: before.name, reason, link },
  }));
  return { ok: true };
}

export async function suspendStore(actor: AdminActor, storeId: string, reason: string): Promise<AdminResult> {
  const before = await transition(actor, storeId, ["approved"], { status: "suspended" }, "store.suspend", { reason });
  return before ? { ok: true } : explain(storeId);
}

export async function reinstateStore(actor: AdminActor, storeId: string): Promise<AdminResult> {
  const before = await transition(actor, storeId, ["suspended"], { status: "approved" }, "store.reinstate");
  return before ? { ok: true } : explain(storeId);
}

/**
 * Change the agreed discount. Applies to items funded from now on; wholesale amounts already
 * locked for funded items are stored on those items and don't change (slice 4).
 */
export async function setStoreDiscount(actor: AdminActor, storeId: string, discountBps: number): Promise<AdminResult> {
  assertAdmin(actor);
  await connectDb();
  const before = await withTransaction(async (session) => {
    // No discount on the house store: it is never paid a wholesale amount (Snap a Gift S1).
    const prev = await Store.findOneAndUpdate({ _id: storeId, ...partnerStoreFilter() }, { $set: { discountBps } }, { session, runValidators: true })
      .select("discountBps")
      .lean<{ _id: { toString(): string }; discountBps?: number }>();
    if (prev) await audit(session, actor, "store.discount", prev._id, { from: prev.discountBps ?? null, to: discountBps });
    return prev;
  });
  return before ? { ok: true } : { ok: false, error: "notFound" };
}

/**
 * Invite a store directly (bypasses self-signup). Creates the store as "invited" with the
 * agreed discount, and emails the owner a 7-day single-use link to the store app's
 * /accept-invite page, where they set their name + password and accept the agreement.
 */
export async function inviteStore(actor: AdminActor, input: InviteStoreInput, locale: string): Promise<AdminResult> {
  assertAdmin(actor);
  await connectDb();
  // Admins may learn whether an email is taken (they're trusted staff): clearer than a silent no-op.
  // An UNCONFIRMED self-sign-up doesn't count: anyone can type any email into the public form, so
  // it must not be able to block an invite (accepting the invite replaces it; review 2026-11-05).
  if (await User.exists({ email: input.ownerEmail, status: trusted({ $ne: "pending" }) })) return { ok: false, error: "emailInUse" };
  if (await Store.exists({ status: "invited", "contact.email": input.ownerEmail })) return { ok: false, error: "alreadyInvited" };
  // A company that said no stays listed as declined: inviting again would show it TWICE on the public partners page.
  // The admin cancels the declined entry first (review 2026-11-18).
  if (await Store.exists({ status: "declined", "contact.email": input.ownerEmail })) return { ok: false, error: "declinedBefore" };

  let storeId: string | null = null;
  let slug = slugify(input.storeName);
  for (let attempt = 0; attempt < 4 && !storeId; attempt++) {
    try {
      storeId = await withTransaction(async (session) => {
        const [store] = await Store.create(
          [
            {
              name: input.storeName,
              slug,
              category: input.category,
              status: "invited",
              discountBps: input.discountBps,
              contact: { email: input.ownerEmail },
              invitedByAdminId: actor.id,
            },
          ],
          { session },
        );
        await audit(session, actor, "store.invite", store!._id, { discountBps: input.discountBps });
        return String(store!._id);
      });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      slug = `${slugify(input.storeName).slice(0, 45)}-${Math.random().toString(36).slice(2, 6)}`;
    }
  }
  if (!storeId) throw new Error("could not allocate a store slug");

  const emailFailed = !(await sendOwnerInvite(actor, storeId, input.ownerEmail, input.storeName, locale));
  return { ok: true, storeId, emailFailed };
}

/** New single-use invite link for an invited store (older links stop working). true = email sent. */
async function sendOwnerInvite(actor: AdminActor, storeId: string, email: string, storeName: string, locale: string): Promise<boolean> {
  const { raw } = await createActionToken("invite_owner", { email, storeId, createdByUserId: actor.id });
  const safeLocale = isLocale(locale) ? locale : DEFAULT_LOCALE;
  const link = new URL(localizePath("/accept-invite", safeLocale), storeAppOrigin());
  link.searchParams.set("token", raw);
  try {
    await sendEmail({ to: email, locale: safeLocale, template: "inviteOwner", values: { storeName, link: link.toString() } });
    return true;
  } catch (err) {
    console.error("[stores] invite email failed:", err instanceof Error ? err.message : "unknown");
    return false;
  }
}

/** Resend the invitation for a still-invited store (e.g. the email was lost or expired). */
export async function resendStoreInvite(actor: AdminActor, storeId: string, locale: string): Promise<AdminResult> {
  assertAdmin(actor);
  await connectDb();
  const store = await Store.findOne({ _id: storeId, status: "invited" }).select("name contact.email").lean();
  if (!store?.contact?.email) return explain(storeId);
  const sent = await sendOwnerInvite(actor, storeId, store.contact.email, store.name, locale);
  await AuditLog.create({ actorUserId: actor.id, action: "store.invite_resent", targetType: "store", targetId: storeId, details: { emailSent: sent } });
  return { ok: true, storeId, emailFailed: !sent };
}

/**
 * The company said NO to our invitation (owner 2026-11-18): invited → declined. Its invite links stop working. It stays
 * on the public partners page by name with a little grumpy face (never its logo); "cancel" still deletes it.
 */
export async function declineStoreInvite(actor: AdminActor, storeId: string): Promise<AdminResult> {
  assertAdmin(actor);
  await connectDb();
  const done = await withTransaction(async (session) => {
    const before = await Store.findOneAndUpdate({ _id: storeId, status: "invited" }, { $set: { status: "declined", declinedAt: new Date() } }, { session, runValidators: true })
      .select("_id")
      .lean();
    if (!before) return false;
    await ActionToken.updateMany({ storeId, purpose: "invite_owner", usedAt: null }, { $set: { usedAt: new Date() } }, { session });
    await audit(session, actor, "store.invite_declined", storeId, { from: "invited", to: "declined" });
    return true;
  });
  return done ? { ok: true } : explain(storeId);
}

/** Cancel an invitation: the invited (or declined) store is deleted and its links stop working. */
export async function cancelStoreInvite(actor: AdminActor, storeId: string): Promise<AdminResult> {
  assertAdmin(actor);
  await connectDb();
  const removed = await withTransaction(async (session) => {
    // Declined companies can be removed the same way (off the partners page entirely).
    // Never delete a store whose founding partner fee was PAID: that is a money record (review 2026-11-19).
    const store = await Store.findOneAndDelete({ _id: storeId, status: trusted({ $in: ["invited", "declined"] }), "partnerFee.status": trusted({ $ne: "paid" }) }, { session })
      .select("_id")
      .lean();
    if (!store) return false;
    await ActionToken.updateMany({ storeId, purpose: "invite_owner", usedAt: null }, { $set: { usedAt: new Date() } }, { session });
    await audit(session, actor, "store.invite_cancelled", storeId, {});
    return true;
  });
  if (removed) return { ok: true };
  if (await Store.exists({ _id: storeId, "partnerFee.status": "paid" })) return { ok: false, error: "feePaid" };
  return explain(storeId);
}