/**
 * GET /api/cron/money: the DAILY MONEY JOB (Phase 5). Lives in the FAMILY app because that app
 * already holds every payment secret (Stripe, Twilio, email) and the Stripe webhook; the store app
 * keeps only its sign-up cleanup cron (moved 2026-11-06: the store has no Stripe key, and copying
 * money secrets into more projects widens the blast radius).
 * Each part checks the season itself and does nothing when it isn't its time, IN ORDER:
 *  0. Address key check (owner 2026-12-15): store this site's one-way ADDRESS_ENCRYPTION_KEY code; admin Settings
 *     compares it with admin's own (different = admin can't read saved addresses). Never the key.
 *  1. Split held donation pools (only while frozen, fee set). Daily runs share late gifts too.
 *  2. Switch off expired pay-later text links (Phase 5 slice 4b), BEFORE the season end.
 *     Then wish lists (Phase 6): lock EVERY fully funded item (secured; held until the December ship window) and SPEND their magic (ledger
 *     "spend", Phase 8); sweep unallocated
 *     points; drop-off when pay-up ends (Dec 4, after the split landed: unfinished gifts drop off, points → Spirit of Santa); then email each store its new gifts to set aside / ready to ship (needs STORE_APP_URL);
 *     then retry failed "gift on its way" parent emails (needs FAMILY_APP_URL); finish "deliver, then delete"
 *     account deletions whose gifts arrived (Phase 8); delete addresses no gift needs;
 *     Phase 7: each parent's daily summary (magic + deeds) and the season reminders (email only).
 *     Then, on the 1st of a month and once when the December pay-up ends: email admins the gifts to order (monthly order,
 *     owner 2026-12-26, docs/plans/monthly-order.md).
 *  2b. Snap a Gift (S5), before the wish-list lock: close photo requests that waited too long (or everything once the
 *     season froze), then retry priced ones waiting for Christmas Magic (only while open). A gift added here is
 *     fully funded at once, so the lock step right after secures it the same day.
 *  3. Season end (Jan 1, while the new season waits in "resetting"; run EARLY, right after the split):
 *     unshared donation money retained, every kid's unspent points reset to 0 with a ledger row.
 *  4. Email tax receipts still waiting (receipts switched on, gift on/after the start day). Just before it (owner
 *     2026-12-15): make the missing receipt rows for gifts an admin RELEASED from a check (Payment.receiptWanted;
 *     admin has no Stripe key, so it can't ask Stripe for the donor's email). 20 a run, 30 s budget; the send step
 *     right after emails them the same day. FIRST of the three (owner 2026-12-15): ask Stripe again for donors whose
 *     email was missing when their receipt row was made (refillDonorDetails: a failed or empty Stripe read; capped at
 *     MAX_LOOKUP_ATTEMPTS tries, 20 rows a run, 30 s budget), so a fixed row goes out with the same send step.
 *  5. News subscribers (2026-11-12): retry contacts Resend didn't accept yet (25 a day, spaced; never fails the job).
 *  5b. Snap a Gift S7 (after the address purge): privacy clean-up (purgePhotoGiftData): requests past their purge date
 *     deleted (backup for the TTL index), sent gifts' requests dated (+30 days), private gift items whose request is
 *     gone deleted / scrubbed, unused seller pictures deleted (incl. erased children's, from PendingFileDelete notes).
 *     Picture deletes have a 60 s budget and a 10 s deadline each (S7 review): a hung Blob store can't starve the rest.
 *  5b2. "Request from Santa": web page requests no parent answered are closed, closed ones past their date deleted.
 *  5c. Deed helpers H1 (after the money steps, 60 s budget): expire good-deed offers/requests whose time is over and
 *     delete closed ones past their 90-day purge date (privacy). Rows left by the budget wait for tomorrow.
 *  5d. Elf Shop (owner 2026-12-22), Jan 1 – Mar 31 like the partner catalogue copy: last season's PUBLIC Elf Shop items
 *     are copied into the new season once (copyElfShopCatalog: shared + flagged-hidden ones; never private photo gifts,
 *     never un-shared ones; idempotent). So the shop stays year to year.
 *  6. Elf Shop SOFT PRICES (owner 2026-12-25, docs/plans/soft-prices.md): the price check (runPriceChecks). First the
 *     items a child is waiting on (the gifts on the order list have their own nightly job: /api/cron/prices); at most
 *     SOFT_PRICE_LOOKUPS_PER_RUN paid page reads and a 90 s budget. The price follows the HIGHEST validated retailer
 *     offer + the admin's buffer, at most 20% from the last admin-confirmed price; beyond that (or with no valid
 *     offer) the item is hidden for the admin and its old price stays. A fully funded gift never changes.
 *     Runs after the catalog copy: never crowds out the rest.
 * Called by Vercel Cron (apps/family/vercel.json) with `Authorization: Bearer <CRON_SECRET>`;
 * anyone else gets 401 (one shared check: lib/cron-auth.ts). Vercel Hobby: up to 100 cron jobs per project, each at
 * most once a day, run "within the scheduled UTC hour" (docs/vendor/web-push.md §7). The family app has two: this one
 * and /api/cron/reminders (good-deed reminders, ~4 pm Central); the store keeps its purge-signups job.
 */
