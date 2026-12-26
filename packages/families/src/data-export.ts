/**
 * "What we store about your family" (Phase 8 slice 2b, COPPA: a parent may REVIEW everything held about their
 * child, and take a copy). SERVER-ONLY. ONE function feeds both the page and the JSON download, so they can never
 * disagree.
 *
 * Teaching note — what is deliberately NOT included: password/PIN hashes, login counters, MFA secrets, link
 * tokens, encrypted blobs (the address is shown DECRYPTED instead), payment-processor ids, internal ids of other
 * people (stores' staff, admins), and visitors' payments (tips and donations belong to the donors; their AMOUNTS are
 * in the child's Christmas Magic history), and (deed helpers H5) the contents of public good-deed requests whose email was
 * never confirmed (only counted: the parent never saw them, and an unproven stranger's details are not the family's
 * to receive). Helpers, confirmed requests (with the contact details the parent already sees) and helper offers ARE
 * here, place included. Everything else this app stores about the family is here (review
 * 2026-11-07 found payments, notes and gift dates missing: keep this list complete when a model gains a field).
 */
import "server-only";
import { ownFamilyId, type Parent } from "@repo/auth/family-owner";
import { unsealJson } from "@repo/auth/sealed";
import { Deed, DeedOffer, DeedType, ExtensionDevice, Family, FamilyHelper, Item, Kid, KidVote, NewsSubscription, PageRequest, Payment, PhotoGiftRequest, PushDevice, Transaction, trusted, User, WishListItem } from "@repo/db";
import { publicAsksOn } from "@repo/lib/deed-offers";
import { FAMILY_HELPER_PURGE_DAYS } from "@repo/lib/limits";
import { DAY_MS } from "@repo/lib/time";
import type { DeliveryAddress } from "@repo/lib/address";
import { NOTIFY_KINDS } from "@repo/lib/notify";
import { ADDRESS_KEY } from "@repo/wishlists/delivery";

export type KidExport = {
  firstName: string;
  displayName: string;
  birthYear: number;
  registered: boolean;
  registeredAt: Date | null;
  registrationMethod: string | null;
  giftLimit: number;
  archivedAt: Date | null;
  christmasMagic: { availableCentipoints: number; heldForGiftsCentipoints: number };
  wishList: {
    gift: string;
    status: string;
    costCentipoints: number;
    fundedCentipoints: number;
    addedAt: Date;
    fullyFundedAt: Date | null;
    securedAt: Date | null;
    shippedAt: Date | null;
    trackingNote: string | null;
    receivedAt: Date | null;
    deliveredAt: Date | null;
    substituteNote: string | null;
    droppedAt: Date | null;
    droppedCentipoints: number | null;
    /** Snap a Gift: this gift came from the child's photo request (Spirit of Santa buys it online). */
    snapAGift: boolean;
    /** Snap a Gift: when Spirit of Santa bought it from the retailer (never the order number or the cost). */
    boughtOnlineAt: Date | null;
  }[];
  /**
   * Snap a Gift (S7): the parent's switch for this child (the consent record) + EVERY stored photo request. The photo
   * itself is never stored, so it can't be in here: only the checked product words, the status and what the elves
   * found (name, retailer, price). The admin-only buying link is not included (it describes the shop, not the child).
   */
  snapAGift: {
    switchedOnAt: Date | null;
    noticeVersion: string | null;
    highestPriceCents: number | null;
    requests: {
      sentAt: Date;
      status: string;
      product: string;
      brand: string;
      category: string;
      ageRange: string;
      modelNumbers: string[];
      barcodeNumber: string | null;
      barcodeDatabaseSays: string | null;
      barcodeCheckedAt: Date | null;
      photoOfAScreen: boolean;
      confidence: string;
      aiModel: string | null;
      giftName: string | null;
      giftNameEs: string | null;
      retailer: string | null;
      priceCents: number | null;
      exactMatch: boolean | null;
      reason: string | null;
      closedAt: Date | null;
      deleteOn: Date | null;
    }[];
  };
  /** "Request from Santa": the parent's switch for this child and every stored web page request, with all we kept. */
  webRequests: {
    switchedOnAt: Date | null;
    noticeVersion: string | null;
    requests: { sentAt: Date; sentFrom: string; status: string; link: string; title: string; pagePriceCents: number | null; barcodeNumber: string | null; pictureLink: string | null; closedAt: Date | null; deleteOn: Date | null }[];
  };
  /**
   * Deed helpers (H5): may people holding this child's donation link ask for a good deed (Kid.publicAsks; missing = on).
   */
  goodDeedRequestsOn: boolean;
  /**
   * fromOffer (H5) = the parent recorded it from a helper's offer or a public request (Deed.offerId; the offer itself is
   * in goodDeedOffers while it is kept). suggestedTipCents = the tip that offer suggested (optional, never required).
   */
  goodDeeds: { deed: string; ownWords: string | null; ownWordsReview: string | null; status: string; outcome: string | null; tipCents: number | null; thankNote: string | null; thankNoteReview: string | null; recordedAt: Date; confirmedAt: Date | null; codeExpiresAt: Date | null; fromOffer: boolean; suggestedTipCents: number | null }[];
  votes: { day: string; vote: string }[];
  magicHistory: { type: string; centipoints: number; at: Date; note: string | null }[];
};

