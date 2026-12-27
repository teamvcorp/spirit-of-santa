/**
 * Business limits from SpiritOfSanta.md. CLIENT-SAFE (the UI needs them for hints and
 * form validation), but the SERVER must enforce every one of them again; client checks are
 * only for UX.
 */

/** Max items a store may list per season. */
export const STORE_ITEM_LIMIT = 50;

/**
 * Per-child registration fee ($5, in cents): the card payment that verifies parental consent
 * (COPPA, user decision 2026-11-05). Platform revenue, not points. With the family promo code the
 * family pays it once (first child) and further children are free.
 */
export const REGISTRATION_FEE_CENTS = 500;

/** A deed's QR code works for this many days (single use). */
export const DEED_QR_DAYS = 14;
/** Deeds one child can record per day (abuse cap). */
export const MAX_DEEDS_PER_KID_PER_DAY = 10;

/** Kids per family (a sanity cap: also bounds the $5 registrations one card pays for). */
export const MAX_KIDS_PER_FAMILY = 10;
/** Kids are under 18: birth year between (this year - 17) and this year. */
export const MAX_KID_AGE_YEARS = 17;

/**
 * A replacement for an admin-hidden item (added any time of year) stays editable by the OWNER for this many days
 * after it is created, so a photo can be added and mistakes fixed outside Jan 1 - Mar 31 (review 2026-11-07).
 */
export const REPLACEMENT_EDIT_DAYS = 14;

/** Adding a wish-list item needs at least this many AVAILABLE centipoints (1 point; roadmap). */
export const MIN_CENTIPOINTS_TO_ADD_ITEM = 100;

/**
 * Pay-up (owner 2026-11-07, year-round season): giving closes at the freeze date (Dec 1); then, right after the
 * community donations are shared out, parents have this many days (Dec 1-3) to pay what a gift still misses.
 * Gifts still unfinished after that drop off. Counted from the freeze date, so admin-set dates work.
 */
export const PAY_UP_DAYS = 3;

/** Stripe's smallest card charge (USD). A pay-up below it is charged this; extra points go to the kid. */
export const MIN_STRIPE_CHARGE_CENTS = 50;

/**
 * Twilio pay-later SMS links expire after this many days. REGISTERED with the carriers as "7 days" in the
 * consent wording (messages PayLater.consent, docs/vendor/twilio.md): changing it means re-registering.
 */
export const PAY_LATER_LINK_DAYS = 7;

/** Tip buttons on the community QR page ($5 / $10 / $25; "Other" is free entry). */
export const TIP_PRESETS_CENTS = [500, 1000, 2500] as const;

/**
 * Bounds for a free-entry tip. Stripe's USD minimum is $0.50.
 * The max is a fraud / fat-finger guard. ASSUMPTION: $1,000; adjust in admin later if needed.
 */
export const MIN_TIP_CENTS = 100;
export const MAX_TIP_CENTS = 100_000;

/**
 * Community donations (/donate, Phase 5 slice 2): preset buttons and free-entry bounds. Bigger
 * than tips (businesses give). ASSUMPTION: $5–$50,000 (fat-finger/fraud guard); larger gifts can
 * be arranged with an admin. The webhook re-checks the same bounds.
 */
export const DONATION_PRESETS_CENTS = [2500, 5000, 10_000, 25_000] as const;
export const MIN_DONATION_CENTS = 500;
export const MAX_DONATION_CENTS = 5_000_000;
/**
 * Founding partner fee (owner 2026-11-18, docs/plans/founding-partners.md slice 2): a BUSINESS payment, never a
 * donation. The owner's figure is $50,000; admin types it per store. Upper bound = typo guard only.
 */
export const MAX_PARTNER_FEE_CENTS = 100_000_000;
export const PARTNER_FEE_METHODS = ["check", "ach", "wire", "card"] as const;
export type PartnerFeeMethod = (typeof PARTNER_FEE_METHODS)[number];
/**
 * STORE CHRISTMAS MAGIC GIFTS (founding partners slice 3, owner 2026-11-18): a store giving AS ITSELF through its
 * single-use gift link. $50,000 is a RECOMMENDATION, not a cap, so these gifts get their own upper bound: the most
 * one card payment can be at Stripe ($999,999.99), as a typo/fraud guard. Big gifts are better by check/ACH/wire
 * (recorded by admin). The public /donate cap (MAX_DONATION_CENTS) is unchanged for anonymous gifts.
 */
