"use server";
/**
 * Good-deed reminders (owner 2026-12-21): the parent's phone actions on /parent/reminders. A Server Action is a public
 * POST endpoint, so EVERY one re-checks here: signed-in parent → PIN unlock → Zod on the input → then
 * @repo/deeds/push-devices, which scopes everything to the parent's OWN family (kid ids re-checked inside the write)
 * and audits each change. Nothing here logs an endpoint, a key or a child's name.
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { removePushDevice, savePushDevice, sendTestPush, type SaveDeviceError } from "@repo/deeds/push-devices";
import { formString } from "@repo/lib/form";
import { pushDeviceIdSchema, pushDeviceInputSchema } from "@repo/lib/reminders";
import { unlockedParentOrNull } from "@/lib/parent";

export type SaveDeviceState = { ok: true } | { ok: false; error: "locked" | SaveDeviceError };

/**
 * Called by the page's own script right after the browser made its push subscription (not a <form>: the subscription
 * only exists in the browser). `raw` is untrusted: Zod here AND in the service.
 */
export async function saveDeviceAction(raw: unknown): Promise<SaveDeviceState> {
  const parsed = pushDeviceInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid" };
  const parent = await unlockedParentOrNull();
  if (!parent) return { ok: false, error: "locked" };
  const r = await savePushDevice(parent, parsed.data);
  if (!r.ok) return { ok: false, error: r.error };
  refresh();
  return { ok: true };
}

export type DeviceFormState = {
  status: "idle" | "done" | "error";
  op?: "test" | "remove";
  error?: "locked" | "notFound" | "rateLimited" | "gone" | "failed" | "off";
  nonce?: string;
};

/** "Send a test" / "Remove" on one phone row (form field `id`). */
export async function deviceAction(_prev: DeviceFormState, fd: FormData): Promise<DeviceFormState> {
  const op = formString(fd, "op") === "remove" ? "remove" : "test";
  const id = pushDeviceIdSchema.safeParse(formString(fd, "id"));
  const fail = (error: NonNullable<DeviceFormState["error"]>): DeviceFormState => ({ status: "error", op, error, nonce: randomUUID() });
  if (!id.success) return fail("notFound");
  const parent = await unlockedParentOrNull();
  if (!parent) return fail("locked");
  if (op === "remove") {
    if (!(await removePushDevice(parent, id.data))) return fail("notFound");
    refresh();
    return { status: "done", op, nonce: randomUUID() };
  }
  const r = await sendTestPush(parent, id.data);
  if (!r.ok) {
    if (r.error === "gone") refresh(); // the row was deleted: show the list without it
    return fail(r.error);
  }
  refresh();
  return { status: "done", op, nonce: randomUUID() };
}