export type FamilyExport = {
  exportedAt: Date;
  parent: { email: string; name: string | null; language: string; accountCreated: Date | null; lastSignIn: Date | null; status: string };
  /** The news list (2026-11-12): our consent record for this email, or null if never on it. */
  news: { status: string; source: string; agreedAt: Date; confirmedAt: Date; wordingVersion: string; unsubscribedAt: Date | null } | null;
  /** What the PARENT paid (registration, bonus, pay-up). Never processor ids. */
  payments: { purpose: string; status: string; amountCents: number; currency: string; paidAt: Date | null; refundedCents: number; children: string[] }[];
  family: {
    familyName: string;
    publicAlias: string | null;
    aliasReview: string | null;
    /** true = the parent saved this nickname under the parent-approval rule (2026-12-09), so their save counted as approval. */
    aliasParentApproved: boolean;
    /** true = we keep a one-way fingerprint of a nickname our team hid, so re-typing it keeps it hidden (never the text). */
    hiddenNicknameRemembered: boolean;
    showAliasPublicly: boolean;
    zip: string | null;
    emailSettings: Record<string, boolean>;
    deliveryAddress: DeliveryAddress | null;
    /** An address IS stored but can't be decrypted (never claim "none" then). */
    deliveryAddressUnreadable: boolean;
    deliveryAddressUpdatedAt: Date | null;
    consent: { version: string | null; acceptedAt: Date | null; emailVerifiedAt: Date | null };
    pinSet: boolean;
  };
  children: KidExport[];
  /** Deed helpers (H5): the trusted adults this parent invited (the parent typed or sees all of this already). */
  goodDeedHelpers: HelperExport[];
  /**
   * Deed helpers (H5): good-deed offers from helpers and requests from the public that REACHED the parent, kept until
   * DEED_OFFER_PURGE_DAYS after they close. A public request's contact details are included: the parent sees them
   * (to decide and to contact the person) once the requester confirmed their email.
   */
  goodDeedOffers: OfferExport[];
  /**
   * Public requests whose email was NEVER confirmed: counted only. The parent never saw them (by design: an address
   * nobody proved never reaches a family), so their contents and contacts are not handed out here either.
   */
  unconfirmedRequests: number;
  /**
   * Good-deed reminders on the phone (2026-12-21): the phones a parent turned reminders on for. NOT the push address
   * or the encryption keys: with those, anyone could send this phone notifications, and they mean nothing to a person
   * (the privacy policy says what is stored; this lists what it is FOR).
   */
  reminderPhones: PhoneExport[];
  /** Browsers linked to "Request from Santa". NOT the keys or token codes (they mean nothing to a person). */
  linkedBrowsers: { name: string; children: string[]; linkedAt: Date | null; lastUsedOn: string | null; unlinksOn: Date | null }[];
};

