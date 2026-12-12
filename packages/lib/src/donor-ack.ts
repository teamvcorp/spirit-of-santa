/**
 * DONOR ACKNOWLEDGMENT (owner 2026-11-18, docs/plans/founding-partners.md slice 4).
 *
 * Before any donation is paid, the donor ticks a box saying what the gift is for and that they get nothing in
 * return (the wording lives in apps/family/messages Community.ack, EN + ES). We record WHICH wording they saw
 * (this version) on the Payment, the same pattern as PARENT_CONSENT_VERSION / SMS_CONSENT_VERSION.
 *
 * NEVER reuse a version string: bump it whenever the text changes (old payments keep the version they saw).
 *
 * Receipts: a donation receipt needs a recorded acknowledgment. Gifts paid BEFORE this shipped have none and keep
 * the old behaviour (they still get their receipt): DONOR_ACK_REQUIRED_FROM is a day comfortably after the
 * release, so a checkout opened just before the release (open for up to 23.5 h) still gets its receipt.
 */
import type { DonationDesignation } from "./donations.ts";
import { startOfDayInZone } from "./season.ts";

/**
 * Which of the two wordings the donor saw (owner 2026-12-12; Community.ack is one ICU select on this):
 *  - general = "whole program": the gift is UNRESTRICTED (Spirit of Santa decides: children's presents or running
 *    the program);
 *  - kids = "kids near me" and store gifts: the 2026-11-18 sentence (Christmas Magic for children's presents).
 */
export const DONOR_ACK_KINDS = ["general", "kids"] as const;
export type DonorAckKind = (typeof DONOR_ACK_KINDS)[number];

/**
 * History:
 *  - "donor-ack-2026-11-18" = first wording (approved by the owner 2026-11-18). Every gift until 2026-12-12.
 *  - "donor-ack-2026-12-12g" / "donor-ack-2026-12-12k" = the box depends on the donor's choice (owner 2026-12-12):
 *    g = the general (unrestricted) wording, k = the kids wording. One version PER wording (review 2026-12-12), so
 *    the Payment records exactly which sentence the donor agreed to. (A plain "donor-ack-2026-12-12" was only used
 *    on the unpushed branch's test data; never reuse it.)
 */
export const DONOR_ACK_VERSIONS: Record<DonorAckKind, string> = {
  general: "donor-ack-2026-12-12g",
  kids: "donor-ack-2026-12-12k",
};

/** Kept for older imports (E2E scripts): the kids wording, which is also what store gifts show. */
export const DONOR_ACK_VERSION = DONOR_ACK_VERSIONS.kids;

/** Stripe metadata / form value shape for any version (old versions must still parse in the webhook). */
export const DONOR_ACK_VERSION_PATTERN = /^donor-ack-\d{4}-\d{2}-\d{2}[a-z]?$/;

/** THE rule: which wording goes with a gift's designation (an unrestricted gift says so; every other one is for kids). */
export function donorAckKindFor(designation: DonationDesignation): DonorAckKind {
  return designation === "general" ? "general" : "kids";
}

/**
 * Webhook side: does the recorded version fit the gift's designation? Only CURRENT versions carry a kind; older ones
 * (2026-11-18, before there were two wordings) are fine for any gift. A current version of the OTHER wording means
 * the donor agreed to a different sentence than what the gift is: held for an admin.
 */
export function ackFitsDesignation(version: string | undefined, designation: DonationDesignation): boolean {
  if (!version) return true; // a missing ack is handled by the receipt rule (ackAllowsReceipt), not here
  const kind = (Object.keys(DONOR_ACK_VERSIONS) as DonorAckKind[]).find((k) => DONOR_ACK_VERSIONS[k] === version);
  return kind === undefined || kind === donorAckKindFor(designation);
}

/** Central-Time calendar day from which a donation receipt REQUIRES the acknowledgment. */
export const DONOR_ACK_REQUIRED_FROM = "2026-11-20";

/**
 * May this donation get a receipt, as far as the acknowledgment goes?
 * Yes when the donor's acknowledgment was recorded, or the gift is older than the rule.
 */
export function ackAllowsReceipt(gift: { donorAck?: { version?: string | null } | null; donatedAt: Date }): boolean {
  if (gift.donorAck?.version && DONOR_ACK_VERSION_PATTERN.test(gift.donorAck.version)) return true;
  return gift.donatedAt.getTime() < startOfDayInZone(DONOR_ACK_REQUIRED_FROM).getTime();
}
