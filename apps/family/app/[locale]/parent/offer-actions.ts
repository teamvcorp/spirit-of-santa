"use server";
/**
 * Deed helpers H1: the parent's Yes / No on a good-deed offer or request (card "Good-deed offers waiting" on /parent).
 * A Server Action is a public POST, so EVERYTHING is re-checked here: signed-in parent → PIN unlock → Zod → then
 * @repo/deeds/offers parentDecideOffer (own family only, compare-and-set on "pending_parent", audit row). After
 * refresh() the answered offer leaves the card; an approved one appears on the child's board (H4).
 *
 * Good-deed reminders: on a Yes, the "new good deed" phone notification goes out in `after()` (next/server), i.e. once
 * the response is on its way. Teaching note: `after()` runs a task after the response is sent, and the platform keeps
 * the function alive until it ends, so the parent's tap never waits on a phone's push service. notifyOfferApproved
 * never throws (it logs the error type only), so nothing can fail after the answer is shown.
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { after } from "next/server";
import { z } from "zod";
import { parentDecideOffer } from "@repo/deeds/offers";
import { notifyOfferApproved } from "@repo/deeds/reminders";
import { offerDecisionSchema } from "@repo/lib/deed-offers";
import { formString } from "@repo/lib/form";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { unlockedParentOrNull } from "@/lib/parent";

export type OfferDecideState = { status: "idle" | "done" | "error"; error?: "locked" | "notFound"; nonce?: string };

const decideSchema = z.object({ id: z.string().regex(OBJECT_ID_RE), answer: offerDecisionSchema });
const fail = (error: "locked" | "notFound"): OfferDecideState => ({ status: "error", error, nonce: randomUUID() });

export async function decideOfferAction(_prev: OfferDecideState, fd: FormData): Promise<OfferDecideState> {
  const parent = await unlockedParentOrNull();
  if (!parent) return fail("locked");
  const parsed = decideSchema.safeParse({ id: formString(fd, "id"), answer: formString(fd, "answer") });
  if (!parsed.success) return fail("notFound");
  const r = await parentDecideOffer(parent, parsed.data.id, parsed.data.answer);
  // Already answered, expired, or not this family's: all look the same to the parent ("already answered or expired").
  if (!r.ok) return fail("notFound");
  const approvedFor = r.approvedFor;
  if (approvedFor) after(() => notifyOfferApproved(approvedFor.familyId, approvedFor.kidIds));
  refresh();
  return { status: "done", nonce: randomUUID() };
}
