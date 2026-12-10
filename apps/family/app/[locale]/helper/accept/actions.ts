"use server";
/**
 * Deed helpers H2: the helper presses "Accept" (POST). Public (no account): rate-limited per visitor, the form mapped
 * with Zod, then acceptHelperInvite does the single-use token + invited → active in one transaction.
 */
import { randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { z } from "zod";
import { acceptHelperInvite } from "@repo/deeds/helpers";
import { publicLimit } from "@repo/deeds/public";
import { formString } from "@repo/lib/form";
import { LOCALES } from "@repo/lib/locales";

export type AcceptState = {
  status: "idle" | "done" | "error";
  error?: "rateLimited" | "email" | "emailTaken" | "invalidLink" | "adult";
  link?: string;
  newsConfirmSent?: boolean;
  values?: { email: string; news: boolean; adult: boolean };
  nonce?: string;
};

const formSchema = z.object({
  token: z.string().max(100),
  email: z.string().max(254),
  // Checkbox: "on" when ticked, missing when not. PRE-TICKED on the page; unticking is always allowed.
  news: z.literal("on").nullable().catch(null).transform((v) => v === "on"),
  // H5 review fix: the REQUIRED "I'm 18 or older and agree to the Terms" box (never pre-ticked). Mapped to a boolean
  // here; acceptHelperInvite refuses false (the browser's `required` alone is not a check).
  adult: z.literal("on").nullable().catch(null).transform((v) => v === "on"),
  locale: z.enum(LOCALES).catch("en"),
});

export async function acceptHelperAction(_prev: AcceptState, fd: FormData): Promise<AcceptState> {
  const f = formSchema.parse({
    token: formString(fd, "token").slice(0, 100),
    email: formString(fd, "email").slice(0, 254),
    news: fd.get("news"),
    adult: fd.get("adult"),
    locale: formString(fd, "locale"),
  });
  const values = { email: f.email, news: f.news, adult: f.adult };
  if (!(await publicLimit(await headers(), "helper-accept", 20))) return { status: "error", error: "rateLimited", values, nonce: randomUUID() };
  const origin = process.env.NEXTAUTH_URL;
  if (!origin) throw new Error("NEXTAUTH_URL is not set");
  const r = await acceptHelperInvite(f.token, { email: f.email, news: f.news, adult: f.adult }, { origin, locale: f.locale });
  if (!r.ok) return { status: "error", error: r.error, values, nonce: randomUUID() };
  return { status: "done", link: r.link, newsConfirmSent: r.newsConfirmSent, nonce: randomUUID() };
}
