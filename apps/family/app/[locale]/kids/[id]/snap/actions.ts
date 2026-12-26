"use server";
/**
 * Snap a Gift (S4): the child sends a photo of a present. Same access as the child's other pages (signed-in family
 * session, NO PIN: owner 2026-12-05). A Server Action is a public POST endpoint, so EVERY rule is re-checked in
 * @repo/families/photo-gifts (ownership, kill switch, opt-in, season + last snap day, slots, daily limits, size/type).
 * Zod here only checks the shape. The photo is passed straight to the service and never stored.
 */
import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { refresh } from "next/cache";
import { z } from "zod";
import { clientIp } from "@repo/auth/rate-limit";
import { submitSnap, type SnapError } from "@repo/families/photo-gifts";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { SNAP_MODES, type SnapRejectReason } from "@repo/lib/photo-gifts";
import { requireParent } from "@/lib/parent";

export type SnapState = { status: "idle" | "done" | "error"; error?: SnapError; reason?: SnapRejectReason; nonce?: string };

// mode = which camera button (barcode first, owner 2026-12-25). Anything unknown counts as a picture of the present.
const schema = z.object({ kidId: z.string().regex(OBJECT_ID_RE), photo: z.instanceof(Blob), mode: z.enum(SNAP_MODES).catch("product") });

export async function snapAction(_prev: SnapState, fd: FormData): Promise<SnapState> {
  const parent = await requireParent();
  const parsed = schema.safeParse({ kidId: fd.get("kidId"), photo: fd.get("photo"), mode: fd.get("mode") });
  if (!parsed.success) return { status: "error", error: "badPhoto", nonce: randomUUID() };
  const r = await submitSnap(parent, parsed.data.kidId, parsed.data.photo, { ip: clientIp(await headers()), mode: parsed.data.mode });
  // Refresh on EVERY answer: a refused picture also uses one of today's tries, so "N more today" must update.
  refresh(); // + the wish list's "checking" tile + free slots
  if (!r.ok) return { status: "error", error: r.error, reason: r.reason, nonce: randomUUID() };
  return { status: "done", nonce: randomUUID() };
}
