/**
 * Snap a Gift, ADMIN side + the daily job (S5, docs/plans/photo-gifts.md). SERVER-ONLY.
 *
 * The callers check the role: every admin function here takes `adminId` and MUST only be reached after
 * requireRole("admin") (the /photo-gifts page AND each Server Action). The parent's Yes/No is behind the PIN (caller).
 *
 * Life cycle (every move is a compare-and-set on the OLD status inside a transaction + one audit row):
 *   pending_admin ─Approve (exact)──▶ ready_needs_magic ─covered─▶ added   (auto-add, parent email)
 *   pending_admin ─Approve (close)──▶ pending_parent ─Yes─▶ ready_needs_magic ─▶ added
 *                                               └─No──▶ rejected (parent_declined)
 *   any open ─Reject (admin reason)──▶ rejected (parent note + daily email; the CHILD sees nothing)
 *   ready_needs_magic ─over the parent's max / season shut─▶ rejected (over_parent_max / season_closed)
 *   any open ─waited too long / season froze─▶ expired (daily job)
 *
 * EARLY SNAPS (owner 2026-12-25, docs/plans/snap-early-open.md): a child may snap from Dec 26 for NEXT Christmas
 * (PhotoGiftRequest.seasonYear = next year). The elves can price those in the closed week, but NOTHING is added to a
 * wish list before that season is open: tryAddReady answers "parked" (the request stays ready_needs_magic; no engine
 * call, no money read), and the ordinary daily retry adds it once the season is open. Every money rule (price
 * freshness, the parent's max, slots, backed Christmas Magic, opt-in, kill switch) is therefore checked AT ADD TIME by
 * the engine, never at parking time. The pure rules live in @repo/lib/photo-gifts (snapApprovalMode,
 * snapSeasonPending, oldestLiveSnapYear, snapExpiryCutoff).
 *
 * Why approval first moves the request and only THEN adds: the private Item and the admin's listing must be saved
 * (committed) before the wish-list engine can add the gift in its OWN transaction. The add then re-reads the request
 * (the gate: status ready_needs_magic + this request's item + the parent's CURRENT opt-in + the kill switch) inside
 * that transaction, so the auto-add, the daily retry and the parent's Yes all pass the SAME check.
 *
 * Money rules: the price is computed HERE from admin-typed cents (soft-price adminPrice); the AI's price is only a hint
 * shown to the admin. The engine refuses unless BACKED Christmas Magic covers the whole price (it is then secured).
 */
import "server-only";
import { z } from "zod";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { hitRateLimit } from "@repo/auth/rate-limit";
import { fakeLookupUpc, lookupUpc, type UpcLookup } from "./upc-lookup.ts";
import { AuditLog, connectDb, Family, Item, Kid, PhotoGiftRequest, trusted, User, withTransaction, type DbSession } from "@repo/db";
import { sendEmail } from "@repo/email";
import { localizePath } from "@repo/i18n/paths";
import { normalizeObjectId } from "@repo/lib/ids";
import {
  PHOTO_GIFT_AUTO_FIND_AT_ONCE,
  PHOTO_GIFT_FIND_PER_ADMIN_HOUR,
  PHOTO_GIFT_FIND_PER_DAY,
  PHOTO_GIFT_FIND_STUCK_MINUTES,
  UPC_LOOKUP_PER_DAY,
  UPC_LOOKUP_PER_MINUTE,
  PHOTO_GIFT_LISTING_DAYS,
  PHOTO_GIFT_PENDING_DAYS,
  PHOTO_GIFT_READY_DAYS,
  PHOTO_GIFT_RETENTION_DAYS,
} from "@repo/lib/limits";
import { DEFAULT_LOCALE, isLocale, type Locale } from "@repo/lib/locales";
import {
  ADMIN_REJECT_REASONS,
  approvePhotoGiftSchema,
  buyFromStoreSchema,
  hasCurrentSnapConsent,
  isListingStale,
  newestLiveSnapYear,
  oldestLiveSnapYear,
  PHOTO_GIFT_OPEN_STATUSES,
  productKey as productKeyOf,
  recallCheckIsRecent,
  snapApprovalMode,
  snapClockStart,
  snapExpiryCutoff,
  snapSeasonPending,
  type FindCandidate,
  type PhotoAiFields,
  type PhotoGiftRejectReason,
  type PhotoGiftStatus,
  type RetailerId,
  type SnapConsentRecord,
} from "@repo/lib/photo-gifts";
import { calendarDateIn, isoDay } from "@repo/lib/season";
import { DAY_MS } from "@repo/lib/time";
import { getPriceBuffer, photoGiftsSwitchOn } from "@repo/payments/settings";
import { shopAddSeason } from "@repo/stores/elf-shop-carry";
import { getHouseStoreId } from "@repo/stores/house-store";
import { getSeasonState } from "@repo/stores/season";
import { familyAppOrigin } from "@repo/stores/urls";
import { fakeVisionAllowed, findProduct, type VisionMessagesClient } from "@repo/vision";
import { barcodeOnlyUpc, checkedBarcode } from "@repo/lib/photo-gifts";
import { backedAvailableCentipoints } from "@repo/wishlists/backing";
import { giftWrapCentsNow } from "@repo/wishlists/wrap";
import { wrapCentsFor } from "@repo/lib/gift-cost";
import { addPhotoGift, type PhotoGiftAdded, type PhotoGiftGate } from "@repo/wishlists/engine";
import { dropPicture, FavoriteChanged, fetchSellerPicture, listingAgeGrade, shareApprovedInSession, type BarcodeOutcome, type PictureDeps, type ShareOutcome } from "./elf-shop.ts";
import { adminOffer, adminPrice, adminSoft, priceChanged } from "./soft-price.ts";

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 24 * HOUR_SECONDS;
const OPEN = () => trusted({ $in: [...PHOTO_GIFT_OPEN_STATUSES] });
const purgeAt = (now: Date) => new Date(now.getTime() + PHOTO_GIFT_RETENTION_DAYS * DAY_MS);
const daysAgo = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);

/** Thrown inside a transaction to roll it back when a compare-and-set found the request already moved on. */
class RequestChanged extends Error {}

type AiFields = { category: string; /** the AI's "may not be allowed" warning */ flag?: PhotoAiFields["flag"]; screenPhoto: boolean; brand: string; productName: string; visibleIdentifiers: string[]; ageGrade: string; confidence: string; /** checked barcode number, if the picture showed one */ upc?: string; /** barcode database's words (third-party hint) */ upcTitle?: string; upcBrand?: string; upcCheckedAt?: Date };
type ListingLite = {
  retailer?: RetailerId;
  listPriceCents?: number;
  taxShipCents?: number;
  priceCents?: number;
  exactMatch?: boolean;
  shareFavorite?: boolean;
  displayName?: string;
  displayNameEs?: string;
  capturedAt?: Date;
};
type SearchLite = { startedAt?: Date | null; at?: Date | null; outcome?: "ok" | "limit" | "busy" | "refused"; candidates?: FindCandidate[] | null };
/** The saved store search of one waiting request, for the admin page. "none" = never ran (the page starts it). */
export type SearchView = { state: "none" | "searching" | "done"; outcome: SearchLite["outcome"] | null; candidates: FindCandidate[] };
const stuckBefore = (now: Date) => new Date(now.getTime() - PHOTO_GIFT_FIND_STUCK_MINUTES * 60_000);
function searchView(s: SearchLite | null | undefined, now: Date): SearchView {
  const searching = !!s?.startedAt && new Date(s.startedAt) >= stuckBefore(now);
  return {
    state: searching ? "searching" : s?.at ? "done" : "none",
    outcome: s?.outcome ?? null,
    // Field by field: plain objects for the client form.
    candidates: (s?.candidates ?? []).map((c) => ({ retailer: c.retailer, url: c.url, title: c.title, priceCents: c.priceCents ?? null, imageUrl: c.imageUrl ?? null, inStock: c.inStock ?? null })),
  };
}
type RequestLite = {
  search?: SearchLite | null;
  _id: unknown;
  familyId: unknown;
  kidId: unknown;
  seasonYear: number;
  status: PhotoGiftStatus;
  ai: AiFields;
  listing?: ListingLite | null;
  itemId?: unknown;
  createdAt: Date;
};