export type PhoneExport = {
  /** iphone | ipad | android | computer | other (picked by the browser's own code, never typed). */
  kind: string;
  language: string;
  /** Children this phone reminds (first names: the parent's own copy). */
  children: string[];
  addedAt: Date | null;
  lastNotifiedAt: Date | null;
};

export type HelperExport = {
  name: string;
  email: string | null;
  status: string;
  invitedBy: string;
  /** Children this helper may post for (first names: this is the parent's own copy). */
  children: string[];
  invitedAt: Date | null;
  acceptedAt: Date | null;
  switchedOffAt: Date | null;
  /** Switched off: deleted on this day (FAMILY_HELPER_PURGE_DAYS after switch-off). */
  deleteOn: Date | null;
};

export type OfferExport = {
  from: string;
  /** source helper: the helper's name (null once that helper was deleted). */
  helperName: string | null;
  /** source public: who asked (only confirmed requests are listed at all). */
  requester: { name: string; email: string; phone: string | null } | null;
  deed: string;
  ownWords: string | null;
  children: string[];
  day: string;
  partOfDay: string;
  /** The place: parent-only everywhere else too. */
  where: string;
  suggestedTipCents: number | null;
  status: string;
  sentAt: Date;
  emailConfirmedAt: Date | null;
  decidedAt: Date | null;
  recordedAsDeed: boolean;
  closedAt: Date | null;
  deleteOn: Date | null;
};

/** One stored offer as the export reads it (the parent-only fields named on purpose: `+where +requester`). */
export type OfferDoc = {
  kidIds: unknown[];
  source: string;
  helperId?: unknown;
  deedTypeId?: unknown;
  customText?: string | null;
  when: { day: string; part: string };
  where: string;
  suggestedTipCents?: number | null;
  requester?: { name: string; email: string; phoneE164?: string | null } | null;
  status: string;
  createdAt: Date;
  emailConfirmedAt?: Date | null;
  decidedAt?: Date | null;
  deedId?: unknown;
  closedAt?: Date | null;
  purgeAt?: Date | null;
};

/**
 * Did this request ever reach the parent? Helper offers always do; a PUBLIC request only once its email was confirmed
 * (pure, exported for the unit test: the export must never hand a parent a stranger's unproven details).
 */
export const offerReachedParent = (o: Pick<OfferDoc, "source" | "emailConfirmedAt">): boolean => o.source !== "public" || Boolean(o.emailConfirmedAt);

/** One offer row for the export (pure; exported for the unit test). Callers pass only offers that reached the parent. */
export function offerForExport(o: OfferDoc, names: { kid: Map<string, string>; helper: Map<string, string>; deed: Map<string, string> }): OfferExport {
  const confirmedRequester = o.source === "public" && o.requester && o.emailConfirmedAt ? o.requester : null;
  return {
    from: o.source,
    helperName: o.source === "helper" && o.helperId ? (names.helper.get(String(o.helperId)) ?? null) : null,
    requester: confirmedRequester ? { name: confirmedRequester.name, email: confirmedRequester.email, phone: confirmedRequester.phoneE164 ?? null } : null,
    deed: (o.deedTypeId ? names.deed.get(String(o.deedTypeId)) : undefined) ?? "",
    ownWords: o.customText ?? null,
    children: o.kidIds.map((k) => names.kid.get(String(k)) ?? "").filter(Boolean),
    day: o.when.day,
    partOfDay: o.when.part,
    where: o.where,
    suggestedTipCents: o.suggestedTipCents ?? null,
    status: o.status,
    sentAt: o.createdAt,
    emailConfirmedAt: o.emailConfirmedAt ?? null,
    decidedAt: o.decidedAt ?? null,
    recordedAsDeed: Boolean(o.deedId),
    closedAt: o.closedAt ?? null,
    deleteOn: o.purgeAt ?? null,
  };
}

