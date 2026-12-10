"use server";
/**
 * Deed text and family nickname: "Looks fine" / Hide (optional spot-check: both are already public, the parent's
 * approval counts), or Approve / Hide for older items saved before that rule.
 * requireRole admin → zod → @repo/deeds/moderation (audited).
 * Nicknames also carry `seen` = the text the admin was looking at: a parent can change their nickname while this page
 * is open, and the decision must apply only to the text the admin actually read (compare-and-set in reviewAlias).
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { requireRole } from "@repo/auth";
import { reviewAlias, reviewDeedText } from "@repo/deeds/moderation";
import { formString } from "@repo/lib/form";
import { authOptions } from "@/auth";

export type ReviewState = { status: "idle" | "done" | "error"; error?: string; nonce?: string };

const reviewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("deed"), id: z.string().min(1).max(40), decision: z.enum(["approved", "rejected"]) }),
  // 80 = the Family.alias maxlength (older rows may be longer than today's form limit).
  z.object({ kind: z.literal("alias"), id: z.string().min(1).max(40), decision: z.enum(["approved", "rejected"]), seen: z.string().min(1).max(80) }),
]);

export async function reviewAction(_prev: ReviewState, fd: FormData): Promise<ReviewState> {
  const admin = await requireRole(authOptions, "admin");
  const parsed = reviewSchema.safeParse({ id: formString(fd, "id"), decision: formString(fd, "decision"), kind: formString(fd, "kind") || "deed", seen: formString(fd, "seen") });
  if (!parsed.success) return { status: "error", error: "notFound", nonce: randomUUID() };
  try {
    const d = parsed.data;
    const r = d.kind === "alias" ? await reviewAlias(admin.id, d.id, d.decision, d.seen) : await reviewDeedText(admin.id, d.id, d.decision);
    if (!r.ok) return { status: "error", error: r.error, nonce: randomUUID() };
  } catch (err) {
    // A real failure must not look like "already reviewed" (the item would stay unchecked, unseen).
    console.error("[moderation] review failed:", err instanceof Error ? err.name : "unknown");
    return { status: "error", error: "failed", nonce: randomUUID() };
  }
  refresh();
  return { status: "done", nonce: randomUUID() };
}