// ── The queue ────────────────────────────────────────────────────────────────────────────────────────────────────

export type AdminQueueRow = {
  id: string;
  status: "pending_admin" | "pending_parent" | "ready_needs_magic";
  createdAt: Date;
  /**
   * Whole days since the child's snap (pending_admin) or since the admin priced it (the other two), counted like the
   * expiry clocks: never from before Jan 1 of the request's season (snapClockStart), so an early row shows 0 days in
   * the closed week instead of looking overdue.
   */
  ageDays: number;
  /**
   * Owner 2026-12-25: an early snap (sent from Dec 26 for NEXT Christmas) whose season is not open yet. The page marks
   * it "For next Christmas"; pricing it parks it, nothing is added before the season opens.
   */
  early: boolean;
  /**
   * The child's age at the Christmas the request is FOR (its season year − birth year; we only keep the birth year). Plan §7 / S5 review:
   * the queue shows the AGE, never a name. Names appear only after the gift is locked (to-buy list, sort label).
   */
  kidAge: number | null;
  /** The private item the current listing points at (a re-price must name it: compare-and-set against a stale tab). */
  itemId: string | null;
  /** The AI's checked fields (admin + parent only; never shown to the child). */
  ai: AiFields;
  /** The saved store search (waiting-for-the-elves rows). */
  search: SearchView;
  /**
   * BACKED Christmas Magic the child has right now (centipoints; what the engine will check). null for an EARLY row:
   * the only magic the child has then is last season's, which resets on Jan 1 and can never pay for this gift, so
   * showing it would mislead the admin (review fix 2026-12-25).
   */
  backedCentipoints: number | null;
  /**
   * The family's wrapping part of one gift right now, cents (0 = off / not offered). The gift is added only when the
   * BACKED Magic covers price + this (the engine's sum), so the "needs" line must show that sum (review 2026-12-26).
   */
  wrapCents: number;
  /** The parent's optional max for this child's photo gifts (cents), or null. */
  parentMaxCents: number | null;
  listing: { retailer: RetailerId | null; priceCents: number; listPriceCents: number; taxShipCents: number; title: string; titleEs: string; exactMatch: boolean; shareFavorite: boolean; capturedAt: Date | null; stale: boolean } | null;
  /** The barcode tick saved NOTHING at approval, and why (see BarcodeNote). null = no tick, or it was saved. */
  barcodeNote: BarcodeNote | null;
};

/**
 * The outcomes of the "save this barcode" tick where the admin ticked the box and NOTHING was saved (review
 * 2026-12-26). The approve form cannot say it: a successful approval moves the request out of "waiting for the
 * elves", so its form (and the note in its state) leaves the page at once. So the queue reads it back from the
 * approval's AUDIT row and shows it where the request went: the "waiting for a parent" / "waiting for Christmas
 * Magic" row, or "closed in the last 7 days". The audit row holds this ENUM only, never the barcode number.
 */
export const BARCODE_NOTES = ["skipped", "unshared", "kept", "taken"] as const;
export type BarcodeNote = (typeof BARCODE_NOTES)[number];
const isBarcodeNote = (v: unknown): v is BarcodeNote => typeof v === "string" && (BARCODE_NOTES as readonly string[]).includes(v);

/**
 * request id → why its barcode tick saved nothing, from the FIRST approval's audit row (a re-price never binds, so its
 * rows are skipped). One indexed read ({targetType, targetId, createdAt}); ids are our own ObjectIds (trusted $in).
 * A value that is not one of the four enum words (hand-edited data) is ignored, never shown.
 */
async function barcodeNotes(requestIds: string[]): Promise<Map<string, BarcodeNote>> {
  const out = new Map<string, BarcodeNote>();
  if (requestIds.length === 0) return out;
  const logs = await AuditLog.find({ targetType: "photo_gift_request", targetId: trusted({ $in: requestIds }), action: "photo_gift.approve" })
    .sort({ createdAt: -1 })
    .limit(BARCODE_NOTE_LOGS)
    .select("targetId details.barcodeBound details.reprice")
    .lean<{ targetId: unknown; details?: { barcodeBound?: unknown; reprice?: unknown } }[]>();
  for (const l of logs) {
    const id = String(l.targetId);
    if (l.details?.reprice !== true && isBarcodeNote(l.details?.barcodeBound) && !out.has(id)) out.set(id, l.details.barcodeBound);
  }
  return out;
}

const QUEUE_LIMIT = 100;
/** Approval audit rows read for the barcode notes: the rows on the page (≤ 2 × QUEUE_LIMIT), each with a few re-prices. */
const BARCODE_NOTE_LOGS = 1000;
const RECENT_DAYS = 7;

/** A request closed in the last RECENT_DAYS (so the admin sees where an approval or a reject ended up). */
export type AdminRecentRow = { id: string; status: "added" | "rejected" | "expired" | "cancelled"; reason: string | null; title: string; product: string; closedAt: Date; /** see AdminQueueRow.barcodeNote */ barcodeNote: BarcodeNote | null };

/**
 * Everything still open, for /photo-gifts: waiting for the elves (oldest first: first come, first served), then the
 * ones waiting for a parent's Yes, then the priced ones waiting for Christmas Magic.
 */
