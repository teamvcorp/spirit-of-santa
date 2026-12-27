/**
 * Family rules shared by server and UI. CLIENT-SAFE.
 */

/**
 * Version of the parental consent text + Children's Privacy Notice a parent agrees to at sign-up
 * (family app /register and /privacy). Bump whenever that wording changes; each Family records
 * the version it accepted. The owner removed the public "DRAFT" labels on 2026-11-07; the lawyer review is still
 * open (docs/legal/lawyer-packet.md): any wording it changes gets a NEW version (and the re-consent step first).
 */
// NEVER reuse a version string: a family's stored consent.version must identify ONE exact wording.
// History: 2026-11-05-draft (first) · 2026-11-06-draft (+ text-message & visitor sections, fd24a91) ·
// 2026-11-06b-draft (+ delivery address, missed at Phase 6 slice 4b, + "Christmas Magic" wording).
// 2026-11-07-draft ("deliver, then delete": what is kept for delivery when an account is deleted).
// 2026-11-07b-draft (year-round season: gifts held to December, so delivery data kept until Jan 31 after that Christmas).
// 2026-11-07c (DRAFT label removed by the owner; ready-made thank-you notes the parent approves). NOTE: the Spanish
// audit fixes landed while the version still read 2026-11-07b-draft, so families stored with 07b-draft may have seen
// the pre-audit Spanish text (no real families existed then).
// 2026-12-05 (Snap a Gift S7): new /privacy section "Snap a Gift" (child-taken product photos sent once to Anthropic,
// never stored; what is kept + retention; Kids' favorites totals only). PENDING LAWYER REVIEW (lawyer-packet §5c).
// There is still no forced re-consent for THIS version (lawyer-packet §1.4): the feature itself is gated by its own
// per-child opt-in, PHOTO_GIFTS_CONSENT_VERSION (@repo/lib/photo-gifts), which IS enforced.
// 2026-12-05b (S7 review): the "Snap a Gift" retention now says the buying details (retailer, link, seller's picture)
// go with the request, and that a gift's name and price stay in the child's gift history like every gift.
// 2026-12-09 (deed helpers H5): new /privacy section "Good-deed helpers and requests" (helpers see display names only,
// the parent approves every deed, public requests reach the parent only after an email confirm, the place is
// parent-only, sharing a child's link is ON by default, retention). It is about children, so this notice changes.
// PENDING LAWYER REVIEW (lawyer-packet §5d). Still NO forced re-accept (§1.4): new families record this version.
// Families that accepted an older version keep that record (re-consent: Phase 8).
// 2026-12-21 (good-deed reminders): new /privacy section "Reminders on the phone" (a parent turns them on per phone and
// per child; the notification shows only the child's display name, possibly on a lock screen; delivered encrypted by
// the phone's own push service; what is kept per phone and for how long). PENDING LAWYER REVIEW (lawyer-packet §5e).
// Still NO forced re-accept (§1.4): the feature itself is off until a parent turns it on for a phone.
export const PARENT_CONSENT_VERSION = "2026-12-21";

/**
 * Version of the WHOLE /privacy page (bump with any change). Separate from PARENT_CONSENT_VERSION
 * (what parents agreed to about their children): the visitor + text-message sections added
 * 2026-11-06 don't change anything parents agreed to (review 2026-11-06).
 */
// c (2026-11-07): "deliver, then delete" retention when an account is deleted with a paid gift on its way.
// d (2026-11-07b): year-round season (delivery data kept until Jan 31 after that Christmas).
// e (2026-11-07c): DRAFT label removed (owner); Spanish audit fixes; thank-you notes (public section).
// f (2026-11-12): "News emails" section (opt-in news list kept by Resend; adults only).
// g (2026-12-05, Snap a Gift S7): "Snap a Gift" section. PENDING LAWYER REVIEW (docs/legal/lawyer-packet.md §5c).
// h (2026-12-05b, S7 review): "Snap a Gift" retention: buying details deleted with the request; gift name + price stay
// in the child's gift history. PENDING LAWYER REVIEW.
// i (2026-12-09, deed helpers H5): "Good-deed helpers and requests" section + the news section names helpers and people
// who ask. PENDING LAWYER REVIEW (lawyer-packet §5d).
// j (2026-12-12, year-round /donate): the visitors section says the donation page may SUGGEST a ZIP code (family
// account, or approximate location from our hosting provider's IP lookup) and only uses it if the donor keeps it for a
// "kids near me" gift. Not about children, so PARENT_CONSENT_VERSION is unchanged. PENDING LAWYER REVIEW (§4b).
// k (2026-12-21, good-deed reminders on the phone): "Reminders on the phone" section + "share" names the phone's push
// service (Apple/Google/Mozilla/Microsoft, encrypted). About children (their display name on a lock screen), so
// PARENT_CONSENT_VERSION changes too. PENDING LAWYER REVIEW (lawyer-packet §5e).
export const PRIVACY_VERSION = "2026-12-27"; // 2026-12-27: "Snap a Gift" also describes the browser add-on (owner: may go live before the lawyer). 2026-12-26 (docs/plans/snap-simple.md): "Snap a Gift" section rewritten: no pictures and no AI reading them; barcode number or a link the parent approves (PENDING LAWYER REVIEW; owner: may go live before)

