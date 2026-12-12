/**
 * A ZIP code to PRE-FILL on /donate's "Give Christmas Magic to kids near me" box (owner 2026-12-12). SERVER-ONLY.
 *
 * Only a suggestion: the donor sees it in an editable box, and it only matters if they pick "near me" and submit it
 * (then it travels the normal, validated path into the Stripe checkout). It is never stored or logged here.
 *
 * Where it comes from, in order:
 *  1. A signed-in parent: their own family's ZIP (Family.zip), read on the server for THEIR family only (ownFamilyId,
 *     the one ownership rule; a family being deleted gets nothing).
 *  2. Otherwise Vercel's IP geolocation request headers (`x-vercel-ip-postal-code`, `x-vercel-ip-country`), set by
 *     Vercel's edge from the visitor's IP: a US 5-digit ZIP only. Locally (next dev) these headers don't exist, so
 *     there is simply no suggestion.
 *  We deliberately do NOT use the browser's GPS (navigator.geolocation): turning coordinates into a ZIP would need an
 *  outside reverse-geocoding service, i.e. a new dependency AND sending the visitor's location to a third party.
 *
 * Teaching note: a header could be spoofed by someone calling our server directly, but all they could do is pre-fill
 * their OWN form; the ZIP they submit is validated like any typed one. Reading headers makes the page dynamic, so the
 * caller must sit inside the page's Suspense hole (it does: /donate's Content already awaits connection()).
 */
import "server-only";
import { headers } from "next/headers";
import { getSessionUser } from "@repo/auth";
import { ownFamilyId } from "@repo/auth/family-owner";
import { connectDb, Family } from "@repo/db";
import { authOptions } from "@/auth";

const ZIP = /^\d{5}$/;

export async function suggestedDonationZip(): Promise<string | undefined> {
  const user = await getSessionUser(authOptions);
  if (user?.role === "parent") {
    const fid = await ownFamilyId({ id: user.id, familyId: user.familyId });
    if (fid) {
      await connectDb();
      const fam = await Family.findById(fid).select("zip").lean<{ zip?: string }>();
      if (fam?.zip && ZIP.test(fam.zip)) return fam.zip;
    }
  }
  const h = await headers();
  const zip = h.get("x-vercel-ip-postal-code") ?? "";
  return h.get("x-vercel-ip-country") === "US" && ZIP.test(zip) ? zip : undefined;
}
