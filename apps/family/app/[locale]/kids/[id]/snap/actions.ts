"use server";
/**
 * Snap a Gift (S4): the child sends a photo of a present. Same access as the child's other pages (signed-in family
 * session, NO PIN: owner 2026-12-05). A Server Action is a public POST endpoint, so EVERY rule is re-checked in
 * @repo/families/photo-gifts (ownership, kill switch, opt-in, season + last snap day, slots, daily limits, size/type).
 * Zod here only checks the shape. The photo is passed straight to the service and never stored.
 *
 * Barcode match (docs/plans/upc-match.md Part B): the answer may carry `match` = the snapped barcode is a toy already
 * in the Elf Shop. The form never sends an item id: that comes from the server's own lookup. The live scanner
 * (2026-12-26) sends the barcode NUMBER instead of a picture; the server verifies it (why that is safe: SNAP_MODES).
 */
import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { refresh } from "next/cache";
import { after } from "next/server";
import { z } from "zod";
import { clientIp } from "@repo/auth/rate-limit";
import { autoSearchRequest } from "@repo/families/photo-gift-admin";
import { submitSnap, type SnapError, type SnapResult } from "@repo/families/photo-gifts";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { BARCODE_INPUT_MAX, SNAP_MODES, type SnapHint, type SnapMatchKind, type SnapRejectReason } from "@repo/lib/photo-gifts";
import { requireParent } from "@/lib/parent";

/**
 * What the snap screen may show about a barcode match: the fixed kind, the Elf Shop item's own PUBLIC names
 * (admin-typed; the gift browser shows them to every family), and the item id for the link to its gift page (only for
 * "inShop"). Never the AI's words, never the barcode number.
 * Both names are sent and the FORM picks one by the page's language. Teaching note: a Server Action cannot ask "which
 * language is this page?" here (the locale comes from the route, and next/root-params refuses to be read inside an
 * action: it throws). The form is a client component on that route, so it knows (`useLocale`).
 */
export type SnapMatchView = { kind: SnapMatchKind; name?: string; nameEs?: string | null; itemId?: string; waitingForPrice?: boolean };
export type SnapState = { status: "idle" | "done" | "error"; error?: SnapError; reason?: SnapRejectReason; hint?: SnapHint; /** the child must now send a picture of the present for this barcode number */ upc?: string; match?: SnapMatchView; nonce?: string };

// mode = which camera button (barcode first, owner 2026-12-25). Anything unknown counts as a picture of the present.
const schema = z.object({ kidId: z.string().regex(OBJECT_ID_RE), photo: z.instanceof(Blob), mode: z.enum(SNAP_MODES).catch("product"), upc: z.string().max(BARCODE_INPUT_MAX).optional().catch(undefined) });

const scanSchema = z.object({ kidId: z.string().regex(OBJECT_ID_RE), upc: z.string().min(1).max(BARCODE_INPUT_MAX) });

export async function snapAction(_prev: SnapState, fd: FormData): Promise<SnapState> {
  const parent = await requireParent();
  const ip = clientIp(await headers());
  let r: SnapResult;
  let upc: string | undefined; // the unknown barcode this picture belongs to (see "needPicture" in submitSnap)
  if (!fd.has("photo")) {
    const scan = scanSchema.safeParse({ kidId: fd.get("kidId"), upc: fd.get("upc") });
    if (!scan.success) return { status: "error", error: "badPhoto", nonce: randomUUID() };
    r = await submitSnap(parent, scan.data.kidId, { scanned: scan.data.upc }, { ip, mode: "barcode" });
  } else {
    const parsed = schema.safeParse({ kidId: fd.get("kidId"), photo: fd.get("photo"), mode: fd.get("mode"), upc: fd.get("upc") ?? undefined });
    if (!parsed.success) return { status: "error", error: "badPhoto", nonce: randomUUID() };
    r = await submitSnap(parent, parsed.data.kidId, parsed.data.photo, { ip, mode: parsed.data.mode, upc: parsed.data.upc });
    upc = parsed.data.upc;
  }
  // Refresh on EVERY answer: a refused picture may also use one of today's tries, so "N more today" must update.
  refresh(); // + the wish list's "checking" tile + free slots
  if (!r.ok) return { status: "error", error: r.error, reason: r.reason, hint: r.hint, upc: r.upc ?? upc, nonce: randomUUID() };
  // The elves' store search starts now, after this answer is sent: the child never waits for it (it never throws).
  const saved = r.requestId;
  if (saved) after(() => autoSearchRequest(saved));
  if (!r.match) return { status: "done", nonce: randomUUID() };
  // Copy field by field (never spread the service answer into the browser): only what the screen needs.
  const m = r.match;
  if (m.kind === "listed") return { status: "done", match: { kind: "listed" }, nonce: randomUUID() };
  if (m.kind === "inShop") return { status: "done", match: { kind: "inShop", name: m.name, nameEs: m.nameEs, itemId: m.itemId }, nonce: randomUUID() };
  return { status: "done", match: { kind: "added", name: m.name, nameEs: m.nameEs, waitingForPrice: m.waitingForPrice }, nonce: randomUUID() };
}
