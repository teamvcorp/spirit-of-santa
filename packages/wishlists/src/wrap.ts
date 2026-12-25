/**
 * Gift wrapping fee: the ONE reader of "what is the wrapping part of a gift of this family right now" for the
 * engine (owner 2026-12-25, docs/plans/soft-prices.md B). Pure rules: @repo/lib/gift-cost.
 *
 * Teaching note: both values are read INSIDE the caller's transaction, in the same snapshot as the gift rows: the
 * engine first syncs what each unfinished gift needs from THIS read, then fills, then completes, all in one
 * transaction, so a gift's amount, wrap flag and fee always agree with each other. (Honest limit, review 2026-12-26:
 * these documents are only READ here, so a switch or fee saved while an allocation is already running does not make
 * that allocation retry; it may complete a gift on the value from a moment before. The next allocation uses the new one.)
 */
import { Family, PlatformSettings, type DbSession } from "@repo/db";
import { giftIsWrapped, giftWrapSetting, wrapCentsFor } from "@repo/lib/gift-cost";

export type WrapNow = {
  /** The admin's fee in force (0 = wrapping is not offered). */
  settingCents: number;
  /** Is a gift of this family to be wrapped (family switch on AND the fee is offered)? */
  wrap: boolean;
  /** The wrapping part of ONE gift of this family, in cents. */
  wrapCents: number;
  /**
   * The same two answers for a parent's SURPRISE gift: always wrapped, always the fee, whatever the family's switch
   * says (owner 2026-12-25). Only "not offered" (fee 0) turns it off. Read them through wrapOfGift().
   */
  surpriseWrap: boolean;
  surpriseWrapCents: number;
};

/** The wrapping answers for ONE gift: a surprise ignores the family's switch (rule: @repo/lib/gift-cost giftIsWrapped). */
export function wrapOfGift(w: WrapNow, surprise: boolean | null | undefined): { wrap: boolean; wrapCents: number } {
  return surprise === true ? { wrap: w.surpriseWrap, wrapCents: w.surpriseWrapCents } : { wrap: w.wrap, wrapCents: w.wrapCents };
}

/** The admin's wrapping fee in force. Pass `session` to read it inside a transaction. */
export async function giftWrapCentsNow(session?: DbSession): Promise<number> {
  const q = PlatformSettings.findOne({ key: "platform" }).select("giftWrapCents");
  const s = await (session ? q.session(session) : q).lean<{ giftWrapCents?: number | null }>();
  return giftWrapSetting(s?.giftWrapCents);
}

/** The wrapping part for one family (its switch + the admin's fee). A missing family = the default (on). */
export async function wrapForFamily(familyId: unknown, session?: DbSession): Promise<WrapNow> {
  const q = Family.findById(String(familyId)).select("giftWrap");
  // One after the other, never Promise.all: a MongoDB transaction session runs ONE operation at a time (two reads at
  // once on the same session are not supported and can fail under load). Review 2, L3.
  const fam = await (session ? q.session(session) : q).lean<{ giftWrap?: boolean | null }>();
  const settingCents = await giftWrapCentsNow(session);
  return {
    settingCents,
    wrap: giftIsWrapped(fam?.giftWrap, settingCents),
    wrapCents: wrapCentsFor(fam?.giftWrap, settingCents),
    surpriseWrap: giftIsWrapped(fam?.giftWrap, settingCents, true),
    surpriseWrapCents: wrapCentsFor(fam?.giftWrap, settingCents, true),
  };
}