export async function adminPhotoGiftQueue(now = new Date()): Promise<{
  switchOn: boolean;
  seasonOpen: boolean;
  /** Closed week / Jan 1 reset wait: early snaps can be priced (parked); nothing can be added yet. */
  earlyWindow: boolean;
  rows: AdminQueueRow[];
  recent: AdminRecentRow[];
}> {
  await connectDb();
  const [switchOn, season] = [await photoGiftsSwitchOn(), await getSeasonState(now)];
  const reqs = await PhotoGiftRequest.find({ status: OPEN() })
    .sort({ createdAt: 1, _id: 1 })
    .limit(QUEUE_LIMIT * 3)
    .select("familyId kidId seasonYear status ai listing search itemId createdAt")
    .lean<RequestLite[]>();
  const order: Record<string, number> = { pending_admin: 0, pending_parent: 1, ready_needs_magic: 2 };
  reqs.sort((a, b) => order[a.status]! - order[b.status]! || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const rows = reqs.slice(0, QUEUE_LIMIT);
  const closed = await PhotoGiftRequest.find({ status: trusted({ $in: ["added", "rejected", "expired", "cancelled"] }), closedAt: trusted({ $gte: daysAgo(now, RECENT_DAYS) }) })
    .sort({ closedAt: -1 })
    .limit(QUEUE_LIMIT)
    .select("status rejectReason ai.brand ai.productName listing.displayName closedAt")
    .lean<{ _id: unknown; status: AdminRecentRow["status"]; rejectReason?: string; ai?: { brand?: string; productName?: string }; listing?: { displayName?: string }; closedAt: Date }[]>();
  const kidIds = [...new Set(rows.map((r) => String(r.kidId)))];
  // Data minimisation (plan §7, S5 review): birth year + the parent's max only. No first name, no family name.
  const kids = await Kid.find({ _id: trusted({ $in: kidIds }) }).select("birthYear photoGiftMaxCents").lean<{ _id: unknown; birthYear?: number; photoGiftMaxCents?: number | null }[]>();
  const kidBy = new Map(kids.map((k) => [String(k._id), k]));
  // Gift wrapping: each family's switch + the admin's fee (the same pure rule the engine uses).
  const wrapFee = await giftWrapCentsNow();
  const famIds = [...new Set(rows.map((r) => String(r.familyId)))];
  const fams = famIds.length === 0 ? [] : await Family.find({ _id: trusted({ $in: famIds }) }).select("giftWrap").lean<{ _id: unknown; giftWrap?: boolean | null }[]>();
  const wrapBy = new Map(fams.map((f) => [String(f._id), wrapCentsFor(f.giftWrap, wrapFee)]));
  // One read-only transaction per child: backedAvailableCentipoints reads the ledger + payments as one snapshot.
  // Only for children with a row of the CURRENT season: an early row never shows the figure (see backedCentipoints).
  const backed = new Map<string, number>();
  const backedKidIds = [...new Set(rows.filter((r) => !snapSeasonPending(r.seasonYear, season)).map((r) => String(r.kidId)))];
  for (const kidId of backedKidIds) backed.set(kidId, await withTransaction((s) => backedAvailableCentipoints(kidId, s, now)));
  // Barcode tick that saved nothing: read back for every row an approval already happened on (not the waiting ones).
  const notes = await barcodeNotes([...rows.filter((r) => r.status !== "pending_admin").map((r) => String(r._id)), ...closed.map((r) => String(r._id))]);
  return {
    switchOn,
    seasonOpen: season.phase === "open",
    earlyWindow: season.phase === "closed" || season.phase === "resetting",
    recent: closed.map((r) => ({
      id: String(r._id),
      status: r.status,
      reason: r.rejectReason ?? null,
      title: r.listing?.displayName ?? "",
      product: [r.ai?.brand, r.ai?.productName].filter(Boolean).join(" "),
      closedAt: new Date(r.closedAt),
      barcodeNote: notes.get(String(r._id)) ?? null,
    })),
    rows: rows.map((r): AdminQueueRow => {
      const l = r.listing;
      const captured = l?.capturedAt ? new Date(l.capturedAt) : null;
      const since = r.status === "pending_admin" || !captured ? new Date(r.createdAt) : captured;
      const birthYear = kidBy.get(String(r.kidId))?.birthYear;
      const early = snapSeasonPending(r.seasonYear, season);
      return {
        id: String(r._id),
        status: r.status as AdminQueueRow["status"],
        createdAt: new Date(r.createdAt),
        ageDays: Math.max(0, Math.floor((now.getTime() - snapClockStart(since, r.seasonYear).getTime()) / DAY_MS)),
        early,
        // The age at the Christmas the gift is FOR: an early snap is for next Christmas, when the child is a year older.
        kidAge: typeof birthYear === "number" ? Math.max(0, r.seasonYear - birthYear) : null,
        itemId: r.itemId ? String(r.itemId) : null,
        ai: { ...r.ai, brand: r.ai.brand ?? "", visibleIdentifiers: r.ai.visibleIdentifiers ?? [] },
        search: searchView(r.search, now),
        backedCentipoints: early ? null : (backed.get(String(r.kidId)) ?? 0),
        wrapCents: wrapBy.get(String(r.familyId)) ?? 0,
        parentMaxCents: kidBy.get(String(r.kidId))?.photoGiftMaxCents ?? null,
        listing:
          l && l.priceCents
            ? {
                retailer: l.retailer ?? null,
                priceCents: l.priceCents,
                listPriceCents: l.listPriceCents ?? 0,
                taxShipCents: l.taxShipCents ?? 0,
                title: l.displayName ?? "",
                titleEs: l.displayNameEs ?? "",
                exactMatch: !!l.exactMatch,
                shareFavorite: !!l.shareFavorite,
                capturedAt: captured,
                stale: isListingStale(captured, now),
              }
            : null,
        barcodeNote: notes.get(String(r._id)) ?? null,
      };
    }),
  };
}

// ── Find it (Claude web search on the retailer allowlist) ────────────────────────────────────────────────────────

/** `barcode`: what the barcode database said ("found" words / "notFound"), or absent when it wasn't or couldn't be asked. */
export type BarcodeSays = { title: string; brand: string } | "notFound";
export type FindResultView = { ok: true; candidates: FindCandidate[]; barcode?: BarcodeSays } | { ok: false; error: "notFound" | "limit" | "busy" | "refused" | "off"; barcode?: BarcodeSays };

/**
 * "Find it": ask Claude to look for the product on OUR retailers only. Sends PRODUCT WORDS ONLY (the AI fields we
 * stored), never a name, age, id or price. Rate-limited per admin per hour AND for the whole site per day (real cost),
 * counted before the call. Audited (outcome + counts, no URLs). The answers are SUGGESTIONS the admin checks.
 */
export type FindDeps = { client?: VisionMessagesClient; lookup?: (upc: string) => Promise<UpcLookup> };
export async function findForRequest(adminId: string, rawRequestId: string, deps: FindDeps = {}): Promise<FindResultView> {
  const id = normalizeObjectId(rawRequestId);
  const admin = normalizeObjectId(adminId);
  if (!id || !admin) return { ok: false, error: "notFound" };
  await connectDb();
  if (!(await photoGiftsSwitchOn())) return { ok: false, error: "off" };
  const req = await PhotoGiftRequest.findOne({ _id: id, status: "pending_admin" }).select("kidId ai").lean<Pick<RequestLite, "kidId" | "ai">>();
  if (!req) return { ok: false, error: "notFound" };
  // Both limits are counted on every try (a refused or failed lookup still cost an API call or could be a loop).
  if (!(await hitRateLimit(`snapfind:admin:${admin}`, PHOTO_GIFT_FIND_PER_ADMIN_HOUR, HOUR_SECONDS))) return { ok: false, error: "limit" };
  await PhotoGiftRequest.updateOne({ _id: id, status: "pending_admin" }, { $set: { "search.startedAt": new Date() } });
  return searchAndSave(id, admin, req, deps);
}

/**
 * The same search WITHOUT an admin's tap (owner 2026-12-26: "I would rather just confirm the store"): started right
 * after a snap is saved (family app, `after()`) and by the admin page for rows that never had one. Never throws.
 * One claim (compare-and-set on `search.startedAt`), so the two callers, or two open admin pages, never pay twice.
 * It runs ONCE per request: after any answer, also a failed one, only an admin's "Search again" runs it again.
 */
export async function autoSearchRequest(rawRequestId: string, deps: FindDeps = {}): Promise<void> {
  try {
    const id = normalizeObjectId(rawRequestId);
    if (!id) return;
    await connectDb();
    if (!(await photoGiftsSwitchOn())) return;
    const now = new Date();
    const req = await PhotoGiftRequest.findOneAndUpdate(
      // $not $gte = never started, or started so long ago that the server running it must be gone.
      { _id: id, status: "pending_admin", "search.at": null, "search.startedAt": trusted({ $not: { $gte: stuckBefore(now) } }) },
      { $set: { "search.startedAt": now } },
    )
      .select("kidId ai")
      .lean<Pick<RequestLite, "kidId" | "ai">>();
    if (req) await searchAndSave(id, null, req, deps);
  } catch (e) {
    console.error(`[photo-gifts] auto search failed: ${e instanceof Error ? e.constructor.name : typeof e}`);
  }
}

/** The admin page's part: which waiting rows still need their first search, a few at a time. */
export const rowsToSearch = (rows: Pick<AdminQueueRow, "id" | "status" | "search">[]): string[] => {
  const waiting = rows.filter((r) => r.status === "pending_admin");
  const running = waiting.filter((r) => r.search.state === "searching").length;
  return waiting.filter((r) => r.search.state === "none").slice(0, Math.max(0, PHOTO_GIFT_AUTO_FIND_AT_ONCE - running)).map((r) => r.id);
};

/** Run the search and KEEP its answer on the request, so nobody has to search twice. A failed one keeps older results. */
async function searchAndSave(id: string, admin: string | null, req: Pick<RequestLite, "kidId" | "ai">, deps: FindDeps): Promise<FindResultView> {
  let view: FindResultView = { ok: false, error: "busy" };
  try {
    view = await runSearch(id, admin, req, deps);
    return view;
  } finally {
    const outcome = view.ok ? "ok" : view.error;
    await PhotoGiftRequest.updateOne(
      { _id: id, status: "pending_admin" },
      { $set: { "search.at": new Date(), "search.outcome": outcome, ...(view.ok ? { "search.candidates": view.candidates } : {}) }, $unset: { "search.startedAt": 1 } },
      { runValidators: true },
    );
  }
}

async function runSearch(id: string, admin: string | null, req: Pick<RequestLite, "kidId" | "ai">, { client, lookup }: FindDeps): Promise<FindResultView> {
  if (!(await hitRateLimit("snapfind:all", PHOTO_GIFT_FIND_PER_DAY, DAY_SECONDS))) return { ok: false, error: "limit" };
  // Barcode database first (owner 2026-12-25): ONE lookup per request, its answer kept on the request. Only the number
  // goes out. Its words are a third-party HINT: shown to the admin, and given to the AI search as data. For a
  // barcode-only picture (no name read) they replace the "UPC <number>" placeholder in the search.
  let barcode: BarcodeSays | undefined;
  let upcOutcome: string | undefined;
  if (req.ai.upc) {
    if (req.ai.upcCheckedAt) barcode = req.ai.upcTitle ? { title: req.ai.upcTitle, brand: req.ai.upcBrand ?? "" } : "notFound";
    // Two guards: their burst rule (6 a minute, and a block grows if we keep asking) and our daily stop before theirs.
    else if ((await hitRateLimit("upclookup:minute", UPC_LOOKUP_PER_MINUTE, 60)) && (await hitRateLimit("upclookup:all", UPC_LOOKUP_PER_DAY, DAY_SECONDS))) {
      const l = await (lookup ?? (fakeVisionAllowed() ? fakeLookupUpc : lookupUpc))(req.ai.upc);
      upcOutcome = l.kind;
      if (l.kind !== "unavailable") {
        barcode = l.kind === "found" ? { title: l.title, brand: l.brand } : "notFound";
        await PhotoGiftRequest.updateOne({ _id: id }, { $set: { "ai.upcCheckedAt": new Date(), ...(l.kind === "found" ? { "ai.upcTitle": l.title, "ai.upcBrand": l.brand } : {}) } });
      }
    } else upcOutcome = "limit";
  }
  const known = typeof barcode === "object" ? barcode : null;
  const nameless = barcodeOnlyUpc(req.ai.productName) !== null;
  let view: FindResultView;
  let details: Record<string, unknown>;
  try {
    const r = await findProduct(
      {
        // The database's words are used ONLY when the picture gave no name at all; otherwise the box's own words stand.
        brand: nameless && known ? known.brand : (req.ai.brand ?? ""),
        productName: nameless && known ? known.title : req.ai.productName,
        visibleIdentifiers: req.ai.visibleIdentifiers ?? [],
        ageGrade: req.ai.ageGrade as never,
        ...(req.ai.upc ? { upc: req.ai.upc } : {}),
      },
      { client },
    );
    if (r.kind === "ok") {
      view = { ok: true, candidates: r.candidates, ...(barcode ? { barcode } : {}) };
      details = { kidId: String(req.kidId), outcome: "ok", count: r.candidates.length, dropped: r.dropped, resumes: r.resumes, searches: r.searches, ...(upcOutcome ? { upcLookup: upcOutcome } : {}) };
    } else {
      view = { ok: false, error: r.kind, ...(barcode ? { barcode } : {}) };
      details = { kidId: String(req.kidId), outcome: r.kind, ...(upcOutcome ? { upcLookup: upcOutcome } : {}) };
    }
  } catch {
    // A stored field that no longer passes the query check (shouldn't happen: same limits). Nothing was sent.
    view = { ok: false, error: "busy", ...(barcode ? { barcode } : {}) };
    details = { kidId: String(req.kidId), outcome: "invalid_query" };
  }
  await AuditLog.create({ ...(admin ? { actorUserId: admin } : {}), action: "photo_gift.find", targetType: "photo_gift_request", targetId: id, details: { ...details, auto: !admin } });
  return view;
}

// ── Approve ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Injected in the E2E (no Blob token locally, no real retailer): the download and the upload of the seller picture. */
export type ApproveDeps = PictureDeps & { now?: Date };

/** "parked" (an AddOutcome) = an early snap: priced now, added by the daily retry once its season is open. */
export type ApproveOutcome = AddOutcome | "askParent";
export type ApproveResult =
  | {
      ok: true;
      outcome: ApproveOutcome;
      priceCents: number;
      /** S6: the public Kids' favorite listing, when shared. */
      favorite?: { itemId: string; outcome: ShareOutcome };
      /** What happened to the "save this barcode on the Elf Shop item" tick (also in the audit row). */
      barcodeBound: BarcodeBound;
    }
  | { ok: false; error: "invalid" | "recallCheck" | "notFound" | "off" | "seasonClosed" | "noHouseStore" | "image" | "changed"; detail?: string };

/**
 * The barcode tick's result (docs/plans/upc-match.md Part A):
 *  none     the box was not ticked;
 *  skipped  ticked, but a rule said no: it needs an exact match AND "Share as a Kids' favorite", a first approval (not
 *           a re-price), and a request that really carries a checked barcode number;
 *  unshared the product's public listing is un-shared: this approval leaves that listing alone, barcode included;
 *  bound | kept | taken  see BarcodeOutcome (@repo/families/elf-shop).
 */
export type BarcodeBound = "none" | "skipped" | "unshared" | BarcodeOutcome;

/**
 * "Buy from this store": approve with ONE saved search result (owner 2026-12-26). The browser names the result by its
 * link; the store, link, name and picture used are the SAVED ones, so a changed form can't slip in another product.
 * The price is what the admin saw in the box and confirmed; approvePhotoGift computes the final one and re-checks all.
 * The one tick = every attestation of the long form, made today: exact product (so the barcode, if there is one, is
 * saved on the Elf Shop item), right age, allowed, no recall. A close match goes through the long form.
 * A store picture we can't fetch never blocks the approval: the gift is then saved without one.
 */
export async function buyFromStore(adminId: string, rawRequestId: string, raw: unknown, deps: ApproveDeps = {}): Promise<ApproveResult> {
  const id = normalizeObjectId(rawRequestId);
  const parsed = buyFromStoreSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid" };
  if (!id) return { ok: false, error: "notFound" };
  const v = parsed.data;
  await connectDb();
  const req = await PhotoGiftRequest.findOne({ _id: id, status: "pending_admin" }).select("search ai.upc").lean<{ search?: SearchLite; ai?: { upc?: string } }>();
  if (!req) return { ok: false, error: "notFound" };
  const c = req.search?.candidates?.find((x) => x.url === v.url);
  if (!c) return { ok: false, error: "changed" }; // a new search replaced the list meanwhile
  const input = {
    mode: "approve",
    retailer: c.retailer,
    productUrl: c.url,
    title: c.title,
    listPriceCents: v.listPriceCents,
    taxShipCents: v.taxShipCents,
    exactMatch: true,
    shareFavorite: true, // "then it gets added to the db": the public Elf Shop listing
    bindBarcode: !!req.ai?.upc,
    ageSuitable: true,
    notBlocked: true,
    recallCheckedOn: isoDay(calendarDateIn(deps.now ?? new Date())),
  };
  const r = await approvePhotoGift(adminId, id, { ...input, ...(c.imageUrl ? { imageUrl: c.imageUrl } : {}) }, deps);
  return !r.ok && r.error === "image" ? approvePhotoGift(adminId, id, input, deps) : r;
}

/**
 * Approve a request (first time: pending_admin) or RE-PRICE one (ready_needs_magic whose listing is older than
 * PHOTO_GIFT_LISTING_DAYS, plan §8: an old price goes back to the admin). Steps:
 *  1. Zod (the action already checked; checked again here) incl. the 3 attestations and a RECENT recall check, kill
 *     switch on, season open for THIS request (or it is an early snap for the season about to open: then step 4 parks
 *     it; snapApprovalMode), house store exists. The form's `mode` must match the request's state (S5 review):
 *     "approve" ⇒ pending_admin; "reprice" ⇒ ready_needs_magic, listing stale, still on the item the admin saw.
 *     Anything else = another admin (or the parent, or the daily job) got there first → "changed", nothing written.
 *  2. Seller picture (optional): downloaded on the SERVER through the SSRF fence (exact retailer hosts, https,
 *     redirects re-checked, size + time limits), then re-encoded by processImage and stored under items/<house id>.
 *  3. ONE transaction: the child (still registered, family not closing) → a NEW private Item in the house store
 *     (privateForKidId, inventory 1, server price) → compare-and-set the request → audit. A re-price archives the old item.
 *  4. Exact match → try the add now (tryAddReady; an early snap comes back "parked": nothing is added, no money is
 *     read, the daily retry adds it after the season opens). Close match → email the parent to say Yes or No.
 */
export async function approvePhotoGift(adminId: string, rawRequestId: string, raw: unknown, deps: ApproveDeps = {}): Promise<ApproveResult> {
  const now = deps.now ?? new Date();
  const id = normalizeObjectId(rawRequestId);
  const admin = normalizeObjectId(adminId);
  const parsed = approvePhotoGiftSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "invalid" };
  if (!id || !admin) return { ok: false, error: "notFound" };
  const v = parsed.data;
  // The recall check must be RECENT on OUR clock (the schema only checks it is a real day).
  if (!recallCheckIsRecent(v.recallCheckedOn, now)) return { ok: false, error: "recallCheck" };
  await connectDb();
  const req = await PhotoGiftRequest.findOne({ _id: id, status: OPEN() })
    .select("familyId kidId seasonYear status itemId listing.capturedAt ai.ageGrade ai.upc")
    .lean<Pick<RequestLite, "familyId" | "kidId" | "seasonYear" | "status" | "itemId" | "listing"> & { ai?: { ageGrade?: string; upc?: string } }>();
  if (!req) return { ok: false, error: "notFound" };
  // S6: the AI's age grade (from the box) becomes the gift's age band for the browser's age filter ("unknown" = none).
  const ageGrade = listingAgeGrade(req.ai?.ageGrade);
  const reprice = v.mode === "reprice";
  // Barcode (docs/plans/upc-match.md): the number saved on the PUBLIC listing comes from the STORED request, checked
  // again here, never from the form (which only sends the tick). It needs all of: a first approval, "this is EXACTLY
  // what the picture shows" and "Share as a Kids' favorite". A close match is by definition not the product the
  // barcode names, and without sharing there is no public listing to put it on.
  const bindUpc = !reprice && v.bindBarcode && v.exactMatch && v.shareFavorite ? checkedBarcode(req.ai?.upc) : null;
  // What the admin's form was rendered for must still be true (S5 review: two admins, two tabs).
  const stillAsSeen = reprice
    ? req.status === "ready_needs_magic" && !!req.itemId && String(req.itemId) === v.seenItemId && isListingStale(req.listing?.capturedAt, now)
    : req.status === "pending_admin";
  if (!stillAsSeen) return { ok: false, error: "changed" };
  if (!(await photoGiftsSwitchOn())) return { ok: false, error: "off" };
  const season = await getSeasonState(now);
  // "add" = the request's season is open; "park" = an early snap (closed week / Jan 1 reset wait) for the season about
  // to open: it may be priced now, tryAddReady below will not add it. Anything else (the December freeze, a request of
  // an ended season) is refused as before.
  if (snapApprovalMode(req.seasonYear, season) === "refuse") return { ok: false, error: "seasonClosed" };
  const houseId = await getHouseStoreId();
  if (!houseId) return { ok: false, error: "noHouseStore" };
  // Soft prices (owner 2026-12-25): the admin's link is the gift's first retailer OFFER, and the price is the ONE
  // pricing function's answer (highest validated offer + the admin-set buffer from PlatformSettings, never a constant).
  const buffer = await getPriceBuffer();
  const offer = adminOffer({ retailer: v.retailer, url: v.productUrl, listPriceCents: v.listPriceCents, taxShipCents: v.taxShipCents }, admin, now);
  const priced = offer ? adminPrice([offer], buffer, now) : null;
  if (!offer || !priced) return { ok: false, error: "invalid" };
  const priceCents = priced.priceCents;

  // S6: the product's identity (Kids' favorites + "Most wished" count one toy once per child). The schema already
  // proved the link is an allowlisted product page, so this is never null in practice.
  const key = productKeyOf(v.productUrl);
  if (!key) return { ok: false, error: "invalid" };

  // 2. The picture, BEFORE the transaction (network calls never run inside one). Shared helper (elf-shop.ts).
  const pic = await fetchSellerPicture(v.imageUrl, v.retailer, houseId, deps);
  if (!pic.ok) return { ok: false, error: "image", detail: pic.detail };
  const photo = pic.photo;

  const reqId = id;
  const kidId = String(req.kidId);
  const next: PhotoGiftStatus = v.exactMatch ? "ready_needs_magic" : "pending_parent";
  let saved: { itemId: string; favorite: { itemId: string; outcome: ShareOutcome; barcode?: BarcodeOutcome } | null; barcodeBound: BarcodeBound } | "notFound" | "changed";
  try {
    saved = await withTransaction(async (session) => {
      const kid = await Kid.exists({ _id: kidId, familyId: String(req.familyId), archivedAt: null, "registration.status": "registered" }).session(session);
      const fam = await Family.exists({ _id: String(req.familyId), deletionRequestedAt: null }).session(session);
      if (!kid || !fam) return "notFound" as const;
      const [item] = await Item.create(
        [
          {
            storeId: houseId,
            seasonYear: req.seasonYear,
            name: v.title,
            ...(v.titleEs ? { nameEs: v.titleEs } : {}),
            priceCents,
            inventory: 1,
            status: "active",
            privateForKidId: kidId,
            photoRequestId: reqId,
            retailer: v.retailer,
            productUrl: v.productUrl,
            productKey: key,
            ...(ageGrade ? { ageGrade } : {}),
            ...(photo ? { photo } : {}),
            // Soft prices: the child's private copy follows its offer too (checked when the gift is about to fund).
            offers: [offer],
            soft: adminSoft(priceCents, now),
          },
        ],
        { session },
      );
      const itemId = String(item!._id);
      // Compare-and-set on what the ADMIN SAW (mode + item), re-checked atomically: approve ⇒ still pending_admin;
      // re-price ⇒ still ready_needs_magic on the same item AND still stale (a fresh price from another tab is never
      // overwritten). A parent's opt-out or the daily expiry in between → nothing is written (new item rolled back).
      const r = await PhotoGiftRequest.updateOne(
        reprice
          ? { _id: reqId, status: "ready_needs_magic", itemId: v.seenItemId, "listing.capturedAt": trusted({ $lt: daysAgo(now, PHOTO_GIFT_LISTING_DAYS) }) }
          : { _id: reqId, status: "pending_admin" },
        {
          $set: {
            status: next,
            itemId,
            listing: {
              retailer: v.retailer,
              url: v.productUrl,
              listPriceCents: v.listPriceCents,
              taxShipCents: v.taxShipCents,
              bufferBps: buffer.bps,
              priceCents,
              exactMatch: v.exactMatch,
              shareFavorite: v.shareFavorite,
              displayName: v.title,
              ...(v.titleEs ? { displayNameEs: v.titleEs } : {}),
              ...(photo ? { imagePathname: photo.pathname } : {}),
              capturedAt: now,
              reviewedBy: admin,
              recallCheckedOn: v.recallCheckedOn,
            },
          },
        },
        { session, runValidators: true },
      );
      if (r.modifiedCount !== 1) throw new RequestChanged();
      // A re-price replaces the old private item (never on any list: the request was still waiting).
      if (reprice && v.seenItemId) await Item.updateOne({ _id: v.seenItemId, privateForKidId: kidId, status: "active" }, { $set: { status: "archived" } }, { session });
      // S6 Kids' favorites: the product's ONE public listing (created or reused), in this same transaction. Never the
      // child's own copy: the public item carries no child or request id.
      const favorite = v.shareFavorite
        ? await shareApprovedInSession(session, {
            adminId: admin,
            houseId,
            // Review fix 2026-12-25: the PUBLIC listing goes into the CALENDAR season, exactly like "Add to shop"
            // (shopAddSeason explains why), NOT the request's season. For an early snap (closed week) the request is
            // for next Christmas (N+1) but the shop of year N is the one the admin sees on /shop, the one where an
            // admin's "Stop sharing" lives (so it is respected: kept_unshared), and the one the Jan 1 copy carries
            // forward with all its fields. The PRIVATE one-child item above stays on req.seasonYear (the engine needs
            // it there). Nothing links the two items, so they need not share a year.
            seasonYear: shopAddSeason(season).seasonYear,
            requestId: reqId,
            key,
            retailer: v.retailer,
            productUrl: v.productUrl,
            title: v.title,
            ...(v.titleEs ? { titleEs: v.titleEs } : {}),
            priceCents,
            listPriceCents: v.listPriceCents,
            taxShipCents: v.taxShipCents,
            buffer,
            ageGrade,
            ...(photo ? { photo } : {}),
            ...(bindUpc ? { upc: bindUpc } : {}),
            now,
          })
        : null;
      const barcodeBound: BarcodeBound = !v.bindBarcode ? "none" : !bindUpc ? "skipped" : (favorite?.barcode ?? "unshared");
      await AuditLog.create(
        [
          {
            actorUserId: admin,
            action: "photo_gift.approve",
            targetType: "photo_gift_request",
            targetId: reqId,
            details: {
              kidId,
              itemId,
              to: next,
              reprice,
              retailer: v.retailer,
              listPriceCents: v.listPriceCents,
              taxShipCents: v.taxShipCents,
              bufferBps: buffer.bps,
              priceCents,
              exactMatch: v.exactMatch,
              shareFavorite: v.shareFavorite,
              picture: !!photo,
              favorite: favorite?.outcome ?? null,
              // An enum, never the barcode number (audit details hold ids, enums and booleans only).
              barcodeBound,
              // Plan §7 attestations (the schema refuses an approval without them).
              ageSuitable: v.ageSuitable,
              notBlocked: v.notBlocked,
              recallCheckedOn: v.recallCheckedOn,
            },
          },
        ],
        { session },
      );
      return { itemId, favorite, barcodeBound };
    });
  } catch (e) {
    // S6: two approvals of one NEW product at the same moment: the second public listing loses on the unique index.
    // FavoriteChanged: the public listing moved between the read and the write (re-check / another admin).
    if (!(e instanceof RequestChanged) && !(e instanceof FavoriteChanged) && (e as { code?: number })?.code !== 11000) throw e;
    saved = "changed";
  }
  if (saved === "notFound" || saved === "changed") {
    // Nothing points at the uploaded picture: remove it (best effort; a leftover file is harmless, just unused).
    // (Only for the real Blob upload: an injected test upload stored nothing.)
    await dropPicture(photo, houseId, deps);
    return { ok: false, error: saved };
  }
  const fav = { ...(saved.favorite ? { favorite: { itemId: saved.favorite.itemId, outcome: saved.favorite.outcome } } : {}), barcodeBound: saved.barcodeBound };
  // Review 2026-12-26 (L9): the approval REFRESHED an existing public listing (new admin-checked price, shown again).
  // Children collecting for, or waiting on, that listing are settled now, like after every other price change (the
  // daily sweep would only do it tomorrow). After the commit, never inside the transaction; it never throws.
  if (saved.favorite?.outcome === "refreshed") await priceChanged(saved.favorite.itemId, now);
  if (!v.exactMatch) {
    await notifyParent(reqId, "photoGiftCheck");
    return { ok: true, outcome: "askParent", priceCents, ...fav };
  }
  const added = await tryAddReady(reqId, { now, actorId: admin });
  return { ok: true, outcome: added, priceCents, ...fav };
}

