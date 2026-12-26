/**
 * Barcode number → product words, from UPCitemdb's free lookup (owner 2026-12-25). Notes: docs/vendor/upcitemdb.md.
 *
 *   const r = await lookupUpc("036000291452");
 *   r.kind: "found" ({ title, brand, category }) | "not_found" | "unavailable" (limit, outage, odd answer)
 *
 * Security (teaching notes):
 *  - ONLY the checked barcode number goes out (checkedBarcode again here: nothing else can reach the URL). No key, no
 *    child, family or admin data. The host is fixed in code and redirects are refused, so the call can't be steered.
 *  - What comes back is THIRD-PARTY TEXT. It is size-capped, Zod-checked, stripped of control / invisible characters
 *    and cut to our lengths. Callers show it to the admin as a hint and never let it set a price, link or approval.
 *  - One attempt, 5 s. Any failure is "unavailable": the admin's work never depends on this service.
 */
import { z } from "zod";
import { UPC_LOOKUP_TIMEOUT_MS } from "@repo/lib/limits";
import { PHOTO_AI_BRAND_MAX, PHOTO_AI_NAME_MAX, checkedBarcode } from "@repo/lib/photo-gifts";

export const UPC_LOOKUP_URL = "https://api.upcitemdb.com/prod/trial/lookup";
/** A lookup answer is a few KB; anything much larger is not what we asked for. */
const MAX_BYTES = 200_000;

export type UpcLookup = { kind: "found"; title: string; brand: string; category: string } | { kind: "not_found" } | { kind: "unavailable" };

const clean = (max: number) =>
  z
    .string()
    .catch("")
    .transform((s) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max).trim());

/** Only the three fields we read; everything else in the answer (offers, links, pictures) is ignored. */
const answerSchema = z.object({
  items: z.array(z.object({ title: clean(PHOTO_AI_NAME_MAX), brand: clean(PHOTO_AI_BRAND_MAX), category: clean(120) })).catch([]),
});

/**
 * Read the body in pieces and STOP at MAX_BYTES (review 2026-12-25): `res.text()` would first buffer everything, so a
 * broken or hostile server could fill the function's memory inside the 5 s. null = too big or unreadable.
 */
async function readCapped(res: Response): Promise<string | null> {
  if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) return null;
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export async function lookupUpc(rawUpc: string, { fetchImpl = fetch as FetchLike }: { fetchImpl?: FetchLike } = {}): Promise<UpcLookup> {
  const upc = checkedBarcode(rawUpc);
  if (!upc) return { kind: "not_found" };
  try {
    const res = await fetchImpl(`${UPC_LOOKUP_URL}?upc=${upc}`, {
      method: "GET",
      // identity = no compression, so the size cap counts the real bytes (a tiny zipped body can't blow up).
      headers: { Accept: "application/json", "Accept-Encoding": "identity" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(UPC_LOOKUP_TIMEOUT_MS),
    });
    // 404 = not in the database; 400 = the database refuses this number for good. Both are final answers.
    if (res.status === 404 || res.status === 400) return { kind: "not_found" };
    if (!res.ok) return { kind: "unavailable" }; // 429 limit, 5xx, anything odd: never retried
    const text = await readCapped(res);
    if (text === null) return { kind: "unavailable" };
    const parsed = answerSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return { kind: "unavailable" };
    const first = parsed.data.items.find((i) => i.title !== "");
    return first ? { kind: "found", ...first } : { kind: "not_found" };
  } catch {
    return { kind: "unavailable" }; // timeout, network, redirect refused, not JSON
  }
}

/** Dev E2E double (used only under fakeVisionAllowed(): no network). The GS1 example number is "known". */
export const FAKE_UPC_LOOKUP: UpcLookup = { kind: "found", title: "Robot Builder Kit 500", brand: "Acme Toys", category: "Toys & Games" };
export const fakeLookupUpc = async (upc: string): Promise<UpcLookup> => (upc === "036000291452" ? FAKE_UPC_LOOKUP : { kind: "not_found" });