import { cronAuthorized } from "@/lib/cron-auth";
import { refillDonorDetails, sendPendingReceipts } from "@repo/payments/receipts";
import { backfillWantedReceipts } from "@repo/payments/donation-review";
import { finalizeClosingFamilies } from "@repo/families/erase";
import { expirePayLaterLinks } from "@repo/deeds/pay-later";
import { expireOffers } from "@repo/deeds/offers";
import { flaggedSeasonResets, runSeasonReset } from "@repo/payments/season-end";
import { runDonationSplit } from "@repo/payments/split";
import { recordFamilyAddressKeyCheck } from "@repo/payments/settings";
import { copyElfShopCatalog, copyLastSeasonCatalog } from "@repo/stores/catalog-rollover";
import { lockFundedItems, sweepAllocations } from "@repo/wishlists/engine";
import { sendOrderReminder } from "@repo/wishlists/order-list";
import { closeUnfunded } from "@repo/wishlists/payup";
import { sendFamilyDigests, sendSeasonReminders } from "@repo/families/digest";
import { syncPendingNews } from "@repo/auth/news";
import { expirePhotoGifts, retryReadyPhotoGifts } from "@repo/families/photo-gift-admin";
import { runPriceChecks } from "@repo/families/soft-price";
import { purgePhotoGiftData } from "@repo/families/photo-gift-cleanup";
import { cleanUpPageRequests } from "@repo/families/page-request-cleanup";
import { lockedNotBoughtCount, purgeUnneededAddresses, sendFamilyNotices, sendStoreDigests } from "@repo/wishlists/fulfilment";