// ── Adding a priced gift (auto-add, daily retry, parent's Yes) ───────────────────────────────────────────────────

/**
 * added · needsMagic (stays; retried daily) · rejected (over the parent's max / season shut) · stale (re-price) ·
 * waiting (anything else; retried) · gone · parked (owner 2026-12-25: an early snap whose season is not open yet;
 * it stays ready_needs_magic and the daily retry adds it after the season opens).
 */
export type AddOutcome = "added" | "needsMagic" | "rejected" | "stale" | "waiting" | "gone" | "parked";

/**
 * Try to put a ready_needs_magic request's gift on the child's list through the engine's photo mode. The gate is
 * READ-ONLY (the engine's rule): it re-reads, inside the add's transaction, that the request is still
 * ready_needs_magic for THIS item and child, that the parent's opt-in is to the CURRENT wording, and that the kill
 * switch is on. On success, the onAdded hook moves the request to "added" + writes the audit row IN THE SAME
 * transaction (if that compare-and-set fails, the whole add rolls back).
 *
 * EARLY SNAPS are parked HERE, in the one add path, so the admin's approval, "Try adding now" AND the parent's Yes all
 * behave the same in the closed week. Teaching note: without this the engine would answer "seasonNotOpen" and the
 * code below would REJECT the request (season_closed): right for the December freeze, wrong for a gift that is simply
 * waiting for January 1. Parking reads no money and checks no price on purpose: everything is checked when the gift
 * is really added (the engine, in one transaction), with the prices, the parent's max and the magic of THAT day.
 */