type Localized = { en?: string; es?: string } | string | undefined;
const titleOf = (t: Localized, locale: string) => (typeof t === "string" ? t : (t?.[locale as "en" | "es"] ?? t?.en ?? ""));

export async function familyDataExport(parent: Parent, locale = "en"): Promise<FamilyExport | null> {
  const fid = await ownFamilyId(parent);
  if (!fid) return null;
  const [user, fam, kids] = await Promise.all([
    User.findById(parent.id).select("email name locale createdAt lastLoginAt status").lean<{ email: string; name?: string; locale?: string; createdAt?: Date; lastLoginAt?: Date; status: string }>(),
    Family.findById(fid)
      .select("familyName alias aliasReview aliasParentOk aliasHiddenHash showAliasPublicly zip notify consent deliveryAddressUpdatedAt +deliveryAddressEnc +parentPinHash")
      .lean<{ familyName: string; alias?: string; aliasReview?: string; aliasParentOk?: boolean; aliasHiddenHash?: string; showAliasPublicly?: boolean; zip?: string; notify?: Record<string, unknown>; consent?: { version?: string; acceptedAt?: Date; emailVerifiedAt?: Date }; deliveryAddressUpdatedAt?: Date; deliveryAddressEnc?: string; parentPinHash?: string }>(),
    Kid.find({ familyId: fid }).sort({ createdAt: 1 }).lean(),
  ]);
  if (!user || !fam) return null;
  const news = await NewsSubscription.findOne({ email: user.email }).select("status source consentAt confirmedAt consentVersion unsubscribedAt").lean();
  const kidIds = kids.map((k) => k._id);
  const [gifts, deeds, votes, ledger, payments, snaps, pageRows] = await Promise.all([
    WishListItem.find({ kidId: trusted({ $in: kidIds }) })
      .select("kidId itemId status costCentipoints fundedCentipoints createdAt fullyFundedAt lockedAt shippedAt trackingNote receivedAt deliveredAt substituteNote forfeitedAt forfeitedCentipoints surprise photoRequestId orderedOnline.at")
      .sort({ createdAt: 1 })
      .lean(),
    Deed.find({ kidId: trusted({ $in: kidIds }) }).select("kidId deedTypeId customDescription customReview status outcome tipCents thankNote thankNoteReview createdAt confirmedAt expiresAt offerId suggestedTipCents").sort({ createdAt: 1 }).lean(),
    KidVote.find({ kidId: trusted({ $in: kidIds }) }).select("kidId day vote").sort({ day: 1 }).lean(),
    Transaction.find({ kidId: trusted({ $in: kidIds }) }).select("kidId type amountCentipoints createdAt note").sort({ createdAt: 1 }).lean(),
    // The PARENT's own payments only (visitors' tips/donations are the donors' data).
    Payment.find({ familyId: fid, purpose: trusted({ $in: ["registration", "bonus", "payup"] }) })
      .select("purpose status amountCents currency succeededAt refundedCents kidId kidIds createdAt")
      .sort({ createdAt: 1 })
      .lean(),
    // Snap a Gift (S7): every stored request of these children, closed ones too (until the clean-up deletes them).
    // Scoped by THIS family as well as the kid ids (belt and braces: a request can only ever belong to its own family).
    PhotoGiftRequest.find({ familyId: fid, kidId: trusted({ $in: kidIds }) })
      .select("kidId status ai listing.retailer listing.priceCents listing.exactMatch listing.displayName listing.displayNameEs rejectReason closedAt purgeAt createdAt")
      .sort({ createdAt: 1 })
      .lean(),
    PageRequest.find({ familyId: fid, kidId: trusted({ $in: kidIds }) }).select("kidId source status page closedAt purgeAt createdAt").sort({ createdAt: 1 }).lean(),
  ]);
  // Deed helpers (H5): the family's helpers and every stored offer/request that REACHED the parent (closed ones too,
  // until purged). The parent-only fields are named on purpose (+where +requester: select:false in the model).
  // H5 review fix: requests whose email was never confirmed are excluded IN THE DATABASE and only counted. Anyone with
  // a child's link can create those (no per-child cap until the confirm click), so loading them here would let a
  // stranger swell this page's memory and output, and would read unproven strangers' details for nothing. The filter
  // is offerReachedParent's rule as a query (sanitizeFilter walks into $or: every operator is wrapped in trusted()).
  const [helperRows, offerRows, unconfirmedRequests, phoneRows, browserRows] = await Promise.all([
    FamilyHelper.find({ familyId: fid })
      .select("displayName email status invitedBy kidIds createdAt acceptedAt offAt")
      .sort({ createdAt: 1 })
      .lean<{ _id: unknown; displayName: string; email?: string | null; status: string; invitedBy?: string | null; kidIds?: unknown[]; createdAt?: Date; acceptedAt?: Date | null; offAt?: Date | null }[]>(),
    DeedOffer.find({ familyId: fid, $or: [{ source: trusted({ $ne: "public" }) }, { emailConfirmedAt: trusted({ $ne: null }) }] })
      .select("+where +requester kidIds source helperId deedTypeId customText when suggestedTipCents status createdAt emailConfirmedAt decidedAt deedId closedAt purgeAt")
      .sort({ createdAt: 1 })
      .lean<OfferDoc[]>(),
    // `emailConfirmedAt: null` also matches a missing field (never confirmed).
    DeedOffer.countDocuments({ familyId: fid, source: "public", emailConfirmedAt: null }),
    // Reminder phones: never `+keys` (select:false) and never the endpoint, see PhoneExport.
    PushDevice.find({ familyId: fid })
      .select("kind locale kidIds createdAt lastSentAt")
      .sort({ createdAt: 1 })
      .lean<{ kind: string; locale?: string; kidIds?: unknown[]; createdAt?: Date; lastSentAt?: Date | null }[]>(),
    ExtensionDevice.find({ familyId: fid })
      .select("label kidIds createdAt lastUsedOn expiresAt")
      .sort({ createdAt: 1 })
      .lean<{ label: string; kidIds?: unknown[]; createdAt?: Date; lastUsedOn?: string | null; expiresAt?: Date }[]>(),
  ]);
  // Belt and braces: the same rule in code (pure, unit-tested), in case the query above is ever loosened.
  const shownOffers = offerRows.filter(offerReachedParent);
  const typeIds = [...deeds.map((d) => d.deedTypeId), ...shownOffers.map((o) => o.deedTypeId)].filter(Boolean).map(String);
  const [items, deedTypes] = await Promise.all([
    Item.find({ _id: trusted({ $in: [...new Set(gifts.map((g) => String(g.itemId)))] }) }).select("name").lean(),
    DeedType.find({ _id: trusted({ $in: [...new Set(typeIds)] }) }).select("title").lean(),
  ]);
  const itemName = new Map(items.map((i) => [String(i._id), i.name as string]));
  const deedTitle = new Map(deedTypes.map((d) => [String(d._id), titleOf(d.title as Localized, locale)]));
  const of = <T extends { kidId: unknown }>(rows: T[], kidId: unknown) => rows.filter((r) => String(r.kidId) === String(kidId));
  const nameOf = new Map(kids.map((k) => [String(k._id), k.firstName as string]));
  const address = fam.deliveryAddressEnc ? unsealJson<DeliveryAddress>(fam.deliveryAddressEnc, fid, ADDRESS_KEY) : null;
  const notify = Object.fromEntries(NOTIFY_KINDS.map((k) => [k, fam.notify?.[k] !== false])); // missing = ON
  const helperName = new Map(helperRows.map((h) => [String(h._id), h.displayName]));

  return {
    exportedAt: new Date(),
    parent: { email: user.email, name: user.name ?? null, language: user.locale ?? "en", accountCreated: user.createdAt ?? null, lastSignIn: user.lastLoginAt ?? null, status: user.status },
    news: news
      ? { status: news.status, source: news.source, agreedAt: news.consentAt, confirmedAt: news.confirmedAt, wordingVersion: news.consentVersion, unsubscribedAt: news.unsubscribedAt ?? null }
      : null,
    payments: payments.map((pm) => ({
      purpose: pm.purpose,
      status: pm.status,
      amountCents: pm.amountCents,
      currency: pm.currency,
      paidAt: pm.succeededAt ?? null,
      refundedCents: pm.refundedCents ?? 0,
      children: [...(pm.kidId ? [pm.kidId] : []), ...(pm.kidIds ?? [])].map((id) => nameOf.get(String(id)) ?? "").filter(Boolean),
    })),
    family: {
      familyName: fam.familyName,
      publicAlias: fam.alias ?? null,
      aliasReview: fam.aliasReview ?? null,
      aliasParentApproved: fam.aliasParentOk === true,
      hiddenNicknameRemembered: typeof fam.aliasHiddenHash === "string",
      showAliasPublicly: fam.showAliasPublicly === true,
      zip: fam.zip ?? null,
      emailSettings: notify,
      deliveryAddress: address,
      deliveryAddressUnreadable: Boolean(fam.deliveryAddressEnc) && !address,
      deliveryAddressUpdatedAt: fam.deliveryAddressUpdatedAt ?? null,
      consent: { version: fam.consent?.version ?? null, acceptedAt: fam.consent?.acceptedAt ?? null, emailVerifiedAt: fam.consent?.emailVerifiedAt ?? null },
      pinSet: Boolean(fam.parentPinHash),
    },
    children: kids.map((k) => ({
      firstName: k.firstName,
      displayName: k.displayName,
      birthYear: k.birthYear,
      registered: k.registration?.status === "registered",
      registeredAt: k.registration?.registeredAt ?? null,
      registrationMethod: k.registration?.method ?? null,
      giftLimit: k.itemCap ?? 5,
      archivedAt: k.archivedAt ?? null,
      christmasMagic: { availableCentipoints: k.availableCentipoints ?? 0, heldForGiftsCentipoints: k.escrowedCentipoints ?? 0 },
      wishList: of(gifts, k._id).map((g) => ({
        gift: itemName.get(String(g.itemId)) ?? "",
        surprise: g.surprise === true, // picked by the parent; the child sees a wrapped gift (2026-11-08)
        status: g.status,
        costCentipoints: g.costCentipoints,
        fundedCentipoints: g.fundedCentipoints,
        addedAt: g.createdAt,
        fullyFundedAt: g.fullyFundedAt ?? null,
        securedAt: g.lockedAt ?? null,
        shippedAt: g.shippedAt ?? null,
        trackingNote: g.trackingNote ?? null,
        receivedAt: g.receivedAt ?? null,
        deliveredAt: g.deliveredAt ?? null,
        substituteNote: g.substituteNote ?? null,
        droppedAt: g.forfeitedAt ?? null,
        droppedCentipoints: g.forfeitedCentipoints ?? null,
        snapAGift: Boolean(g.photoRequestId),
        boughtOnlineAt: g.orderedOnline?.at ?? null,
      })),
      snapAGift: {
        switchedOnAt: k.photoGifts?.enabledAt ?? null,
        noticeVersion: k.photoGifts?.consentVersion ?? null,
        highestPriceCents: k.photoGiftMaxCents ?? null,
        requests: of(snaps, k._id).map((r) => ({
          sentAt: r.createdAt,
          status: r.status,
          product: r.ai?.productName ?? "",
          brand: r.ai?.brand ?? "",
          category: r.ai?.category ?? "",
          ageRange: r.ai?.ageGrade ?? "",
          modelNumbers: [...(r.ai?.visibleIdentifiers ?? [])],
          barcodeNumber: r.ai?.upc ?? null,
          barcodeDatabaseSays: r.ai?.upcTitle ? [r.ai.upcBrand, r.ai.upcTitle].filter(Boolean).join(" ") : null,
          barcodeCheckedAt: r.ai?.upcCheckedAt ?? null,
          mayNotBeAllowed: r.ai?.flag ?? null, // the AI's note for our team; the team decides
          photoOfAScreen: r.ai?.screenPhoto === true,
          confidence: r.ai?.confidence ?? "",
          aiModel: r.ai?.model ?? null,
          giftName: r.listing?.displayName ?? null,
          giftNameEs: r.listing?.displayNameEs ?? null,
          retailer: r.listing?.retailer ?? null,
          priceCents: r.listing?.priceCents ?? null,
          exactMatch: r.listing?.exactMatch ?? null,
          reason: r.rejectReason ?? null,
          closedAt: r.closedAt ?? null,
          deleteOn: r.purgeAt ?? null,
        })),
      },
      webRequests: {
        switchedOnAt: k.pageRequests?.enabledAt ?? null,
        noticeVersion: k.pageRequests?.consentVersion ?? null,
        requests: of(pageRows, k._id).map((r) => ({
          sentAt: r.createdAt,
          sentFrom: r.source,
          status: r.status,
          link: r.page.url,
          title: r.page.title ?? "",
          pagePriceCents: r.page.priceCents ?? null,
          barcodeNumber: r.page.upc ?? null,
          pictureLink: r.page.imageUrl ?? null,
          closedAt: r.closedAt ?? null,
          deleteOn: r.purgeAt ?? null,
        })),
      },
      goodDeeds: of(deeds, k._id).map((d) => ({
        deed: (d.deedTypeId && deedTitle.get(String(d.deedTypeId))) || "",
        ownWords: d.customDescription ?? null,
        ownWordsReview: d.customReview ?? null,
        status: d.status,
        outcome: d.outcome ?? null,
        tipCents: d.tipCents ?? null,
        thankNote: d.thankNote ?? null, // a ready-made note key (Qr.notes.*), never free text
        thankNoteReview: d.thankNoteReview ?? null,
        recordedAt: d.createdAt,
        confirmedAt: d.confirmedAt ?? null,
        codeExpiresAt: d.expiresAt ?? null,
        fromOffer: Boolean(d.offerId),
        suggestedTipCents: d.suggestedTipCents ?? null,
      })),
      goodDeedRequestsOn: publicAsksOn(k),
      votes: of(votes, k._id).map((v) => ({ day: v.day, vote: v.vote })),
      magicHistory: of(ledger, k._id).map((t) => ({ type: t.type, centipoints: t.amountCentipoints, at: t.createdAt, note: t.note ?? null })),
    })),
    goodDeedHelpers: helperRows.map((h) => ({
      name: h.displayName,
      email: h.email ?? null,
      status: h.status,
      invitedBy: h.invitedBy ?? "email",
      children: (h.kidIds ?? []).map((id) => nameOf.get(String(id)) ?? "").filter(Boolean),
      invitedAt: h.createdAt ?? null,
      acceptedAt: h.acceptedAt ?? null,
      switchedOffAt: h.status === "off" ? (h.offAt ?? null) : null,
      deleteOn: h.status === "off" && h.offAt ? new Date(new Date(h.offAt).getTime() + FAMILY_HELPER_PURGE_DAYS * DAY_MS) : null,
    })),
    goodDeedOffers: shownOffers.map((o) => offerForExport(o, { kid: nameOf, helper: helperName, deed: deedTitle })),
    unconfirmedRequests,
    reminderPhones: phoneRows.map((d) => ({
      kind: d.kind,
      language: d.locale ?? "en",
      children: (d.kidIds ?? []).map((id) => nameOf.get(String(id)) ?? "").filter(Boolean),
      addedAt: d.createdAt ?? null,
      lastNotifiedAt: d.lastSentAt ?? null,
    })),
    linkedBrowsers: browserRows.map((d) => ({
      name: d.label,
      children: (d.kidIds ?? []).map((id) => nameOf.get(String(id)) ?? "").filter(Boolean),
      linkedAt: d.createdAt ?? null,
      lastUsedOn: d.lastUsedOn ?? null,
      unlinksOn: d.expiresAt ?? null,
    })),
  };
}
