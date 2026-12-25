"use server";
/**
 * Kid adds a gift to their wish list (family device, NO PIN by product decision 2026-11-06).
 * Still requires the signed-in parent session: the engine re-checks EVERYTHING (own registered
 * kid, season open, approved store, stock, duplicates, item cap, ≥1 spare point) inside one
 * transaction, so a forged POST can't do more than the button could. A private photo gift (Snap a Gift) is refused
 * here, even the child's own: its add needs the request-status / opt-in / kill-switch gate, so it goes only through
 * the engine's addPhotoGift (S5 adds its own action for the "Put it on my list!" tile).
 * S6: a Kids' favorite (public house item) IS added here, but only through `favoriteGate` (kill switch + still a
 * shared listing, read inside the engine's transaction; since soft prices the price is validated when the gift is
 * funded, and the gift waits for that check if it is old) and the engine's photo money rules (backed Christmas Magic covers the whole
 * price, the parent's max, slots, season). Without the gate the engine refuses every house item (fails closed).
 */
import { refresh } from "next/cache";
import { z } from "zod";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { addToList, type AddResult } from "@repo/wishlists/engine";
import { favoriteGate } from "@repo/families/elf-shop";
import { requireParent } from "@/lib/parent";

const schema = z.object({ kidId: z.string().regex(OBJECT_ID_RE), itemId: z.string().regex(OBJECT_ID_RE) });

export type AddGiftState = { status: "idle" | "done" | "error"; error?: Extract<AddResult, { ok: false }>["error"]; /** Elf Shop gift: added with all its Magic, waiting for its price check (soft prices rule 7). */ waitingForPrice?: boolean };

export async function addGiftAction(_prev: AddGiftState, fd: FormData): Promise<AddGiftState> {
  const parent = await requireParent();
  const parsed = schema.safeParse({ kidId: fd.get("kidId"), itemId: fd.get("itemId") });
  if (!parsed.success) return { status: "error", error: "notFound" };
  const r = await addToList(parent, parsed.data.kidId, parsed.data.itemId, undefined, { favoriteGate });
  if (!r.ok) return { status: "error", error: r.error };
  refresh(); // re-render the page: points, "already on the list"
  return { status: "done", ...(r.waitingForPrice ? { waitingForPrice: true } : {}) };
}