export const MAX_STORE_GIFT_CENTS = 99_999_999;
/** Buttons on the store gift form; the first is pre-selected ("$50,000 recommended"). */
export const STORE_GIFT_PRESETS_CENTS = [5_000_000, 10_000_000, 25_000_000] as const;
/** Highest platform fee an admin can set on donation pools (basis points: 3000 = 30%). */
export const MAX_DONATION_FEE_BPS = 3000;
/**
 * Tax receipts (owner 2026-12-15): how many times the family daily job asks Stripe again for a donor's email when it
 * was missing when the receipt row was made (Stripe briefly down, network error...). WHY a cap: one Stripe read per
 * row per day is cheap, but a row Stripe will NEVER have an email for (a test event, a session without one) must not
 * be asked about forever. 10 daily tries cover any real outage; after that the row is reported (cron + admin page)
 * and an admin's "Retry failed receipts" starts another 10. Not a secret: the admin page shows it.
 */
export const MAX_LOOKUP_ATTEMPTS = 10;

/**
 * Stripe Checkout lifetime bounds (expires_at): at least 30 minutes (we use 31 so a session about
 * to expire is refused) and strictly under 24 hours (we use 23.5). Shared by tips, donations, bonus.
 */
export const MIN_CHECKOUT_MS = 31 * 60_000;
export const MAX_CHECKOUT_MS = 23.5 * 3_600_000;

/** Send the "full funding needed" push when an item reaches this funding percentage. */
export const FULL_FUNDING_ALERT_PERCENT = 90;

// ── Snap a Gift (owner 2026-12-05, docs/plans/photo-gifts.md) ─────────────────────────────────────────────────────
// No platform MAXIMUM price on purpose (owner): a parent may set an optional per-child cap (Kid.photoGiftMaxCents).
/**
 * Money behind Christmas Magic counts toward a photo gift only once its payment is this many days old (and was not
 * refunded or disputed): Spirit of Santa BUYS photo gifts itself, so it must never spend money a card can still
 * claw back in the first days (owner rule "money already received").
 */
export const PHOTO_GIFT_CREDIT_HOLD_DAYS = 7;
/** Added on top of the retailer's price + tax/shipping (basis points: 1000 = 10%), so small price rises are covered. */
export const PHOTO_GIFT_BUFFER_BPS = 1000;
/** On order day, Spirit of Santa absorbs a price rise up to this much (cents); above it → substitute / restore. */
export const PHOTO_GIFT_ABSORB_CENTS = 1000;
/** A child may have at most this many photo requests waiting at once (each also takes a wish-list slot). */
export const PHOTO_GIFT_MAX_OPEN_PER_KID = 2;
/** Barcodes a child / family / internet address may send per day (abuse, and the free barcode lookups are limited). */
export const PHOTO_GIFT_PER_KID_DAY = 3;
export const PHOTO_GIFT_PER_FAMILY_DAY = 10;
export const PHOTO_GIFT_PER_IP_DAY = 20;
/**
 * A retailer listing (price) older than this MAY be re-priced by the admin by hand. Since soft prices (2026-12-25) it
 * no longer blocks an add: the funding check (SOFT_PRICE_FUNDING_FRESH_HOURS) validates the price when the gift funds.
 */
export const PHOTO_GIFT_LISTING_DAYS = 14;
/**
 * Rejected / expired / cancelled requests are purged this many days after they close; an ADDED request this many days
 * after its gift was sent to the family (S7). Shown in the Privacy Policy + the parent's notice (never hard-coded there).
 */
export const PHOTO_GIFT_RETENTION_DAYS = 30;
/** S7 clean-up (daily money cron): at most this many requests / pictures handled per step per run (the rest tomorrow). */
export const PHOTO_GIFT_PURGE_PER_RUN = 200;
/**
 * S7 review: one stored-picture delete may take at most this long. Why: @vercel/blob's del() retries 5xx/network errors
 * up to 10 times with exponential backoff (minutes), which could outlast the money cron's 300 s and starve every later
 * step. A delete that runs out of time counts as FAILED and is retried by tomorrow's run (the reference is kept).
 */