export async function tryAddReady(rawRequestId: string, { now = new Date(), actorId = null }: { now?: Date; actorId?: string | null } = {}): Promise<AddOutcome> {
  const reqId = normalizeObjectId(rawRequestId);
  if (!reqId) return "gone";
  await connectDb();
  const req = await PhotoGiftRequest.findOne({ _id: reqId, status: "ready_needs_magic" })
    .select("familyId kidId seasonYear itemId listing.capturedAt")
    .lean<Pick<RequestLite, "familyId" | "kidId" | "seasonYear" | "itemId" | "listing">>();
  if (!req || !req.itemId) return "gone";
  if (snapSeasonPending(req.seasonYear, await getSeasonState(now))) return "parked";
  // Soft prices rule 8 (owner 2026-12-25): an old price no longer stops the add and needs no second manual pricing.
  // The gift is added with all its Magic and, if the item's price check is older than the funding window, WAITS for
  // a priority price check before it is secured (engine allocateForKid): it is never bought blind.
  const fam = await Family.findOne({ _id: String(req.familyId), deletionRequestedAt: null }).select("ownerUserId").lean<{ ownerUserId: unknown }>();
  if (!fam) return "gone";
  const kidId = String(req.kidId);
  const itemId = String(req.itemId);
  // The engine acts "as" the family owner (its family check); the real actor is in the audit row.
  const parent: Parent = { id: String(fam.ownerUserId), familyId: String(req.familyId) };

  const gate: PhotoGiftGate = async ({ session, kidId: k, itemId: i, photoRequestId }) => {
    if (photoRequestId !== reqId || k !== kidId || i !== itemId) return false;
    if (!(await PhotoGiftRequest.exists({ _id: reqId, kidId, itemId, status: "ready_needs_magic" }).session(session))) return false;
    const kid = await Kid.findOne({ _id: kidId }).select("photoGifts").session(session).lean<{ photoGifts?: SnapConsentRecord }>();
    return hasCurrentSnapConsent(kid?.photoGifts) && (await photoGiftsSwitchOn(session));
  };
  const onAdded: PhotoGiftAdded = async ({ session, wishListItemId }) => {
    const r = await PhotoGiftRequest.updateOne({ _id: reqId, status: "ready_needs_magic", itemId }, { $set: { status: "added", wishListItemId, closedAt: now } }, { session });
    if (r.modifiedCount !== 1) throw new RequestChanged();
    await AuditLog.create(
      [{ ...(actorId ? { actorUserId: actorId } : {}), action: "photo_gift.add", targetType: "photo_gift_request", targetId: reqId, details: { kidId, itemId, wishListItemId, by: actorId ? "person" : "daily_job" } }],
      { session },
    );
  };
  let res;
  try {
    res = await addPhotoGift(parent, kidId, itemId, gate, now, { onAdded });
  } catch (e) {
    if (e instanceof RequestChanged) return "gone";
    throw e;
  }
  if (res.ok) {
    await notifyParent(reqId, "photoGiftAdded");
    return "added";
  }
  switch (res.error) {
    case "notEnoughMagic":
      return "needsMagic";
    // S5 review: close ONLY if the request still holds the item (= the price) the engine just refused. A re-price that
    // committed in between gets its own try; it is not rejected because of the OLD price.
    case "overParentMax":
      return (await closeRequest(reqId, ["ready_needs_magic"], "rejected", "over_parent_max", actorId, now, { itemId })) ? "rejected" : "gone";
    case "seasonNotOpen":
      return (await closeRequest(reqId, ["ready_needs_magic"], "rejected", "season_closed", actorId, now, { itemId })) ? "rejected" : "gone";
    case "alreadyListed":
      // S6 review: the child already has this toy on their list (the public Kids' favorite of the same product): one
      // product, one slot, so it is never bought twice. Close it now (frees the slot it held) instead of letting it
      // sit until it expires. Quiet reason: the parent is not told "the elves couldn't get it" (they did).
      return (await closeRequest(reqId, ["ready_needs_magic"], "rejected", "already_listed", actorId, now, { itemId })) ? "rejected" : "gone";
    default:
      // itemUnavailable (gate said no: opt-in or switch), cap, soldOut, notFound: leave it; the daily job retries and
      // the expiry closes it in time.
      return "waiting";
  }
}

