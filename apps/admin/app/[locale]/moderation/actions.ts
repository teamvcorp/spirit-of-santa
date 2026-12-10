"use server";
/**
 * Deed text: "Looks fine" / hide (optional spot-check: the text is already public). Nickname: approve / hide.
 * requireRole admin → zod → @repo/deeds/moderation (audited).
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { requireRole } from "@repo/auth";
import { reviewAlias, reviewDeedText } from "@repo/deeds/moderation";
import { formString } from "@repo/lib/form";
import { authOptions } from "@/auth";

export type ReviewState = { status: "idle" | "done" | "error"; error?: string; nonce?: string };

export async function reviewAction(_prev: ReviewState, fd: FormData): Promise<ReviewState> {
  const admin = await requireRole(authOptions, "admin");
  const parsed = z
    .object({ id: z.string().min(1), decision: z.enum(["approved", "rejected"]), kind: z.enum(["deed", "alias"]) })
    .safeParse({ id: formString(fd, "id"), decision: formString(fd, "decision"), kind: formString(fd, "kind") || "deed" });
  if (!parsed.success) return { status: "error", error: "notFound", nonce: randomUUID() };
  try {
    const review = parsed.data.kind === "alias" ? reviewAlias : reviewDeedText;
    const r = await review(admin.id, parsed.data.id, parsed.data.decision);
    if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  } catch (err) {
    // A real failure must not look like "already reviewed" (the text would stay pending unseen).
    console.error("[moderation] review failed:", err instanceof Error ? err.name : "unknown");
    return { status: "error", error: "failed", nonce: randomUUID() };
  }
  refresh();
  return { status: "done", nonce: randomUUID() };
}
