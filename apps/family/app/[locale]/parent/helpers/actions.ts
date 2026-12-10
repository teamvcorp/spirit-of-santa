"use server";
/**
 * Deed helpers H2: the parent's helper actions (/parent/helpers). A Server Action is a public POST, so every one
 * re-checks: signed-in parent → PIN unlock → Zod on the form → then @repo/deeds/helpers, which scopes everything to the
 * parent's OWN family and audits each change in the same transaction.
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { z } from "zod";
import { inviteHelper, reissueInvite, setHelperKids, switchHelperOff, switchHelperOn } from "@repo/deeds/helpers";
import { formString } from "@repo/lib/form";
import { OBJECT_ID_RE } from "@repo/lib/ids";
import { LOCALES } from "@repo/lib/locales";
import { unlockedParentOrNull } from "@/lib/parent";

export type InviteState = {
  status: "idle" | "done" | "error";
  error?: "locked" | "invalid" | "notFound" | "limit" | "alreadyHelper" | "rateLimited";
  /** The invite link: ONLY for "Invite by text" (we never text it ourselves). An emailed invite's link never comes back. */
  link?: string;
  emailed?: boolean;
  email?: string;
  name?: string;
  /** What was typed, echoed back after an error (React 19 resets forms after an action). */
  values?: { displayName: string; email: string; kidIds: string[] };
  nonce?: string;
};

const localeOf = (fd: FormData) => z.enum(LOCALES).catch("en").parse(formString(fd, "locale"));
/** The family app's public address for links (same source the donation and tip actions use). */
function origin(): string {
  const o = process.env.NEXTAUTH_URL;
  if (!o) throw new Error("NEXTAUTH_URL is not set");
  return o;
}

export async function inviteHelperAction(_prev: InviteState, fd: FormData): Promise<InviteState> {
  const values = { displayName: formString(fd, "displayName"), email: formString(fd, "email").trim(), kidIds: fd.getAll("kidIds").filter((v): v is string => typeof v === "string") };
  const fail = (error: NonNullable<InviteState["error"]>): InviteState => ({ status: "error", error, values, nonce: randomUUID() });
  const parent = await unlockedParentOrNull();
  if (!parent) return fail("locked");
  // The service Zod-parses this object (helperInviteInputSchema): this is only the form → object mapping.
  const r = await inviteHelper(parent, values, { origin: origin(), locale: localeOf(fd) });
  if (!r.ok) return fail(r.error);
  refresh();
  return { status: "done", link: r.link, emailed: r.emailed, email: values.email || undefined, name: values.displayName, nonce: randomUUID() };
}

export type HelperActionState = {
  status: "idle" | "done" | "error";
  error?: "locked" | "notFound" | "limit" | "invalid" | "rateLimited";
  op?: "off" | "on" | "link" | "kids";
  /** A new TEXT invite link (op "link", or "on" for a helper who never accepted) or a new personal link ("on"). Never an emailed invite's. */
  link?: string;
  mode?: "active" | "invited";
  emailed?: boolean;
  nonce?: string;
};

const opSchema = z.object({ id: z.string().regex(OBJECT_ID_RE), op: z.enum(["off", "on", "link", "kids"]) });

/** One form per helper row; the pressed button's name="op" says which action. */
export async function helperAction(_prev: HelperActionState, fd: FormData): Promise<HelperActionState> {
  const parsed = opSchema.safeParse({ id: formString(fd, "id"), op: formString(fd, "op") });
  const fail = (error: NonNullable<HelperActionState["error"]>, op?: HelperActionState["op"]): HelperActionState => ({ status: "error", error, op, nonce: randomUUID() });
  if (!parsed.success) return fail("invalid");
  const { id, op } = parsed.data;
  const parent = await unlockedParentOrNull();
  if (!parent) return fail("locked", op);
  const c = { origin: origin(), locale: localeOf(fd) };
  let out: HelperActionState;
  if (op === "off") {
    out = (await switchHelperOff(parent, id)).ok ? { status: "done", op } : fail("notFound", op);
  } else if (op === "on") {
    const r = await switchHelperOn(parent, id, c);
    out = r.ok ? { status: "done", op, link: r.link, mode: r.mode, emailed: r.emailed } : fail(r.error, op);
  } else if (op === "link") {
    const r = await reissueInvite(parent, id, c);
    out = r.ok ? { status: "done", op, link: r.link, mode: "invited", emailed: r.emailed } : fail(r.error, op);
  } else {
    const kids = fd.getAll("kidIds").filter((v): v is string => typeof v === "string");
    out = (await setHelperKids(parent, id, kids)).ok ? { status: "done", op } : fail(kids.length ? "notFound" : "invalid", op);
  }
  if (out.status === "done") refresh();
  return { ...out, nonce: randomUUID() };
}
