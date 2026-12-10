# Good-deed helpers & requests (owner idea 2026-12-09)

## Context
Today only a parent records a deed, then a neighbor confirms it by scanning the deed QR and says thanks or tips.
There are no outside accounts: tippers are anonymous Stripe guests. The owner wants two new ways for deeds to start:

1. **Trusted helpers.** A parent invites trusted people (grandparents, neighbors, coaches) by email or text to POST
   good deeds their kids can do. The helper may suggest a tip; tips are never required (site rule).
2. **Requests from the public.** Someone holding a kid's QR or shared link asks for a good deed. The PARENT must
   approve first, so a child never goes somewhere unsafe or unknown. Kids can also share their link on social media,
   with the same approval flow. Anyone can still just tip without asking for a deed.

**Owner answers (2026-12-09):**
- **Helpers get a personal link.** No password; the parent can switch a helper off at any time.
- **Text invites must use the same registered "pay later" message, and the email explains it in detail.** See the
  SMS design and the decision at the end.
- **After approval, the parent contacts the requester.** The requester never gets the family's contact details.
- **Sharing is ON by default**, with the note "Turn this off if it isn't right for your child's age". The parent can
  switch it off per child.

## Design

### One model for both: `DeedOffer` (packages/db/src/models/deed-offer.ts)
**Fields:**
- `familyId`, `kidIds[]` (which kids; helpers may pick "any of my kids")
- `source: helper | public`, plus `helperId?`
- `deedTypeId?` or `customText` (≤280 characters, plain text)
- `when` (date + part of day), `where` (≤120 characters, **parent-only**)
- `suggestedTipCents?` (chosen from `TIP_PRESETS_CENTS`, labelled "optional")
- Public requests only: `requester{name, email, phoneE164?}`
- `status`, `deedId?`, `purgeAt`, `seasonYear`

**Statuses:**
- `unconfirmed`: public request whose email is not yet confirmed
- `pending_parent`
- `approved`
- `declined`
- `done`: linked to a recorded Deed
- `expired` / `cancelled`

**Rules on every change:** compare-and-set on status, an audit row (`deed_offer.*`), and `purgeAt` 90 days after it
closes.

**Engine:** `packages/deeds/src/offers.ts`, which follows the pattern of `reviewThankNote` and `parentConfirmPhotoGift`:
- `createHelperOffer`
- `createPublicRequest`
- `confirmRequestEmail`
- `parentDecideOffer(parent, id, yes|no)` (PIN)
- `listParentQueue`
- `listKidBoard`
- `linkOfferToDeed`
- `expireOffers`: runs in the money cron, 30 days after `when` or at season close

### Helpers (`FamilyHelper` model)
**Fields:** `familyId`, `displayName` (typed by the parent), `email`, `status invited|active|off`, `linkVersion`,
`kidIds[]`. Maximum 20 per family.

**Invite:**
- A new ActionToken purpose `invite_helper`. Its link lasts 7 days; the token gets a new `familyId` field.
- Reuse `createActionToken`, `peekActionToken` and `consumeActionToken` (packages/auth/src/tokens.ts). Follow the
  accept-page POST pattern of `acceptRepInvite` (packages/auth/src/account-flows.ts): opening the link does nothing,
  because email scanners pre-fetch links. The helper confirms with a button.

**Personal link:**
- `/h/<token>`, an HMAC of `helper|id|linkVersion`, built like `donationToken` in packages/deeds/src/qr.ts.
- "Switch off" bumps `linkVersion`, so old links die.

**Helper page `/h/[token]`** (public, noindex, no-referrer, honeypot, `publicLimit`) shows:
- the family's allowed kids by **display name only**;
- a "Post a good deed" form: kid(s), a catalog deed or "Other", when, where, an optional suggested tip, and the note
  "Tips are never required";
- the helper's posted deeds and their status;
- for a deed that is done: **Say thanks / Tip** buttons that open the existing `/d/<token>` flow (reusing `thankDeed`
  and `startTip`), with the suggested tip pre-selected.

### Invite by text (owner's answer, made carrier-safe)
Two facts drive this:
- Our toll-free number is registered only for the pay-later text.
- A text the site sends to a number the PARENT typed in has no consent from the person receiving it (TCPA/CTIA).
  Carriers can block that, and it would risk the registration.

So the design is:
1. **"Invite by text"** opens the parent's OWN Messages app (an `sms:` link, or the Web Share API) with a prefilled
   message and the invite link. It is sent from the parent's phone, so no Twilio and no registration change are
   needed. There are no new dependencies.
2. **Site texts stay the registered pay-later message only.** On the helper page, after a deed is done, the helper
   can tick the existing consent box and get the **same pay-later text** (reusing `startPayLater` and
   `payLaterText`, packages/deeds/src/pay-later.ts). The helper consents themselves, which matches the registration.
3. **The invite email explains everything in detail:**
   - what a helper does and that tips are optional;
   - that the pay-later text is the only text we send;
   - STOP to opt out;
   - how to stop being a helper.

