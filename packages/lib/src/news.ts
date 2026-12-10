/**
 * News emails (owner 2026-11-12): opted-in ADULTS get Spirit of Santa news broadcasts, sent from the Resend
 * dashboard. CLIENT-SAFE (no secrets): shared by the forms and the server.
 */

/**
 * Version of the opt-in wording people tick ("News.optIn" in the family messages). Stored on every
 * NewsSubscription as proof of what they agreed to. NEVER reuse a version string: bump it whenever that
 * wording changes (both languages).
 */
export const NEWS_CONSENT_VERSION = "2026-11-12";

/** After this many failed Resend tries the daily job stops retrying a row and reports it (a human looks). */
export const NEWS_MAX_SYNC_ATTEMPTS = 10;

/**
 * Deed helpers H2 (owner 2026-12-09): the PRE-TICKED box on the helper accept page, "We'll also send you Spirit of
 * Santa news. Unsubscribe any time with one click." (family messages "Helpers.accept.news"). Its own version string
 * because the wording differs from the public form's NEWS_CONSENT_VERSION (never reuse a version: see above).
 */
export const HELPER_NEWS_CONSENT_VERSION = "2026-12-09-helper";

/**
 * Deed helpers H3: the PRE-TICKED box on the public "Ask for a good deed" form (family messages "DeedRequest.news",
 * same owner wording as the helper box, but a different page and context, so its own version). Stored on the request
 * when ticked and used when the requester clicks the confirm link (that click proves the address = double opt-in).
 */
export const REQUESTER_NEWS_CONSENT_VERSION = "2026-12-09-requester";
