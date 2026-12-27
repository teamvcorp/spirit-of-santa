# "Request from Santa" browser extension: plan

Status: **APPROVED by the owner 2026-12-26** ("the rest as you say", after answering questions 4 and 5). E0 + E1 done (local branch browser-extension); next E2.
Research behind it: [browser-extensions.md](../vendor/browser-extensions.md) (Chrome / Edge),
[coppa-notes.md](../legal/coppa-notes.md) (children's privacy).

## 1. What it does

On a product page a child opens the extension, picks their profile and taps **Request from Santa**. The product waits
for a parent. Only after the parent says yes do the elves (admin) see it. Christmas Magic is touched only after the
admin confirms price, safety and store.

```
child taps -> PageRequest "waiting"            no slot, no Christmas Magic, admin can't see it
  parent declines, or 14 days pass -> closed    deleted 30 days later
  parent approves -> PhotoGiftRequest "pending_admin"   takes a wish-list slot; store search starts by itself
      -> TODAY'S Snap a Gift path, unchanged: admin confirms store + price + safety
      -> added to the list when Christmas Magic covers it
```

## 2. What we reuse

| Need | Already in the repo |
| --- | --- |
| Admin review, store search, price, "Buy from store" | `packages/families/src/photo-gift-admin.ts` |
| Item cap (gifts + waiting requests) | `packages/wishlists/src/slots.ts` |
| Dates and freeze | `getSeasonState`, `snapSeason` |
| Same product, different links | `productKey()` in `packages/lib/src/photo-gifts.ts` |
| Safe picture download (exact hosts, redirects checked) | `fetchRemoteImage` + `isRetailerImageUrl` |
| Parent PIN check | `unlockedParentOrNull`, `requireUnlockedPage` |
| Rate limits, purpose keys, audit log, erase, export | `@repo/auth`, `@repo/families` |

$1.50 = 1 point stays in `packages/lib/constants.ts`. The extension never sees or sends a point value.

## 3. Key choices, and why

1. **Separate collection until the parent approves.** The admin queue, slot counts and clean-up all query
   `PhotoGiftRequest`. Unapproved requests must not leak into any of them, so they live in `PageRequest`.
2. **Link with a short code, not a password.** The parent makes a one-time code behind the PIN and types it into the
   extension. The extension never sees the password, PIN or site cookies.
3. **No long-lived secret is stored in the browser.** At linking, the extension makes a key pair with the browser's
   built-in WebCrypto. The private key is marked non-extractable: it can sign, but it can't be read out. To get a
   10-minute token, the extension signs a one-time challenge from our server. (A long-lived token in
   `chrome.storage.local` would sit unencrypted on the disk.)
4. **The token does two things:** list the display names of the linked children, and create a request. Every route
   checks it against the database, so unlinking works at once. No other route accepts it. The extension routes ignore
   site cookies.
5. **Read the page only on the tap.** Permissions: `activeTab`, `scripting`, `storage`. No background script, no
   content script on every page, no history or tabs permission, no analytics.
6. **Any shop works (owner 2026-12-26), but nothing odd is sent by accident.** With a product signal (product data, or a
   known retailer product link) one tap sends it. Without one, common on small shops, the child first sees the title and
   shop that would be sent and taps "Yes, this is a present" or "Cancel". Until then nothing leaves the browser, so an
   email or school page isn't sent by mistake. Missing price, title or picture is still fine.
7. **Links are cleaned in the browser and again on the server.** Query strings and `#` parts are dropped because they
   can hold search words or session ids (the few that identify a product are kept, e.g. Barnes & Noble `ean`).
8. **The server never opens a page a child sent.** It may download a picture only from the retailer picture hosts we
   already allow. Other shops: no picture; the link is shown as plain text with the shop's name.
9. **Page price is a hint.** Labelled "price on the page"; the admin's confirmed price is the only real one.
10. **No new runtime dependency.** Plain TypeScript, HTML and CSS compiled with the repo's own TypeScript. One
    dev-only types package (`@types/chrome`). The published code stays readable for store reviewers.

## 4. Data model

**ExtensionLinkCode** (new): `familyId`, `createdByUserId`, `kidIds[]`, `codeHash` (keyed hash), `expiresAt`
(10 minutes, auto-deleted), `usedAt`. The code has 8 characters without look-alikes; wrong tries are rate limited.

**ExtensionDevice** (new): `familyId`, `linkedByUserId`, `kidIds[]`, `label` (picked from a list, e.g. "Family
computer"), `publicKey`, `challengeHash` + `challengeExpiresAt`, `tokenHash` + `tokenExpiresAt`, `lastUsedOn` (day
only), `expiresAt` (90 days without use), `revokedAt`. At most 5 per family.

**PageRequest** (new):

| Field | Notes |
| --- | --- |
| `familyId`, `kidId`, `seasonYear` | set by the server |
| `source` | `extension` or `paste` |
| `deviceId`, `clientRequestId` | unique together: a double tap or retry makes one request |
| `status` | `waiting`, `approved`, `declined`, `expired`, `cancelled` |
| `page.url`, `page.host`, `page.productKey` | https only, cleaned, max 500 characters |
| `page.title`, `page.priceCents`, `page.currency`, `page.upc`, `page.imageUrl` | each optional |
| `decidedByUserId`, `decidedAt`, `photoGiftRequestId` | the approval trail |
| `closedAt`, `purgeAt` | auto-delete |

Indexes: parent queue, waiting count per child, idempotency, purge. Production needs `db:sync-indexes`.

**Changes to existing models**
- `Kid.pageRequests`: consent record (`enabledAt`, `consentVersion`, `byUserId`), same shape as `Kid.photoGifts`.
- `PhotoGiftRequest`: `source` (`snap` by default, or `page`) and an admin-only `page` hint (link, shop, page price).
- The add gate checks the consent that matches the source. Today it only knows the Snap a Gift opt-in.
- `PlatformSettings`: a separate on/off switch for this feature, off by default.

## 5. API routes (family app, `/api/ext/v1`)

| Route | Proof needed | Does |
| --- | --- | --- |
| `POST /link` | one-time code + public key | links the browser, returns a device id |
| `POST /challenge` | device id | one-time challenge, 2 minutes |
| `POST /token` | signed challenge | 10-minute token |
| `GET /profiles` | token | linked children: id + display name only |
| `POST /requests` | token | creates one `waiting` request |
| `POST /unlink` | token | the extension unlinks itself |

All routes: strict Zod, JSON only, 8 KB body limit, `no-store`, CORS for our two extension ids only, no cookies, general
error codes, no page data in logs. There is deliberately no approve, spend, list or status route.

Starting limits: linking 5 tries per 15 minutes per network; 10 requests per child per day, 20 per family per day; at
most 5 waiting per child.

Parent work uses Server Actions with the PIN checked again in each: make code, unlink, choose children, approve,
decline. Approval is one transaction: check the PIN, consent, season and slot, move `waiting` to `approved`, create
the `PhotoGiftRequest`, write the audit row.

## 6. Screens (English + Spanish, keyboard and screen-reader friendly)

**Extension:** (1) Link: what is sent and why, code box, agree button. (2) Pick profile + big "Request from Santa"
button. (3) Result: "Sent! Your grown-up will look at it", or already asked / "Is this a present?" (page without product data) / too many waiting /
closed for the season / link again / no internet. A small Unlink button. No list, points or parent links.

**Family app, parent area (PIN):** "Browser button" page (choose children, consent text, code with countdown, linked
browsers with Unlink), and "Requests from the web" cards (child, picture if allowed, title the parent can correct,
shop, page price, Approve / Decline). Approval needs a title, so the elves have something to search for.

**Family app, child page:** "Paste a link" next to Snap a Gift (section 7); a tile "Waiting for your grown-up".

**Admin:** existing Snap a Gift queue with a "From a web page" label, the shop name and the page price as a hint.
Settings: the new switch.

## 7. Phones and tablets

**Recommended: "Paste a link" in the family app.** It works on every phone and uses the same service, limits and
parent approval. The server does not open the link; the child types the present's name if the link doesn't show it.
Later option: "Share to Spirit of Santa" for Android phones with the app installed (Web Share Target). Our source
lists iPhone Safari as not supporting it, so pasting stays the main way.

## 8. Risks

| Risk | What we do |
| --- | --- |
| Harmful text in a page title | plain text only, control characters stripped, length limits, React escaping |
| Page text tries to steer the AI store search | search runs only after parent approval, text passed as data, answers must be allowed retailer links, admin confirms |
| Stolen or shared computer | token can only ask; parent unlinks; links expire |
| One child uses a sibling's profile | same as on the site today; the parent sees the name and decides |
| Fake product details from a modified browser | treated as hints; admin checks the real store page |
| Lists shown publicly | requests and lists are never public; only an admin-approved product can become a Kids' favorite, with no child or family shown |
| Shops change their pages | three fallbacks (product data, share tags, page heading); blanks accepted |
| Admin workload and the 100 store searches a day | parent gate, limits, on/off switch |
| Store review delay or rejection | few permissions, readable code, unlisted first |
| `/api/ext/v1` changes break old installs | versioned path; old version kept until installs move on |

## 9. Tests

- **Unit:** link cleaning, price reading (US formats, ranges, other currencies), page reading on saved sample pages for
  the six retailers, small shops with and without product data, and an ordinary page, code format, state changes, season edges at Dec 1.
- **API:** wrong, expired and reused codes; replayed challenge; expired token; unlinked device; a sibling not linked;
  another family's child; oversize and extra fields; every limit; two identical posts at once.
- **Security:** the token is refused by every parent, kid and admin route; site cookies are refused by `/api/ext`;
  SSRF tries (IP addresses, localhost, redirects, look-alike hosts); HTML and script in every field.
- **Money:** ledger checks prove no Christmas Magic moves before the admin step; the cap holds under parallel approvals.
- **End to end** (dev database only): real extension loaded in Chrome and Edge, link, request, approve, admin, wish
  list; in both languages; erase and export include the new data.
- **By hand:** one live page at each retailer, before each release.

## 10. Build steps (each one: build, test, commit, review, fix)

- **E0 Proof (throwaway):** confirm that opening the popup grants page access, and that our server's CORS answer is
  enough without a site permission. If not, add one permission for `www.spiritofsanta.com` only.
  **DONE 2026-12-26: both work in Chrome and Edge, no extra permission needed** (details: vendor notes).
- **E1 Rules and data:** shared rules, models, settings switch, erase, export, clean-up.
  **DONE 2026-12-26.** As built: rules `@repo/lib/page-requests`; models `PageRequest`, `ExtensionDevice`,
  `ExtensionLinkCode`; `Kid.pageRequests`; switch `pageRequestsSwitchOn` / `setPageRequestsEnabled` (no admin button yet:
  comes with E3); erase, data copy, daily clean-up. Moved to E3, where they are first used: `PhotoGiftRequest.source` +
  page hint, the add gate's consent by source, and what Snap a Gift's opt-out does to web requests.
  **Before switching on in production: `npm run db:sync-indexes`** (the one-request-per-tap rule is a unique index).
- **E2 Link and API:** routes, parent "Browser button" page, consent.
- **E3 Parent approval and handoff** to the admin queue; notifications (page + existing daily email).
- **E4 Paste a link** on the child page. Useful by itself, before any store approves the extension.
- **E5 Extension:** `apps/extension`, English + Spanish, Chrome + Edge.
  **E2 + E5 DONE 2026-12-26** (branch browser-addon). Different from this plan: one permission fewer (no `storage`); `/profiles` is part of
  `/token`; the present's name and shop are always shown before the tap; same switch and parent consent as Snap a Gift; the parent page
  tells phones to paste a link and Safari/Firefox to get Chrome or Edge. Chrome and Edge behaved the same in every test.
- **E6 Release** (steps and texts: extension-release.md): legal text, store listings (unlisted first), your own family as testers, then public.

The owner does: Chrome Web Store account (one-time fee, 2-step verification) and Microsoft Partner Center account (no
registration fee); lawyer review; switching it on. Chrome says most reviews take a few days, sometimes a few weeks;
Edge says up to seven business days.

## 11. Questions and decisions

Settled 2026-12-26: 4 and 5 answered by the owner; for all the others the written default is the decision.

1. **Time zone.** The request says New York. The whole site freezes at midnight **Central** (`SEASON_TIME_ZONE`), as
   December 1 starts. Default: keep Central, so the extension and site close together.
2. **Last day to ask.** Snap a Gift stops 16 days before the freeze (last day Nov 15) so the elves have time.
   Default: the same last day here, and the same early opening from Dec 26.
3. **When does a request use one of the child's slots?** Default: when the parent approves. Until then at most 5 can
   wait. The existing "2 being checked by the elves at once" limit is shared with Snap a Gift.
4. **Which shops?** ANSWERED by the owner 2026-12-26: "request can come from anywhere". Any https shop page is accepted.
   Buying, owner 2026-12-26: "if we can find in our approved retailer fine easy path but otherwise we will just expand our
   stores". So: buy from the approved list (`PHOTO_GIFT_RETAILERS`, six today) and add a retailer there when needed,
   after checking its web and picture hosts. Admin sees which shops children ask from, so the owner knows what to add.
5. **Kids' favorites.** ANSWERED by the owner 2026-12-26: "yes", approved web requests can become public Kids' favorites.
   My reading, to confirm: same as Snap a Gift (shared by default, the admin can untick it). Only the product is public:
   never the child, the family or the wish list, and "wished by" totals show only from 5 children up.
6. **Toy already in the Elf Shop.** Default: the parent's approval puts it straight on the list, with no second admin
   check, under the normal Elf Shop rules.
7. **Barcode number.** Not in the request, but many shop pages carry it and it makes the admin check much surer.
   Default: capture it when present.
8. **Launch before the lawyer answers?** OWNER 2026-12-26: YES, both paste-a-link and the add-on ("can go live now so can addon"). Earlier default: no. Build and test, but keep the switch off.