### Public requests ("Ask for a good deed")
**Where:** on the kid's donation page `/k/[token]`, which is what the QR and the shared link open. It sits next to
the existing "Send a tip", which needs no request.

**Form:**
- name, email (required), phone (optional);
- the deed (catalog or "Other"), a proposed when, and a public place;
- an optional suggested tip;
- a required tick: "The parent will see my name and contact details";
- a safety line: "Suggest a public place. A parent decides and will contact you. Kids are never contacted directly."

**Anti-spam** (no CAPTCHA library, per the owner's no-dependency rule):
- honeypot field;
- `publicLimit` per visitor;
- per kid, at most 5 CONFIRMED requests a day (review H3: unconfirmed ones never count, so junk from made-up
  addresses cannot block a child; checked again at the confirm click, which says "try tomorrow"); per email, 3 a day;
- the email must be **confirmed by a link** (ActionToken `deed_request_confirm`, 48 h) before the parent ever sees
  the request.

**Parent decides on `/parent` (PIN):**
- **Yes:** the parent sees the requester's contact details and reaches out. The requester gets a "The family said
  yes, a parent will contact you" email that contains no family details.
- **No:** a polite "not this time" email.

### Kid "Good deeds you can do" board + finishing a deed
- Approved offers show on `/kids/[id]` (no PIN) with the title, who it is from (helper name or "a neighbor"), and
  when. **Where stays parent-only.**
- The existing parent deed form `/kids/[id]/deed` gets "From an offer" and calls `recordDeed` with `offerId`. That
  links the deed, sets the offer to `done` and creates the normal deed QR.
- **"Other" text (owner 2026-12-09, "parents approve good deeds, admin won't be able to keep up"):** the parent's Yes
  is the approval. A deed recorded from an offer with "Other" text shows that text on `/d/` at once (customReview
  "pending" = shown, not spot-checked); the admin `/moderation` queue is an optional spot-check whose Hide removes it.
  Transition (review fix): only texts saved from this change on (`customParentOk: true`) show while "pending"; older
  ones keep the old "our team approves it" promise until an admin approves them. Hide also works after "Looks fine".
  The parent's Yes/No row says the words will be on the thank-you page (`DeedOffers.parent.otherShown`).
- **Family nickname (owner 2026-12-09, "yes parents approve nicknames too"):** same rule. Saving a new or changed
  nickname is the parent's approval, so it shows on `/d/`, `/k/` and `/h/` at once while switched on (`aliasShown` /
  `publicFamilyAlias`, @repo/deeds/other-text). Admin `/moderation` is an optional spot-check ("Looks fine" / "Hide",
  plus a "Nicknames checked, still shown" list so Hide always works). Nicknames saved before this change
  (no `aliasParentOk`) keep the "Waiting for a quick check by our team" promise until an admin approves them. Because
  nothing is checked by a person first, the server refuses links, emails, phone-like numbers and hidden characters.
  Review fixes 2026-12-10: those checks apply only when the text CHANGES (an older nickname can always be switched
  off); a hidden nickname stays hidden if the parent clears it and types it again (we keep a one-way fingerprint of
  the last hidden nickname, never the text); the admin nickname list shows public ones NEWEST first, older waiting
  ones in their own list, and has a search box, so any public nickname can still be found and hidden.
- A helper sees the done deed on their page. A public requester gets an email linking to the deed's `/d/<token>` page,
  where they thank or tip with the suggested tip pre-selected. Tipping uses the same Stripe flow and webhook.

### Sharing (default ON)
- Add `Kid.publicAsks` (default true) on the parent's child page (PIN), with the line "Turn this off if it isn't right
  for your child's age".
- **When on:**
  - a **Share** button on `/kids/[id]` (Web Share API, falling back to copy link) shares the `/k/<token>` link;
  - the `/k/` page shows "Ask for a good deed".
- **When off:** both are hidden, and a tip still works. "Reset link" (existing, `donationLinkVersion`) cuts off old
  shares.
- **The shared link's preview** stays the generic brand card. It never names or pictures a child (existing rule).

### Notifications (Phase 7: email only, parents only, plus transactional emails to the adults who asked)
- **Parent:** a "New good-deed offer/request waiting" email (new preference `notify.requests`, default on, with the
  existing unsubscribe), plus a line in the daily digest.
- **Helper and requester:** transactional emails only. The confirm link carries no user-typed text, so it can't be used
  to relay spam. Reuse `sendEmail` and `EmailTemplates` (packages/email).

### Marketing email disclosure (owner 2026-12-09)
Helpers and public requesters are adults who give us their email. We will add them to Spirit of Santa news (our
marketing campaigns), with a clear disclosure where they type it in:

- **Where it shows:** under the email field on the helper accept page and on the "Ask for a good deed" form.
- **Text:** "We'll also send you Spirit of Santa news. Unsubscribe any time with one click."
- **Opt-in:** the email they already confirm (the helper accepting the invite, the requester's confirm link) counts as
  the double opt-in. They then go to the Resend segment through the EXISTING news path, `afterNewsOptIn` and the news
  subscribers flow (see memory news-subscribers). This includes the consent record, the version and the timestamp.
- **No bundling:** they can untick "Send me news" and still help or request. Consent is never a condition of the
  service.
- **Unsubscribe:** one-click in every news email (existing). Adults only. Lawyer packet item: the CAN-SPAM wording.

### Privacy and legal
- Privacy and Terms (EN + ES) get a section on helper and requester data:
  - what is stored: name, email, optional phone, and the place for the parent only;
  - retention: 90 days after an offer closes;
  - parents decide, and kids are never contacted.
- Data export covers offers and helpers. Erasing a family deletes them.
- The lawyer packet gets new items: COPPA (helpers see display names; parent invites as consent), the public request
  contact details, and the default-on sharing.

## Slices (each: plan → build → E2E → commit → review → fix → CODEMAP + memory → merge to main → push)
- **H0 Docs:** `docs/plans/deed-helpers.md` (this design plus owner answers), reuse-map lines, lawyer packet items.
- **H1 Core:**
  - `DeedOffer` and `FamilyHelper` models, audit actions;
  - `offers.ts` engine and the parent queue on `/parent` (PIN), Yes/No;
  - expiry in the cron;
  - unit tests for transitions and races.
- **H2 Helpers:** invite by email, "Invite by text" from the parent's phone, accept page, `/h/` helper page, posting,
  switching a helper off, emails.
- **H3 Public requests:** `/k/` "Ask for a good deed", email confirm, parent decides, requester emails.
- **H4 Board + finish + share:** kid board, deed form "From an offer", thank/tip with the suggested tip, helper
  pay-later opt-in, `publicAsks` toggle, Share button.
- **H5 Compliance:** privacy and terms, export and erase, purge, page audit, full security review.

**Reuse (do not rebuild):**
- `publicLimit`, `thankDeed` and `startTip` (packages/deeds/src/public.ts)
- `recordDeed` (deeds.ts)
- `qr.ts` HMAC tokens
- `createActionToken` and its consume/peek functions
- `takeRateLimit` and `clientIp` (packages/auth/src/rate-limit.ts)
- `requireUnlockedPage` and `unlockedParentOrNull` (apps/family/lib/parent.ts); add the new pages to `safeNext`
- `sendEmail` / `EmailTemplates`
- `startPayLater`
- `toUsE164` and `maskPhone` (packages/lib/src/phone.ts)
- the season windows
- `TIP_PRESETS_CENTS`, `MIN_TIP_CENTS` and `MAX_TIP_CENTS` (limits.ts)
- new constants go in `packages/lib/src/limits.ts`

## Owner launch checklist (added in H5, 2026-12-09)
- [ ] Production indexes: `npm run db:sync-indexes` (H5 added FamilyHelper `{offAt:1}` partial status "off" and
      ActionToken `{offerId:1}` partial; H1's DeedOffer `purgeAt` TTL must also exist there).
- [ ] Lawyer: answer §5d of docs/legal/lawyer-packet.md (COPPA invite-as-choice, requester notice, default-ON sharing,
      pre-ticked news box, retention 90/90 days + 48 h, no background checks wording). The Privacy/Terms `helpers`
      sections are marked PENDING LAWYER REVIEW; versions are `2026-12-09` (no forced re-accept).
- [ ] Spanish review: Privacy/Terms `helpers`, `OurData` helper/offer lines, `OurData.emailKinds.requests`.
- [ ] Decide: should never-accepted helper invites ever be deleted (today they stay until the parent switches them off
      or the family is deleted), and should never-confirmed public requests go sooner than 90 days after they expire?
- [ ] After merge, watch the daily cron log line for `helpersPurged` / `incomplete` (the helper purge shares the offer
      expiry time budget).

## Verification
- **Unit tests:** offer status machine (compare-and-set, double decide), token HMAC and versioning, limits, and that
  "where" is never in a kid or public projection.
- **E2E on `*_dev` only** (one at a time; the season is frozen, so open it only in the dev DB and restore it in a
  `finally` block):
  - **Helper:** invite → accept → post → parent approves → kid board → parent records from the offer → helper
    thanks/tips with the suggested amount. A switched-off helper's link is dead.
  - **Public:** request → confirm email → parent declines or approves → emails. With `publicAsks` off, the form is
    hidden and a tip still works. Spam limits and the honeypot work.
  - **Privacy:** no family name or contact in requester or helper emails or pages; "where" is never on kid or public
    pages.
- **Page audit, plus all three production builds.** No new dependencies.

## Decision to confirm at approval
"Invite by text" is sent from the parent's own phone. Twilio sends only the registered pay-later text, and only after
the helper opts in themselves. This keeps the carrier registration valid without amending it.