/**
 * Up to 5 minutes (Vercel Fluid compute; check the project's plan limit). The split credits kids in
 * resumable batches, so even a timeout only delays the rest to the next run or an admin "Split now".
 */
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  // Constant-time compare; refuse entirely if no secret is configured (lib/cron-auth.ts).
  if (!cronAuthorized(request)) return new Response("Unauthorized", { status: 401 });

  // IN ORDER (review 2026-11-06): the split first, because it also finishes any interrupted run;
  // only then the season end (which refuses while a split is still crediting kids). One failing
  // must not skip the others.
  const settle = async <T>(job: () => Promise<T>): Promise<PromiseSettledResult<T>> => {
    try {
      return { status: "fulfilled", value: await job() };
    } catch (reason) {
      // Production: error TYPE only (messages can hold connection details). Development: the full
      // stack, so a failing job can actually be diagnosed.
      const dev = process.env.NODE_ENV !== "production";
      console.error("[cron] job failed:", reason instanceof Error ? (dev ? reason.stack : reason.name) : "unknown");
      return { status: "rejected", reason };
    }
  };
  // Address key check (owner 2026-12-15): leave this site's ONE-WAY key code for admin Settings to compare (never the
  // key). First and tiny; nothing depends on it. A missing/malformed key fails here, loudly.
  const addressKey = await settle(() => recordFamilyAddressKeyCheck());
  const split = await settle(() => runDonationSplit({ trigger: "cron" }));
  // Expired pay-later links off BEFORE the season end, so none is payable after points reset.
  const payLater = await settle(() => expirePayLaterLinks());
  // Year-round calendar: on Jan 1 the whole family site waits in "resetting" until this finishes, so it runs
  // EARLY (right after the split it depends on). It only zeroes unspent (available) magic; the wish-list steps
  // below work on escrow, so the order is safe.
  const seasonEnd = await settle(() => runSeasonReset());
  // Snap a Gift S5: expire first (a request past its time must not be added by the retry), then retry.
  const photoGifts = await settle(async () => ({ expire: await expirePhotoGifts(), retry: await retryReadyPhotoGifts() }));
  // Wish lists: every fully funded gift → locked + magic spent (year-round, owner 2026-11-07); then a safety sweep of unallocated points.
  // Then the drop-off once pay-up is over (Dec 4; waits for the split): unfinished gifts drop off, their points go to Spirit of Santa.
  const wishLists = await settle(async () => ({ locked: await lockFundedItems(), sweep: await sweepAllocations(), closed: await closeUnfunded() }));
  // After locking, so gifts locked today are in today's "ready to ship" email.
  const storeOrders = await settle(() => sendStoreDigests());
  // Monthly order: also after locking. The final December list waits until the drop-off is really finished.
  const orders = await settle(() => sendOrderReminder(new Date(), { payUpSettled: wishLists.status === "fulfilled" && !wishLists.value.closed.waitingForSplit }));
  // "Your gift is on its way" emails that failed when the admin sent the gift (retry, 14 days).
  const familyNotices = await settle(() => sendFamilyNotices());
  // "Deliver, then delete" (Phase 8): AFTER the delivery emails (they need the closing family's contact), delete
  // closing families whose gifts all arrived, or that reached their deadline.
  const closing = await settle(() => finalizeClosingFamilies());
  const flaggedResets = await settle(() => flaggedSeasonResets());
  // Delivery addresses are kept only while a gift is on its way (data minimisation).
  const addresses = await settle(() => purgeUnneededAddresses());
  // Snap a Gift S7 (data minimisation, privacy promise): old photo requests deleted (TTL backup), sent gifts' requests
  // dated for deletion, unused seller pictures of archived private items deleted. Bounded (PHOTO_GIFT_PURGE_PER_RUN).
  const snapPurge = await settle(() => purgePhotoGiftData());
  const pageRequests = await settle(() => cleanUpPageRequests());
  // Good-deed offers/requests (deed helpers H1): close the ones whose time is over (30 days after their day, the season
  // close, or a request never email-confirmed in 48 h) and delete closed ones past their 90-day purge date (privacy).
  // AFTER the money steps (review H1): Dec 26 closes every open offer at once (one transaction each); with its 60 s
  // budget it can't delay the Jan 1 reset or the wish-list lock. Nothing depends on it, and leftovers wait a day
  // already hidden from every read (expiresAt / status filters).
  const deedOffers = await settle(() => expireOffers());
  // Phase 7: parents' daily summary (magic + deeds thanked) and season reminders (email only).
  const digests = await settle(() => sendFamilyDigests());
  const reminders = await settle(() => sendSeasonReminders());
  // Donor emails Stripe couldn't give when the receipt row was made (outage, network error): ask again FIRST, so a
  // row fixed here is "pending" before the send step below and the donor gets the receipt today.
  const donorLookups = await settle(() => refillDonorDetails());
  // Released gifts first (receiptWanted), so the receipt rows it makes go out with the send right after it.
  const releasedReceipts = await settle(() => backfillWantedReceipts());
  const receipts = await settle(() => sendPendingReceipts({ limit: 50 }));
  // News list: rows Resend refused earlier (it was down / rate-limited). A row that fails again just waits for tomorrow.
  const news = await settle(() => syncPendingNews(25));
  // Rows Resend refused 10 times (e.g. an address it rejects) need a human: loud every day, like parked gifts.
  const newsStuck = news.status === "fulfilled" && news.value.stuck > 0;
  // LAST (review 2026-11-07: never crowd out the money steps): Jan 1 – Mar 31, copy last season's active store
  // items into the new season, store by store within a time budget (idempotent; a no-op the rest of the year).
  const catalog = await settle(() => copyLastSeasonCatalog());
  // Same window (owner 2026-12-22): the Elf Shop's public items stay year to year. Once per year (a marker on the
  // house store), then one small read per run. BEFORE the re-check below, so that re-check sees the new season's items.
  const elfShop = await settle(() => copyElfShopCatalog());
  // Elf Shop soft prices (after everything else: optional work with a 90 s budget): the price check (paid AI page
  // reads, capped per run). A hidden item is the job WORKING (the admin reviews it on /shop), not a failure.
  const favorites = await settle(() => runPriceChecks(new Date(), { only: "funding" }));
  // Owner 2026-12-25 (margin watch): Elf Shop gifts secured long ago and still not bought. A count, no personal data.
  const lockedNotBought = await settle(() => lockedNotBoughtCount());
  const result = {
    // The 8-character one-way code (safe to log; see sealKeyFingerprint), so it can also be compared in Vercel logs.
    addressKey: addressKey.status === "fulfilled" ? addressKey.value.code : "failed",
    split: split.status === "fulfilled" ? split.value : "failed",
    seasonEnd: seasonEnd.status === "fulfilled" ? seasonEnd.value : "failed",
    payLater: payLater.status === "fulfilled" ? payLater.value : "failed",
    deedOffers: deedOffers.status === "fulfilled" ? deedOffers.value : "failed",
    wishLists: wishLists.status === "fulfilled" ? wishLists.value : "failed",
    photoGifts: photoGifts.status === "fulfilled" ? photoGifts.value : "failed",
    storeOrders: storeOrders.status === "fulfilled" ? storeOrders.value : "failed",
    orders: orders.status === "fulfilled" ? orders.value : "failed",
    catalog: catalog.status === "fulfilled" ? catalog.value : "failed",
    elfShop: elfShop.status === "fulfilled" ? elfShop.value : "failed",
    familyNotices: familyNotices.status === "fulfilled" ? familyNotices.value : "failed",
    closingFamilies: closing.status === "fulfilled" ? closing.value : "failed",
    // Ended seasons whose reset flagged kids an admin has not marked handled yet (years only, no personal data).
    seasonResetFlagged: flaggedResets.status === "fulfilled" ? flaggedResets.value : "failed",
    addressesPurged: addresses.status === "fulfilled" ? addresses.value : "failed",
    snapPurge: snapPurge.status === "fulfilled" ? snapPurge.value : "failed",
    pageRequests: pageRequests.status === "fulfilled" ? pageRequests.value : "failed",
    digests: digests.status === "fulfilled" ? digests.value : "failed",
    reminders: reminders.status === "fulfilled" ? reminders.value : "failed",
    donorLookups: donorLookups.status === "fulfilled" ? donorLookups.value : "failed",
    releasedReceipts: releasedReceipts.status === "fulfilled" ? releasedReceipts.value : "failed",
    receipts: receipts.status === "fulfilled" ? receipts.value : "failed",
    news: news.status === "fulfilled" ? news.value : "failed",
    favorites: favorites.status === "fulfilled" ? favorites.value : "failed",
    lockedNotBought: lockedNotBought.status === "fulfilled" ? lockedNotBought.value : "failed",
  };
  // MARGIN WATCH (owner 2026-12-25), loud in the log every day it is true, never a reason to fail the job:
  //  - gifts secured more than N days ago and still not bought (the retailer's price can drift above what was funded);
  //  - Elf Shop gifts HELD at the end of pay-up because their price is not settled (a human should look at /shop);
  //  - held gifts that had to be dropped when the season closed (should never happen: it means nobody looked).
  const heldForPrice = wishLists.status === "fulfilled" ? wishLists.value.closed.heldForPrice : 0;
  const droppedWhileHeld = wishLists.status === "fulfilled" ? wishLists.value.closed.droppedWhileHeld : 0;
  const notBought = lockedNotBought.status === "fulfilled" ? lockedNotBought.value.count : 0;
  if (notBought > 0 || heldForPrice > 0 || droppedWhileHeld > 0) console.error("[cron] MARGIN WATCH (Elf Shop)", JSON.stringify({ lockedNotBought: notBought, olderThanDays: lockedNotBought.status === "fulfilled" ? lockedNotBought.value.days : null, heldForPrice, droppedWhileHeld }));
  // A digest that ran but couldn't email some stores also counts as failed (it never throws per store).
  const digestFailed = storeOrders.status === "fulfilled" && storeOrders.value.failed > 0;
  const ordersFailed = orders.status === "fulfilled" && typeof orders.value === "object" && orders.value.failed > 0;
  const noticesFailed = familyNotices.status === "fulfilled" && familyNotices.value.failed > 0;
  // waitingForSplit: pay-up is over by the calendar but the community share-out never landed (fee missing?). Loud daily.
  const closeFailed = wishLists.status === "fulfilled" && (wishLists.value.closed.failed > 0 || wishLists.value.closed.waitingForSplit);
  // S7: a seller picture that couldn't be deleted is retried tomorrow, but stays loud until it works (privacy promise).
  // Review: an erased child's file (erasedFiles) counts the same, and a path outside its store folder ("foreign": never
  // deleted by us, the audit row has the path) is loud once so a human deletes it by hand. `incomplete` (time budget
  // used up) is NOT a failure: tomorrow continues.
  const snapFiles = snapPurge.status === "fulfilled" ? snapPurge.value : null;
  const photoFailed =
    (photoGifts.status === "fulfilled" && (photoGifts.value.expire.failed > 0 || photoGifts.value.retry.failed > 0)) ||
    (!!snapFiles && snapFiles.pictures.failed + snapFiles.pictures.foreign + snapFiles.erasedFiles.failed + snapFiles.erasedFiles.foreign > 0);
  const lockFailed = wishLists.status === "fulfilled" && wishLists.value.locked.failed > 0;
  const closingFailed = closing.status === "fulfilled" && closing.value.failed > 0;
  // The Jan 1 reset ran but didn't finish, or finished with kids flagged for an admin: the family site may be
  // waiting in "resetting". Loud every day until fixed (admin /season has "Run the season reset now").
  const resetStuck =
    (seasonEnd.status === "fulfilled" && seasonEnd.value.ok && !seasonEnd.value.done) ||
    // STORED flag, not this run's result: loud every day until an admin marks it handled (admin /donations).
    flaggedResets.status === "rejected" ||
    (flaggedResets.status === "fulfilled" && flaggedResets.value.length > 0);
  // Gifts PARKED for a human (bad data at lock or at the Dec 25 close) keep failing the job EVERY day until fixed:
  // their magic is neither spent nor forfeited, so it must never sit there quietly past the season (Phase 8 review).
  const parked = wishLists.status === "fulfilled" && (wishLists.value.locked.needsAttention > 0 || wishLists.value.closed.needsAttention > 0);
  const parentEmailsFailed = (digests.status === "fulfilled" && digests.value.failed > 0) ||
    (reminders.status === "fulfilled" && [reminders.value.cutoff, reminders.value.payUp].some((r) => r !== "notTime" && r.failed > 0));
  // Deed offers: a row that failed to expire is retried tomorrow, but stays loud until it works (privacy: purge dates).
  const offersFailed = deedOffers.status === "fulfilled" && deedOffers.value.failed > 0;
  // A released gift whose receipt row couldn't be made keeps its flag (retried tomorrow) but is loud until it works:
  // a donor is owed that receipt. `incomplete` (time budget) is not a failure.
  const releasedReceiptsFailed = releasedReceipts.status === "fulfilled" && releasedReceipts.value.failed > 0;
  // Donor lookups: a row error is retried tomorrow but loud until it works; a row that used its LAST try today
  // (gaveUp) is loud that day so an admin looks (Stripe dashboard, or "Retry failed receipts"). Rows already at the
  // cap are reported every day in the JSON (`stopped`) and on admin /donations, but don't fail the job again.
  const donorLookupsFailed = donorLookups.status === "fulfilled" && (donorLookups.value.failed > 0 || donorLookups.value.gaveUp > 0);
  // Privacy dates again: a web page request that failed to close keeps the job loud until it works.
  const pageRequestsFailed = pageRequests.status === "fulfilled" && pageRequests.value.failed > 0;
  const failed = pageRequestsFailed || donorLookupsFailed || releasedReceiptsFailed || offersFailed || newsStuck || digestFailed || ordersFailed || noticesFailed || closeFailed || lockFailed || photoFailed || parked || closingFailed || resetStuck || parentEmailsFailed || [addressKey, split, seasonEnd, catalog, payLater, deedOffers, photoGifts, wishLists, storeOrders, orders, familyNotices, closing, addresses, snapPurge, pageRequests, digests, reminders, donorLookups, releasedReceipts, receipts, news, elfShop, favorites].some((r) => r.status === "rejected");
  if (failed) {
    console.error("[cron] money job partly failed", JSON.stringify({ addressKey: addressKey.status, split: split.status, seasonEnd: seasonEnd.status, catalog: catalog.status, elfShop: elfShop.status, payLater: payLater.status, deedOffers: deedOffers.status, photoGifts: photoGifts.status, wishLists: wishLists.status, storeOrders: storeOrders.status, orders: orders.status, ordersFailed, familyNotices: familyNotices.status, closing: closing.status, addresses: addresses.status, snapPurge: snapPurge.status, pageRequests: pageRequests.status, pageRequestsFailed, digests: digests.status, reminders: reminders.status, donorLookups: donorLookups.status, releasedReceipts: releasedReceipts.status, receipts: receipts.status, news: news.status, favorites: favorites.status, offersFailed, newsStuck, digestFailed, noticesFailed, closeFailed, lockFailed, photoFailed, parked, closingFailed, resetStuck, parentEmailsFailed, releasedReceiptsFailed, donorLookupsFailed }));
    return Response.json(result, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
  console.info("[cron] donations", JSON.stringify(result)); // totals/counts only, no personal data
  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}
