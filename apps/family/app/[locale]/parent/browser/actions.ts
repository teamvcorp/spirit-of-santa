"use server";
/**
 * The parent's browser add-on actions. A Server Action is a public POST endpoint, so each one re-checks: signed-in
 * parent → PIN → then @repo/families/extension (Zod, own family only, audited).
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { makeLinkCode, unlinkBrowser } from "@repo/families/extension";
import { formString } from "@repo/lib/form";
import { showLinkCode } from "@repo/lib/page-requests";
import { unlockedParentOrNull } from "@/lib/parent";

export type CodeState = { status: "idle" | "done" | "error"; code?: string; error?: "locked" | "notFound" | "kids" | "tooMany" | "limit"; values?: { kidIds: string[]; label: string }; nonce?: string };

export async function makeCodeAction(_prev: CodeState, fd: FormData): Promise<CodeState> {
  const values = { kidIds: fd.getAll("kidIds").filter((v): v is string => typeof v === "string"), label: formString(fd, "label") };
  const parent = await unlockedParentOrNull();
  const r = parent ? await makeLinkCode(parent, values) : ({ ok: false, error: "locked" } as const);
  // The code is shown once and never stored in readable form (the database has only its keyed hash).
  return { ...(r.ok ? { status: "done", code: showLinkCode(r.code) } : { status: "error", error: r.error }), values, nonce: randomUUID() };
}

export type UnlinkState = { status: "idle" | "error"; error?: "locked" | "notFound"; nonce?: string };

export async function unlinkAction(_prev: UnlinkState, fd: FormData): Promise<UnlinkState> {
  const parent = await unlockedParentOrNull();
  if (!parent) return { status: "error", error: "locked", nonce: randomUUID() };
  const ok = await unlinkBrowser(parent, formString(fd, "id"));
  refresh(); // the row is gone either way
  return ok ? { status: "idle", nonce: randomUUID() } : { status: "error", error: "notFound", nonce: randomUUID() };
}
