"use server";
/**
 * Deed helpers H4: the parent's per-child "people may ask for good deeds" switch (Kid.publicAsks) on /parent/kids/[id].
 * A Server Action is a public POST, so everything is re-checked here: signed-in parent → PIN unlock → Zod → then
 * @repo/deeds/requests setPublicAsks (own family only, compare-and-set on the old value, audit row) → refresh.
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { setPublicAsks } from "@repo/deeds/requests";
import { formString } from "@repo/lib/form";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { unlockedParentOrNull } from "@/lib/parent";

export type SharingState = { status: "idle" | "done" | "error"; error?: "locked" | "notFound"; nonce?: string };

const sharingSchema = z.object({ kidId: z.string().regex(OBJECT_ID_RE), on: z.enum(["on", "off"]) });
const fail = (error: "locked" | "notFound"): SharingState => ({ status: "error", error, nonce: randomUUID() });

export async function publicAsksAction(_prev: SharingState, fd: FormData): Promise<SharingState> {
  const parent = await unlockedParentOrNull();
  if (!parent) return fail("locked");
  const parsed = sharingSchema.safeParse({ kidId: formString(fd, "kidId"), on: formString(fd, "on") });
  if (!parsed.success) return fail("notFound");
  const r = await setPublicAsks(parent, parsed.data.kidId, parsed.data.on === "on");
  if (!r.ok) return fail("notFound");
  refresh();
  return { status: "done", nonce: randomUUID() };
}
