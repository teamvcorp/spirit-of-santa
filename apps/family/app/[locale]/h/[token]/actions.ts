"use server";
/**
 * Deed helpers H2: the helper page's two actions. Public (no account; the personal link IS the key):
 *  - rate-limited per visitor (publicLimit), a honeypot field for simple bots;
 *  - the form is mapped into the H1 input shape, which createHelperOffer Zod-parses (never trust the browser);
 *  - the link is resolved again on every action (switched off since the page loaded = refused).
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { headers } from "next/headers";
import { helperStepDown, postHelperOffer } from "@repo/deeds/helpers";
import { publicLimit } from "@repo/deeds/public";
import { formString } from "@repo/lib/form";

export type PostError =
  | "rateLimited"
  | "invalid"
  | "notFound"
  | "linkDead"
  | "seasonClosed"
  | "deedUnavailable"
  | "dailyLimit"
  | "past"
  | "tooFar"
  | "afterClose";

/** What the helper typed, echoed back after an error (React 19 resets forms after an action). */
type Values = { kidIds: string[]; choice: string; other: string; day: string; part: string; where: string; tip: string };
export type PostState = { status: "idle" | "done" | "error"; error?: PostError; values?: Values; nonce?: string };

export async function postOfferAction(_prev: PostState, fd: FormData): Promise<PostState> {
  const values: Values = {
    kidIds: fd.getAll("kidIds").filter((v): v is string => typeof v === "string"),
    choice: formString(fd, "choice"),
    other: formString(fd, "other"),
    day: formString(fd, "day"),
    part: formString(fd, "part"),
    where: formString(fd, "where"),
    tip: formString(fd, "tip"),
  };
  const fail = (error: PostError): PostState => ({ status: "error", error, values, nonce: randomUUID() });
  if (!(await publicLimit(await headers(), "helper-post", 20))) return fail("rateLimited");
  // Honeypot: hidden from people; a bot that fills it gets a normal-looking answer and nothing is saved.
  if (formString(fd, "company_url")) return { status: "done", nonce: randomUUID() };
  const tip = values.tip ? Number(values.tip) : undefined;
  const raw = {
    kidIds: values.kidIds,
    deed: values.choice === "other" ? { other: values.other } : { deedTypeId: values.choice },
    when: { day: values.day, part: values.part },
    where: values.where,
    ...(tip !== undefined ? { suggestedTipCents: tip } : {}),
  };
  const r = await postHelperOffer(formString(fd, "token"), raw);
  if (!r.ok) return fail(r.error);
  refresh();
  return { status: "done", nonce: randomUUID() };
}

export type StepDownState = { status: "idle" | "done" | "error"; nonce?: string };

export async function stepDownAction(_prev: StepDownState, fd: FormData): Promise<StepDownState> {
  if (!(await publicLimit(await headers(), "helper-post", 20))) return { status: "error", nonce: randomUUID() };
  const r = await helperStepDown(formString(fd, "token"));
  return { status: r.ok ? "done" : "error", nonce: randomUUID() };
}