// ── Closing (reject / expire) ────────────────────────────────────────────────────────────────────────────────────

/**
 * Close one request: compare-and-set from `from` to rejected/expired, start the privacy clock (purgeAt), archive its
 * private item (never on a list: an added request is not open), audit. Returns false if it had already moved on.
 * `audit.itemId` = also require the request to still point at THIS item (a decision based on that item's price).
 */
async function closeRequest(
  reqId: string,
  from: readonly PhotoGiftStatus[],
  to: "rejected" | "expired",
  reason: PhotoGiftRejectReason | null,
  actorId: string | null,
  now: Date,
  audit: { action?: "photo_gift.reject" | "photo_gift.expire" | "photo_gift.parent_confirm"; extra?: Record<string, unknown>; itemId?: string } = {},
): Promise<boolean> {
  return withTransaction(async (session: DbSession) => {
    const before = await PhotoGiftRequest.findOneAndUpdate(
      { _id: reqId, status: trusted({ $in: [...from] }), ...(audit.itemId ? { itemId: audit.itemId } : {}) },
      { $set: { status: to, closedAt: now, purgeAt: purgeAt(now), ...(reason ? { rejectReason: reason } : {}) } },
      { session, runValidators: true, returnDocument: "before", projection: { status: 1, kidId: 1, itemId: 1 } },
    ).lean<{ status: string; kidId: unknown; itemId?: unknown }>();
    if (!before) return false;
    if (before.itemId) await Item.updateOne({ _id: String(before.itemId), privateForKidId: String(before.kidId), status: "active" }, { $set: { status: "archived" } }, { session });
    await AuditLog.create(
      [
        {
          ...(actorId ? { actorUserId: actorId } : {}),
          action: audit.action ?? (to === "expired" ? "photo_gift.expire" : "photo_gift.reject"),
          targetType: "photo_gift_request",
          targetId: reqId,
          details: { kidId: String(before.kidId), from: before.status, to, reason, ...audit.extra },
        },
      ],
      { session },
    );
    return true;
  });
}