export const PHOTO_GIFT_FILE_DELETE_TIMEOUT_MS = 10_000;
/** S7 review: total time the daily clean-up may spend on picture deletes per run (like recheckFavorites' budget). */
export const PHOTO_GIFT_PURGE_BUDGET_MS = 60_000;
/**
 * S7 review: time a parent's "delete child / account" request may spend deleting seller pictures right after the commit.
 * Short on purpose (the parent is waiting); whatever is left stays queued and the daily clean-up deletes it.
 */
export const PHOTO_GIFT_ERASE_FILE_BUDGET_MS = 5_000;
/**
 * Last snap day = this many days BEFORE the season's freeze date (owner default "Nov 15" with the Dec 1 freeze), so
 * Spirit of Santa can buy the gift and have it at the warehouse before the December ship window. Relative to the
 * freeze date on purpose: if an admin moves the freeze, the last snap day (and the ship window) move with it.
 */
export const PHOTO_GIFT_SNAP_CLOSE_DAYS_BEFORE_FREEZE = 16;
/**
 * S5 expiry (daily job): a request still waiting for the ELVES (pending_admin) or for the PARENT's Yes (pending_parent)
 * this many days closes as "expired" and frees the child's wish-list slot. The parent gets the usual short note.
 */
export const PHOTO_GIFT_PENDING_DAYS = 14;
/**
 * S5 expiry: an approved gift still waiting for enough BACKED Christmas Magic (ready_needs_magic) this many days after
 * the admin priced it closes as "expired" (the retailer price is stale by then and the slot is freed).
 */
export const PHOTO_GIFT_READY_DAYS = 30;
/** S5 "Find it" (Claude web search, real cost): per admin per hour, and for the whole site per day. */
export const PHOTO_GIFT_FIND_PER_ADMIN_HOUR = 20;
export const PHOTO_GIFT_FIND_PER_DAY = 100;
/** A search that never reported back (the server stopped) may be started again after this many minutes (one takes up to 4). */
export const PHOTO_GIFT_FIND_STUCK_MINUTES = 10;
/**
 * Barcode lookups at UPCitemdb (docs/vendor/upcitemdb.md): its free plan allows 100 a day, so we stop at 90. One
 * lookup per request (the answer is stored on the request). 5 s and one attempt: "Find it" never waits long for it.
 */
export const UPC_LOOKUP_PER_DAY = 90;
/** Their free plan allows 6 lookups a minute and extends the block when a caller keeps asking: we stop at 5. */
export const UPC_LOOKUP_PER_MINUTE = 5;
export const UPC_LOOKUP_TIMEOUT_MS = 5_000;
/**
 * S5 review: the admin's "no CPSC recall found" check must be from today or the last this-many days (season time
 * zone) when they approve. Older = check again (recalls are announced every week).
 */
export const PHOTO_GIFT_RECALL_CHECK_DAYS = 7;
/** S5 seller picture download: total time allowed (milliseconds) before we give up (admin can retry or skip it). */
export const PHOTO_GIFT_IMAGE_TIMEOUT_MS = 10_000;
/**
 * S6 Kids' favorites (owner 2026-12-05): "Wished by N kids" is shown only from this many DISTINCT children up. Below
 * it a total could point at one family ("wished by 1 kid" next to a product your neighbour's child asked for), so
 * nothing is shown at all. Totals only, never who.
 */
export const PHOTO_GIFT_FAVORITE_MIN_COUNT = 5;
/**
 * S6 Kids' favorites stock. Spirit of Santa buys each one online when it locks, so there is no real shelf stock; the
 * engine still reserves one unit per secured gift (its normal rule), so a large number keeps that rule harmless.
 * Reset to this on every admin price check.
 */
export const FAVORITE_STOCK = 10_000;
/**
 * S6 daily price/stock re-check of PUBLIC house items: an item whose last check is older than this many days is
 * looked at again (web fetch of its own product page). Half of PHOTO_GIFT_LISTING_DAYS, so one failed day still leaves
 * room before the add gate refuses a stale price.
 */
