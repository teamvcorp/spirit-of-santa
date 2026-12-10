"use server";
/**
 * Deed helpers H3: "Ask for a good deed" on a child's /k/<token> page. Public Server Action (no account):
 *  - per-visitor limit (publicLimit) + a honeypot field (a bot that fills it gets the normal answer, nothing saved);
 *  - the form is only RESHAPED here (publicRequestFromForm); createPublicRequest Zod-parses it (never trust the browser);
 *  - every answer takes at least MIN_RESPONSE_MS, and the daily caps answer like a success (@repo/deeds/requests), so
 *    neither the reply nor its timing says whether an address already asked today or a bot was caught.
 * The tip ("Send a tip") on the same page is a separate form and action (actions.ts), unchanged.
 */
import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { publicLimit } from "@repo/deeds/public";
import { publicRequestFromForm, submitPublicRequest, type RequestFormValues, type VisibleRequestError } from "@repo/deeds/requests";
import { formString } from "@repo/lib/form";

/** Same floor as the news form and the account forms (form-actions.ts): no timing hint about what happened. */
const MIN_RESPONSE_MS = 1500;
async function atLeast<T>(work: Promise<T>, ms = MIN_RESPONSE_MS): Promise<T> {
  const [r] = await Promise.all([work, new Promise((res) => setTimeout(res, ms))]);
  return r;
}

export type AskError = VisibleRequestError | "rateLimited";
export type AskState = { status: "idle" | "sent" | "error"; error?: AskError; values?: RequestFormValues; nonce?: string };

async function ask(fd: FormData): Promise<AskState> {
  const values: RequestFormValues = {
    choice: formString(fd, "choice").slice(0, 40),
    other: formString(fd, "other").slice(0, 1000),
    day: formString(fd, "day").slice(0, 20),
    part: formString(fd, "part").slice(0, 20),
    where: formString(fd, "where").slice(0, 500),
    tip: formString(fd, "tip").slice(0, 10),
    name: formString(fd, "name").slice(0, 200),
    email: formString(fd, "email").slice(0, 254),
    phone: formString(fd, "phone").slice(0, 40),
    agree: formString(fd, "agree") === "on",
    adult: formString(fd, "adult") === "on",
    news: formString(fd, "news") === "on",
    locale: formString(fd, "locale") === "es" ? "es" : "en",
  };
  const fail = (error: AskError): AskState => ({ status: "error", error, values, nonce: randomUUID() });
  if (!(await publicLimit(await headers(), "deed-request", 10))) return fail("rateLimited");
  // Honeypot: hidden from people. Same answer as a real request; nothing saved, no email.
  if (formString(fd, "company_url")) return { status: "sent", nonce: randomUUID() };
  const origin = process.env.NEXTAUTH_URL;
  if (!origin) throw new Error("NEXTAUTH_URL is not set"); // the confirm link needs this app's public origin
  const r = await submitPublicRequest(formString(fd, "token").slice(0, 100), publicRequestFromForm(values), { origin });
  return r.ok ? { status: "sent", nonce: randomUUID() } : fail(r.error);
}

export async function askDeedAction(_prev: AskState, fd: FormData): Promise<AskState> {
  return atLeast(ask(fd));
}