export const adminRejectSchema = z.enum(ADMIN_REJECT_REASONS);
export type RejectResult = { ok: true } | { ok: false; error: "invalid" | "notFound" };

/** Admin "Reject" (fixed reason). The child sees nothing; the parent gets a short note (+ the daily email). */
export async function rejectPhotoGift(adminId: string, rawRequestId: string, rawReason: unknown, now = new Date()): Promise<RejectResult> {
  const id = normalizeObjectId(rawRequestId);
  const admin = normalizeObjectId(adminId);
  const reason = adminRejectSchema.safeParse(rawReason);
  if (!reason.success) return { ok: false, error: "invalid" };
  if (!id || !admin) return { ok: false, error: "notFound" };
  await connectDb();
  return (await closeRequest(id, PHOTO_GIFT_OPEN_STATUSES, "rejected", reason.data, admin, now)) ? { ok: true } : { ok: false, error: "notFound" };
}

/** Admin "Try again" on a priced request (e.g. right after a family's tip landed). */
export async function retryPhotoGift(adminId: string, rawRequestId: string, now = new Date()): Promise<AddOutcome> {
  const admin = normalizeObjectId(adminId);
  if (!admin) return "gone";
  return tryAddReady(rawRequestId, { now, actorId: admin });
}

// ── The daily job (family app /api/cron/money) ──────────────────────────────────────────────────────────────────

const JOB_LIMIT = 500;
const scope = (kidIds?: string[]) => (kidIds ? { kidId: trusted({ $in: kidIds }) } : {});

/**
 * Close what waited too long: pending_admin > PHOTO_GIFT_PENDING_DAYS after the snap; pending_parent >
 * PHOTO_GIFT_PENDING_DAYS after the admin priced it; ready_needs_magic > PHOTO_GIFT_READY_DAYS after pricing; and
 * EVERYTHING still open whose season is over: at the freeze every request of this Christmas (lists can't change, so
 * nothing can be added), and any leftover of an older season. `kidIds` limits it (E2E on a shared dev database).
 *
 * Owner 2026-12-25 (early snaps): "whose season is over" is decided per REQUEST by its own season year
 * (oldestLiveSnapYear), not by "the season isn't open": in the closed week and on Jan 1 the early snaps for next
 * Christmas stay. The waiting clocks run only while the season is open and count from that season's Jan 1
 * (snapExpiryCutoff), so an early snap is never closed for waiting through the closed week.
 */