export const FAVORITE_RECHECK_DAYS = 7;
/** S6 re-check cost cap: at most this many product pages per daily run (each is one paid AI call with a web fetch). */
export const FAVORITE_RECHECK_PER_RUN = 20;
/** S6 re-check: this many failed fetches IN A ROW hide the item (one failure may be a hiccup; two is a pattern). */
export const FAVORITE_RECHECK_MAX_FAILS = 2;
// ── Elf Shop SOFT PRICES (owner 2026-12-25, docs/plans/soft-prices.md) ───────────────────────────────────────────────
/** Retailer offers one Elf Shop item may hold (each is one paid page read per check, so this bounds the cost per item). */
export const SOFT_PRICE_MAX_OFFERS = 4;
/**
 * Rule 4: a re-check may move our price by at most this much (basis points: 2000 = 20%) from the last ADMIN-confirmed
 * price without a human. Further = the item is hidden for the admin and the old price stays.
 */
export const SOFT_PRICE_AUTO_MOVE_BPS = 2000;
/**
 * Rule 7 "funding freshness": a gift may only become fully funded (secured) on a price validated within this many
 * hours. 36, not 24, on purpose: the check job runs once a day, so an item checked by yesterday's run is still fresh
 * until today's run has had its turn (24 would leave a gap every day just before the job).
 * It is ALSO the cost rule: however many children fund the same item, an item validated inside this window is not
 * looked up again, so paid lookups grow with ITEMS, never with children.
 */
export const SOFT_PRICE_FUNDING_FRESH_HOURS = 36;
// (Review 2026-12-26: SOFT_PRICE_PAYUP_FRESH_HOURS and SOFT_PRICE_NO_RISE_HOURS_BEFORE_PAYUP_END are gone. The FROZEN
// RULE replaced both: from the freeze date on, the amount an existing unfinished gift needs never goes up, so pay-up
// charges the stored amount with no page read and no "last 24 hours" special case. docs/plans/soft-prices.md.)
/**
 * Cost cap per check run: at most this many OFFER page reads (each one paid AI call with a web fetch). Priority
 * (funding) checks are served first; routine re-checks get what is left, and never more than FAVORITE_RECHECK_PER_RUN items.
 */
export const SOFT_PRICE_LOOKUPS_PER_RUN = 60;
/**
 * The nightly order-price job (family /api/cron/prices, three runs a night): items checked at the same time. Five keeps the
 * AI account's per-minute limit far away; more would only turn into "busy" answers.
 */
export const ORDER_CHECK_PARALLEL = 5;
/** Its time budget per run (the route may run 300 s). */
export const ORDER_CHECK_BUDGET_MS = 240_000;
/** A gift whose check ended in "try again" is not tried again the same night: two failures must be two different days. */
export const ORDER_CHECK_RETRY_HOURS = 20;
/** Whole-site daily cap on "Check prices now" (the admin's button; each check reads up to SOFT_PRICE_MAX_OFFERS pages). */
export const SOFT_PRICE_INLINE_CHECKS_PER_DAY = 300;
/**
 * Buffer on top of the highest validated offer UNTIL an admin chooses one (PlatformSettings.priceBuffer, admin
 * Settings): 10% and no minimum, exactly what every Elf Shop price was computed with before soft prices, so nothing
 * is re-priced by the deploy itself. Only the settings reader uses these (getPriceBuffer); no price reads them directly.
 */
export const SOFT_PRICE_BUFFER_DEFAULT_BPS = 1000;
export const SOFT_PRICE_BUFFER_DEFAULT_MIN_CENTS = 0;
/** Bounds for the admin's buffer (a typo guard both ways: 0% would remove the cushion, 60% would overprice every gift). */
export const SOFT_PRICE_BUFFER_MIN_BPS = 300;
export const SOFT_PRICE_BUFFER_MAX_BPS = 5000;
export const SOFT_PRICE_BUFFER_MAX_MIN_CENTS = 5000;
/**
 * Margin watch: an Elf Shop gift locked this many days ago and still not bought is counted by the daily job (loud in
 * its log) and marked on the admin "to buy" list. The time between "locked" and "bought" is when a retailer's price
 * can move against us: a locked gift keeps its price, always.
 * 35 since 2026-12-26 (was 14): we shop once a month, so only a gift that missed a monthly order is late.
 */
