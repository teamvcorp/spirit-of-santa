"use server";
/**
 * "Toys to check" actions (docs/plans/toy-list.md). A Server Action is a public POST endpoint, so EACH one checks the
 * admin role itself; @repo/families/shop-candidates then validates everything again (Zod) and writes the audit rows.
 */
import { randomUUID } from "node:crypto";
import { refresh } from "next/cache";
import { requireRole } from "@repo/auth";
import { importToyList, publishToy, setToyAside, type ImportResult, type PublishToyResult, publishReady, type PublishReadyResult } from "@repo/families/shop-candidates";
import { formString } from "@repo/lib/form";
import { parseDollarsToCents } from "@repo/lib/format";
import { decodeToyList, TOY_KEY_MAX, TOY_LIST_MAX_BYTES } from "@repo/lib/toy-list";
import { authOptions } from "@/auth";

type Fail<R> = R extends { ok: false; error: infer E } ? E : never;

export type UploadState = { status: "idle" | "done" | "error"; error?: Fail<ImportResult> | "noFile"; added?: number; updated?: number; /** file lines we could not use */ skippedLines?: number[]; nonce?: string };

export async function uploadToysAction(_prev: UploadState, fd: FormData): Promise<UploadState> {
  const admin = await requireRole(authOptions, "admin");
  const file = fd.get("file");
  const err = (error: NonNullable<UploadState["error"]>): UploadState => ({ status: "error", error, nonce: randomUUID() });
  if (!(file instanceof File) || file.size === 0) return err("noFile");
  if (file.size > TOY_LIST_MAX_BYTES) return err("tooBig"); // before reading it into memory
  const r = await importToyList(admin.id, decodeToyList(await file.arrayBuffer()));
  if (!r.ok) return err(r.error);
  refresh();
  return { status: "done", added: r.added, updated: r.updated, skippedLines: r.skipped.map((s) => s.line).slice(0, 50), nonce: randomUUID() };
}

export type PublishValues = { title: string; productUrl: string; listPrice: string; taxShip: string; ageGrade: string; usePicture: boolean; checked: boolean };
export type PublishState = { status: "idle" | "done" | "error"; error?: Fail<PublishToyResult>; priceCents?: number; pictureFailed?: boolean; values?: PublishValues; nonce?: string };

export async function publishToyAction(_prev: PublishState, fd: FormData): Promise<PublishState> {
  const admin = await requireRole(authOptions, "admin");
  const values: PublishValues = {
    title: formString(fd, "title").trim().slice(0, 200),
    productUrl: formString(fd, "productUrl").trim().slice(0, 600),
    listPrice: formString(fd, "listPrice").trim().slice(0, 20),
    taxShip: formString(fd, "taxShip").trim().slice(0, 20),
    ageGrade: formString(fd, "ageGrade").slice(0, 20),
    usePicture: formString(fd, "usePicture") === "yes",
    checked: formString(fd, "checked") === "yes",
  };
  const r = await publishToy(admin.id, {
    id: formString(fd, "id").slice(0, TOY_KEY_MAX + 1),
    title: values.title,
    ...(values.productUrl ? { productUrl: values.productUrl } : {}),
    listPriceCents: parseDollarsToCents(values.listPrice) ?? 0, // 0 = refused by the schema
    taxShipCents: values.taxShip === "" ? 0 : (parseDollarsToCents(values.taxShip) ?? -1),
    ageGrade: values.ageGrade,
    usePicture: values.usePicture,
    checked: values.checked,
  });
  // No refresh() on success: it would take the row off the page together with the "Added" message.
  return r.ok ? { status: "done", priceCents: r.priceCents, pictureFailed: r.pictureFailed, nonce: randomUUID() } : { status: "error", error: r.error, values, nonce: randomUUID() };
}

export type ReadyState = { status: "idle" | "done" | "error"; result?: Extract<PublishReadyResult, { ok: true }>; nonce?: string };

/** "Add these to the shop": only the ids travel; the server reads names and prices from its own list. */
export async function publishReadyAction(_prev: ReadyState, fd: FormData): Promise<ReadyState> {
  const admin = await requireRole(authOptions, "admin");
  const ids = fd.getAll("id").filter((x): x is string => typeof x === "string");
  const r = await publishReady(admin.id, { ids, usePicture: formString(fd, "usePicture") === "yes", checked: formString(fd, "checked") === "yes" });
  if (!r.ok) return { status: "error", nonce: randomUUID() };
  refresh();
  return { status: "done", result: r, nonce: randomUUID() };
}

export type AsideState = { status: "idle" | "done" | "error"; nonce?: string };

export async function asideAction(_prev: AsideState, fd: FormData): Promise<AsideState> {
  const admin = await requireRole(authOptions, "admin");
  const ok = await setToyAside(admin.id, formString(fd, "id").slice(0, TOY_KEY_MAX + 1), formString(fd, "aside") === "yes");
  return { status: ok ? "done" : "error", nonce: randomUUID() };
}
