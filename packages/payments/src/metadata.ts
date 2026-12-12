/**
 * The "payment label" contract: which metadata OUR server attaches to every Stripe
 * PaymentIntent (and to Payment Links / Checkout Sessions via payment_intent_data.metadata),
 * and how the webhook reads it back.
 *
 * Why metadata is trustworthy: only a holder of our SECRET key can set or change
 * PaymentIntent metadata. A payer confirming a payment in the browser (with the
 * client_secret) cannot edit it. So the webhook can rely on "this tip is for kid X",
 * but we still re-check everything against the database (kid exists, belongs to the
 * family, deed matches) because a bug on our side could still produce bad labels.
 *
 * Stripe metadata values are strings (max 500 chars, 50 keys). Keys are prefixed `sos_`
 * so they never collide with anything else on the account, and `sos_v` lets us change
 * the format later without misreading old payments.
 *
 * Use buildPaymentMetadata() when creating payments (Phases 4–5); never hand-write keys.
 */
import "server-only";
import { z } from "zod";
import { DONOR_ACK_VERSION_PATTERN } from "@repo/lib/donor-ack";
import { DONATION_DESIGNATIONS } from "@repo/lib/donations";

export const PAYMENT_METADATA_VERSION = "1";

const objectId = z.string().regex(/^[a-f0-9]{24}$/, "must be a 24-char hex ObjectId");
const version = z.literal(PAYMENT_METADATA_VERSION);

/** One schema per purpose; z.object strips unknown keys (other metadata is ignored). */
export const paymentMetadataSchema = z.discriminatedUnion("sos_purpose", [
  // Community tip from a deed QR page (sos_deed_id) or a family's donation QR (no deed).
  z.object({
    sos_v: version,
    sos_purpose: z.literal("tip"),
    sos_kid_id: objectId,
    sos_family_id: objectId,
    sos_deed_id: objectId.optional(),
    /** Payer ticked "send me news" (2026-11-12): after payment we email a CONFIRM link to the Stripe email. */
    sos_news: z.literal("1").optional(),
    sos_locale: z.enum(["en", "es"]).optional(),
  }),
  // Parent "bonus magic" for one of their kids.
  z.object({
    sos_v: version,
    sos_purpose: z.literal("bonus"),
    sos_kid_id: objectId,
    sos_family_id: objectId,
  }),
  // Community/corporate donation (/donate): pooled, split EQUALLY at the Dec 1 freeze; optionally one ZIP.
  z.object({
    sos_v: version,
    sos_purpose: z.literal("donation"),
    sos_zip: z.string().regex(/^\d{5}$/).optional(),
    /** Donor's page language: the tax receipt email is sent in it. */
    sos_locale: z.enum(["en", "es"]).optional(),
    /** Donor ticked "send me news" (2026-11-12), see the tip schema. */
    sos_news: z.literal("1").optional(),
    /**
     * Donor ticked the acknowledgment box (2026-11-18): the WORDING VERSION they saw (@repo/lib/donor-ack).
     * Optional so checkouts opened before it shipped still parse; any version (old ones too) is accepted.
     */
    sos_ack: z.string().regex(DONOR_ACK_VERSION_PATTERN).optional(),
    /** When they ticked it: our server's clock (unix seconds) as the checkout opened (review 2026-11-18). */
    sos_ack_at: z.string().regex(/^\d{10}$/).optional(),
    /**
     * A STORE giving as itself (founding partners slice 3): set by our server from the store's single-use gift link,
     * never from the form. The webhook stores it on the Payment (North Star badge) and allows the store-gift limit.
     */
    sos_store_id: objectId.optional(),
    /**
     * Which Christmas's pool the gift is for (owner 2026-12-12: /donate is open all year; donationPoolYear in
     * @repo/lib/season) and when our server opened the checkout (unix seconds). Written by our server only. The
     * webhook does NOT simply trust the year: it recomputes it from sos_pool_at and holds a mismatch for review
     * (pool-check.ts). Optional so checkouts opened before 2026-12-12 still parse.
     */
    sos_pool: z.string().regex(/^\d{4}$/).optional(),
    sos_pool_at: z.string().regex(/^\d{10}$/).optional(),
    /**
     * What the gift is for (owner 2026-12-12; @repo/lib/donations): general (whole program, unrestricted) | zip |
     * allKids (store gifts). Set by our server from the donor's choice; the webhook re-derives it (checkDesignation).
     */
    sos_designation: z.enum(DONATION_DESIGNATIONS).optional(),
  }),
  // $5 child registration (parental-consent card check). Up to 10 kids, comma-separated ids.
  // sos_promo "1" = family promo code: one $5 covers every listed kid.
  z.object({
    sos_v: version,
    sos_purpose: z.literal("registration"),
    sos_family_id: objectId,
    sos_kid_ids: z.string().regex(/^[a-f0-9]{24}(,[a-f0-9]{24}){0,9}$/),
    sos_promo: z.enum(["0", "1"]),
  }),
  // Parent pay-up covering an item's funding gap (Phase 5/6 locks the item).
  z.object({
    sos_v: version,
    sos_purpose: z.literal("payup"),
    sos_kid_id: objectId,
    sos_family_id: objectId,
    sos_wish_list_item_id: objectId,
  }),
]);

export type PaymentMetadata = z.infer<typeof paymentMetadataSchema>;
export type PaymentPurpose = PaymentMetadata["sos_purpose"];

/** Distributive Omit, so each purpose keeps its own required fields. */
type WithoutVersion<T> = T extends unknown ? Omit<T, "sos_v"> : never;

/** Build the metadata object for stripe.paymentIntents.create({ metadata }). */
export function buildPaymentMetadata(input: WithoutVersion<PaymentMetadata>): Record<string, string> {
  // Parse (not just cast) so a bad id fails HERE, at creation, not silently in the webhook.
  const parsed = paymentMetadataSchema.parse({ ...input, sos_v: PAYMENT_METADATA_VERSION });
  return Object.fromEntries(
    Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"),
  );
}

/** Read metadata from a Stripe object. null = not a Spirit of Santa payment (or malformed). */
export function parsePaymentMetadata(
  metadata: Record<string, string> | null | undefined,
): PaymentMetadata | null {
  const result = paymentMetadataSchema.safeParse(metadata ?? {});
  return result.success ? result.data : null;
}
