"use server";
/**
 * Snap a Gift: the child sends a barcode NUMBER, or a LINK to the present's page. Same access as the child's other pages
 * (signed-in family session, NO PIN: owner 2026-12-05). A Server Action is a public POST endpoint, so EVERY rule is
 * re-checked in @repo/families (ownership, switch, the parent's permission, season, list room, daily limits).
 * Zod here only checks the shape. The form never says which item matched: that comes from the server's own lookup.
 */
import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { refresh } from "next/cache";
import { z } from "zod";
import { clientIp } from "@repo/auth/rate-limit";
import { submitPageRequest, type PageRequestError } from "@repo/families/page-requests";
import { submitSnap, type SnapError } from "@repo/families/photo-gifts";
import { formString } from "@repo/lib/form";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { linkFromPaste } from "@repo/lib/page-requests";
import { BARCODE_INPUT_MAX, type SnapMatchKind } from "@repo/lib/photo-gifts";
import { requireParent } from "@/lib/parent";

/**
 * What the screen may show about a present we know: the fixed kind, the Elf Shop item's own PUBLIC names (admin-typed;
 * the gift browser shows them to every family) and its id for the link to its gift page (only for "inShop").
 * Both names are sent and the FORM picks one by the page's language (a Server Action can't ask for the page's language).
 */
export type SnapMatchView = { kind: SnapMatchKind; name?: string; nameEs?: string | null; itemId?: string; waitingForPrice?: boolean };
export type SnapState = {
  status: "idle" | "done" | "error";
  /** which step this answers */
  via?: "barcode" | "link";
  error?: SnapError | PageRequestError;
  /** needLink: nobody knows this barcode, so it travels along with the link */
  upc?: string;
  match?: SnapMatchView;
  /** after an error, what was typed comes back into the boxes */
  values?: { url: string; title: string };
  nonce?: string;
};

const scanSchema = z.object({ kidId: z.string().regex(OBJECT_ID_RE), upc: z.string().min(1).max(BARCODE_INPUT_MAX) });

export async function snapAction(_prev: SnapState, fd: FormData): Promise<SnapState> {
  const parent = await requireParent();
  const ip = clientIp(await headers());
  const nonce = randomUUID();
  const kidId = formString(fd, "kidId");
  if (fd.has("url")) {
    const values = { url: formString(fd, "url").slice(0, 4000), title: formString(fd, "title").slice(0, 200) };
    const upc = formString(fd, "barcode").slice(0, BARCODE_INPUT_MAX) || undefined;
    const url = linkFromPaste(values.url);
    if (!url) return { status: "error", via: "link", error: "badLink", values, upc, nonce };
    const r = await submitPageRequest(parent, { kidId, clientRequestId: randomUUID(), url, title: values.title, barcode: upc }, { ip, source: "paste" });
    refresh(); // the wish list's "a grown-up needs to say yes" tile
    if (!r.ok) return { status: "error", via: "link", error: r.error, values, upc, nonce };
    if (r.kind === "inShop") return { status: "done", via: "link", match: { kind: "inShop", name: r.name, nameEs: r.nameEs, itemId: r.itemId }, nonce };
    return { status: "done", via: "link", ...(r.kind === "listed" ? { match: { kind: "listed" as const } } : {}), nonce };
  }
  const scan = scanSchema.safeParse({ kidId, upc: formString(fd, "upc") });
  if (!scan.success) return { status: "error", via: "barcode", error: "badBarcode", nonce };
  const r = await submitSnap(parent, scan.data.kidId, scan.data.upc, { ip });
  // Refresh on EVERY answer: a refused number may also use one of today's tries, so "N more today" must update.
  refresh();
  if (!r.ok) return { status: "error", via: "barcode", error: r.error, upc: r.upc, nonce };
  if (!r.match) return { status: "done", via: "barcode", nonce };
  // Copy field by field (never spread the service answer into the browser): only what the screen needs.
  const m = r.match;
  if (m.kind === "listed") return { status: "done", via: "barcode", match: { kind: "listed" }, nonce };
  if (m.kind === "inShop") return { status: "done", via: "barcode", match: { kind: "inShop", name: m.name, nameEs: m.nameEs, itemId: m.itemId }, nonce };
  return { status: "done", via: "barcode", match: { kind: "added", name: m.name, nameEs: m.nameEs, waitingForPrice: m.waitingForPrice }, nonce };
}