export async function expirePhotoGifts(now = new Date(), { kidIds }: { kidIds?: string[] } = {}): Promise<{ expired: number; failed: number }> {
  await connectDb();
  const season = await getSeasonState(now);
  // 1. Season over: every open request of a season older than the oldest one still alive.
  const branches: Record<string, unknown>[] = [
    { status: OPEN(), seasonYear: trusted({ $lt: oldestLiveSnapYear(season) }) },
    // 1b. Odd data (review fix 2026-12-25): a request dated in a season NEWER than any snap can have right now could
    // never be added and never ran a waiting clock; close it instead of keeping it for ever.
    { status: OPEN(), seasonYear: trusted({ $gt: newestLiveSnapYear(season) }) },
  ];
  // 2. The waiting clocks, only while the season is open, and only for THIS season's requests (a cutoff is null while
  // the season is younger than the clock: counted from Jan 1, nothing can have waited that long yet).
  if (season.phase === "open") {
    const pending = snapExpiryCutoff(season.year, PHOTO_GIFT_PENDING_DAYS, now);
    const ready = snapExpiryCutoff(season.year, PHOTO_GIFT_READY_DAYS, now);
    if (pending) {
      branches.push({ status: "pending_admin", seasonYear: season.year, createdAt: trusted({ $lt: pending }) });
      branches.push({ status: "pending_parent", seasonYear: season.year, "listing.capturedAt": trusted({ $lt: pending }) });
    }
    if (ready) branches.push({ status: "ready_needs_magic", seasonYear: season.year, "listing.capturedAt": trusted({ $lt: ready }) });
  }
  const filter: Record<string, unknown> = { ...scope(kidIds), $or: branches };
  // sanitizeFilter walks into $or branches itself; each branch's operators are wrapped in trusted() above.
  const rows = await PhotoGiftRequest.find(filter).sort({ createdAt: 1 }).limit(JOB_LIMIT).select("status").lean<{ _id: unknown; status: PhotoGiftStatus }[]>();
  let expired = 0;
  let failed = 0;
  for (const r of rows) {
    try {
      if (await closeRequest(String(r._id), [r.status], "expired", null, null, now)) expired += 1;
    } catch (e) {
      failed += 1;
      console.error("[photo-gifts] expire failed (retried tomorrow):", e instanceof Error ? e.name : "unknown");
    }
  }
  return { expired, failed };
}

/**
 * Daily retry of priced gifts waiting for Christmas Magic (a tip or a donation share may have landed, or a payment
 * passed its 7-day hold). Only while the season is open (the engine refuses otherwise). Oldest priced first.
 * This is also what adds the EARLY snaps the elves priced in the closed week: from the first run after the Jan 1 reset
 * they are ordinary ready_needs_magic requests of the open season (nothing special is stored on them).
 */
export async function retryReadyPhotoGifts(now = new Date(), { kidIds, limit = JOB_LIMIT }: { kidIds?: string[]; limit?: number } = {}) {
  await connectDb();
  const totals = { tried: 0, added: 0, rejected: 0, waiting: 0, failed: 0 };
  const season = await getSeasonState(now);
  if (season.phase !== "open") return totals;
  // Only THIS season's requests (review fix 2026-12-25): a row dated in another season year (odd data) can never be
  // added (the engine wants an item of the open season), so it must not be tried every day; the expiry closes it.
  const rows = await PhotoGiftRequest.find({ status: "ready_needs_magic", seasonYear: season.year, ...scope(kidIds) }).sort({ "listing.capturedAt": 1 }).limit(limit).select("_id").lean<{ _id: unknown }[]>();
  for (const r of rows) {
    totals.tried += 1;
    try {
      const o = await tryAddReady(String(r._id), { now });
      if (o === "added") totals.added += 1;
      else if (o === "rejected") totals.rejected += 1;
      else totals.waiting += 1;
    } catch (e) {
      totals.failed += 1;
      console.error("[photo-gifts] retry failed (retried tomorrow):", e instanceof Error ? e.name : "unknown");
    }
  }
  return totals;
}

// ── The parent's Yes / No (close match) ──────────────────────────────────────────────────────────────────────────

export type ParentConfirmResult = { ok: true; outcome: AddOutcome | "declined" } | { ok: false; error: "notFound" | "invalid" };

/**
 * The parent answers a close match (CALLER checks the PIN unlock). No → rejected (parent_declined; no "couldn't get
 * it" note, they chose). Yes → ready_needs_magic, then the same covered add as an exact match.
 */
export async function parentConfirmPhotoGift(parent: Parent, rawRequestId: string, yes: unknown, now = new Date()): Promise<ParentConfirmResult> {
  if (typeof yes !== "boolean") return { ok: false, error: "invalid" };
  const id = normalizeObjectId(rawRequestId);
  const fid = await ownFamilyId(parent);
  if (!id || !fid) return { ok: false, error: "notFound" };
  // Own family's request only: another family's id looks missing.
  if (!(await PhotoGiftRequest.exists({ _id: id, familyId: fid, status: "pending_parent" }))) return { ok: false, error: "notFound" };
  if (!yes) {
    const done = await closeRequest(id, ["pending_parent"], "rejected", "parent_declined", parent.id, now, { action: "photo_gift.parent_confirm", extra: { answer: "no" } });
    return done ? { ok: true, outcome: "declined" } : { ok: false, error: "notFound" };
  }
  const moved = await withTransaction(async (session) => {
    const r = await PhotoGiftRequest.updateOne({ _id: id, familyId: fid, status: "pending_parent" }, { $set: { status: "ready_needs_magic" } }, { session });
    if (r.modifiedCount !== 1) return false;
    await AuditLog.create([{ actorUserId: parent.id, action: "photo_gift.parent_confirm", targetType: "photo_gift_request", targetId: id, details: { answer: "yes" } }], { session });
    return true;
  });
  if (!moved) return { ok: false, error: "notFound" };
  return { ok: true, outcome: await tryAddReady(id, { now, actorId: parent.id }) };
}

// ── Parent emails ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Email the family's owner about one request ("added" or "please check"). Never fails the caller: the state change is
 * already committed and the parent area shows the same thing. Same idempotency key = never sent twice.
 * The key is unchanged from before the split below (`template/request id/item id`), so no email is sent twice or lost.
 */
async function notifyParent(reqId: string, template: "photoGiftAdded" | "photoGiftCheck"): Promise<void> {
  try {
    const req = await PhotoGiftRequest.findById(reqId).select("familyId kidId itemId").lean<{ familyId: unknown; kidId: unknown; itemId?: unknown }>();
    if (!req || !req.itemId) return;
    await emailParentGift({ familyId: String(req.familyId), kidId: String(req.kidId), itemId: String(req.itemId), template, idempotencyKey: `${template}/${reqId}/${String(req.itemId)}` });
  } catch (e) {
    console.error(`[photo-gifts] ${template} email failed:`, e instanceof Error ? e.name : "unknown");
  }
}

/**
 * THE one place that writes a Snap a Gift email to a parent: who gets it (the family's owner, only while the account
 * is active and not being deleted), in which language, with which gift name and link. Split out of `notifyParent`
 * (docs/plans/upc-match.md Part B) so a barcode MATCH, which has no request row, sends the very same "gift added"
 * email (./snap-match.ts) instead of a second copy of this code.
 *
 * The gift name is the ITEM's own name (typed by an admin), never the AI's words. `idempotencyKey` is the caller's:
 * the same key is never sent twice (Resend keeps it for 24 hours).
 * It THROWS when the send fails: every caller wraps it in its own try/catch, because an email must never undo or hide
 * a change that is already saved. Outside production the email is printed, not sent (@repo/email).
 */
export async function emailParentGift(v: { familyId: string; kidId: string; itemId: string; template: "photoGiftAdded" | "photoGiftCheck"; idempotencyKey: string }): Promise<void> {
  const [fam, kid, item] = await Promise.all([
    Family.findOne({ _id: v.familyId, deletionRequestedAt: null }).select("ownerUserId").lean<{ ownerUserId: unknown }>(),
    Kid.findById(v.kidId).select("firstName").lean<{ firstName: string }>(),
    Item.findById(v.itemId).select("name nameEs").lean<{ name: string; nameEs?: string }>(),
  ]);
  if (!fam || !kid || !item) return;
  const user = await User.findOne({ _id: String(fam.ownerUserId), status: "active" }).select("email locale").lean<{ email: string; locale?: string }>();
  if (!user) return;
  const locale: Locale = isLocale(user.locale) ? user.locale : DEFAULT_LOCALE;
  const path = v.template === "photoGiftAdded" ? `/kids/${v.kidId}` : "/parent";
  await sendEmail({
    to: user.email,
    locale,
    template: v.template,
    values: { link: `${familyAppOrigin()}${localizePath(path, locale)}`, kidName: kid.firstName, itemName: locale === "es" && item.nameEs ? item.nameEs : item.name },
    idempotencyKey: v.idempotencyKey,
  });
}