export const LOCKED_NOT_BOUGHT_ALERT_DAYS = 35;

/**
 * GIFT WRAPPING FEE (owner 2026-12-25): what one wrapped gift adds to the amount it needs, in cents, until an admin
 * chooses another amount on /settings (PlatformSettings.giftWrapCents). 0 there = wrapping is not offered.
 * The maximum is a typo guard ($20.00): "300" typed as "3000" would add $30 to every unfinished gift.
 */
export const GIFT_WRAP_DEFAULT_CENTS = 300;
export const GIFT_WRAP_MAX_CENTS = 2000;

/** S6 most-wished counts: how long the family gift browser may reuse a computed total (milliseconds). */
export const FAVORITE_COUNT_CACHE_MS = 2 * 60_000;

// ── Good-deed helpers + public deed requests (docs/plans/deed-helpers.md, owner 2026-12-09) ─────────────────────────
/** Trusted helpers (grandparents, neighbors, coaches) one family may have at once (any status except "off"). */
export const MAX_HELPERS_PER_FAMILY = 20;
/**
 * H2 review: helper actions that make a link (invite, "New invite link", "Switch back on") per family per day. Each may
 * email an address the parent TYPED with a name the parent typed, so without a cap one account could mail anyone
 * again and again (an email-bomb / spam relay through our sender). Real families need a handful.
 */
export const HELPER_LINKS_PER_FAMILY_PER_DAY = 20;
/** H2 review: invite emails to ONE address per day, across all families (the same abuse, spread over accounts). */
export const HELPER_INVITE_EMAILS_PER_ADDRESS_PER_DAY = 3;
/** Good deeds one helper may POST per day (season time zone). Abuse cap: a parent reviews each one by hand. */
export const DEED_OFFERS_PER_HELPER_PER_DAY = 5;
/** Public "Ask for a good deed" requests per child per day (spam cap on a link that may be shared on social media). */
export const DEED_REQUESTS_PER_KID_PER_DAY = 5;
/** Public requests from one email address per day, across all children (spam cap). */
export const DEED_REQUESTS_PER_EMAIL_PER_DAY = 3;
/** An open offer/request closes ("expired") this many days after its proposed day, or at the season's close if sooner. */
export const DEED_OFFER_EXPIRY_DAYS = 30;
/** A proposed day may be at most this many days ahead (keeps the parent queue about real, near plans). */
export const DEED_OFFER_MAX_DAYS_AHEAD = 60;
/**
 * Privacy: a CLOSED offer (declined / done / expired / cancelled) is deleted this many days after it closed (TTL
 * index `purgeAt`, plus the daily job as a backup). Goes into the Privacy Policy as an ICU value (H5), never typed.
 */
export const DEED_OFFER_PURGE_DAYS = 90;
/**
 * Privacy (H5): a helper the parent switched off (or who stopped) is DELETED this many days after `offAt` (name, email,
 * children), by the daily expireOffers step. Same span as a closed offer: the helper's own offers were all closed at
 * the switch-off, so they are deleted around the same time. Goes into the Privacy Policy as an ICU value, never typed.
 */
export const FAMILY_HELPER_PURGE_DAYS = 90;
/** Most switched-off helpers the daily job deletes per run (the rest tomorrow; also bounded by the job's time budget). */
export const FAMILY_HELPER_PURGE_PER_RUN = 200;
/** A public request must have its email confirmed within this many hours, or it expires unseen by the parent. */
export const DEED_REQUEST_CONFIRM_HOURS = 48;
/** Text lengths (characters). "Other" deed text matches Deed.customDescription. */
export const DEED_OFFER_TEXT_MAX = 280;
/** Where the deed would happen: shown to the PARENT only, never on a child's or a public page. */
export const DEED_OFFER_WHERE_MAX = 120;
/** A helper's name as the parent typed it (shown to the parent's children as "from <name>"). */
export const HELPER_NAME_MAX = 40;
/** A public requester's name (parent only). */
export const REQUESTER_NAME_MAX = 60;
/** Children one offer may name (a helper may pick several of the family's kids): at most a whole family. */
export const DEED_OFFER_MAX_KIDS = MAX_KIDS_PER_FAMILY;