/** Terms of Service version shown on /terms (bump with any change). */
export const TERMS_VERSION = "2026-12-26"; // 2026-12-26: "Snap a Gift" section: barcode or link instead of a picture (docs/plans/snap-simple.md; display-only) · 2026-12-25b (barcode match, docs/plans/upc-match.md Part B): "Snap a Gift" section: "Our team checks every request" is replaced by "Our team checks every product before it goes in the Elf Shop or on a wish list. A picture of a product that is already in the Elf Shop can put that present on the wish list without a new check", and recalls are checked "before we approve a present or add it to the Elf Shop" (main already shipped "2026-12-25", so changed text needs a new value; PENDING LAWYER REVIEW §5h; display-only: the number is only printed on /terms, nobody is asked to accept again) · 2026-12-25: ONE version for everything below that ships together (soft prices + gift wrapping + their review fixes; main last used 2026-12-12). SET IT TO THE REAL RELEASE DATE AT PUSH TIME if that is not 2026-12-25. · 2026-12-25 (owner decision, surprises): "Christmas Magic" section: one sentence, "A surprise gift is always wrapped and always includes the wrapping, whatever that choice is" (PENDING LAWYER REVIEW §5g; display-only) · 2026-12-25 (review fixes): "Snap a Gift" section: the sentence "before you pay in December we check the price first" is replaced by the frozen rule (from the December freeze on, what an unfinished present needs can go down but never up); PENDING LAWYER REVIEW §5f; display-only · 2026-12-25 (same day, gift wrapping fee): "Christmas Magic" section: the rate no longer "covers gift wrapping"; wrapping is an optional service a parent switches on / off, a little more Christmas Magic per gift until it is fully funded (owner; PENDING LAWYER REVIEW §5g; display-only) · 2026-12-25: "Snap a Gift" section: the price of a present Spirit of Santa buys (snapped or Elf Shop) follows the retailer's price until the present is fully funded, is checked again before it is secured and before a pay-up payment, and never changes after (owner soft prices; PENDING LAWYER REVIEW §5f; display-only version, no re-accept) · 2026-12-12: "Community donations" now taken all year in two kinds (whole program = unrestricted, no fee; kids near me = that ZIP, as before); ZIP gifts from the freeze date on are kept for NEXT Christmas's share-out (owner; PENDING LAWYER REVIEW §4b; display-only version, no re-accept) · 2026-12-09: "Good-deed helpers and requests" section (18+, safe public places, never contact a child, no background checks; PENDING LAWYER REVIEW §5d) · 2026-11-06b: "Christmas Magic" · 2026-11-07: season section · 2026-11-07b: DRAFT label removed, Spanish fixes · 2026-11-08: what the rate covers + surprise gift payments · 2026-12-05: "Snap a Gift" section (banned categories, SoS buys + holds, substitutes, no cash refunds; PENDING LAWYER REVIEW)

/**
 * Pay-later text consent (registered with the carriers, docs/vendor/twilio.md). Stored with each
 * consent record (slice 4b). SMS_CONSENT_SHA256 pins the exact wording per language (first 16 hex
 * of SHA-256 of messages PayLater.consent): the i18n test FAILS if the wording changes without a
 * new version + hash (and the carriers must be told about new wording).
 */
// Bumped 2026-11-06b: brand renamed "Spirit O Santa" → "Spirit of Santa" in the consent text (carriers told).
export const SMS_CONSENT_VERSION = "sms-2026-11-06b";
export const SMS_CONSENT_SHA256: Record<"en" | "es", string> = { en: "8e1214175ce66a11", es: "c834cdd8acee6f31" };

/** Daily Naughty/Nice vote values: ONE list for the model, the form schema and the service. */
export const KID_VOTES = ["nice", "naughty"] as const;
export type KidVoteValue = (typeof KID_VOTES)[number];
