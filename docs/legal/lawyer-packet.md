# Spirit of Santa — items for legal review

Prepared 2026-11-07 for Spirit of Santa's lawyer. Everything below is built and live in the code; the owner
removed the public "DRAFT" labels on 2026-11-07; your changes will be published as new versions. Each item says what the site does today, where people
see it, and the question for you.

Dates below are the defaults; an admin can move the freeze date (Nov 1 – Dec 3) and the first closed day
(Dec 26 – 31), and the site always shows the current dates.

Current text versions (shown at the top of each page; bump after any change you request):
- Privacy policy: `2026-12-05b` (spiritofsanta.com/privacy; + "Snap a Gift" section, PENDING your review, see 5c)
- Parental consent + children's privacy notice: `2026-12-05b` (accepted at sign-up; the notice now includes "Snap a Gift")
- Terms of service: `2026-12-25b` (spiritofsanta.com/terms; + "Snap a Gift" section, PENDING your review; + the
  "prices can change until fully funded" paragraph in that section, PENDING your review, see 5f; + the "a picture of
  a product already in the Elf Shop needs no new check" sentence, PENDING your review, see 5h)
- Snap a Gift per-child opt-in notice (parent area, behind the PIN): `snap-2026-12-05b` (PENDING your review)
- Store discount and guarantee agreement: `2026-11-07` (accepted by stores at sign-up)
- Text-message consent: `sms-2026-11-06b` (registered with the carriers)

## 1. Children's privacy (COPPA)

1. **Verifiable parental consent.** A parent agrees to the children's privacy notice and pays a $5 registration
   fee per child by card; the card payment is our consent method. *Is a card charge an acceptable method?*
2. **What we collect about children:** first name, birth year (not birth date), a display name shown publicly
   (e.g. "M."), their good deeds and wish list. No photos of children, no child accounts, no child email.
3. **Deletion.** A parent can delete a child or the whole family at any time; children's data is deleted at once.
4. **Re-consent.** Families who agreed to an earlier version of the notice will be asked to agree again before
   continuing (being built next). *Is asking at next sign-in enough, or must we contact them?*

## 2. Keeping a parent's details after they delete their account (new: longer than before)

When a family deletes its account while a paid gift is still on its way, the parent can choose "deliver it first".
We then delete the children's data at once, and keep only the parent's email, family name and delivery address
(encrypted) until the gift is delivered, **at the latest January 31 after that Christmas**.

Because gifts are now held by stores until December (see 3), this can mean keeping that parent data for **up to
about 13 months** (a gift funded in early January, account deleted the next day: kept until January 31 of the
following year). *Is that retention acceptable, and is the privacy wording clear enough?*

## 3. Money taken now for a gift delivered in December

- Gifts are funded all year. A fully funded gift is **secured**: it can't be removed, its Christmas Magic is used for
  it (recorded as spent at the next daily run), and the store holds it until it ships in December.
- Giving (tips, donation links, bonus magic) **closes December 1** so every gift can arrive by Christmas. Parents
  can then pay what a gift still misses for 3 days after community donations are shared out.
- Gifts still unfinished after that **drop off**, and the Christmas Magic already on them goes to Spirit of Santa.
- Christmas Magic has no cash value and **resets to zero every January 1**; unspent magic stays with Spirit of Santa.
- **All payments are final** (no refunds except where the law or card networks require). A chargeback does not
  take magic back.

- **Surprise gifts (new 2026-11-08):** a parent can add a gift the child sees only as a wrapped present, and pay it
  off at once by card at the same rate ($1.50 per Christmas Magic for a $1 gift). The Terms ("Christmas Magic")
  now say, quietly, that the rate also helps cover administration, good shipping rates and gift wrapping: costs
  families would pay anyway, spread over the year. A paid-off surprise is secured like any fully funded gift.

*Questions: are these disclosures (terms "The season and gifts", "Christmas Magic", "Payments") sufficient for
money collected months before delivery? Any gift-card / stored-value or consumer-protection rules that apply to
Christmas Magic or to forfeiting it on Jan 1 / at the drop-off? Is the "what the rate covers" sentence enough, and
should the surprise checkout show the store price next to what the parent pays?*

## 4. Donations and tax receipts

- Community donations (spiritofsanta.com/donate) are pooled and shared equally among registered children on
  December 1; an admin-set platform fee is shown before giving.
- Once an admin switches receipts on (it needs the charity's legal name and EIN, still to be confirmed by the owner,
  and a start date), every donation from that date gets an emailed receipt naming the receiving charity (The Von Der Becke Academy Corp, EIN 46-1005883; Edynsgate is a project of the Academy, not a separate charity).
  Until then no receipts are sent. *Is the receipt wording right for a tax deduction, given donors receive no goods?*

## 4b. Donations all year + two kinds of gift (new 2026-12-12, PENDING LAWYER REVIEW; plan docs/plans/donate-year-round.md)

- **All year.** The donation page now takes gifts all year, including December and the closed days after Christmas.
  A gift to kids near you made before the freeze date (December 1 unless the site shows another) is shared that
  December 1; one made from that day on is HELD ABOUT 12 MONTHS and shared on NEXT year's freeze date. The page says
  which Christmas a gift is for, and its share-out date, before the donor pays.
- **Two kinds of gift (owner decision 2026-12-12):**
  - "Give Christmas Magic to the whole program" (the default choice) = an UNRESTRICTED gift to Spirit of Santa:
    it decides how to use it (children's gifts or running the program). Not pooled, not split, no platform fee.
  - "Give Christmas Magic to kids near me" = a RESTRICTED gift for children registered in that exact ZIP code,
    shared equally on the freeze date after the platform fee shown before paying; if no child is registered in that
    ZIP code then, it goes to all registered children (unchanged rule).
  - Gifts made before 2026-12-12 with no ZIP keep their old promise ("shared equally among all registered
    children"), and a partner store's gift-link gift without a ZIP is still shared among all registered children.
- **Changed wording (EN + ES):**
  - /terms "Community donations" rewritten for the two kinds + all year (TERMS_VERSION 2026-12-12; the repo rule is
    "bump with any change"; display-only, nobody is asked to re-accept).
  - /privacy "Visitors" adds: the donation page may suggest a ZIP code from the family account or the approximate
    internet location our host reports; only used if the donor gives to kids near them and keeps it; otherwise not
    stored (PRIVACY_VERSION 2026-12-12, same repo rule). We never use the browser's GPS location.
  - Donor acknowledgment box: a new wording for whole-program gifts ("...as an unrestricted gift: Spirit of Santa
    decides how to use it, for children's presents or to keep the program running."); the kids wording is unchanged.
    Its meaning changed, so there is now one version PER wording: donor-ack-2026-12-12g (whole program, unrestricted)
    and donor-ack-2026-12-12k (kids); every gift records exactly which sentence the donor ticked, and the server
    refuses a tick given under the other wording.
  - Tax receipt email: adds one line saying what the gift is for: "This is an unrestricted gift: Spirit of Santa
    decides how to use it..." / "This gift is for Christmas gifts for children registered in ZIP code {zip}." /
    "...for all registered children." For a December gift to kids it also adds "This gift will be shared with
    children for Christmas {year}". The receipt is still dated the day of the gift, and its number uses that
    (tax) year.
  - **Receipt date (review 2026-12-12):** "the day of the gift" = the moment the donor PAID as Stripe records it
    (the PaymentIntent's creation time, set when the donor confirms payment in Checkout), no longer the moment our
    server processed Stripe's notice (that can be hours or days later, e.g. a Dec 31 gift processed on Jan 1).
  - The donation page, its thank-you page and the home page Secret Santa card.
- *Questions:*
  - *Restricted vs unrestricted: is the "whole program" wording clear enough that the gift is unrestricted (it can
    pay for running the program, not only children's gifts)? Does the ZIP gift create a donor restriction the charity
    must track and honour (including the "no kids in that ZIP, all kids instead" fallback)?*
  - *Holding a December ZIP gift about 12 months before it is shared: fine for the charity and for the donor's
    deduction (made, and receipted, in the year it is paid)? Should the acknowledgment or receipt say more?*
  - *Is the receipt wording above right for each kind (unrestricted / restricted to a ZIP)?*
  - *Is suggesting a ZIP code from the visitor's approximate IP location (never stored unless used) acceptable as
    written in the privacy notice?*
  - *Bank debits (ACH) on the donation page: which date makes the gift, for the receipt and the donor's tax year: the
    day the donor AUTHORIZES the debit (what we use now, the same moment as a card payment) or the day the bank
    SETTLES it (often 2-5 business days later; it can cross Dec 31)?*
  - *An admin can release a gift held for a check (e.g. a won chargeback) and, only with the donor's written
    agreement, count a kids gift as unrestricted general fund. Is "agreed in writing" enough to lift a donor
    restriction?*

## 5. Text messages (pay-later links)

One text per request with a payment link, after explicit opt-in (never pre-ticked); STOP/HELP honoured; number
and consent time kept up to 13 months. Toll-free verification is in progress with Twilio.
*Any TCPA concerns with the consent wording on /text-messages?*

## 5b. News emails (new 2026-11-12)

Adults can ask for a few news emails a year: a box on the home page ("I am 18 or older and want to get news emails
from Spirit of Santa"), and later at parent sign-up and on the donate/tip pages. The box is never pre-ticked, and
nobody is added until they click a confirm link sent to that address (parents: their confirmed account email).
The list is kept by our email provider (Resend); every news email has an unsubscribe link and must show our postal
address. We keep when/where they agreed and the wording version. Privacy Policy section "News emails" (version
2026-11-12). *Is the 18+ self-declaration enough to keep children off the list, and is the privacy wording right?*

## 5c. Snap a Gift: children's product photos + AI (new 2026-12-05, NOT yet live for outside families)

Design: docs/plans/photo-gifts.md. A child (on their own page, a parent switched the feature on for that child) takes a photo
of a toy. The photo is re-encoded (location data removed) and sent ONCE to Anthropic's Claude API to identify the product;
it is never stored by us and is discarded if the product isn't confirmed. Only structured product fields are kept. An admin
confirms the product, Spirit of Santa buys it from a listed retailer with its own account and ships it to its own address.
Questions:
1. Is a child-taken product photo (never stored by us; deleted if not a clear product; rejected if a person or personal text is
   seen) a COPPA collection of a child's personal information? Is the per-child parent switch + the existing $5 card check
   enough consent, or must families re-consent (PARENT_CONSENT_VERSION bump)?
2. Is Anthropic an integral service provider under the amended COPPA Rule (in force 2026-04-22)? Is its standard retention
   (~30 days) acceptable if disclosed, or must we arrange Zero Data Retention + a DPA first?
3. Exact privacy / notice / terms wording (EN+ES): what is collected, AI provider named, "we never store the photo",
   banned categories, "not every present can be made with Christmas Magic", substitutes, no cash refunds.
4. Spirit of Santa as buyer of record: sales tax on items paid with Christmas Magic, product liability, holding goods until
   December, retailer terms for buying on others' behalf.
5. Storing retailers' product pictures (copyright); we also keep the product link.
6. "Kids' favorites": approved items shown to all children with totals only ("wished by 12 kids", never fewer than 5).

**Draft wording written 2026-12-05 (S7), all PENDING YOUR REVIEW** (EN + ES; source `apps/family/messages/*.json`):
- Privacy policy section "Snap a Gift" (`Privacy.sections.snap`): off until a parent turns it on per child (PIN) and how
  to turn it off; the picture is cleaned (location removed), sent ONCE to Anthropic as our service provider for a
  safety + product check, NEVER stored by us and never seen by our team; Anthropic may keep a request briefly for
  safety/abuse checks and does not train on it; person / personal writing → refused and dropped; what we keep (only the
  checked product words, status, what our team found); retention (closed requests deleted 30 days after closing, a
  request that became a gift 30 days after the gift is sent; deleting a child deletes them at once; listed in the
  parent's data download); Kids' favorites totals only (5+); the child never sees AI text.
- Terms section "Snap a Gift" (`Terms.sections.snap`): the owner's disclosure ("Not every present can be made with
  Christmas Magic. If Spirit of Santa can't get it, it won't show up on the wish list."), banned categories, recall
  checks, Spirit of Santa buys from a listed retailer, holds the goods at its own address and ships in December, team-set
  price (AI never prices), only from 7-day-old, non-refunded, non-disputed money and within the parent's optional max,
  equal-value substitute only with the parent's OK else Christmas Magic restored, no cash refunds.
- Parent opt-in notice (`Snap.parent.consent`, version `snap-2026-12-05b`): bumping it switches every earlier opt-in to
  "paused, please confirm the new notice" (enforced in code), so your changes take effect only after each parent agrees.
- The child's snap page keeps the disclosure + "We never keep your picture..." line (`Snap.disclosure`, `Snap.privacy`).
- We bumped PARENT_CONSENT_VERSION (the notice changed) but there is still NO forced re-consent for it (item 1.4); the
  feature itself is gated by the per-child opt-in above. *Is that enough, or must existing families re-agree first?*
- Data rights: the parent's data page/download now lists every photo request (product words, status, dates, reason,
  deletion date) and the opt-in record; deleting a child deletes the requests, the child's unused private gift items and
  their stored seller pictures. Public "Kids' favorites" never carry any child's id, so nothing links back.
- Retention is enforced by a database TTL index plus a daily clean-up job (audited, no product words in the audit).
- Added 2026-12-05 after our internal review (versions `2026-12-05b`): what our team found for a request is also copied
  onto the child's private gift record (retailer, product link, product picture), because the buyer needs it. The
  daily job now removes that copy when the request is deleted: an item never put on the list is deleted; an item behind
  a finished gift keeps only the gift's name and price, as every gift in the child's gift history does, until the child
  or the account is deleted. The policy says so in one new sentence. Deleting a child writes a "delete this picture"
  note in the same database step, so a failed picture delete is retried daily (nothing can be forgotten).
  *Is keeping the gift's name and price in the gift history (like all gifts) acceptable, and is the parent's opt-in
  notice ("we keep only the product words ... deleted {days} days after the request closes or the gift is sent")
  clear enough, or should it mention the gift history too (that would need a new opt-in version)?*
- Added 2026-12-15 (owner request, docs/plans/warehouse-labels.md): our internal warehouse sort labels for gifts we
  buy online now print the family's FULL home delivery address next to the child's first name, family name and gift
  (sorted by state); addresses are decrypted only for a signed-in MFA admin, each view is audited, the page is never
  cached, and it tells staff to keep printed sheets in the warehouse and shred spares. *Is printing a child's first
  name with the home address on paper acceptable under COPPA's security duty and our privacy policy ("collect"/"keep"
  address wording), or should labels carry the address and the ref only?*

## 5d. Good-deed helpers and public deed requests (new 2026-12-09, built on a branch, NOT yet live; plan docs/plans/deed-helpers.md)
- **Helpers (trusted adults the parent invites).** Each helper gets a personal link with no password. They see the
  family's children by DISPLAY NAME only and post good deeds the children could do, with an optional suggested tip.
  A parent approves every posted deed before the child sees it, and can switch a helper off at any time.
  *Is the parent's invite a sufficient parental choice under COPPA for sharing display names with that adult?*
- **Public requests.** Anyone holding a child's QR code or shared link can ask for a good deed. They give their name,
  their email (confirmed by a link) and optionally a phone number. A parent approves or declines. On a yes the PARENT
  sees those contact details and reaches out; the requester never receives the family's details. The place where a
  deed happens is shown only to the parent.
  *Is the requester's tick "the parent will see my name and contact details" enough notice?*
- **Sharing a child's link on social media is ON by default**, with the note "Turn this off if it isn't right for your
  child's age". The shared page shows only the display name, "Ask for a good deed" and "Send a tip". The link
  preview is the generic brand card, never the child.
  *Is default-on acceptable, or must the parent switch it on?*
- **Texts.** "Invite by text" opens the PARENT's own Messages app; our number never texts an invitee. Our number only
  sends the registered pay-later text, after the helper ticks the existing consent box themselves.
- **Marketing emails.** Helpers and requesters see "We'll also send you Spirit of Santa news. Unsubscribe any time
  with one click." next to the email field. The box can be unticked and helping still works. Their confirmed email
  is the double opt-in (the same news path as §5b).
  *Is a pre-ticked box with this disclosure acceptable (CAN-SPAM), or must it start unticked?*
- **Retention.** Helper and requester details are deleted 90 days after an offer closes, and on family deletion.
- **Built in H5 (2026-12-09; Privacy, Terms and the parent consent are now version `2026-12-09`, PENDING your review,
  no forced re-accept, same as §1.4):**
  - Privacy and Terms (EN + ES) have a new section "Good-deed helpers and requests". Terms add: helpers and people who
    ask must be 18 or older; suggest only deeds right for children, in a safe, public place; never contact a child
    directly (the parent contacts them after a yes); a parent stays responsible for supervising their child; tips are
    never required; **Spirit of Santa does not check the background of helpers or people who ask** (the parent
    decides who to trust). *Is that disclaimer enough, or should we say more?*
  - A helper agrees on the accept page with a required, unticked box: "I'm 18 or older and I agree to the Terms of
    Service and the Privacy Policy" (both linked). It is checked on our server, and the helper is not saved or added
    to news without it. People who ask for a deed tick a required "I'm 18 or older" box. *Is a self-declared 18+ box
    enough here (the same question as §5b)?*
  - A helper who stops on their own page is not made active again by the parent's "Switch back on". They get a new
    invite, which they must accept again.
  - Retention: an offer or request (with the requester's details and the place) is deleted 90 days after it closes
    (declined, done, expired or cancelled); a switched-off helper is deleted 90 days after the switch-off (not while
    one of their offers is still open); a request whose email is never confirmed within 48 hours stops and is deleted
    90 days later. Deleting a child deletes the requests that named only that child; deleting the family deletes all
    helpers, offers, requests and their links at once.
  - The parent's data export (and "Our data" page) lists helpers and every offer/request that reached the parent,
    with the requester's contact details. Requests never confirmed by email are only COUNTED: a stranger's unconfirmed
    details are not shown to the family.
  - Helpers' and requesters' own news subscriptions are NOT deleted with the family (their own confirmed consent, not
    the family's data; one-click unsubscribe). A ticked box never re-subscribes an address that unsubscribed before.
  - A child's request limit counts confirmed requests only, so unconfirmed spam cannot block a child.
  *Open: invited helpers who never accept stay until the parent switches them off or deletes the account. Should we
  delete them automatically after a set time? Should unconfirmed requests be deleted sooner than 90 days?*

## 5e. Good-deed reminders on the phone (new 2026-12-21, built on a branch, NOT yet live; plan docs/plans/deed-reminders.md)
- **What it is.** A parent can turn on notifications ("web push") on a phone or tablet from the parent area (PIN) and
  ticks which of their children that phone reminds. Nothing is on by default. On iPhone it works only from the Home
  Screen app (Apple's rule).
- **What a notification says.** Only the child's public display name and a fixed line, e.g. "Mia, a new good deed is
  waiting for you! 🎄". Never the deed, the helper or person who asked, or the place. It can show on a lock screen.
  *Is the display name on a lock screen acceptable with the parent's per-phone opt-in and this notice?*
- **When.** Right away when a parent says yes to a good deed (any time of day: the parent just tapped Yes), then every
  2 days at about 4 pm Central (at most 3) and one on the deed's last day; the daily reminders are never sent outside
  9 am - 8 pm Central.
- **What we keep per phone.** The push address the browser got from the phone's push service, two encryption keys
  (never shown, never logged), the kind of device (iPhone/iPad/Android/Computer/Other), language, which children,
  dates. No phone number, no device identifiers.
- **Who else is involved.** The phone's own push service (Apple, Google, Mozilla or Microsoft) passes each message on.
  Messages are end-to-end encrypted (RFC 8291), so the service can't read the child's name. *Does naming them in
  "Who we share information with" suffice, or do they need to be listed as service providers elsewhere?*
- **Retention.** Until the parent removes the phone, the push service reports it gone (404/410, e.g. notifications
  turned off), 5 failed deliveries in a row, or the account is deleted. Deleting a child takes the child off every
  phone (a phone left with no child is deleted). The data download lists the phones (kind, language, children, dates;
  never the push address or keys).
- **Versions.** Privacy and the parent consent are now `2026-12-21` (new "Reminders on the phone" section; "share"
  names the push services), PENDING your review, no forced re-accept (§1.4).

## 5f. Elf Shop prices can change until a gift is fully funded (new 2026-12-25, built on a branch, NOT yet live; plan docs/plans/soft-prices.md)

**What is new.** Gifts that Spirit of Santa buys itself from large retailers (the "Elf Shop" and a child's snapped
present) no longer have one fixed price. Partner-store gifts are NOT affected (the store sets and keeps its price).

How it works, in plain words:
1. For each such gift we keep one or more retailer pages (only the retailers on our fixed list). A daily job reads
   them. The gift's price is the HIGHEST valid retailer price (retail + tax/shipping) plus a small percentage our admin
   sets for price changes. A page counts only if it is the exact same product, in stock and sold by the retailer itself.
2. While a child is still collecting Christmas Magic for the gift, the amount it needs follows that price: it can go
   up or down a little. A change of more than 20% is never applied by the computer: the item is hidden and a person
   on our team decides.
3. When the price went UP for a gift a child is collecting for, the parent is told in the existing daily summary
   email. The child gets no message. When it went DOWN, the extra Christmas Magic goes to the child's next gift, as
   with any extra.
4. Once a gift is FULLY FUNDED its price never changes, whatever the retailer does later. We carry that risk.
5. While the season is open, a gift is only secured on a price read within the last 36 hours. If the last read is older, the gift waits in a
   visible "Checking the price" state, with all its Christmas Magic still on it, until the check is done.
6. **From the freeze date (December 1) on, the amount an unfinished gift needs can go DOWN but never UP** (changed
   2026-12-26 after an internal review; this replaces "we check the price before a December payment" and the "last
   24 hours" rule). Whatever happens after the freeze (a retailer raises its price, our admin accepts a higher price,
   a wrapping change), a gift a child already has keeps its amount. So what a parent is shown on the December pay-up
   page is exactly what completes the gift, however long the payment page stays open. A higher price found after the
   freeze only counts for gifts added later (next season). Spirit of Santa carries the difference for existing gifts.
7. A gift that has all its Christmas Magic is never dropped while the season is frozen: it is secured at its stored
   amount. Only a gift that is still short when the pay-up days end drops off (the existing "unfinished gifts" rule).

**Wording (EN + ES, source `apps/family/messages/*.json`), all PENDING YOUR REVIEW:**
- Terms, section "Snap a Gift" (`Terms.sections.snap`), new paragraph: "The price of a present that Spirit of Santa
  buys (a snapped present or one from the Elf Shop) follows the retailer's price. The Christmas Magic it needs can go
  up or down a little until the present is fully funded. While the season is open, we check the price again before a
  present is secured; while we check, it shows "Checking the price". Once a present is fully funded, its price never
  changes. From the December freeze on, the Christmas Magic an unfinished present needs can still go down but never
  up, so the amount you are shown to complete it in December is the amount that completes it." (Terms version
  2026-12-26.)
- On the gift's page, before the child adds it (`Gifts.softPriceNote`): "The Christmas Magic this gift needs can change
  a little, up or down, when the shops change their prices. Once the gift is fully funded, its price never changes."
- On the wish list (`Gifts.priceCheckingNote`, `Gifts.priceUpNote`): "This gift has all its Christmas Magic. Santa's
  elves are checking the price, then it is secured." / "The shop's price went up a little. This gift needs N more
  Christmas Magic."

**Questions for you:**
1. Is it acceptable that the amount a gift needs can rise after a family has started giving toward it, with the
   disclosure above shown BEFORE the gift is added and in the Terms? Is any extra notice or a cap needed in your state?
2. Is the daily summary email enough notice of an increase, or must the parent agree to the new amount?
3. Christmas Magic is never refunded as cash (existing rule, section 3). If a price rises and the family does not add
   more, the gift stays unfinished and follows the existing "unfinished gifts" rule. Is that still fine with this change?
4. The Terms version is display-only (no forced re-accept). Is that enough for this change?

No new personal data is collected or shared: the price check sends only product details (the retailer's page address and the product's name) to our AI
provider's web-reading tool, never anything about a child or family. Audit records of price changes hold cents only, no links.

## 5g. Gift wrapping: an optional service fee chosen by the parent (new 2026-12-25, built on a branch, NOT yet live; plan docs/plans/soft-prices.md "B")

**What is new.** Gift wrapping is now its own optional service with its own fee, instead of being part of what the
Christmas Magic rate covers.

How it works, in plain words:
1. Our admin sets one wrapping fee per gift (default $3.00, limits $0 - $20; $0 means wrapping is not offered and
   the choice is hidden). Changes are recorded in the audit log.
2. Each FAMILY has one switch in the parent area (behind the parent PIN): wrap our gifts, yes or no. It is ON by
   default, for new families and for families that signed up before this change. One sentence next to the switch
   says what wrapping adds to each gift and that the choice applies to gifts that are not yet fully funded.
3. While it is on, each gift needs its price PLUS the fee, counted in Christmas Magic (a $3.00 fee = 3 Christmas
   Magic). The wrapping part is shown on the gift's page BEFORE the child adds it, on the wish list and in the parent
   area. It applies to every kind of gift (partner-store gifts, Elf Shop gifts, a parent's surprise gift).
   **A parent's surprise gift is always wrapped and always carries the fee, whatever the switch says** (owner decision
   2026-12-25: a surprise only works wrapped). The surprise pages say so and show price + wrapping before the parent
   adds or pays; the parent area says the switch does not apply to surprise gifts. Terms sentence: "A surprise gift is
   always wrapped and always includes the wrapping, whatever that choice is."
4. When a gift becomes fully funded, the choice and the fee are fixed for that gift. Turning the switch off later, or
   a new fee from our admin, only changes gifts that are not yet fully funded. When a parent turns it off, the
   Christmas Magic that was held for wrapping on an unfinished gift goes to the child's next gift (as with any extra).
5. The fee is Spirit of Santa's. It is never part of what a partner store is paid, never part of a retailer's price,
   and it is not shown on a tax receipt. Our admin money summary shows it on its own line.

Points to note (please check):
- **Default ON** (owner decision 2026-12-25: default on, also for existing families). A family that does nothing pays the fee on every gift. It is disclosed before each gift is added and
  can be switched off at any time for gifts not yet fully funded. Is a default-on optional fee acceptable, or must a
  parent switch it on (opt in)? The default is one constant in the code and easy to change.
- **Existing families.** On the day this goes live, every gift that is not yet fully funded needs 3 more Christmas
  Magic unless the parent switches wrapping off. We planned no separate notice beyond the parent area and the gift
  pages. Is a notice (email) to existing parents needed first?
- **The fee is paid in Christmas Magic.** Christmas Magic costs $1.50 each, so a "$3.00" fee is paid with 3 Christmas
  Magic, which is $4.50 of giving (owner decision 2026-12-25: accepted as is). The family copy states the fee only in Christmas Magic ("adds 3 Christmas Magic"),
  never as "$3". Is that clear enough?
- **Donated Christmas Magic can pay it.** Christmas Magic from relatives' gifts and from community donations fills a
  child's gifts, including the wrapping part. A donor to "kids near me" may therefore pay for wrapping. Does the
  donation wording need to say so?
- **Wording changed.** Terms "Christmas Magic" section and the surprise-gift note no longer say the rate "helps cover
  ... gift wrapping". New Terms sentences (`Terms.sections.points`, EN; ES in `apps/family/messages/es.json`): "Gift
  wrapping is an optional service: a parent can switch it on or off for the family in the parent area. While it is on,
  each gift needs a little more Christmas Magic for wrapping (the amount is shown on the gift and in the parent area)
  until the gift is fully funded; a fully funded gift keeps the choice it was funded with."
- Parent area (`Parent.wrapIntro`): "We can wrap each gift before we send it. Wrapping adds N Christmas Magic to what
  each gift needs. Your choice applies to gifts that are not yet fully funded; a gift that is already fully funded
  keeps the choice it was funded with."
- Gift page (`Gifts.wrapPart`): "+ N Christmas Magic for gift wrapping = T in all. Gift wrapping can be turned off in
  the parent area."
- From the freeze date until the new season opens, a parent can switch wrapping OFF but not ON (an existing gift
  never needs more once the season is frozen). The parent area says so when they try.
- Snap a Gift: the amount on the parent's Yes / No card and waiting list is price + wrapping, with a line saying which
  part is wrapping (`Snap.parent.wrapIncluded`).
- The Terms version is now 2026-12-25 (one version for soft prices + gift wrapping + review fixes; set to the real release date at push time; display only, no forced re-accept), same question as 5f.4.

No new personal data: the family's choice is one yes/no value on the family record; the audit record holds on/off only.

## 5h. Snap a Gift: a barcode picture of a toy already in the Elf Shop is added without a new check (new 2026-12-26, built on a branch, NOT yet live; plan docs/plans/upc-match.md Part B)

**What is new.** Until now every picture a child sent became a request that a person on our team checked. Now there
is ONE exception, decided by the owner on 2026-12-25 ("when a toy is added to the gift shop it stays there; a
snapped gift follows the same rules as the others").

How it works, in plain words:
1. Our team can save a product's barcode number on a toy in our own Elf Shop. Only an admin can do that, and only
   for a toy the team already checked (banned categories, age, recall check, price) when it was put in the shop.
2. When a child uses the "picture of the barcode" button and the number read from the picture is saved on exactly
   ONE Elf Shop toy that is on sale and in stock, that toy goes on the child's wish list at once. No person looks at
   that picture's result first, and the parent is not asked to confirm.
3. It is the same as the child tapping "Add" on that toy in the gift browser, with the same rules: the child's
   Christmas Magic must already cover the whole price (plus wrapping, if the family uses it) from payments at least
   7 days old, never above the parent's highest price, within the gift limit. If a rule says no, nothing is added and
   nothing is stored; the child is shown the toy's page.
4. It still needs the parent's Snap a Gift opt-in for that child (current wording) and our on/off switch, checked at
   the moment of the add. It never happens in the December freeze or for the early pictures sent from December 26
   for next Christmas. The "picture of the present" button never uses it.
5. The parent gets the same "a present is on the wish list" email as for a present our team approved.
6. What we keep for such a picture is LESS than for a normal one: no request record, no barcode number and none of
   the AI's product words; only the wish-list entry (like any gift) and one audit record with ids. The picture
   itself is never kept, as before.

**New wording (EN + ES, source `Terms.sections.snap` in `apps/family/messages/*.json`), PENDING YOUR REVIEW:**
- Replaced: "Our team checks every request." → "Our team checks every product that Spirit of Santa buys (a snapped present or one from the Elf Shop) before it goes in the Elf Shop or on a
  wish list. A picture of a product that is already in the Elf Shop can put that present on the wish list without a
  new check."
- Changed: "We check product recalls before we approve a present." → "We check product recalls before we approve a
  present or add it to the Elf Shop."
- Spanish: "Nuestro equipo revisa cada producto antes de que entre en la Tienda de los duendes o en una lista de
  deseos. La foto de un producto que ya está en la Tienda de los duendes puede agregar ese regalo a la lista de deseos
  sin una nueva revisión." and "… antes de aprobar un regalo o de agregarlo a la Tienda de los duendes."
- The Terms version is now `2026-12-25b`. It is display only: the number is printed at the top of /terms and nobody
  is asked to accept the Terms again.
- NOT changed: the privacy policy, the parental consent notice and the per-child Snap a Gift opt-in notice
  (`snap-2026-12-05b`). Changing the opt-in notice would pause Snap a Gift for every child until each parent
  confirms again.

Questions:
1. Is the new Terms sentence accurate and enough, given that the recall check and the "right for this age" check for
   such a toy were made when it entered the Elf Shop (and are repeated by our daily job for price and stock only),
   not again for each child? The age check in particular is per PRODUCT here, not per CHILD.
2. Must the parent's per-child opt-in notice say that a barcode picture can put a present on the list without a
   person checking that picture (a new opt-in version, which pauses the feature until each parent confirms), or is
   the Terms sentence plus the existing notice enough?
3. A present added this way is normally fully funded and secured at once, and the Terms say a secured present is not
   refunded as cash. Is the email to the parent after the fact enough, or should the parent approve first?
4. Does the privacy policy need a sentence for this case, although less is stored than the policy describes?

## 6. Store agreement

Stores accept the agreement at sign-up. New in this version: held items are kept for the child and shipped to
Spirit of Santa by December 10; billing uses the discount in force when Spirit of Santa receives the item; items
and prices can change only January 1 – March 31 (stock any time); last season's items are copied each January 1.
*Is the guarantee ("available at the listed price for the season, or an equal or better substitute") enforceable
for stock held up to 11 months?*

## 7. Things saved in the visitor's browser (no wording yet)

The family site saves two small items in the browser's own storage (localStorage). They are never sent to us, and
there are no tracking or advertising cookies.
- `sos.theme`: the chosen look, "winter" or "festive" (added 2026-11-08).
- `sos.celebrated`: which "Fully funded!" celebrations were already shown on this device.

The sign-in session and the language choice use ordinary cookies. The privacy policy doesn't mention cookies or
browser storage at all today.
*Should /privacy add a short "cookies and browser storage" paragraph? If so, it needs a new PRIVACY_VERSION.*

## Where to read the exact wording

- Family site: /privacy, /terms, /text-messages, the sign-up consent step, /parent/delete-account.
- Store site: the sign-up agreement step.
- Source files (for the developer): `apps/family/messages/en.json` and `es.json` (Privacy, Terms, DeleteAccount),
  `apps/store/messages/*.json` (StoreAgreement), versions in `packages/lib/src/family.ts` and `packages/lib/src/store.ts`.

### Added 2026-12-26: barcode pictures are read for the number only
The privacy and opt-in notices now say: from a barcode picture we keep only the barcode number and ignore the rest
(before: every picture showing a person or personal writing was refused; that now applies to pictures of the present
itself). The picture is still sent once and never stored by us. The AI no longer refuses a product as "not allowed": it
warns our team, who decide. Question: does this wording change need a new notice version (parents confirm again)?
Also added 2026-12-26: a child may send a saved picture or a screenshot of a shop's page. The notices say that people in
the shop's own pictures and an account name or delivery place on that page are ignored and never kept (not refused).
Also added 2026-12-26: a live barcode scanner. The camera picture is read on the phone and never leaves it; only the
barcode number is sent to us (no AI). The privacy notice says so.
Also changed 2026-12-26: the barcode number now goes to UPCitemdb automatically when a child scans it (before: only when
our team pressed "Find it"). Still only the number. The privacy notice says "we may send" instead of "our team may send".
