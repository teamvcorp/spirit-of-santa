"use server";
/**
 * Deed helpers H3: the requester pressed "Yes, confirm" (POST). Public (no account): per-visitor limit, then
 * confirmDeedRequest uses up the single-use link and sends the request to the parent in one transaction.
 * "busy" (review H3): the child already got its daily number of confirmed requests; nothing was used up, so the same
 * link can be pressed again tomorrow while it still works.
 */
import { headers } from "next/headers";
import { publicLimit } from "@repo/deeds/public";
import { confirmDeedRequest } from "@repo/deeds/requests";
import { formString } from "@repo/lib/form";

export type ConfirmRequestState = { status: "idle" | "done" | "invalidLink" | "busy" | "rateLimited" };

export async function confirmRequestAction(_prev: ConfirmRequestState, fd: FormData): Promise<ConfirmRequestState> {
  if (!(await publicLimit(await headers(), "deed-request-confirm", 20))) return { status: "rateLimited" };
  const r = await confirmDeedRequest(formString(fd, "token").slice(0, 100));
  if (r.ok) return { status: "done" };
  return { status: r.reason === "busy" ? "busy" : "invalidLink" };
}
