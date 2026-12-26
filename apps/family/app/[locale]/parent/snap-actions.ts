"use server";
/**
 * Snap a Gift, parent side (S4): per-child opt-in and optional highest price; (S5) Yes/No on a close match and on a link the child sent. Each: requireParent → PIN unlock
 * re-checked HERE (a Server Action is a public POST) → Zod → @repo/families/photo-gifts (family scoping, kill switch,
 * compare-and-set, audit) → refresh.
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { decidePageRequest } from "@repo/families/page-requests";
import { parentConfirmPhotoGift } from "@repo/families/photo-gift-admin";
import { setPhotoGiftMax, setSnapOptIn } from "@repo/families/photo-gifts";
import { parseDollarsToCents } from "@repo/lib/format";
import { formString } from "@repo/lib/form";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { unlockedParentOrNull } from "@/lib/parent";

export type SnapParentState = { status: "idle" | "done" | "error"; error?: string; values?: Record<string, string>; nonce?: string };

const optInSchema = z.object({ kidId: z.string().regex(OBJECT_ID_RE), on: z.enum(["on", "off"]) });
const maxSchema = z.object({ kidId: z.string().regex(OBJECT_ID_RE), max: z.string().max(20) });
const fail = (error: string, values?: Record<string, string>): SnapParentState => ({ status: "error", error, values, nonce: randomUUID() });

export async function snapOptInAction(_prev: SnapParentState, fd: FormData): Promise<SnapParentState> {
  const parent = await unlockedParentOrNull();
  if (!parent) return fail("locked");
  const parsed = optInSchema.safeParse({ kidId: formString(fd, "kidId"), on: formString(fd, "on") });
  if (!parsed.success) return fail("notFound");
  const r = await setSnapOptIn(parent, parsed.data.kidId, parsed.data.on === "on");
  if (!r.ok) return fail(r.error);
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export async function snapMaxAction(_prev: SnapParentState, fd: FormData): Promise<SnapParentState> {
  const values = { max: formString(fd, "max").slice(0, 20) };
  const parent = await unlockedParentOrNull();
  if (!parent) return fail("locked", values);
  const parsed = maxSchema.safeParse({ kidId: formString(fd, "kidId"), max: values.max });
  if (!parsed.success) return fail("notFound", values);
  // Dollars typed by the parent → whole cents on the SERVER (empty = no limit).
  const typed = parsed.data.max.trim();
  const cents = typed === "" ? null : parseDollarsToCents(typed);
  if (typed !== "" && (cents === null || cents < 1)) return fail("invalidMax", values);
  const r = await setPhotoGiftMax(parent, parsed.data.kidId, cents);
  if (!r.ok) return fail(r.error === "invalid" ? "invalidMax" : r.error, values);
  refresh();
  return { status: "done", nonce: randomUUID() };
}

const linkSchema = z.object({ id: z.string().regex(OBJECT_ID_RE), answer: z.enum(["yes", "no"]), title: z.string().max(500) });

/** The parent's Yes / No on a LINK the child sent. Yes hands it to the elves (@repo/families/page-requests). */
export async function snapLinkAction(_prev: SnapParentState, fd: FormData): Promise<SnapParentState> {
  const values = { title: formString(fd, "title").slice(0, 500) };
  const parent = await unlockedParentOrNull();
  if (!parent) return fail("locked", values);
  const parsed = linkSchema.safeParse({ id: formString(fd, "id"), answer: formString(fd, "answer"), title: values.title });
  if (!parsed.success) return fail("notFound", values);
  const r = await decidePageRequest(parent, parsed.data.id, { yes: parsed.data.answer === "yes", title: parsed.data.title });
  if (!r.ok) return fail(r.error, values);
  refresh();
  return { status: "done", nonce: randomUUID() };
}

const confirmSchema = z.object({ id: z.string().regex(OBJECT_ID_RE), answer: z.enum(["yes", "no"]) });

/**
 * S5: the parent's Yes / No on a CLOSE match the elves found. PIN re-checked here; @repo/families/photo-gift-admin
 * scopes it to this family, moves the request with a compare-and-set, audits it, and (Yes) runs the covered add.
 * After refresh() the answered row leaves the card, so the RESULT is shown by the page itself (S5 review): an added
 * gift is on the child's list (+ the parent email); anything else is listed under "Waiting for Christmas Magic"
 * (parentSnapView.waiting). `outcome` is still returned for tests and logs.
 */
export async function snapConfirmAction(_prev: SnapParentState, fd: FormData): Promise<SnapParentState> {
  const parent = await unlockedParentOrNull();
  if (!parent) return fail("locked");
  const parsed = confirmSchema.safeParse({ id: formString(fd, "id"), answer: formString(fd, "answer") });
  if (!parsed.success) return fail("notFound");
  const r = await parentConfirmPhotoGift(parent, parsed.data.id, parsed.data.answer === "yes");
  if (!r.ok) return fail(r.error === "invalid" ? "notFound" : r.error);
  refresh();
  return { status: "done", values: { outcome: r.outcome }, nonce: randomUUID() };
}
