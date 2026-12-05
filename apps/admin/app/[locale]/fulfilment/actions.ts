"use server";
/**
 * Admin fulfilment steps (Phase 6 slice 3b). Each: requireRole admin (a Server Action is a public
 * POST endpoint) → Zod → @repo/wishlists/fulfilment (compare-and-set + audit) → refresh().
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { requireRole } from "@repo/auth";
import { parseDollarsToCents } from "@repo/lib/format";
import { formString } from "@repo/lib/form";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { orderOnlineInputSchema } from "@repo/lib/photo-gifts";
import { arrangeSubstitute, markBoughtOnline, markReceived, markSentToFamily } from "@repo/wishlists/fulfilment";
import { authOptions } from "@/auth";

/** notYet: "Sent to family" on a house gift held at the warehouse before its December ship window (S3 review). */
export type StepState = { status: "idle" | "done" | "error"; error?: "notFound" | "changed" | "note" | "notYet"; nonce?: string };

const idSchema = z.string().regex(OBJECT_ID_RE);
// Normalise Windows line breaks first so the length check matches what's stored.
const noteSchema = z.string().transform((v) => v.replace(/\r\n?/g, "\n").trim()).pipe(z.string().min(3).max(300));
const fail = (error: NonNullable<StepState["error"]>): StepState => ({ status: "error", error, nonce: randomUUID() });

export async function substituteAction(_prev: StepState, fd: FormData): Promise<StepState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(fd.get("wishId"));
  if (!id.success) return fail("notFound");
  const note = noteSchema.safeParse(typeof fd.get("note") === "string" ? fd.get("note") : "");
  if (!note.success) return fail("note");
  const r = await arrangeSubstitute(admin.id, id.data, note.data);
  if (!r.ok) return fail(r.error);
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export async function receivedAction(_prev: StepState, fd: FormData): Promise<StepState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(fd.get("wishId"));
  if (!id.success) return fail("notFound");
  const r = await markReceived(admin.id, id.data);
  if (!r.ok) return fail(r.error);
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export async function sentAction(_prev: StepState, fd: FormData): Promise<StepState> {
  const admin = await requireRole(authOptions, "admin");
  const id = idSchema.safeParse(fd.get("wishId"));
  if (!id.success) return fail("notFound");
  const r = await markSentToFamily(admin.id, id.data);
  if (!r.ok) return fail(r.error);
  refresh();
  return { status: "done", nonce: randomUUID() };
}

// ── Snap a Gift S3: "Mark bought" (a house-store gift bought online) ────────────────────────────────────────────────

/** What the admin typed, echoed back on an error: React 19 resets a form after its action, so nothing is lost. */
export type BoughtValues = { vendor: string; vendorOrderRef: string; actualCost: string };
export type BoughtState = {
  status: "idle" | "error";
  error?: "notFound" | "changed" | "vendor" | "vendorOrderRef" | "actualCost" | "overLimit";
  /** overLimit only: the most Spirit of Santa pays for this gift (server-computed, cents). */
  maxCents?: number;
  values?: BoughtValues;
  nonce?: string;
};

/**
 * requireRole admin (a Server Action is a public POST endpoint) → Zod (the cost is typed in dollars and turned into
 * whole cents WITHOUT float maths) → markBoughtOnline (re-validates, house store only, absorb limit, compare-and-set,
 * audit). On success the row leaves "To buy online" (refresh), so there is no "done" state to show.
 */
export async function boughtOnlineAction(_prev: BoughtState, fd: FormData): Promise<BoughtState> {
  const admin = await requireRole(authOptions, "admin");
  const values: BoughtValues = { vendor: formString(fd, "vendor"), vendorOrderRef: formString(fd, "vendorOrderRef").trim(), actualCost: formString(fd, "actualCost").trim() };
  const err = (error: NonNullable<BoughtState["error"]>, maxCents?: number): BoughtState => ({ status: "error", error, values, nonce: randomUUID(), ...(maxCents !== undefined ? { maxCents } : {}) });
  const id = idSchema.safeParse(fd.get("wishId"));
  if (!id.success) return err("notFound");
  const parsed = orderOnlineInputSchema.safeParse({ vendor: values.vendor, vendorOrderRef: values.vendorOrderRef, actualCostCents: parseDollarsToCents(values.actualCost) ?? 0 });
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? "");
    return err(field === "vendor" ? "vendor" : field === "vendorOrderRef" ? "vendorOrderRef" : "actualCost");
  }
  const r = await markBoughtOnline(admin.id, id.data, parsed.data);
  if (r.ok) {
    refresh();
    return { status: "idle", nonce: randomUUID() };
  }
  if (r.error === "overLimit") return err("overLimit", r.maxCents);
  if (r.error === "invalid") return err("actualCost"); // can't happen after the parse above; never a 500
  return err(r.error);
}