// ── Good-deed reminders on the phone (web push, docs/plans/deed-reminders.md, owner 2026-12-21) ─────────────────────
/** Phones/tablets one family may turn reminders on for (a few parents' phones + a child's tablet; abuse cap). */
export const PUSH_DEVICES_PER_FAMILY = 10;
/** After the approval notification: a reminder every this many days (owner: "every 2 days")... */
export const DEED_REMINDER_EVERY_DAYS = 2;
/** ...at most this many (owner: "at most 3 reminders"), plus one on the offer's last day. */
export const DEED_REMINDERS_MAX = 3;
/** How long a push service may hold a notification for a phone that is off (RFC 8030 TTL, seconds): 12 hours. */
export const PUSH_TTL_SECONDS = 12 * 3600;
/** A phone whose push service failed this many times IN A ROW is removed (404/410 = removed at once). */
export const PUSH_FAIL_LIMIT = 5;
/** "Send a test" presses per family per hour (each one makes a request to Apple/Google/...). */
export const PUSH_TESTS_PER_HOUR = 5;
/** Reminders are only sent between these hours, Central time (9 am – 8 pm): never at night, whatever the schedule. */
export const REMINDER_DAY_START_HOUR = 9;
export const REMINDER_DAY_END_HOUR = 20;
/**
 * The daily reminder job walks the FAMILIES THAT HAVE A PHONE (never every open offer: a big pile of offers for children
 * without phones must not crowd out the ones with phones), this many families per page, starting at a random family
 * each run so no family is always last. It stops at the time budget and says `incomplete`; the rest wait for tomorrow.
 */
export const DEED_REMINDER_FAMILIES_PER_PAGE = 100;
export const DEED_REMINDER_BUDGET_MS = 60_000;
/** Per push request in the daily job / right after a parent's Yes (a slow push service never holds the parent's page). */
export const PUSH_SEND_TIMEOUT_MS = 5_000;

/**
 * /donate teaser (owner 2026-12-25): "every $100 is a new family supported". A plain way to SHOW what gifts add up
 * to: an estimate for the page, never a rule about where one gift goes (the split and the designations decide that).
 */
export const FAMILY_CHRISTMAS_CENTS = 10_000;

// ── "Request from Santa": browser extension + "Paste a link" (docs/plans/browser-extension.md) ──────────────────────
/** A request no parent answered closes after this many days (counted like PHOTO_GIFT_PENDING_DAYS)... */
export const PAGE_REQUEST_WAITING_DAYS = 14;
/** ...and any closed request (approved, declined, expired, cancelled) is deleted this many days later (privacy). */
export const PAGE_REQUEST_RETENTION_DAYS = 30;
/** Links a child may have waiting for the parent at once, and links sent per day (child, family, internet address). */
export const PAGE_REQUEST_MAX_WAITING = 5;
export const PAGE_REQUEST_PER_KID_DAY = 10;
export const PAGE_REQUEST_PER_FAMILY_DAY = 20;
export const PAGE_REQUEST_PER_IP_DAY = 60;
/** Most requests the daily job closes per run; the rest wait for tomorrow. */
export const PAGE_REQUEST_JOB_LIMIT = 500;
/** A linked browser that isn't used for this long is deleted (the parent can link it again). */
export const EXTENSION_DEVICE_IDLE_DAYS = 90;
export const EXTENSION_DEVICES_PER_FAMILY = 5;
/** One-time link code, signing challenge and token of the add-on. */
export const EXTENSION_CODE_MINUTES = 10;
export const EXTENSION_CHALLENGE_SECONDS = 120;
export const EXTENSION_TOKEN_MINUTES = 10;
/** Codes a parent may make per hour; WRONG codes per network in 15 minutes; sign-ins of add-ons per network and hour. */
export const EXTENSION_CODES_PER_HOUR = 10;
export const EXTENSION_LINK_TRIES = 5;
export const EXTENSION_AUTH_PER_IP_HOUR = 300;
