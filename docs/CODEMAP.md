# turboSanta CODEMAP

> Read this before exploring. Keep it current when packages/routes are added.
> Last updated: 2026-11-05 (Phase 3 slice 2: season controls). Status: **Phase 1: shared packages, i18n, sign-in, image storage, home-screen icons done; placeholder pages otherwise.**
> Rules/constants: [../CLAUDE.md](../CLAUDE.md). Roadmap: [../SpiritOfSanta.md](../SpiritOfSanta.md).

## Layout

| Path | What |
|---|---|
| `apps/family` :3000 | Next 16 app. `auth.ts`, `app/api/auth/[...nextauth]/route.ts`, `proxy.ts` (locale), `i18n/`, `messages/`, `app/[locale]/` (layout, placeholder page, not-found, `[...rest]` catch-all), `app/icon.tsx` + `apple-icon.tsx` + `manifest.ts`, `app/api/webhooks/stripe/route.ts` |
| `apps/store` :3001 | Same skeleton + `/register`, `/verify`, `/accept-invite`, `/accept-rep-invite`; `dashboard/` (overview, `items/` list + `new` + `[id]`, `profile/` details + photos, `reps/`), `dashboard/actions.ts` (owner Server Actions), `api/cron/purge-signups` |
| `apps/admin` :3002 | Same skeleton (+ `robots: noindex`). Dashboard (pending count), `stores/` queue, `stores/[id]` detail + actions, `stores/invite`, `stores/actions.ts` (admin Server Actions) |
| `packages/lib` | Client-safe: `season`, `roles`, `limits`, `format`, `locales`, `cookies`. **Server-only:** `constants`, `points` |
| `packages/i18n` | next-intl factories (routing, request, proxy), `Common` messages, `LocaleSwitcher`, `getCommonTranslator` for SMS/push |
| `packages/db` | `connectDb()`, `withTransaction()` + 12 Mongoose models incl. `Payment` (money records) and `StripeEvent` (webhook log) (server-only) |
| `packages/email` | **Server-only** `sendEmail()` via Resend + pure `renderEmail()` templates (en/es, escaped, link allow-list). Dev prints instead of sending |
| `packages/deeds` | **Server-only** deed catalog (`catalog.ts`) + client-safe zod (`schemas.ts`). Phase 4 deed flow goes here too |
| `packages/stores` | **Server-only** store business logic: `engagement.ts` (`recordItemView` for the family app in Phase 6, `wishListTotals`) + pure `engagement-math.ts`, `admin.ts` (approve/reject/suspend/reinstate/discount/invite/resend/cancel: atomic transitions + AuditLog + owner emails), `owner.ts` (profile, photos, reps; ownership re-checked from the DB on every call), `items.ts` (catalog: window, 50 limit, owner-only pricing, photos), `queries.ts` (queue, detail), `schemas.ts` (discount % → bps), `urls.ts` (STORE_APP_URL) |
| `packages/payments` | **Server-only** Stripe: `client` (`getStripe`, `expectedLivemode`), `metadata` (`sos_*` payment-label contract), `webhook` (verify → dedupe → `handlers`) |
| `packages/auth` | NextAuth v4 options, guards, argon2id hashing, parent PIN (server-only); UI: `SignInSlot`/`SignInForm`, `AccountMenu`, `SignOutButton`; `safeCallbackPath` (open-redirect guard); `scripts/seed-dev.ts`; account flows (`account-flows.ts`: store sign-up, verify, resend, forgot/reset), `tokens.ts` (hashed single-use links), `rate-limit.ts`, `schemas.ts`, shared forms (`forms.tsx`, `token-slot.tsx`, `form-actions.ts`) |
| `packages/ui` | Button, TextField, Card, Alert, SiteHeader, `cn`, `theme.css` (brand tokens, `danger`, focus ring), `app-icon` (icon art + manifest factory), `logo`, `share-image` (link-preview card); logo files in `packages/ui/assets/` (guide: docs/brand.md) |
| `packages/storage` | **Server-only** `images` (`uploadPublicImage`/`deletePublicImage` on public Vercel Blob, sharp re-encode); client-safe `image-rules` (limits, magic-byte sniff, `blobImagesConfig` for next.config, several store ids); client-safe `blob-env` (`blobWriteToken` = MY_SANTA token or undefined, `blobStoreIds`; 2026-12-15) |
| `packages/eslint-config` | `./base` (packages), `./next-js` (apps). only-warn + `--max-warnings 0` |
| `packages/typescript-config` | `base`, `nextjs` (apps), `library` (lib/db/auth), `react-library` (ui) |
| `docs/vendor/` | Version-specific notes: `totp-mfa.md` (admin MFA + qrcode), `mongoose-9.md`, `next-auth-v4.md`, `next-intl.md`, `vercel-blob.md` (also icons), `stripe.md`, `resend.md` |

## Key decisions (why things look the way they do)

- **Units:** money = integer **cents**; points = integer **centipoints** (1 pt = 100). Tip→points
  rounds down, points→money rounds up, item cost in centipoints = retail cents. (`packages/lib/src/points.ts`)
- **Server-only enforcement:** `import "server-only"` in constants/points/db/auth makes a client
  import a build error (verified).
- **Season dates** are evaluated in `America/Chicago` (`SEASON_TIME_ZONE`). DB `Season` doc overrides defaults.
- **Roles:** `child | parent | store_owner | store_rep | admin`; `APP_ROLES` limits which roles may sign in per app.
  Kids are `Kid` records, not Users (COPPA). Community tippers have no account.
- **Ledger:** `Transaction` is append-only (Mongoose middleware) with `idempotencyKey` unique index.
  Kid balances are a cache; change them only with ledger inserts in one DB transaction.
- **Mongoose globals:** `sanitizeFilter: true` (wrap OUR operators in `trusted()`), `strictQuery: "throw"`.
- **Auth:** credentials + JWT, per-app cookies (`__Host-` in prod), 5-try/15-min lockout, timing-equalised
  unknown-email path, 5-min revocation re-check via `User.sessionVersion`, generic errors only.
- **Parent PIN:** argon2id hash on Family, own lockout, 15-min HMAC-signed unlock cookie bound to family+user.
- **i18n:** English at `/`, Spanish at `/es` (next-intl, `as-needed`). Locale read via
  `next/root-params` so pages stay static. All UI text goes in `messages/*.json`, never inline;
  shared strings live in `Common`. Parity test fails on any missing Spanish key. See `docs/vendor/next-intl.md`.
- **Images (2026-11-05):** public Vercel Blob store, product/store photos ONLY (never kids/families/documents).
  Every upload is size-capped (4 MB), type-checked by magic bytes, re-encoded to WebP with EXIF/GPS
  stripped, and stored as `<folder>/<ownerId>/<uuid>.webp`. DB keeps `{ url, pathname }`. See `docs/vendor/vercel-blob.md`.
- **Payments (2026-11-05):** Stripe webhook credits tips/bonuses (ledger + balance + deed in one DB transaction,
  idempotent per PaymentIntent). **No refunds at all**: refunds/chargebacks recorded on `Payment` + flagged, points kept.
  Donations/pay-ups recorded as "held" until Phases 5–6. See `docs/vendor/stripe.md`.
  **Also fulfilled on the return page (2026-11-06):** registration/tip/donation status pages call
  `fulfilPaidPaymentIntent` (same idempotent handler) when Stripe says the session is paid, so a late or missing
  webhook (always the case locally without the Stripe CLI) doesn't leave kids "awaiting". E2E `stripe-return-fulfil.ts`.
- **Back to where you were after the PIN (2026-11-06, user bug "Record a good deed → parent page"):**
  `requireUnlockedPage(next)` sends a locked parent to `/parent/pin?next=<path>`; the PIN forms carry `next` and the
  actions go there. `safeNext()` (apps/family/lib/parent.ts) is an ALLOW-LIST of family paths (no open redirect).
  Every PIN page passes its own path. E2E deeds 18 (incl. forged next=), bonus 13.
- **Who records deeds (roadmap):** the PARENT picks from the catalog and submits (PIN). No kid-facing "choose a deed
  to do" screen exists (asked user 2026-11-06).
- **Parent PIN lock-state changes = full page load (2026-11-06):** set PIN / unlock return `{ to }` and the form does
  `window.location.replace` (the client router otherwise replayed a cached "/parent → /parent/pin" redirect, so the
  first correct PIN "failed"). Lock = server redirect home. E2E kids test clicks links like a user (20 checks).
- **No PWA (2026-11-05), changed 2026-12-21:** no offline app/cache, but the FAMILY manifest is now `display: "standalone"`
  (opens as an app from the Home Screen: Apple needs that for notifications) and a push-only `/sw.js` exists (no fetch
  handler, no cache). Store/admin stay `browser`. See "Good-deed reminders on the phone" below.
- **TS source packages:** no build step; Next transpiles them. Relative imports use `.ts` extensions
  (Node type-stripping for tests). Mongoose must be default-imported (CJS) in packages/db.

## Toolchain (pinned)

Node >= 24.7 (built-in `crypto.argon2`) · npm 11 · Next 16.4.5 · React 19.3.1 · **TypeScript 6.0.3**
(not 7: typescript-eslint rejects TS 7; revisit when supported) · ESLint 9.39.5 · Mongoose 9.11.4 ·
next-auth 4.24.15 · Zod 4.6.7 · Turbo 2.11.

Turbo `transit` task makes app builds/checks re-run when internal packages change. **Without it
the app build cache goes stale** (seen while building this).

## Commands

`npm run dev | build | lint | check-types | test` (via turbo). One workspace: `--filter=family`.
Tests: Node's built-in runner (`node --conditions=react-server --test`), no DB required.

**Dev database + test accounts:** local `.env.local` files use database `spiritofsanta_dev`
(Vercel uses `spiritofsanta`). `npm run seed:dev` (needs `SEED_PASSWORD`, 12+ chars) creates
`dev-parent@`, `dev-owner@`, `dev-rep@`, `dev-admin@spiritofsanta.test` + a Dev Family and
Dev Toy Shop; refuses any DB not ending in `_dev`. `npm run seed:dev -- --remove` deletes them.

**E2E scripts:** `scripts/e2e/signin.mjs`, `roles.mjs` (need seeded users), `stripe-webhook.ts` (self-contained,
creates + deletes its own fixtures in the `_dev` DB; `--real-stripe` adds a real test payment). Usage in file headers.

**PowerShell 5 gotcha:** `Set-Content -Encoding utf8` writes a BOM (breaks some JSON parsers). Use the Write tool
or `[IO.File]::WriteAllText(path, text, (New-Object Text.UTF8Encoding $false))`.

**Local server gotcha (Windows):** `netstat`/`Get-NetTCPConnection` may not show a `next start`
listener. Find strays with `Get-CimInstance Win32_Process -Filter "Name='node.exe'"` and match
the command line; stop by PID only. Old servers silently answer tests with stale builds.

## Local docs (read before guessing)

- Next.js 16: `node_modules/next/dist/docs/` (breaking changes vs. training data)
- Turborepo: `node_modules/turbo/docs/`
- Our notes: `docs/vendor/*.md`
- Spanish copy: style rules + open fix list `docs/i18n/es-glossary.md` (follow it for every es.json edit); last full review + owner report with back-translations and legal appendix `docs/i18n/es-review-2026-12-10.md`

## Phase 1 status vs. SpiritOfSanta.md (reviewed 2026-11-04)

Done: monorepo, CLAUDE.md, full schema, NextAuth roles, parent PIN, i18n (en/es).

**Accounts:** Atlas ✅ (cluster `santaadmin.10ptpiw`, db `spiritofsanta`, per-app `.env.local`, ping OK).
Stripe test keys ✅ (family + store; remove from store). NEXTAUTH_SECRET ✅ (all 3). Vercel Blob ✅ (public store;
`BLOB_*` in store `.env.local`). **Still blank:** Twilio, FCM, Vercel projects, domains. Family + admin need
`BLOB_STORE_ID` (not secret) for store photos to display.

**Agreed next order (code):**
1. ✅ i18n with **next-intl** (roadmap said next-i18next, Pages Router only; swap still to confirm with user)
2. ✅ Shared UI components + sign-in pages per app (e2e-tested against Atlas dev DB, all 3 apps)
3. ✅ Image upload helper: **Vercel Blob (public)** instead of Cloudinary (`packages/storage`; live round trip verified)
4. ✅ Seed script + end-to-end login test (pulled forward). `scripts/e2e/signin.mjs` and `roles.mjs`
   run against a started app (usage in file headers); not in CI yet (needs a dev DB in CI).
5. ✅ Home-screen icons + manifest (user: no installable app, so no Serwist/offline). FCM push moved to Phase 7;
   iOS only allows web push for Home Screen web apps, so plan SMS/email fallback there.

**No Stripe Connect (user decision 2026-11-04):** stores are paid by check or outside the app.
Stripe only collects money (tips, parent bonuses/pay-ups, donations) into the platform account.
Store payouts will need an admin-recorded payout log (TODO below), not Stripe.

**Stripe webhook endpoint (one; route BUILT 2026-11-05, 22/22 E2E incl. a real test payment):**
- `https://spiritofsanta.com/api/webhooks/stripe` (family; "Your account"; snapshot payloads):
  payment_intent.succeeded / .payment_failed / .canceled; checkout.session.completed / .expired /
  .async_payment_succeeded / .async_payment_failed; charge.refunded; charge.dispute.created / .closed
- Its `whsec_` secret → family `STRIPE_WEBHOOK_SECRET` in Vercel; local `.env.local` uses the
  secret printed by `stripe listen --forward-to localhost:3000/api/webhooks/stripe`.
- Store app needs **no** Stripe keys (least privilege: remove them from its env). Admin may later
  need `STRIPE_SECRET_KEY` only if refunds are issued from the admin app.
  Stripe doesn't follow redirects, so use the exact canonical host (apex vs www).
- Pay-later 7-day expiry: Payment Links don't expire on their own; our code deactivates them.
- Handler rule: read the raw body, verify the signature first, dedupe on `event.id`, return 2xx fast.
- **Set the endpoint API version to `2026-09-30.endive`** (account default is still 2022-11-15).

Check each library against the bundled Next 16 docs before use; save notes in `docs/vendor/`.
Deadline that matters most: **Store MVP live Jan 1, 2027.**

## Phase 2 decisions (user, 2026-11-05)

- **Email:** Resend, sending domain `fyht4.com` (verified). Default from: `Spirit of Santa <no-reply@fyht4.com>`.
- **Payout:** per-store discount % agreed with admin at approval. Store bills Spirit of Santa the agreed wholesale
  cost (retail − discount); we keep the difference. Stored as integer basis points on Store.
- **Pending/invited stores** may set up profile + items immediately; dashboards show a Pending/Invited badge;
  families see a store only once approved.
- **Pricing:** owners set prices; reps add/edit item details + inventory (rep-created items wait for a price).
- **Agreement wording is a DRAFT** (`StoreAgreement` messages, version `2026-11-05`): user must review before launch.
- Slices: 1 accounts+email (DONE, 349c069) · 2 admin approval/invite (DONE, d900b67 + review fixes 44e58aa) · 3 owner dashboard/reps (DONE, ce397ac + 5a9b255) · 4 item catalog (DONE, 4d96799 + b3d07b9) · 5 engagement stats (DONE, 43515e4 + review fixes). Phase 2 buildable scope complete; rep "mark shipped" waits for Phase 6.

## Phase 2 gotchas (learned 2026-11-05)

- **Forms + Cache Components:** a Server Action form submitted BEFORE hydration runs the action,
  but the production response doesn't show its result (dev does). Every form keeps submit
  disabled until hydrated (`@repo/ui/use-hydrated`). Verified with a real browser (Edge).
- **React 19 resets forms after an action:** selects/checkboxes lose echoed defaults. Error
  results carry a `nonce`; the form uses it as `key` to re-mount with the echoed `values`.
- **next-intl embeds ALL messages in the page JSON**: E2E checks must look inside rendered
  `role="alert|status"` boxes (`shown()` in `scripts/e2e/lib.ts`), never `html.includes(text)`.
  Next also renders its own `role="alert"` route announcer: scope browser locators to `main`.
- **`after()`** didn't run reliably in dev for Server Actions; emails are sent inline and
  public account actions are padded to a 1.5 s minimum response (no account enumeration by timing).
- **Next dev-only InvariantError** ("cookies object does not match") from `getServerSession` when
  re-rendering after a no-JS form post: dev-mode code path only; production is clean.
- **Browser E2E:** `playwright-core` (dev dep, no browser download) with `channel: "msedge"`.
  `scripts/e2e/browser-store.ts` runs against `next start`; production SENDS email, so only
  `delivered+...@resend.dev` addresses may receive mail there.
- Sign-in now requires `status: "active"` in every app (pending = email not verified).
- **Account abuse controls (slice 1 review, 2026-11-05):** per-IP limits key IPv6 by /64 (`ipKey`); per-email
  limits are SILENT (answer "sent", skip sending) so strangers can't lock someone out of recovery; sign-up has a
  site-wide cap (100/h); the verification email contains NO user-typed text (anti spam-relay); unconfirmed
  sign-ups are purged after 48 h by Vercel Cron (`apps/store/vercel.json` → `/api/cron/purge-signups`, needs
  `CRON_SECRET` in the store project's env); a locked account burns argon2 time like other failures.
- **Dynamic routes + Cache Components:** any client component using `usePathname()` outside `<Suspense>`
  (our `LocaleSwitcher` in every layout) breaks the PRODUCTION build of dynamic routes like `/stores/[id]`
  (dev doesn't show it). It's wrapped in Suspense in all layouts. Always run a production build.
- **Invites:** admin creates the store as `invited` (no owner yet; `ownerUserId` required only once not invited),
  owner accepts at store `/accept-invite` → one transaction: consume token, create active owner, store → approved.
- **Admin E2E:** `scripts/e2e/browser-admin-stores.ts` (dev: 25 checks incl. emails from the dev log; `--prod`: 15
  checks against `next start`, owner emails go to `delivered+...@resend.dev`).
- **Owner dashboard (slice 3):** owners edit details/photos (pending/approved only; rejected/suspended read-only)
  and manage reps (invite by email → `/accept-rep-invite`; remove = suspend + unlink + sessionVersion++; a removed
  rep can be re-invited and is re-activated). Store pages re-check membership in the DB (`memberStore`), so a
  removed rep loses access immediately even though their JWT lives up to 5 more minutes.
- **Store app emails use its own NEXTAUTH_URL** for links (rep invites). `STORE_APP_URL` is only for the admin
  app (found by the production E2E: production refuses the dev localhost fallback).
- **Store app Server Action body limit = 4.5mb** (`experimental.serverActions.bodySizeLimit`) for photo uploads.
- **Store E2E:** `scripts/e2e/browser-store-dashboard.ts` (dev 21 checks; `--prod` 17 checks, real Blob uploads).
- **Item catalog (slice 4):** items are per store per season (`seasonYear`); statuses `draft` (rep-created, no price) →
  `active` (owner priced) → `archived` (frees a slot). Add/edit/price/archive only while the item window is open
  (`storeItemWindow()`: Season `storeWindow` override, else Jan 1–Mar 31); stock updates any time. 50-item limit is
  checked AFTER insert (counting the new item). Wholesale is shown to owners from the CURRENT discount; it gets fixed
  on the item at funding/lock time (Phase 6, TODO). Prices typed in dollars are parsed to cents with
  `parseDollarsToCents` (no float maths). Engagement columns (views, wish-list adds) show `Item.stats`; funding
  progress per item needs Phase 6 wish lists. Item photos live under `items/<storeId>/`.
- **Testing the item window now:** set `Season.storeWindow` to `"open"` for the current year in the dev DB (the E2E
  does this and restores it). An admin control for it comes with the Phase 3 season settings.
- **Never call a function exported from a `"use client"` file on the server** (e.g. form defaults): keep such helpers
  in a plain module (`item-values.ts`). **E2E selector trap:** `[name="description"]` also matches
  `<meta name="description">`; scope to `main`. Headings in the static shell render before streamed content: wait
  for the content itself.
- **Store E2E (items):** `scripts/e2e/browser-store-items.ts` (27 checks, dev and production; incl. last-season and limit-race checks).
- **Item limit = transaction + lock document (slice 4 review):** add/restore bump `Store.itemLockSeq` inside `withTransaction`,
  then count, then insert. Two transactions writing one document conflict, Mongoose retries the loser, and it re-counts.
  Plain "count then insert" (even in a transaction) is NOT safe: snapshot reads let both see 49. Reuse this pattern for any
  "at most N" rule (e.g. Phase 6 kid item caps).
- **Items are scoped to the CURRENT season** in every read and write (`scopeOf`): older seasons are history, they 404.
- **Editable store statuses:** one list, `EDITABLE_STORE_STATUSES` / `isStoreEditable` in `@repo/lib/store`.
- **Form numbers:** never `z.coerce.number()` for form fields: `Number("")` is 0. Use a digits regex then transform
  (`inventorySchema` in `@repo/stores/schemas`).
- **`autoIndex` is opt-in** (`NODE_ENV === "development"`, i.e. `next dev` only). CLI scripts run with NODE_ENV unset and
  may point at production, so they never auto-build indexes; use `npm run db:sync-indexes`.
- **Item read functions take the loaded store** (`listStoreItems(store, isOwner)`, `getStoreItem(store, isOwner, id)`):
  pass only `loadMember()`'s result for the current request.
- **Engagement (slice 5, user decisions 2026-11-05):** views = item PAGE opened (not list impressions), once per viewer
  per item per day, max 300 counted/viewer/day; viewer = signed-in family id or IP network, stored only as an HMAC
  (NEXTAUTH_SECRET) inside a self-deleting RateLimit key. Wish-list numbers are COMPUTED from WishListItem (no
  counters to drift): on lists / fully funded / locked / funding % (rounded down). Totals only: stores never see kids.
  Season totals only (no daily history yet). Owners and reps both see it. Phase 6 TODO: call `recordItemView(itemId,
  { familyId?, ip: clientIp(headers) })` from the family item page, after deciding to show the item.
- **Aggregations aren't cast or sanitised:** pass ObjectIds from the DB (e.g. `item._id`), never URL strings, and
  never request input. (`sanitizeFilter` only covers find/update filters.)
- **Meter colour:** `bg-meter` token (theme-aware green, validated for both schemes); track `bg-meter/20`.
- **Store E2E (engagement):** `scripts/e2e/browser-store-engagement.ts` (14 checks; `E2E_SCREENSHOTS=<dir>` adds light/dark
  screenshots + 2 checks). Inserts fake WishListItems with known numbers.
- **Windows: stopping `npm run start` / `npx next start` leaves the real `next start` running** (only the wrapper dies).
  For test servers run `node node_modules/next/dist/bin/next start --port <p>` from the app folder, and use a fresh
  port + `NEXTAUTH_URL=http://localhost:<p>` if an old server holds 3001.
- **New env:** store `CRON_SECRET` (Vercel cron auth); admin `STORE_APP_URL` (links in invite/approval emails;
  defaults to http://localhost:3001 in dev, required in production).

## Phase 3 (admin app), agreed 2026-11-05

Order: 1 admin MFA (DONE, 531ebe3 + review fixes) → 2 season controls (DONE, ccd6572 + review fixes) → 3 user management (DONE, a428090 + review fixes) → 4 deed catalog (DONE, 0bcd34f + review fixes) → 5 platform dashboard v1 (DONE, 4c5af67 + review fixes). **Phase 3 buildable scope COMPLETE (2026-11-05).** Deferred until their data exists: content moderation
(Phase 4), donation settings + pay-later links (Phase 5), announcements (Phase 7).

- **Admin MFA (slice 1):** TOTP authenticator + 10 recovery codes (`docs/vendor/totp-mfa.md`). Admin without MFA
  → JWT `mfaSetup` → `requireRole` redirects EVERYTHING to `/mfa/setup`; only that page/action uses
  `requireMfaSetupUser`. Pages that read the session directly (admin home) must check `user.mfaSetup` too.
  Sign-in form shows a code field in the admin app only (`<SignInSlot showCode />`). Blank code = no strike,
  wrong code = strike; a correct-but-used code (double submit) = refused, no strike. 10 wrong codes in a row
  (after a correct password) → 24 h lock + `user.mfa_locked` audit. `admin:create` re-run = lost-phone reset
  (via `resetMfa`, audited). New admin env: `MFA_ENCRYPTION_KEY`. Enabling MFA emails the admin a security
  alert (`mfaEnabled`, no "ignore this" line). Admin tokens carry `mfaV`; tokens without it (pre-MFA) are
  signed out (`ADMIN_TOKEN_VERSION` in options.ts: bump to force all admins to sign in again).
- **`getSessionUser` hides restricted (MFA-setup) sessions** unless `{ includeRestricted: true }` (account menu,
  admin home which redirects). `requireUser`/`requireRole` send them to /mfa/setup.
- **User management (slice 3):** `@repo/auth/admin-users` (list/search, detail + audit history, suspend with
  reason, reinstate, unlock, sign out everywhere, reset another admin's MFA; change + audit in one transaction; never on
  yourself). Pages `/users`, `/users/[id]` (header link). Email search = escaped "starts with" (index-friendly, input is
  never a regex). No delete (COPPA flow, Phase 8); no "activate unverified" (would bypass email verification).
  `suspendedByAdmin` flag distinguishes an ADMIN suspension from a store removing a rep (both set "suspended"):
  only admin suspensions can be reinstated; a store's rep re-invite can't undo one. E2E `browser-admin-users.ts` (15).
- **Ids from requests: always `normalizeObjectId()` (`@repo/lib/ids`)** before comparing as text (upper-case copy of your
  own id once bypassed "not yourself").
- **Dashboard (slice 5):** admin home (`apps/admin/lib/dashboard.ts`): stores/items, accounts by role + pending/suspended,
  deeds, views, items on lists, last 15 audit entries. Add points/money/completed-deed tiles in Phases 4–5.
  E2E `browser-admin-dashboard.ts` (12; tiles compared with its own DB counts). Audit actions have readable labels
  (admin messages `AuditActions`, key = action with "." → "_"): ADD A LABEL whenever you add an audit action.
- **Deed catalog (slice 4):** new package `@repo/deeds` (`catalog.ts` server, `schemas.ts` zod). Admin `/deeds`, `/deeds/new`,
  `/deeds/[id]`: titles en+es required, optional description + suggested tip range (cents, ≤ MAX_TIP_CENTS), ↑/↓ reorder
  (whole list renumbered 10,20,… in one transaction), on/off (no delete: deeds reference their type). "8 suggested
  deeds" only into an EMPTY catalog (`STARTER_DEEDS`, user content to review). Phase 4 reads
  `listDeedTypes({ activeOnly: true })`. E2E `browser-admin-deeds.ts` (16; backs up + restores the catalog).
- **`Lock` model (`@repo/db`: `ensureLock` outside + `takeLock` first inside the transaction)** serializes changes whose rule
  spans many documents (deed catalog). Plain count-then-insert in a transaction is NOT safe (snapshot reads).
- **Season controls (slice 2):** rule book = pure `resolveSeason` / `validateSeasonDates` in `@repo/lib/season`
  (unit-tested); server = `getSeasonState()` in `@repo/stores/season`. ANY server check of season phase or the
  store window must use `getSeasonState()` (it applies the admin overrides). Season dates are stored as calendar
  days `"YYYY-MM-DD"` (Chicago), editable only before that season opens (user decision); store-window switch and
  force-freeze any time. Admin page `/season` (header link). Audit actions `season.*`, targetType `season`.
  E2E `browser-admin-season.ts` (16 checks; restores both Season docs).
- **E2E emails in `next start` are REAL:** any flow that emails (now incl. MFA enable) must use
  `delivered+...@resend.dev` addresses.
- **Admin E2E now uses its own MFA admin** (`createMfaAdmin` in `scripts/e2e/lib.ts`, needs
  `--env-file=apps/admin/.env.local`); `SEED_PASSWORD` no longer needed. `browser-admin-mfa.ts`: 31 checks;
  `browser-admin-stores.ts --prod`: 18 checks. dev-admin@ gets a setup-only session until you set MFA up.
- **npm override:** `@vercel/cli-config` → zod 4.6.7 (its pinned 4.1.11 had a high-severity advisory);
  `npm audit --omit=dev` = 0. Remove the override once @vercel/oidc updates.

## Phase 4 (family app) decisions (user, 2026-11-05)

- Kids: first name + **birth year** only (replace Kid.birthDate). Public pages show only a parent-chosen **display name**
  (default first initial) + family alias if on: never full name, age or town.
- COPPA consent: verified email + consent checkbox (policy version) + **$5 registration fee per kid by card** (Stripe) as
  card-based verification; a kid stays "awaiting registration" (nothing public) until paid. The $5 is PLATFORM
  REVENUE (kid starts at 0 points). Promo code `1kidpayall`: only the FIRST kid is paid, additional kids free (keep the code
  configurable, not in source; audit uses). Lawyer to confirm before launch.
- **Slice 1 parent sign-up (DONE, 0a029c3 + review fixes):** both sign-ups go through ONE `selfSignUp()` routine (limits,
  honeypot, hash-every-path, existing-email handling: pending → fresh link, active → "account exists", other app → nothing).
  Parents get the `verifyParentEmail` template. `registerParent` (same protections as store sign-up) creates a
  pending parent + Family with `consent {version: PARENT_CONSENT_VERSION, acceptedAt}`; verify stamps
  `consent.emailVerifiedAt`. Family app `/register`, `/verify`, `/verify/resend`, DRAFT `/privacy` (needs lawyer review;
  bump `PARENT_CONSENT_VERSION` in `@repo/lib/family` on any wording change). Abandoned parent sign-ups are purged by the
  STORE app daily cron (shared DB). `resendVerificationEmail(app, ...)` now takes the app. E2E `browser-family-signup.ts` (13).
- **Slice 2a kids + PIN (DONE, 27cabe1 + review fixes):** new package `@repo/families` (`kids.ts` service scoped to the parent's own
  family, re-checked in the DB; `schemas.ts`). Kid = firstName (private) + birthYear + displayName (public, default initial)
  + `registration.status` awaiting/registered. Max 10 kids (family lock). Delete = real delete (COPPA). Audit rows never hold
  a child's name. Parent area `/parent` behind PIN (`apps/family/lib/parent.ts` guards; actions re-check the unlock);
  setting/changing the PIN needs the ACCOUNT PASSWORD (`setParentPinWithPassword`). Home `/` = kid selector.
  Deleting a kid also deletes their Deeds + WishListItems (one transaction); ledger/payment rows keep only the id.
  Birth years: under 18 THIS season-zone year (min = year - 18); the current year is always accepted on edit.
  PIN setup: password check honours + feeds the sign-in lockout (`recordFailedLogin` exported); CHANGING a PIN needs
  the unlock. Shared helpers: `LocaleField` (@repo/auth/forms), `formString` (@repo/lib/form). E2E `browser-family-kids.ts` (17).
- **Slice 2b $5 registration (DONE, ad57343 + review fixes):** only a FULFILLED, unrefunded, undisputed card registration
  unlocks the free promo path; webhook registers exactly the still-awaiting kids (first = "card"), fewer than paid for →
  `review`; return page shows registered / processing / review / not paid. Start is rate-limited (10 / 15 min). `@repo/families/registration` (`startRegistration`: SERVER sets the
  amount, $5 × kids or one $5 with `FAMILY_PROMO_CODE` (env, blank = off); promo after an earlier card payment = free,
  immediate, audited `kid.register_promo`). Stripe **Embedded Checkout** (`ui_mode: "embedded_page"`, see
  docs/vendor/stripe.md) on `/parent/register`; return page only SHOWS status. Webhook purpose `registration` (metadata
  `sos_kid_ids`, `sos_promo`) checks the amount and marks the family's awaiting kids registered (card / promo), Payment
  fulfilment `fulfilled`; nothing left to register → `review` (e.g. double payment). Money = platform revenue, no points.
  `@repo/payments/checkout` exports getStripe + buildPaymentMetadata for other packages. No CSP yet: when adding one
  (Phase 8) allow js.stripe.com (script + frame). E2E `browser-family-register.ts` (14).
- **Slice 3 deeds + QR (DONE, a69296f + review fixes):** QR key = own secret `DEED_QR_KEY` (NOT the session secret);
  expiry = min(14 days, season close at Chicago midnight: `startOfDayInZone` in @repo/lib/season); daily cap counts REAL deeds
  since Chicago midnight under a per-kid lock; every usable QR listed + 20 recent; `localized()` helper in @repo/deeds/catalog. `@repo/deeds/deeds` (`recordDeed`: own family, REGISTERED kid, season open|frozen,
  active type, 10/kid/day; `listKidDeeds` with QR images) + `qr.ts`: token = HMAC(HKDF(NEXTAUTH_SECRET,"sos/deed-qr/v1"), deedId),
  DB keeps only SHA-256(token) (`qrTokenHash`), so QRs can be re-shown but not forged from the DB. QR link = `/d/<token>`
  (slice 4 page). 14-day expiry (`expiresAt`), single use (`qrUsedAt`). "Other" text: `customReview: pending` → SHOWN publicly at once
  (owner 2026-12-09: the parent's approval counts; admin queue = optional spot-check, see slice 4). Kid page `/kids/[id]` (no PIN, shows QRs); record `/kids/[id]/deed` (PIN).
  E2E `browser-family-deeds.ts` (15; needs season open/frozen).
- **Slice 4 QR page + tips + text review (DONE, 70e6828 + review fixes):** tip checkout `expires_at` = min(deed expiry, season
  close, 23.5 h) (Stripe: STRICTLY < 24 h); webhook confirms only a still-PENDING deed (CAS), later tips are credited but
  the first confirmation stands; queue shows only texts that can still go public; public actions use Zod; public `/d/<token>` (`@repo/deeds/public`): display name +
  alias (if on) + deed ("Other" text unless an admin hid it: `otherTextShown`); never first/family name. "Say thank you" = atomic single-use confirm
  (no points). Tips (pulled forward from Phase 5): presets $5/$10/$25 or $1–$1,000, Embedded Checkout, metadata purpose `tip`
  → existing webhook credits points + marks deed `paid`; an abandoned checkout does NOT burn the QR. `/d/<token>/thanks` shows
  only what our Payment says. Per-visitor limits (view 120, act 30, tip 10 per 15 min). Admin `/moderation`
  (`@repo/deeds/moderation`): OPTIONAL spot-check of "Other" text ("Looks fine" = approved / "Hide" = rejected, gone
  from /d/ at once), audited `deed.text_review`, dashboard count. (Before 2026-12-09 it was a gate; see "Parent approval counts".) Pay-later = Phase 5.
  E2E `browser-qr-page.ts` (22; family + admin servers, both env files).
- **Always `connectDb()` before the first query in a service** (public pages can be a fresh instance's first request; a
  missing connect HANGS ~10 s). `hitRateLimit` now connects itself.
- **E2E gotcha:** visiting `/es/...` sets a locale cookie; later prefix-less visits in the same browser context are Spanish.
- **Slice 5 parent controls (DONE, b1f6ebe + review fixes):** `KidVote` (one per kid per Chicago day, upsert = change same day;
  unvoted days = Nice, computed). **Voting runs ALL YEAR; Santa's list year = Dec 26 → Dec 25** (`santaListYear` in
  @repo/lib/season: votes from Dec 26 count toward NEXT Christmas; user decision 2026-11-06). Nice days count from the list
  start or the kid's REGISTRATION date. Votes audited (`kid.vote`), registered kids only, deleted with the kid.
  Family nickname: shown once the PARENT saves it (owner 2026-12-09, see "Parent approval counts"; before that it needed admin approval).
  `@repo/families/votes` (castVote, familyTallies), `settings.ts` (family nickname + on/off, audited without text). Kid form
  has `itemCap` (0–50, enforced in Phase 6). Dashboard: tally + Nice/Naughty buttons (aria-pressed) + nickname card;
  kid page shows the tally. E2E `browser-family-controls.ts` (13).
- **Slice 6 donation QR (DONE):** each REGISTERED kid has a shareable link `/k/<token>` (+ QR on the kid page) for family
  friends to give with NO deed. Token = HMAC(DEED_QR_KEY, "donate|kidId|version"); only its SHA-256 on the Kid
  (`donationTokenHash`, select:false, sparse unique). "Make a new link" (PIN unlock needed) bumps `donationLinkVersion` →
  old link dies at once; audited `kid.donation_link_reset`. Public page: display name + nickname (`publicFamilyAlias`) only. Money =
  Stripe Embedded Checkout, purpose `tip` WITHOUT `sos_deed_id` (existing webhook credits points); expires at
  min(season close, 23.5 h). `@repo/deeds/donate`; per-visitor limit `donate` 10/15 min. E2E `browser-family-donate.ts` (15).
  Review fixes: lazy hash write is compare-and-set on the version (a reset can't be undone by a page render); the OLD
  link's thanks page still recognises a checkout started before the reset (`wasKidsLink`, constant-time over versions);
  checkouts already open from an old link CAN still finish (money goes to the same kid; UI says so). Shared
  `publicFamilyAlias` / `publicSeason` (public.ts) and `qrDataUrl` (qr.ts) = one privacy rule + one QR look.
  **Deferred to Phase 5:** merge startTip/startDonation + tipStatus/donationStatus into one kid-checkout helper (pay-later
  reworks that code anyway); kid page computes the donation link + QR on every render (fine at current scale).
- **Amount pickers (tip /d + donate /k) = shared `apps/family/components/amount-picker.tsx`.** React 19 RESETS a form
  after its action runs; a controlled "which radio" state then drifts from the DOM (empty required "Other" box silently
  blocked the next submit). Fix pattern (same as the deed form): action echoes `values` + `nonce`
  (`apps/family/lib/amount-form.ts`), `<form key={nonce}>`, radios use `defaultChecked`. **Use this for any radio/
  conditional-field form driven by useActionState.**
- **Server Actions can't read the locale** (`getLocale()` / next/root-params throw there): forms send a hidden `locale`
  field and actions redirect with `localizePath()`.
- Order: 1 parent sign-up → 2 kids + PIN + dashboard shell (+ $5 step) → 3 deed + QR → 4 QR landing/thank-you →
  5 parent controls → 6 donation QR. Pay now/later (Stripe Elements, Twilio) = Phase 5.

## Phase 5 (payments) decisions (user, 2026-11-06)

- **/donate TEASER (DONE, branch donate-teaser, owner 2026-12-25 "every 100 dollar is a new family supported"):** left column on wide
  screens (stacked first on a phone): `apps/family/app/[locale]/donate/family-teaser.tsx` (server component in its own Suspense).
  Counts `poolDonationTotal(donationWindow().poolYear)` (the same kept-money total as "Given toward the season so far"; December =
  next Christmas). Pure `familiesSupported(totalCents, perFamilyCents)` in `@repo/lib/donations` → {families, towardNextCents,
  toGoCents, percent 0-99}; `FAMILY_CHRISTMAS_CENTS = 10_000` in `@repo/lib/limits` (never hard-code $100). Bar = div
  role=progressbar toward the NEXT family. Copy `Community.teaser.*` EN+ES incl. the honest small print (an estimate; gifts to
  kids are split equally, whole-program gifts are unrestricted). testids family-teaser (data-families, data-percent),
  teaser-count, teaser-next. Unit test in packages/lib/test/donations.test.ts. Verified: turbo 51/51, browser-donate-year-round
  64/64, screenshots desktop/phone/ES. No E2E assertion on the teaser itself yet.
  Review fixes (2026-12-25): copy says "We COUNT every $100 as one family's Christmas" + a normal-size note (a way to picture the
  total, not where one gift goes; fee + unrestricted named) because the first wording overpromised; `./pool.ts` `getDonatePool`
  = React cache() of donationWindow + poolDonationTotal, shared by page.tsx and the teaser (one read per request); title/body/
  note render with the static shell, only `TeaserNumbers` suspends (min-h placeholder, no jump); the ask lines + bar hide when
  giving is not open (same `open` test as the form); form card first in the DOM (h1), teaser placed by CSS order/grid; both
  capped at max-w-xl below lg; bar has a border + aria-valuetext (`Community.teaser.barValue`).
- **/donate (slice 2):** community/corporate gifts to "all kids" or one zip POOL and are split ONCE on Dec 1, in EQUAL
  shares among eligible (registered) kids. Admin-set platform fee % taken off the top at the split (platform revenue),
  stated plainly on the page. Tax receipt email for EVERY gift from The Von Der Becke Academy Corp (501(c)(3); Edynsgate is one of its projects, not the charity; legal name + EIN in admin).
- Order: 1 parent bonus → 2 /donate → 3 Jan 1 reset → 4 pay-later SMS (needs Twilio A2P approval). Dec 25 pay-up and
  store payouts/profit tracking moved to Phase 6 (need wish lists + fulfilment).
- **Slice 1 parent bonus (DONE):** `/parent/bonus` (PIN unlock; `?kid=` preselects; dashboard link per REGISTERED kid).
  `@repo/families/bonus` (startBonus, bonusStatus, bonusWindow): own registered kid only, amount via tipAmountCents
  (re-checked by webhook), season open/frozen only (a bonus after Dec 25 would be wiped Jan 1), checkout expires at
  min(season close, 23.5 h), 10 starts/15 min per parent, Stripe sees no child name. Webhook already credits `bonus`
  (ledger `earn_bonus`). Return page fulfils too. `MIN/MAX_CHECKOUT_MS` moved to @repo/lib/limits (families cannot
  import deeds: deeds depends on families). E2E `browser-family-bonus.ts` (12).
  Review fixes: ONE "gifts accepted now?" rule = `giftWindow()` in @repo/stores/season (tips, donations, bonus);
  ONE "back from Stripe" helper = `checkoutReturnStatus(sessionId, belongs)` + `creditReturnState` in
  @repo/payments (registration/tip/donation/bonus status all use it; `belongs` checks Stripe's own metadata).
  Return pages need only the signed-in parent, NOT the PIN unlock (15 min, SameSite=strict: the redirect back from
  Stripe can arrive locked). startBonus bounds-checks the amount itself; rate limit counted before any lookup.
  Webhook credits tips/bonuses only to REGISTERED kids (else review). Tips, donation links and bonuses deliberately
  share one set of amount limits (TIP_PRESETS/MIN/MAX_TIP_CENTS).
- **Slice 2a community donations (DONE, split = 2b):** public `/donate` (+ `/donate/thanks`, header "Donate" link):
  "all children" or one ZIP, presets $25/$50/$100/$250, $5–$50,000 (`DONATION_*` in @repo/lib/limits; webhook
  re-checks). Open only while the season is OPEN (SUPERSEDED 2026-12-12: open ALL YEAR, see "Donations all year" below) AND an admin has set the fee
  (the fee must be stated before anyone gives). Checkout expires by the freeze. Payment = purpose `donation`,
  fulfilment `held`, `zip` on the Payment. Page shows the season total only (no per-ZIP numbers: privacy). ZIP with no
  registered kids at split time → goes to all kids (stated on the page; implement in 2b).
  `@repo/payments/community` (startCommunityDonation, communityDonationStatus, donationWindow, seasonDonationTotal → poolDonationTotal(poolYear) since 2026-12-12),
  `/settings` (admin; `PlatformSettings` singleton: donationFeeBps NO default, charity legalName/EIN/address,
  `receiptsEnabled` OFF by default, audited `settings.update`), `/receipts` (`DonationReceipt`, one per
  PaymentIntent; donor email/name from Stripe Checkout `customer_details`; locale from `sos_locale`). Webhook creates
  + sends the receipt AFTER the money transaction, best-effort. Receipts only go out when switched on + name + EIN
  (a 501(c)(3) receipt is only valid if the charity receives the gift: owner confirmed 2026-11-18: The Von Der Becke Academy Corp);
  saving settings sends waiting ones; claim = CAS on `attempts` + Resend idempotency key `receipt/<no>`.
  Email renderer: body `white-space:pre-line` (multi-line receipt). E2E `browser-community-donate.ts` (26; saves and
  RESTORES PlatformSettings).
  Review fixes: receipts only for POOLED gifts (fulfilment held/credited, never review); admin sets **"Receipts cover
  gifts from"** day (`receiptsFromDay`: when the charity arrangement took effect) and ONLY gifts on/after it are ever
  sent (earlier ones counted as "made before"); charity details stored on the receipt when sent (`issuer`);
  receipt date = `Payment.succeededAt` (new); receipt no. = sha256(full PI id) (no case-folding collisions, collision
  logged); Save sends at most 10, the rest on the cron (2b); fee % formatted in the page language; settings rules
  live ONLY in `settingsInputSchema` (specific error codes). E2E 29.
- **Slice 2b the split (DONE):** `@repo/payments/split`: `planSplit`/`shareOf` are PURE (unit tests
  `packages/payments/test/split.test.ts`); `runDonationSplit` = season frozen/closed + fee set → Lock "donation-split" →
  ONE transaction: `DonationSplit` record + `earn_donation` ledger rows (idempotencyKey per run/pool/kid) + Kid `$inc`
  + Payments held→credited with `splitId` (CAS on held). Fee = floor(cents × bps / 10000); points = server constant;
  rounding leftover + a pool < 1 centipoint each stays (tooSmall = stays held). Empty ZIP → "all kids" (fee once).
  Eligible = registered, not archived; ZIP pool = family ZIP. Cron (now `apps/family/app/api/cron/money`) daily 08:00 UTC
  (split + send pending receipts, independent; Bearer CRON_SECRET) → late gifts shared next day. Admin `/donations`:
  preview table, "Split now" (tick required, audited `donations.split`), past runs, receipt counts + retry failed.
  Scale note: one transaction credits every kid; fine for thousands; batch it if kids reach tens of thousands.
  E2E `browser-donation-split.ts` (19): test-only ZIPs, REFUSES if the dev DB already has held gifts, restores
  season + settings.
  Review fixes: split ONLY while FROZEN (Dec 1-25; points after the close are wiped Jan 1, like bonuses) → **slice 3
  (Jan 1 job) must settle gifts still held after the close as retained/platform, visibly**; refunded/disputed/
  needsReview gifts never shared; plan+settle = one short tx (fee/phase read AFTER the lock), kids credited in
  BATCHES of 500 per tx, `DonationSplit.status` crediting→done + stored `recipients`, interrupted runs resumed first
  (`resumed` in the result); no parallel ops on one tx session; preview shows "—" with no fee; cron maxDuration 300.
- **Slice 3 season end (DONE):** `@repo/payments/season-end` `runSeasonReset(now?)`: only in the OFF-SEASON (Jan 1 →
  next open), once per ended season (`SeasonReset`, unique seasonYear, running→done, resumable). (1) held donation
  gifts of that season → fulfilment `retained` (platform), totals recorded; (2) every kid with points → `season_reset`
  ledger row (= balance) + balance 0, 500 per tx, CAS on the balance. Escrow left to Phase 6. Runs inside the daily
  money cron `/api/cron/donations` (split + season end + receipts; Hobby = 2 crons). Admin /donations "Season end" card.
  E2E `season-reset.ts` (11; injects Jan 2 as `now`; SAVES + RESTORES every other kid's balance; refuses off-season).
  Review fixes: cron runs split → season end → receipts IN ORDER (split finishes interrupted runs first) and the reset
  REFUSES while any DonationSplit is "crediting"; ONE rule `cleanHeldDonations()` (split.ts) for what may be shared or
  retained (refunded/disputed/flagged stay held, never counted); batches re-read balances ON the session + bulkWrite
  CAS (conflict → whole batch retried); ledger key per (season, kid); "done" set inside the lock only when no kid has
  points; "retained" = received on /donate/thanks and still gets a receipt.
- **Slice 4a carrier pages (DONE):** public `/text-messages` (+/es), `/terms` (DRAFT, `TERMS_VERSION`), `/privacy`
  + "visitors" & "texts" sections (PARENT_CONSENT_VERSION → 2026-11-06-draft), footer on every family page linking all
  three. These URLs are REGISTERED with the carriers (Toll-Free Verification): keep them public. The opt-in form =
  `apps/family/components/pay-later-form.tsx` (`PayLaterFields`, `PayLaterConsentText`, `PayLaterPreview`); the
  registered sentence lives ONLY in messages `PayLater.consent` (version `SMS_CONSENT_VERSION`); "7 days" must equal
  `PAY_LATER_LINK_DAYS`. E2E `browser-text-pages.ts` (14) compares the page to the registered sentence.
  Review fixes: wording pinned by `SMS_CONSENT_SHA256` (en+es) + "N days" = PAY_LATER_LINK_DAYS, checked by the i18n
  test; /privacy titled "Privacy Policy and Children's Privacy Notice", own `PRIVACY_VERSION` (parents' consent
  version unchanged, both shown); names Twilio + visitor retention; Terms rate from CENTS_PER_POINT, refunds "except
  where law/card network requires"; shared `components/legal-sections.tsx` for the three legal pages. Spanish consent
  must also be told to the carriers (docs/vendor/twilio.md).
- **Slice 4b pay-later texts (DONE):** deed page /d/<token> "Pay later by text" (`d/[token]/pay-later-section.tsx`,
  `payLaterAction`) → `@repo/deeds/pay-later` `startPayLater`: consent (unticked box, re-checked) + tip amount + US number
  (`toUsE164` @repo/lib/phone) + `tipTarget` (THE "deed can take money now" rule, shared with startTip) → limits (one
  per deed = unique deedId; 3 per number per day via HMAC `phoneKey`; 5/15 min per visitor) → `PayLaterRequest`
  (consent record: number, time, SMS_CONSENT_VERSION, locale; TTL 13 months) → single-use Stripe Payment Link
  (price_data inline, `restrictions.completed_sessions.limit 1`, NO submit_type so the URL is buy.stripe.com = the
  registered sample) → ONE text (`payLaterText`, registered wording, English, "expires in N days" rounded DOWN). Text
  fails → link switched off. Webhook `onCheckoutSessionPaid` switches the link off + request "paid"; daily cron
  `expirePayLaterLinks`. `@repo/sms` (new): `sendSms` via Twilio REST (fetch), API key or Account SID + Auth Token,
  Messaging Service or From; PRINTS in dev unless TWILIO_DEV_SEND=true; `smsFailureFor` (21610 STOP → optedOut).
  E2E `browser-family-paylater.ts` (16). Review fixes: ONE ACTIVE request per deed (partial unique index
  `deedId_active_unique` on `active: true`; failed/expired/closed free the deed); per-number limit (3/24 h, failed
  don't count) checked under a per-number Lock; status "sending" before the text (if recording "sent" fails it still
  counts as sent); link expires ≥ 1 day BEFORE the deed/season deadline (`payLaterExpiry`, unit-tested) and needs
  ≥ 1 full day; cron runs expiry BEFORE the season end, each link on its own; a deed thanked or paid another way
  closes its link (`closePayLaterForDeed` in @repo/payments/pay-later-links, called by the webhook + thankDeed);
  the deed page looks it up only for open deeds by id (`PublicDeed.deedId`, server-side only).
  **Prod: run `npm run db:sync-indexes` after deploy** (drops the old unique `deedId_1`, adds the partial one).
- **Daily money cron MOVED to the FAMILY app (2026-11-06):** `apps/family/app/api/cron/money` (+ `apps/family/vercel.json`
  08:00 UTC): split → season end → pay-later expiry → receipts. The store keeps only purge-signups (no Stripe key there;
  don't spread money secrets). CRON_SECRET needed in BOTH family and store projects.
- **Alert roles:** `tone="error"` → `role="alert"`, info → `role="status"`. E2E success checks must match both.
- **Dev server gotchas:** new message namespaces may need a dev-server restart. **Mongoose models are cached across
  hot reloads (`models.X ?? model(...)`): after a SCHEMA change restart the dev server, or new fields are silently
  dropped (strict mode).** `TaskStop` on `npm run dev` leaves the
  `next dev` children running (ports stay taken): stop them by PID (Get-NetTCPConnection on 3000–3002).
- **Stripe CLI forwarder + E2E:** with `stripe listen` running, `stripe-webhook.ts --real-stripe` SKIPS the
  "refund before payment" check (the CLI records the real payment first). Stop the forwarder to run that check.
- **E2E gotcha (Next 16 Cache Components):** after a client navigation the PREVIOUS page stays in the DOM, hidden
  (instant back). Two `<main>`s exist: scope locators to `main:visible` and filter "is it hydrated" checks with
  `checkVisibility()`, or a check can pass on the hidden page.

- **Donations all year + two kinds of gift (owner 2026-12-12; plan + ALL decisions docs/plans/donate-year-round.md;
  lawyer §4b).** /donate is outside SeasonGate and open in every phase (force-freeze = pause). ONE pool rule
  `donationPoolYear(at, season)` (@repo/lib/season: Chicago day < freeze DATE → Y, else Y+1) via `donationPool(now)`
  (@repo/stores/season: poolYear, nextChristmas, shareAt, paused). Checkout metadata sos_pool / sos_pool_at /
  sos_designation; expires min(shareAt, 23.5 h); last 31 min before a share-out → `shareSoon`. Webhook
  (handlers.ts donationPoolFor + pure `donationPoolCheck` in @repo/payments/pool-check) RECOMPUTES the year from the
  open time and stamps Payment.seasonYear; mismatches/old checkouts/paid after the share-out → fulfilment "review"
  (admin /donations review list). Designations (@repo/lib/donations): general (whole program, default; Payment
  fulfilment "general", never split, no fee) | zip | allKids (store link without ZIP; legacy rows have NO designation
  and keep their old split). `cleanHeldDonations` = held AND designation ≠ general. Raised = poolDonationTotal(poolYear)
  (all kinds, no review). Receipts: number/date by TAX year; DonationReceipt.seasonYear = pool year; email names the
  designation + "Christmas {year}". Admin: next-Christmas pools, general-fund totals by year (generalFundTotals),
  nextPoolTotals, payouts year picker +1, store page next-Christmas total. ZIP pre-fill: apps/family/lib/donate-zip.ts
  (parent Family.zip, else Vercel US IP header; never stored/logged). Versions: TERMS/PRIVACY 2026-12-12,
  DONOR_ACK one version PER wording (donor-ack-2026-12-12g general / -12k kids). E2E browser-donate-year-round.ts (64) +
  browser-family-closed.ts (28, /donate never gated) + browser-community-donate.ts (41, admin review form).
  **Review fixes (2026-12-12):**
  - **Gifts held for a check (M1)** = Payment purpose donation + needsReview. Admin /donations lists them a PAGE at a time
    (?reviewPage, 25 each) with the Stripe id + a decision form: release to pool / count as general fund / keep held
    (refund in Stripe). Service ONLY `decideDonationReview` + `listDonationsForReview` (@repo/payments/donation-review;
    moved out of split.ts); rules PURE in @repo/payments/donation-rules (`reviewChoices`, `reviewTarget`,
    `releaseDesignation` from STORED zip/store, `releasePoolYear`, `moneyGone`, `reviewCasFilter`; tests
    packages/payments/test/donation-rules.test.ts). Refunded / not-won-disputed = keep only; credited/retained = "mark
    checked" (fulfilment unchanged). Release year = donationPool(checkout open time) unless that pool is over (Dec 26+
    or older) → the pool being collected now, admin told (`moved`). CAS on updatedAt + fulfilment + refund + dispute +
    reason; ONE transaction with the audit row `donation.review` (targetType "payment"); then ensureDonationReceipt
    (now returns an outcome; it never re-flags a gift an admin decided: Payment.adminReview). Action decideReviewAction
    (Zod + requireRole admin; no refresh() so the row keeps its result).
  - **Receipt moment (M2):** Payment.paidAt = PaymentIntent.created (in every webhook payload; Charge.created would need
    an API call). `giftMoment` (@repo/lib/donations) = paidAt ?? succeededAt ?? createdAt for receipt date, number
    (`receiptNumber`, donation-rules) and the ack check. ACH = authorization moment (lawyer §4b question).
  - **Money that stayed (M3/M5):** `KEPT_MONEY_MATCH` (aggregate) / `keptMoneyFilter()` (find) in @repo/db held-donations
    = refundedCents 0 + dispute.status in [null, "won"] + needsReview ≠ true; used by cleanHeldDonations,
    poolDonationTotal and generalFundTotals (they now agree). A WON dispute stays flagged until an admin releases it.
  - **Reasons append (M4):** refund/dispute webhooks go through `flagWithReason` (handlers.ts: read + CAS on the old
    reason, 3 tries then RetryLaterError) + pure `appendReviewReason` ("earlier | later", 300 max, earlier text cut).
  - **Ack (C2):** the form sends `ackKind` (general|kids) and unticks on a scope change; the service refuses a kind that
    doesn't fit the designation (`donorAckKindFor`); the webhook holds a mismatch (`ackFitsDesignation` →
    ack_wording_mismatch). review() now keeps zip/designation/ack/store on ANY donation held for review.
  - Rollback warning: docs/PRODUCTION-SETUP.md §9 (December: force-freeze + 24 h wait first).
  - **Released gifts get their receipt via the FAMILY cron (owner 2026-12-15, branch blob-my-santa):** admin has no
    STRIPE_SECRET_KEY (least privilege), and without it ensureDonationReceipt made a "failed" row with NO email that
    "Retry failed receipts" can never fix. Now a release (pool/general) sets `Payment.receiptWanted: true` IN the
    decision transaction (keep unsets it); admin tries the receipt only when STRIPE_SECRET_KEY exists, else outcome
    `deferred` (admin copy EN+ES "made with the next daily job"). Family /api/cron/money step `releasedReceipts` =
    `backfillWantedReceipts()` (@repo/payments/donation-review; 20 per run, 30 s budget, filter
    `receiptBackfillFilter()` = flagged + clean + RECEIPT_FULFILMENTS (receipts.ts, ONE list), clears the flag on
    created/exists/noAck via `clearsReceiptWanted`; failed rows keep it and make the cron loud) right BEFORE the
    receipts send step. Tests packages/payments/test/receipt-backfill.test.ts (deps injected).
  - **Donor email lookup retried (owner 2026-12-15, branch receipt-lookup-retry):** before, a Stripe read that THREW
    in ensureDonationReceipt made a no-email "failed" row nothing ever fixed (donor never got the receipt). Now
    `donorFieldsForNewReceipt(piId, lookup)` (receipts.ts; `DonorLookup` contract: throws = couldn't ask, returns no
    `email` = Stripe has none; real one `stripeDonorLookup`, Zod-checked email) marks both cases `status "failed"` +
    `DonationReceipt.lookupNeeded: true` + `lookupAttempts: 0`, lastError `LOOKUP_FAILED` ("donor email lookup
    failed") vs `NO_EMAIL_FROM_STRIPE`. Family /api/cron/money step `donorLookups` = `refillDonorDetails()` (20/run,
    30 s budget, BEFORE releasedReceipts + send so a fixed row is emailed the same run): idempotent migration first
    (`legacyLookupFilter`: failed + no email + no flag = old stuck rows get flagged), then oldest-first candidates
    (`lookupCandidateFilter`, tries < `MAX_LOOKUP_ATTEMPTS` = 10 in @repo/lib/limits), claim = CAS `$inc` on
    lookupAttempts (`lookupClaim`), found → `lookupFill` (email/name/locale, status pending, attempts 0, flags unset).
    Result {fixed, stillMissing, gaveUp (last try used THIS run → cron loud that day), stopped (all at cap, reported
    daily, not loud), marked, skipped, failed (loud), incomplete}. Deps `{ lookup, store, clock }` + `onlyPiIds` (E2E).
    sendPendingReceipts' "no email" branch also hands the row to the lookup; email body = pure `receiptEmail(row,
    issuer)`. Admin "Retry failed receipts" = `retryFailedReceipts(adminId)` → `receiptRetryPlan()` (with email →
    pending; without → lookupNeeded + 0 tries, also old unflagged rows) + audit `donation.receipts_retry` (target =
    the admin's own id, details {requeued, lookups}) in one transaction; NEVER calls Stripe. `receiptCounts()` adds
    `lookup` (failed + no email; no longer in `failed`) and `lookupStopped`; admin /donations + /settings show
    "waiting for Stripe to give us the donor's email" (EN+ES). No new index (filters include status "failed": the
    { status, createdAt } index). Tests packages/payments/test/donor-lookup.test.ts (13; in-memory store runs the REAL
    filter/update objects); E2E browser-community-donate.ts section 7b (56 checks total).

## Phase 6 (wish lists + fulfilment) decisions (user, 2026-11-06)

- New points fill the kid's OLDEST unfunded item first; kid ADDS (no PIN, item cap), parent REMOVES (PIN); store stock
  reserved at FULL FUNDING (none left → `needsSubstitute`); item share links = the kid's donation link. Slices: 1 engine
  → 2 browser + list UI → 3 fulfilment → 4 Dec 25 unfunded + pay-up, Jan 1 escrow → 5 store payouts + profit.
- **Slice 1 points engine (DONE):** new `@repo/wishlists` (deps: auth, db, lib, stores; NOT payments: payments imports
  it). `plan.ts` `planAllocation` PURE (tests). `engine.ts`: `allocateForKid(kidId, session)` (oldest first, CAS on
  item funded + kid available, ledger `escrow` rows, full funding → `fully_funded` + `fullyFundedAt` + reserve 1 unit
  or `needsSubstitute`), `addToList` (season OPEN, registered kid of own family, active item of an APPROVED store this
  season, in stock, not listed, under itemCap, ≥ 1 available point), `removeFromList` (caller checks PIN; only
  active/fully_funded while OPEN; ledger `release`; reserved unit back; released points re-allocated),
  `lockFundedItems` (30 days (superseded 2026-11-07: see "Year-round slices 3+4" below)), `sweepAllocations` (safety net). Concurrency: every change writes the Kid doc inside a
  transaction → MongoDB write conflict → retry. Hooks: webhook tip/bonus credit calls `allocateForKid` in the same tx;
  donation split ends with `sweepAllocations`; daily money cron: lock + sweep. NOTE roadmap rule: with eager oldest-first
  allocation, a kid can only add another item once they have spare (available) points.
  `ownFamilyId`/`Parent` live ONLY in `@repo/auth/family-owner` (import from there). E2E `wishlist-engine.ts` (18).
  Review fixes: points move ONLY while the season is open or frozen and ONLY onto THIS season's items (`fundingSeason`):
  after Dec 25 nothing moves (available is zeroed Jan 1; last season's items never absorb new points); removal checks
  the 30-day lock by DATE (superseded 2026-11-07: see "Year-round slices 3+4" below); add/remove re-check the season before commit (freeze mid-request
  → rolled back, "seasonNotOpen"); sweep starts from kids WITH points; split's sweep is best-effort;
  `MIN_CENTIPOINTS_TO_ADD_ITEM` in @repo/lib/limits. **Before live use, slice 4 MUST handle escrow still on unfinished
  items at Dec 25 (→ unfunded, parent pay-up, then zeroed with the Jan 1 reset).**
  User 2026-11-06: an item not fully funded at Dec 25 DROPS OFF and its escrowed points go to Spirit of Santa
  (confirm a parent pay-up window first, at slice 4). The "≥1 spare point to add" rule stays (big lists = active kids).
- **Slice 2 gift browser + wish-list UI (2026-11-06).** Kid pages (NO PIN, parent session):
  `/kids/[id]/gifts` (GET form: q / category / sort / page in the URL, `parseGiftQuery` = Zod with
  defaults on bad input; 24 per page), `/kids/[id]/gifts/[itemId]` (photo, store, points price, stock, Add button
  with the reason it's blocked; counts a store view via `recordItemView`), "My wish list" card on `/kids/[id]`
  (`wish-list-card.tsx`, native <progress>, lock date, substitute note). Parent PIN page
  `/kids/[id]/wishlist/[wid]/remove` (added to `safeNext`). Share = the existing donation link (hint text).
  Reads: `@repo/wishlists/catalog` (`browseGifts`/`giftDetail`/`kidWishList`; aggregation with $lookup of
  APPROVED stores; $text search on the Item text index = whole words). Pure rules `@repo/wishlists/rules`
  (`CAP_STATUSES`/`countsTowardCap` ≠ the store dashboard's ON_LIST_STATUSES, `lockAt`, `isRemovable`) shared by engine + UI (tests). Review fixes: one error vocabulary (UI uses engine codes, e.g. `alreadyListed`), view counted in `after()`, browse queries in parallel, page past the end → last page, rows of hidden gifts not linked (`viewable`), remove redirects to the engine's kid id. `toObjectId` in @repo/db: aggregate() does
  NOT cast string ids (a string $match silently matches nothing). E2E `browser-family-wishlist.ts` (23).
  Gotcha: notFound() inside Suspense streams with HTTP 200: E2E checks the "Page not found" text, not the status.
- **Slice 3a fulfilment: stores (2026-11-06).** User decisions: store told to SET ASIDE at full funding, ships only at
  LOCK-IN (superseded 2026-11-07: see "Year-round slices 3+4" below) (30 days or the freeze, whichever first; `lockFundedItems` locks ALL this season's fully funded gifts once
  frozen/closed); family emailed only when the admin sends it on (3b). `@repo/wishlists/fulfilment`: `storeOrders`
  (set aside / ready / out of stock / shipped 60 days), `markShipped` (own store, LOCKED, no substitute pending,
  compare-and-set, audit "wish.ship"), `sendStoreDigests` (daily, from /api/cron/money after locking: one email per
  store member = owner + active reps, template `storeOrders`, lines "2 × Bike (refs AB12CD, …)", waits until the
  admin saves Settings → shipping address; marks setAsideNotifiedAt/readyNotifiedAt only AFTER sending; idempotency
  key = hash of the gift ids), `orderRef` (last 6 hex; since 2026-12-15 shown via `giftRef`: numbered "26-0042", see
  "Numbered gift refs" below). Stores NEVER see anything about the child. Store app
  `/dashboard/orders` + overview alert; admin Settings "shipping address" (PlatformSettings.shippingAddress, read by
  fulfilment directly: payments imports wishlists, so no cycle). New WishListItem fields: set-aside/ready notified,
  substitute arranged/note, shippedBy/trackingNote, receivedAt/By, deliveredBy, familyNotifiedAt. Family project now
  needs `STORE_APP_URL`. E2E `browser-store-orders.ts` (18).
  Review fixes: lock-at-freeze uses the freeze DATE, never the reversible admin force-freeze switch; digest = THIS
  season only, key = hash of ids+statuses+address, stamped once ≥1 member got it (bad rep address ≠ daily repeats),
  600 ms between sends (Resend 2/s), 150 s budget (rest "deferred" to next run), store with no active member = failed;
  cron reports digest failures as a partial failure (500 + log). Overview uses cheap `orderCounts(storeId)`; open
  orders and shipped history capped separately. `DAY_MS` single source in `@repo/lib/time`.
- **Slice 3b fulfilment: admin + family (2026-11-06).** Admin `/fulfilment` (nav "Fulfilment"): needs a substitute
  (`arrangeSubstitute`: note 3–300, clears the flag + notified stamps so the store is told again) → in transit
  (`markReceived`) → to send (shows child first name, family, parent email: admins deliver) → `markSentToFamily`
  (status delivered, then the parent's `giftOnItsWay` email in their language, link to the kid page;
  familyNotifiedAt). All compare-and-set + audited ("wish.substitute/receive/deliver"; targetType wish_list_item).
  Failed parent emails retried by `sendFamilyNotices` in /api/cron/money (14 days). `familyAppOrigin()`
  (FAMILY_APP_URL, admin + family projects) next to `storeAppOrigin()` in @repo/stores/urls. Family labels: shipped
  = "Being prepared", delivered = "On its way!" (user: family hears only when Spirit of Santa sends it).
  No family delivery address is stored (privacy): admin arranges delivery with the parent by email (open question).
  E2E `browser-admin-fulfilment.ts` (16). Review fixes: parent emails batched (bulk lookups), paced (600 ms) with a
  60 s budget; familyNotifiedAt ONLY when an email really went out; child/family deleted → familyNoticeSkippedAt;
  inactive parent = failed (retried); cron alerts on failed notices; admin lists show REAL totals (oldest 300 shown,
  "showing the oldest N of M"); parent-email state emailed/pending/failed(after 14 days: contact them)/none.
- **Slice 4a pay-up window + Dec 25 close (2026-11-06).** User: from the freeze DATE until
  `PAY_UP_CLOSES_DAYS_BEFORE_CLOSE` (7) days before the close a parent pays the MISSING amount of a gift
  (`payUpCents`: missing centipoints at $1.50 rounded up, ≥ `MIN_STRIPE_CHARGE_CENTS` 50). `@repo/wishlists/payup`
  (`payUpWindow`, `payUpOptions`, `closeUnfunded`); checkout `@repo/families/payup` (`startPayUp`/`payUpStatus`, like
  bonus; wishlists can't import payments). Webhook "payup": gift must be that kid's (else review), ledger
  `earn_payup`, `allocateForKid(kid, session, now, firstId)` fills the PAID-FOR gift first (stable sort), surplus as
  usual. Parent `/parent/payup` (PIN, in safeNext) + `/return`; dashboard alert while gifts are unfinished.
  Dec 25: `closeUnfunded` (money cron, wishLists step, BEFORE the Jan 1 reset): every "active" gift of a closed
  season → "unfunded", ledger `forfeit` (idempotencyKey forfeit:<id>), kid escrow −funded (compare-and-set ≥;
  refuses + alerts if escrow is out of sync). Cron alerts when any close fails. E2E `browser-family-payup.ts` (19).
  Review fixes: pay-up Checkout EXCLUDES delayed methods (bank debits/vouchers: v23 has no payment_method_types);
  webhook credits a pay-up for a gift no longer "active" (or another season) but sets needsReview; a gift that fails
  to close is PARKED (closeNeedsAttentionAt, counted as needsAttention, skipped after) so one bad record can't fail
  the job daily; texts show the REAL close date ({close}); dashboard uses `payUpCount`; window checked before the
  rate limit (20/15 min); cron log names digest/notices/close failures.
- **Slice 4b delivery address (2026-11-06).** User chose to COLLECT it. `@repo/auth/sealed` = the ONE AES-256-GCM helper
  (seal/unseal/sealJson/unsealJson, per-purpose keys MFA_ENCRYPTION_KEY / ADDRESS_ENCRYPTION_KEY, AAD = owner id; MFA
  now uses it, same "v1.iv.tag.ct" format). Shape + Zod in `@repo/lib/address` (US_STATES, deliveryAddressSchema,
  addressLines). Family.deliveryAddressEnc (select: false) + deliveryAddressUpdatedAt. `@repo/families/address`
  (addressState/saveAddress/deleteAddress): accepted ONLY while a gift is AWAITING_DELIVERY (rules.ts: fully_funded/
  locked/shipped); audited without content. Parent `/parent/address` (PIN, safeNext) + dashboard prompt. Admin
  Fulfilment "To send" shows label lines (`adminFulfilment(adminId)` audits "family.address_view" per family);
  `markSentToFamily` deletes it when nothing else is on its way; `purgeUnneededAddresses` in the money cron.
  Privacy page "collect"/"keep" mention it (lawyer review). E2E `browser-family-address.ts` (20).
  Review fixes: `@repo/wishlists/delivery` = the ONE place (ADDRESS_KEY, familyAwaitingDelivery, clearAddress =
  compare-and-set on deliveryAddressUpdatedAt + audit, purgeUnneededAddresses = distinct + $nin, audited with NO actor
  = system; AuditLog.actorUserId now optional); unsealJson throws on a MISSING/malformed key (config error ≠ unreadable);
  admin view audit once per admin+family+day (RateLimit key address-view-audit:...); address text also refuses p{Cf}
  (bidi overrides, zero-width); line2 of spaces = blank; one AddressPanel for save+delete feedback; dashboard uses
  `addressMissing` (presence only, no decrypt).
  **Address key check (2026-12-15):** `sealKeyFingerprint(name)` in `@repo/auth/sealed` = 8 hex of HMAC-SHA256(key,
  "sos-key-check-v1:<name>") (one-way; safe to store/log). Family money cron step 0 `recordFamilyAddressKeyCheck`
  (`@repo/payments/settings`) stores it in PlatformSettings.addressKeyCheck {family, at}; admin /settings card
  `addressKeyCheck()` → match | mismatch | notChecked | adminKeyBroken (pure `compareAddressKeyCodes`, unit-tested).
- **Slice 5 store payouts + money summary (2026-11-06).** Roadmap: paid OUTSIDE the app (check/transfer), recorded
  by admin. Owed once Spirit of Santa RECEIVES a gift: `markReceived` fixes `payoutOwedCents` =
  `owedForGift` (payout-amount.ts → `wholesaleCents(cost, store discount)`, the ONE formula); null when the store
  has no discount (filled in later by `fillMissingAmounts`). `StorePayout` model (amount computed, never typed;
  method/reference/paidOn/note; gifts link via WishListItem.payoutId). `@repo/wishlists/payouts`: `owedByStore`,
  `recordPayout` (ALL owed gifts of the store in one tx, compare-and-set payoutId; refused while any amount is
  missing; audited "payout.record"), `listPayouts`, `storePayoutView` (storeId from memberStore), `seasonMoney`
  (collected by purpose − refunds/lost disputes − wholesale for received gifts = net; wholesale margin; breakage =
  season_reset + forfeit points at $1.50; Stripe fees NOT included). Admin `/payouts` (?year=, confirm box with the
  exact amount; action refuses if the amount changed since the page loaded; success = redirect ?paid=<id> because
  the store's row disappears). Store Orders page: "Payments from Spirit of Santa". E2E `browser-admin-payouts.ts` (19).
  Review fixes: confirmed amount (seenCents) compared INSIDE the payout transaction; concurrent payout → "changed"
  (PayoutChanged, not a 500); action input via Zod; amount owed fixed INSIDE the receive transaction (adminStep accepts
  a set-factory run with the session); fillMissingAmounts = distinct stores WITH a discount + bulkWrite (no N+1, no
  starvation); seasonMoney leaves unpriced gifts OUT (withoutAmount, page warns); payout seasonYears[]; store Payments
  card is OWNER-only (wholesale reveals the discount), shows pendingCount.
  **PHASE 6 COMPLETE (2026-11-06).**

## Phase 7 (notifications): EMAIL only, parents only (user 2026-11-06; no web push/SMS)

(Later, owner 2026-12-21: web push for children's good-deed reminders, see "Good-deed reminders on the phone".)

- **Slice 7.1 foundations (2026-11-06).** `@repo/email`: `sendEmailBatch` (Resend batch, 100/request, idempotency key
  per chunk, failed chunks reported) + `optOutLinks` on any send (footer "Stop emails like this" + "Choose which emails
  you get", and List-Unsubscribe + List-Unsubscribe-Post one-click headers: Gmail/Yahoo bulk-sender rules).
  `@repo/families/notifications`: kinds magic/deeds/reminders (Family.notify.*, missing = ON), get/setNotifyPrefs
  (audited "family.notify_prefs"), signed unsubscribe tokens "<fid>.<kind>.<HMAC>" (HKDF label sos/unsubscribe/v1
  from NEXTAUTH_SECRET; constant-time verify; only ever switches ONE kind OFF; no expiry), `optOutLinksFor`.
  Pages: `/parent/notifications` (PIN, "Email settings" on the dashboard), public `/unsubscribe?t=` (opening it
  changes nothing; button confirms), `POST /api/unsubscribe?t=` (RFC 8058 one-click; GET 405). E2E
  `browser-family-notify.ts` (11). Review fixes: batch chunk idempotency key = hash of exactly what it sends; an
  email that can't be built fails alone; missing RESEND_API_KEY throws (loud); token must be exactly 3 parts (Zod at
  the route/action); unsubscribe change+audit in one transaction; settings form echoes choices on error; NOTIFY_KINDS
  in `@repo/lib/notify` (client-safe, one list); ONE key-derivation helper `@repo/auth/purpose-key` (unlock cookie,
  item views, unsubscribe, MFA recovery: byte-identical keys).
- **Slice 7.2 digests + reminders (2026-11-06).** `@repo/families/digest` (money cron, after the address purge):
  `sendFamilyDigests` = one daily summary per family (template familyDigest, lines via `digestLines`): points from
  OTHERS only (earn_tip, earn_donation; never the parent's own bonus/pay-up) + deeds thanked, only news newer than
  notify.lastDigestAt (set to the NEWEST item included, not the run time), 7-day look-back, respects magic/deeds
  prefs, active parents only. Unsubscribe scope "digest" (= magic + deeds off: one email carries both).
  `sendSeasonReminders`: cutoffReminder 3 days before the freeze DATE (families with a registered kid) and
  payUpReminder 3 days before the pay-up deadline (families with an unfinished gift); once per season
  (notify.cutoffSentYear / payUpSentYear). All via `sendEmailBatch`; cron alerts on failed sends; cron logs the full
  stack of a failed job in DEVELOPMENT only (production: error type). E2E `family-digest.ts` (13).
  Review fixes: digest reports news up to now − 10 min (SETTLE_MS: a write still committing can't slip behind the
  marker), reads in time order, a capped read moves the boundary back (rest tomorrow), lastDigestAt = that boundary
  (one bulkWrite); grouped once by family/kid; pay-up reminder targets only gifts of REGISTERED, non-archived kids
  (= /parent/payup) and shows `lastPayDay` (closesAt − 1 ms: "until Dec 17", also on the pay-up page); reminders
  page through all families (no cap); indexes Transaction{type,createdAt}, Deed{status,confirmedAt} (db:sync-indexes);
  `intlLocale` + `formatLongDate` (one mapping/formatter, replaced 4 copies); digest scope label under Notify.scopes;
  point plurals ("1 point") via the number in ICU. E2E family-digest (16). **PHASE 7 COMPLETE.**
  Unexplained once: the digest step failed inside the dev server on its first run after this change (not reproduced
  in 4 runs since): watch the dev log line "[cron] job failed".

## Phase 8.5 (UI & visual design): "Winter Night" (approved mockup https://claude.ai/artifact/UKrawvum5xqo31C2A3DnvV)

- **8.5.1 foundations (2026-11-06).** `packages/ui/src/theme.css` = the ONE place for colours/fonts/base styles
  (apps' globals.css only import it). ROLE tokens that swap with light (snowy day) / dark (starry night):
  background/foreground/surface/muted/primary(+hover,on-)/accent(on-,-text)/danger/input/meter/focus; fixed night,
  night-deep, snow, gold, gold-light, berry. Contrast table in the file (all AA). Gold is a BACKGROUND only.
  h1–h3 use font-display (Fraunces) via a base rule; body Nunito Sans. Fonts loaded ONCE in `@repo/ui/fonts`
  (next/font, self-hosted at build; works from the shared package) → `fontVariables` on <html> in each layout.
  `buttonClass(variant, extra)` in @repo/ui/button = the ONE button look (links too); variants primary/secondary/
  ghost/festive(berry). `Logo`/`LogoMark` in @repo/ui/logo (owner's logo since 2026-11-07, see docs/brand.md).
  SiteHeader = night bar in both modes; it RE-SCOPES --foreground/--muted/--focus so anything placed in it stays
  readable. No more brand-red/green classes anywhere. Test fixes: browser-store-dashboard reads main:visible and
  waits for the re-rendered invite list (it failed before 8.5 too: a race, not the app).
  Review fixes: ROLE tokens are `@theme inline` (read where used) so a scope works; SiteHeader re-scopes the FULL
  night palette (primary/surface/input/accent-text/danger too); fixed palette is `@theme static` (always emitted: the
  logo reads var(--color-gold/night)); Button/buttonClass have a SIZE (sm/md/lg/inline) owning height+padding, extra
  classes are layout-only; `shadow-card` token (mode-aware); app icons Winter Night (hexes must match theme.css).
- **8.5.2 family app (2026-11-06).** Bottom tab bar (`components/tab-bar.tsx` client + `family-tabs.tsx` server:
  signed-in PARENT only, never on visitor pages; Wish list/Gifts follow the open child via the path). Home: hero
  gradient + snow + art (REPLACED 2026-11-08 by the Winter Magic / Festive home, see "Family themes" below); kid cards. Kid page:
  night band (`NIGHT_SCOPE` exported from @repo/ui/site-header) with the points pill; `MagicBar` (role=progressbar,
  gold while collecting, green when done, fill + shine); `Celebration` ("Fully funded!" modal once per gift per
  device via localStorage "sos.celebrated"; Escape/button closes; focus moved in). Animations in
  `apps/family/app/magic.css` (family only; all off for prefers-reduced-motion). Illustrations: files in
  `apps/family/public/illustrations/` (gift-box; house-night/day removed 2026-11-08), paths ONLY in
  `apps/family/lib/illustrations.ts`, replacement guide `docs/illustrations.md`. Family text-foreground/70 → text-muted.
  E2E `browser-family-look.ts` (13). Review fixes: Celebration closes even with storage blocked (in-memory set),
  celebrates shipped/delivered gifts too, focus trap + Escape + scroll lock + focus return; ONE `ProgressBar` in
  @repo/ui (percent aria-valuenow + aria-valuetext = visible words; tones meter|magic) used by family MagicBar and
  store FundingMeter; hero/snow/sparkle colours are theme tokens (sky-day, sky-night(-mid), flake-day); snow falls
  only within the hero; getSessionUser decodes ONCE per request (React cache in @repo/auth guards); kid routes known
  only by `apps/family/lib/kid-path.ts`, ids via OBJECT_ID_PATTERN (@repo/lib/ids, also safeNext); gift browser
  explains when the child can't add (unregistered / season not open).
- **8.5.3 store + admin, calmer (2026-11-06).** SiteHeader gained an optional `nav` row (scrolls sideways on
  phones). Admin section links moved there (`apps/admin/components/admin-nav.tsx` client + `admin-nav-gate.tsx`:
  signed-in admins only); the list is `apps/admin/lib/sections.ts` (a plain module: a value exported from a
  "use client" file reaches server code only as a client reference, NOT data: caught by a screenshot check).
  Store/admin text-foreground/70 → text-muted (128). No animation in either app. Payout summary rows keyed.
  Review fixes: ONE `SectionNav` (@repo/ui/section-nav; layouts wrap|scroll, pass the app Link) for store dashboard
  + admin row; the nav draws its own row (no empty strip when signed out); inner padding keeps focus rings
  unclipped; current admin section scrolled into view on phones. Accepted trade-off: account menu and section row
  stream in as two Suspense islands (session decode is cached per request; a one-row pop-in for admins only).
- **8.5.4 wording, email, audit (2026-11-06).** Copy says "Christmas Magic" / "Magia Navideña" for points in
  every message file (code/data keep points/centipoints); PARENT_CONSENT/PRIVACY/TERMS versions bumped.
  Emails: `packages/email/src/render.ts` `EMAIL_COLORS` (site palette as literals: mail apps ignore CSS vars;
  light-only via color-scheme meta; Georgia/Segoe system fonts; contrast ratios in the comment are computed).
  **`scripts/e2e/browser-page-audit.ts`** (131 checks): every main page of the 3 apps (incl. parent pages behind
  the PIN, store owner, MFA admin) × light/dark → axe-core WCAG AA colour contrast + "form fields stay inside
  their card"; negative control proves it can fail; `--shots <dir>` saves full-page screenshots for review.
  axe-core pinned as a root devDependency. It found the store profile City/State/ZIP row overflowing its card:
  custom grid tracks need `minmax(0,…)` (a bare `1fr` won't shrink below an input's ~20ch minimum) →
  ONE `CITY_STATE_ZIP_ROW` in `@repo/ui/layout` used by store profile, store register and family address;
  admin/gift-search custom grids got minmax(0,1fr) too.
  Review fixes: PARENT_CONSENT_VERSION → "2026-11-06b-draft" ("2026-11-06-draft" had been used for older wording:
  never reuse; history in family.ts). **`SelectField` (@repo/ui/select-field)** = drop-down twin of TextField
  (shared `FIELD_CONTROL`, now w-full min-w-0); State is a US_STATES drop-down in store register/profile + family
  address, store server rule = `z.enum(US_STATES)` (was any 2 letters); row top-aligned (errors sit under boxes).
  Audit also checks fields at 700px and against <main> when no card (173 checks). EMAIL_COLORS ⊂ theme.css is a
  unit test (`@repo/email#test` input includes theme.css in turbo.json). Other selects still hand-styled → migrate.

## Phase 8 (QA & compliance) — decisions in memory phase8-plan

- **Slice 1a security headers (2026-11-06).** `@repo/lib/security-headers`: `nextSecurityHeaders({ stripe })` is the
  WHOLE next.config `headers` of each app (family: stripe true). No-nonce CSP (nonces break Partial Prerendering),
  Stripe origins from Stripe's official list, Vercel toolbar only when VERCEL_ENV=preview, HSTS + upgrade only when
  VERCEL=1 (local next start on http stays usable), HSTS without includeSubDomains. VERCEL/VERCEL_ENV are build env
  in turbo.json. Notes: docs/vendor/security-headers.md. Page audit fails on any ENFORCED CSP violation on our page,
  proves Stripe Embedded Checkout renders (child donation link), and has a CSP negative control (178 checks).
- **Slice 1b audit fixes (2026-11-06).** Independent audit: no critical/high; IDOR, webhook, injection, uploads,
  cron, unsubscribe, CSRF checked OK. Fixed: lockouts could be RACED by parallel guesses → `@repo/auth/attempts`
  (reserveAttempt BEFORE verify / failAttempt / releaseAttempt; `LOGIN_ATTEMPTS` in options.ts replaces
  recordFailedLogin; PIN uses PIN_ATTEMPTS). Every operator wrapped in trusted() on its own (sanitizeFilter checks
  nested objects). Per-IP cap on failed sign-ins 50/15 min/app (off in dev). resetPassword(raw, pw, ctx): keeps an active lock
  on MFA accounts, stamps parent consent.emailVerifiedAt when activating, sends `passwordChanged` alert email.
  E2E `scripts/e2e/auth-race.ts` (14): 50 parallel tries → exactly 5, real HTTP burst, reset cases.
  Review fixes: locks only GROW ($max); success update filtered by `unlocked()` (never wipes a lock set meanwhile);
  a crash mid-check releases the try (`settled` flag); per-IP cap counts only FAILED sign-ins (`overRateLimit` peek
  + hit on failure; skipped when IP unknown; verified on a prod build: 50 fails block, 60 successes pass); reset
  keeps only locks longer than LOCKOUT_MINUTES; alert in the owner's locale; PIN_ATTEMPTS lives in attempts.ts
  (parent-pin.ts needs Next, tests import the real rule). Accepted: a release can cancel one later strike in a rare
  interleaving (documented in attempts.ts).

- **Slice 2a account deletion (2026-11-07).** `@repo/families/erase`: eraseKid (replaces deleteKid, which deleted
  store-OWED wish rows) + eraseFamily + erasePreview. Open gifts → `releaseGiftInSession` (@repo/wishlists/engine,
  the ONE release path, also used by removeFromList) then all magic → one ledger "forfeit" (key erase:<kidId>, counted
  as kept by SoS in seasonMoney). Locked/shipped/delivered rows KEPT with `familyDeletedAt` (admin "Keep for Spirit of
  Santa" = same server step as Sent, no address/email). Deeds, votes, kid, family, parent user, email tokens deleted;
  ledger/payments/audit kept (ids only). Deed creation re-checks the kid under the kid-deeds lock. Page
  /parent/delete-account (PIN + password via `@repo/auth/reauth` verifyAccountPassword + DELETE/BORRAR), goodbye page
  /account-deleted, `accountDeleted` email, `@repo/auth/end-session` (expires __Host- cookies with their options).
  Server redirect, not reloadTo (cookie-changing action re-renders the current page → would bounce to sign-in).
  E2E `browser-family-erase.ts` (25). Stale `apps/*/tsconfig.tsbuildinfo` can hide NEW message namespaces: delete it.
  Review fixes: forfeit = available AFTER releasing open gifts (escrow of locked/shipped/delivered gifts was spent);
  one child deleted → locked gifts still go to the family; familyDeletedAt set at FAMILY level (all its rows, incl.
  earlier-deleted children); pay-later links found via PayLaterRequest.kidId, closed before AND after each child's
  transaction; part-way failure → "try again, it continues"; deed for a deleted kid → notFound; substitutes queue shows
  the notice; Lock button + end-session expire __Host- cookies with their options (bare delete() was ignored in prod:
  the PIN never really re-locked); split session cookies expired too. E2E now 28.

- **Spend at lock (2026-11-07, owner: "record magic as spend or we spend the same money twice").** Lock now books a
  ledger "spend" (key spend:<giftId>, final, never reversed) and lowers escrow in the SAME transaction
  (`lockGiftsInSession`, engine.ts). lockFundedItems: one transaction per KID, 120 s time budget (freeze day), returns
  {locked, spentCentipoints, failed, needsAttention, remaining}. Failures via `@repo/wishlists/ledger-errors`
  (classifyFailure): bad data → park (lockNeedsAttentionAt / closeNeedsAttentionAt), concurrent change → skip, database
  blip → stop, next run continues (closeUnfunded fixed the same way). Money cron fails while ANY gift is parked.
  Invariants in ONE place: `@repo/wishlists/ledger-check` (expectedBalances / ledgerProblems), used by E2Es.
  Old data: `npm run db:backfill-spend` (packages/db/scripts/backfill-spend-at-lock.ts): dry run default, --apply,
  --apply-production, --kid; never books gifts without escrow history; reports UNEXPLAINED_EXTRA / SHORT for a human.
  Deletion forfeits available only, logs escrowLeft/shortfall, never blocks. E2E `ledger-invariants.ts` (15).
  DEPLOY: production had NO locked gifts when this shipped (owner, 2026-11-07: prod DB empty), so the backfill is
  NOT needed there; just deploy before the first real gift locks. Dry run (no flags) any time is harmless.
  Review fixes (15-agent workflow, all verified): --kid fails CLOSED (a bad value used to widen the run to the whole
  database); deletion shortfall branch returns the store unit + compare-and-set; `remaining` counts the batch overflow;
  verify pass batched; stronger parked-gift test. E2E: ledger-invariants 16, browser-family-erase 31.

- **Deliver, then delete (2026-11-07, owner decision).** eraseFamily(parent, { mode }) — children ALWAYS erased now.
  mode "deliverFirst" (default; only if gifts locked/shipped AND an address that DECRYPTS): Family REBUILT by
  allow-list (familyName, address, deletionContactEnc = sealed {email, locale} with AAD deletionContactAad(fid),
  deletionRequestedAt, deletionDeadline = min(45 days, Jan 31) hard cap; SUPERSEDED by year-round slice 6 below); User + ActionTokens deleted now (sessions
  die at next check, email free to re-register). `ownFamilyId` refuses closing families (every family action, even
  old sessions). Delivery email for a closing family = `giftOnItsWayClosing` (no child name, no sign-in link) to the
  kept contact. `finalizeClosingFamilies` in the money cron AFTER family notices: deletes once nothing awaits delivery
  and the notice was sent/given up, or at the deadline (then undelivered gifts → familyDeletedAt). Audit
  family.delete_requested / family.delete_finalized. Admin queue badge "send by". Delete page offers the choice;
  /account-deleted/closing. Privacy "keep" clause; PRIVACY + PARENT_CONSENT versions → 2026-11-07-draft.
  Found on the way: admin dashboard crashed on actor-less (system) audit rows → filtered (also store history);
  16 audit actions had no labels → added en/es + unit test (packages/db/test/audit-labels.test.ts).
  E2E `browser-family-deliver-then-delete.ts` (20).

- **Slice 2b "what we store" (2026-11-07).** /parent/our-data (PIN) + /parent/our-data/download (route handler, PIN, no-store,
  no-referrer, JSON attachment). ONE source: `familyDataExport` @repo/families/data-export (never hashes, tokens or
  encrypted blobs; address decrypted). Dashboard link next to "Delete our family account". E2E browser-family-our-data (10).

- **Year-round season, slice 1: calendar + reset gate (2026-11-07).** Plan + both critiques: docs/plans/year-round-season.md.
  SEASON_CALENDAR open Jan 1, freeze Dec 1, close = FIRST closed day Dec 26, shipBy Dec 10. Phases resetting | open |
  frozen | closed ("offseason" gone). `getSeasonState` adds the gate: last season's SeasonReset done, or no reset record
  AND no kid older than Jan 1 (fresh DB) → else "resetting". openDate no longer editable/ignored; freeze Nov 1–Dec 3,
  close Dec 26–31, a changed freeze ≥7 days away, dates lock at the freeze. runSeasonReset runs while resetting (EARLY in
  the cron), finishes even with kids flagged (needsAttention, cron fails loudly), admin /season "Run the season reset
  now" (audited season.reset_run). Webhook: tip/bonus/payup → RetryLaterError while resetting (Stripe redelivers).
  Donation split gated on the freeze DATE (a June force-freeze can't split). `newObjectId()` in @repo/db.
  Review fixes: `seasonAdminView` + `setForceFrozen` use the same `prevResetDone` gate (else the admin never saw
  "resetting"). needsAttention is a STORED alarm: `flaggedSeasonResets()` fails the money cron every day (result key
  `seasonResetFlagged`) until an admin ticks "Mark as handled" on /donations Season-end card
  (`clearSeasonResetAttention`, SeasonReset.attentionClearedAt/ByUserId, audited season.reset_attention_cleared).
  Split E2E uses a real freezeDate=today; proves a forced freeze before the freeze date → notYet.
- **Year-round slice 2: closed page (2026-11-07).** `familySiteClosed()` (@repo/stores/season) → "closed" (Dec 26–31) |
  "resetting" | null. apps/family/components/season-gate.tsx: `<SeasonGate>` wraps the page's `<main>` and shows the
  "Closed for Christmas / Getting the new season ready" card INSTEAD (gated page code never runs) on kids/[id] (+deed,
  gifts, gift, remove), /k, /d, /donate (NOT since 2026-12-12: open all year, see Phase 5 "Donations all year"), parent/payup, parent/bonus, parent/register. Thanks/return pages NOT gated
  (a Dec 25 payment still shows its result). `<SeasonNotice>` banner on home + /parent; parent area, our-data,
  delete-account, sign-in, sign-up, legal stay open (COPPA rights never close). Server: startRegistration →
  `seasonClosed`; tips/bonus/donate/deeds/wish lists/pay-up already refused via their own windows. Messages
  `SeasonClosed.*`. E2E browser-family-closed.ts (26; simulates closure with closeDate=today, restores Season).
  Review fixes: the gate sits INSIDE `<main>` after the back link (PPR prerenders the frame; status placeholder while
  the season loads); the card has no `<main>`. Old "from October 1" copy → January 1 (en/es); unit test
  packages/lib/test/season-copy.test.ts keeps October out of all apps' copy. Noted for slices 3+4 (review): webhook
  still credits tips/bonus paid Dec 26–31 from checkouts opened before (giftWindow caps checkout at closeAt).
  NEXT slices: 3+4 TOGETHER lock-at-funding + per-gift ship window · 5 pay-up · 6 DtD deadline ·
  7 store Q1 + stock CAS · 8 docs/legal.
- **Year-round slices 3+4: lock at full funding + per-gift December ship window (2026-11-07).**
  Fully funded = SECURED: `isRemovable(status)` = "active" only (rules.ts; `lockAt`/`ITEM_LOCK_DAYS` deleted);
  `lockFundedItems` locks EVERY fully_funded gift at the next daily run (same spend-at-lock code). Ship rule, ONE
  place: `SeasonState.shipping {open, from=freeze date, by=Dec 10}` + pure `canShipGift(giftYear, s)` /
  `newestShippableYear(s)` / `shipLate(s, at)` in @repo/lib/season (last season = always shippable; force-freeze
  does NOT open the window). fulfilment.ts: storeOrders/orderCounts split ready vs held by it; `markShipped`
  filters `seasonYear <= newest` → `notYet`; `sendStoreDigests` covers this + last season, held gifts get ONLY
  setAsideNotifiedAt (Dec 1 "ship now" still fires), hash adds ship|hold + late, `remaining` when the 5000 cap
  is hit; Payment Links (pay-later texts) use the allow-list INSTANT_PAYMENT_LINK_METHODS ["card"]; orderCounts
  clamps at 0; email "FULLY FUNDED (ready tomorrow)" vs "HELD FOR DECEMBER" by `open`; email/store copy "Held for December" + "by {shipBy}" | "as soon as possible". Family card: "Secured:
  ships in December". Defaults kept: needsSubstitute gifts lock too (money secured, SoS finds a substitute).
  Webhook payments completed before Dec 26 00:00 but delivered later are still credited (correct: paid while
  open; Checkout expires_at is capped at close and EVERY magic checkout now excludes delayed methods via the
  shared `DELAYED_PAYMENT_METHODS` in @repo/payments/checkout — tips/donation links/bonus did not before); unspendable after Dec 25,
  they are wiped at the Jan 1 reset like any leftover magic. Backlog: "store can't supply a LOCKED gift" admin
  action, chargeback hold on held gifts, suspendStore vs held gifts. E2E: browser-store-orders (29) rewritten,
  wishlist-engine step 7/8.
- **Year-round slice 5 (owner 2026-11-07): giving closes at the freeze, pay-up Dec 1-3, then drop-off.** Owner:
  gifts must NOT arrive after Christmas (small disclosure). `giftWindow()` = open phase only, `closeAt` = START of
  the freeze date, `lastDay` for copy → tips, donation links, bonus and pay-later links all stop there (force-freeze
  too). `publicSeason()` splits `seasonOpen` (deed THANKS, open|frozen) from `givingOpen`/`givingEndsAt`. Pure
  `payUpPeriod(dates)` (@repo/lib/season, PAY_UP_DAYS=3) = the ONE pay-up rule: `payUpWindow`, `closeUnfunded`
  (drops a season's unfinished gifts once its pay-up is over, Dec 4, not Dec 26) and the admin dates line.
  UI: `GivingNote`/`GivingClosed` (apps/family/components/giving-note.tsx) on QR, donation-link and bonus pages;
  QrActions gets `canTip` + `giving`. No "late" label: nothing can fill after Dec 3. E2E: browser-family-giving-closed
  (new), payup (3-day window + drop-off), page audit.
  Review fixes: pay-up WAITS for the Dec 1 share-out (`payUpWindow.waitingForSplit`: a held clean donation or a
  crediting split; a late split still gets 3 full days after it); `closeUnfunded` drops nothing while waiting
  (cron 500 alert daily, admin "feeMissing" copy says so); `cleanHeldDonations` moved to @repo/db (shared by
  split, season end and pay-up, no cycle). Webhook flags tips/bonus paid after giving closed (needsReview).
  Force-freeze pauses giving: `giftWindow().paused` → GivingClosed says "paused", not "opens Jan 1".
- **Year-round slice 6: deliver-then-delete deadline for held gifts (2026-11-07).** `deletionDeadline(newestGiftSeasonYear)`
  (erase.ts, pure) = END of Jan 31 Chicago time after that gift's Christmas (was 45 days capped at a UTC Jan 31, which
  forfeited gifts held since March). eraseFamily/erasePreview use the newest AWAITING_DELIVERY season; delete-account
  form shows "at the latest {date}"; privacy keep-section + chooseLabel ("secured with a store") in en/es. LAWYER: parent
  email+address may now be kept ~11 months (children's data still deleted at once). Privacy text changed → version bump
  in slice 8. `DELIVER_THEN_DELETE_DAYS` removed. Review fixes: preview uses locked/shipped only (same gifts as the real
  deletion); a deadline already past → no deliverFirst (`tooLate`, "willKeepGiftsLate" copy), never a stored past date.
- **Year-round slice 7: Jan 1 catalogue carry-over + stock compare-and-set (2026-11-07).** (The Elf Shop has its own copy since 2026-12-22: section "Elf Shop: add any time".) Owner: COPY last season's
  items. `copyLastSeasonCatalog(now)` (@repo/stores/catalog-rollover, money cron step after the season end): calendar Q1
  only; ACTIVE priced items of approved/pending stores → new season (name, description, category, photo, price, stock
  left; no payoutCents), UPSERT keyed by new `Item.copiedFromItemId` (unique partial index; job REFUSES without it).
  Review fixes: PER STORE in one tx under the item lock (itemLockSeq); a store that already entered its own items is
  SKIPPED; `Store.catalogCopiedYear` marks each store (reinstated stores copied later); skipped while an admin closed
  the window; 60 s budget + `remaining`; runs LAST in the money job; "stockChanged" returns `inventoryNow` so the
  form resubmits without losing edits.
- **Year-round slice 8: docs + legal (2026-11-07). YEAR-ROUND SEASON COMPLETE.** Terms gain a "season" section
  (giving closes Dec 1, pay-up, secured gifts held to December, closed Dec 26-31; en+es). Versions bumped (never reuse):
  PARENT_CONSENT_VERSION + PRIVACY_VERSION `2026-11-07b-draft`, TERMS_VERSION `2026-11-07-draft`, STORE_AGREEMENT_VERSION
  `2026-11-07` (+ p6 held items/ship by Dec 10/discount at receipt, p7 Q1 catalogue + Jan 1 copy). Families on older
  consent versions need re-consent (Phase 8 2c, NEXT). CLAUDE.md season line updated. Lawyer packet: docs/legal/lawyer-packet.md.
  en/es key parity checked for all four message sets (0 missing).
- **Phase 8 slices 3+4: Spanish audit + accessibility (2026-11-07).** Re-consent (2c) DEFERRED by the owner: no users yet;
  build it before the first consent/privacy wording change after real families exist. Spanish: reviewer pass over all
  four es.json files; fixed meaning ("by" = "a más tardar", donations ≠ regalo on legal/receipts, Community.how date),
  ICU plural for "traviesos", freeze = "congelar" everywhere, tú register in store/admin, terminology outliers. Pay-later
  SMS is English-only (carrier-registered wording): owner question. Accessibility: browser-page-audit runs EVERY axe
  WCAG 2.0/2.1 A+AA rule on all 46 pages (light) + a broken-page negative control; 0 violations. Keyboard order and
  screen-reader wording still need a human pass (checklist).
- **Phase 8 slices 5-7: moderation E2E, load test, owner checklist (2026-11-07). PHASE 8 COMPLETE (code side).**
  scripts/e2e/browser-admin-moderation.ts (12). scripts/load/load-test.ts: public read-only pages, N concurrent users,
  p50/p95/p99 per page, PASS = <1% errors and p95 < 1.5 s; REFUSES spiritofsanta.com; Vercel preview bypass header from
  VERCEL_AUTOMATION_BYPASS_SECRET (never printed). docs/checklists/launch-checklist.md: owner settings, preview load
  test steps (Preview-only vars, no Resend/Twilio keys on Preview: NODE_ENV=production there would really send),
  phones/browsers, manual a11y, beta, and the Phase 9 season calendar (what is automatic vs the owner's job).
- **Admin "hide item" (owner 2026-11-07).** Item status `hidden` (+ hiddenReason/hiddenAt/hiddenByAdminId). @repo/stores/admin:
  `listItemsForAdmin`, `hideItem` (active → hidden, reason required, CAS + audit item.hide), `unhideItem` (admin only).
  Every family path already requires status "active" (browser, gift page, addToList, Jan 1 copy), so hidden = gone for
  NEW listings; gifts already on lists keep funding/shipping. Admin store page card "Items this season"; store Items page
  shows "Hidden by Spirit of Santa: reason" (store may edit, can't unhide; archive REFUSED for hidden items so archive →
  restore can't bring it back). Admin dashboard counts hidden items. Owner 2026-11-07: hiding EMAILS the store owner
  (template itemHidden: item, reason, link /dashboard/items/new?replaces=<id>, sent after the commit); the OWNER may add
  ONE replacement per hidden item any time of year (createItem(actor, input, replacesItemId): window skipped for owners,
  CAS links hidden.replacedByItemId; reps only inside the window); hidden items no longer count toward the 50 limit
  (COUNTS_TOWARD_LIMIT). Review fixes: replacements OWNER-only; an admin "closed" switch also stops them; the owner may
  edit/photo a replacement for REPLACEMENT_EDIT_DAYS (14) outside the window (gate({ itemId })); unhide takes the store
  item lock and refuses at 50 ("limitReached"); the email only for editable stores and this season's items; list caps
  raised to 4x the limit. Known gap: the email link loses ?replaces= when the owner must sign in first (Items page has
  the link). E2E browser-admin-item-hide (19, needs the dev log).
- **Thank-you notes + DRAFT labels removed (owner 2026-11-07).** QR page "Say thank you" takes an optional READY-MADE
  note (@repo/lib/thank-notes THANK_NOTES keys; text in Qr.notes.*; never free text to a child). Deed.thankNote +
  thankNoteReview (pending|approved|hidden); thankDeed(token, note) ignores non-keys. Parent area card "Thank-you notes to
  check" (listPendingThankNotes / reviewThankNote in @repo/deeds/deeds, own family, CAS on pending; thankNoteAction PIN-
  checked) with "Add Christmas Magic for this deed" → /parent/bonus?kid=. Kid page shows ONLY approved notes. Export
  includes the note. Legal pages: DRAFT banners removed; versions PARENT_CONSENT/PRIVACY 2026-11-07c, TERMS 2026-11-07b
  (lawyer review still open). E2E browser-family-thank-notes (9).
  Owner 2026-11-07: Spanish pay-later SMS LATER (after Twilio verification, register as an extra sample).
  Copies SHARE the photo blob: items.ts `deleteUnusedPhoto` deletes a blob only if no item uses it (index on
  photo.pathname). Stock: forms send hidden `inventoryWas`; `setInventory`/`updateItem` compare-and-set on it
  ("stockChanged" → reload); the item form only touches stock when changed. PROD: run `npm run db:sync-indexes` after
  deploy (2 new Item indexes). E2E: store-catalog (new, service level).

- **Logo + link previews (2026-11-07; NEW seal + badge 2026-11-08).** Designer files in `packages/ui/assets/source/`
  (badge-simple, seal-full-color, seal-one-ink) → `npm run brand:logo` (scripts/brand/build-logo.mjs; svgo 4.1.0 +
  opentype.js 1.3.4 pinned; font scripts/brand/fonts/ Nunito Sans 800 woff, OFL) → `logo-icon.svg` (simple badge:
  header + tab + phone icons, designer rule "under 96 px"), `logo.svg` (full-colour seal, lettering converted to
  outlines along the arcs: share image), `assets/print/` (outlined seals for printers, not used by the apps) and
  `packages/ui/src/brand-art.generated.ts` (data: URLs, server-only, for next/og). Header: `LogoMark` = <img> of the
  STATIC IMPORT (hashed /_next/static/media URL, cached forever; `src/assets.d.ts` gives the ui package the svg types).
  Icons: badge (transparent ≤48px; on a tile above; admin tile now snow). Link previews (family + store layouts):
  metadataBase = `metadataOrigin()` (@repo/lib/site: *_APP_URL → VERCEL_PROJECT_PRODUCTION_URL → VERCEL_BRANCH_URL (not VERCEL_URL: per-deploy, breaks build cache) →
  localhost; never throws; unit test site.test.ts), openGraph incl. images → `app/[locale]/share-image/route.ts`
  (NOT opengraph-image: its /en/ URL redirects under as-needed, and root-params can't be read in route handlers),
  twitter summary_large_image. Card = `renderShareImage` (@repo/ui/share-image; layouts import ONLY `SHARE_IMAGE_SIZE` from @repo/ui/share-image-size so pages don't bundle next/og + the logo data), generic (never child data). Guide:
  docs/brand.md. Page audit 241 green.

- **QR tip on phones (owner 2026-11-08: "pay now button missing, only pay later").** Stripe's button WAS there but is
  labelled "Donate" (submit_type) at the bottom of a long form, with "Pay later by text" right under it. Now: the page
  passes `PayLaterSection` into `QrActions` as the `payLater` slot, hidden (with "Say thank you") while the card form
  is open; `pay-hint` line names the Donate button; "Change amount" closes the form (closedSecret); the form scrolls
  to its top on open. Review fix: the thank/tip/pay-later block is HIDDEN (`hidden`, Tailwind makes it
  display:none !important), never unmounted, so pay-later keeps "already texted" and typed values; focus returns to the
  tip <h2 tabIndex=-1> after Change amount. E2E browser-qr-page 24 (+2). Note: Stripe also shows Link "Bank" + "Crypto" (not in
  DELAYED_PAYMENT_METHODS; owner to decide).

- **Family themes: Winter Magic / Festive (owner 2026-11-08, branch feat/family-themes; plan docs/plans/family-themes.md).**
  UI + copy only. `apps/family/app/themes.css`: html[data-theme] sets cream CONTENT tokens in both themes (beats
  :root and dark :root, so the family site ignores device dark mode; Tailwind `dark:` redefined in globals.css to
  never fire) + the --t-* band table (mockup themeTable; contrast measured in the header). <html data-theme="winter"
  suppressHydrationWarning> + inline <head> THEME_SCRIPT (`apps/family/lib/theme.ts`, localStorage "sos.theme",
  only known values accepted; docs/vendor/next-theme-script.md). `components/theme-switch.tsx` (aria-pressed pair,
  useSyncExternalStore on the attribute, useLayoutEffect re-apply for dev Strict Mode). SiteHeader bg =
  var(--header-bg, night) (store/admin unchanged); LocaleSwitcher variant "pill" (family only). Home rebuilt
  (`app/[locale]/page.tsx`): hero (`components/hero-scene.tsx` HeroScene/Stars/Snow; themed via style fills; ground
  runs x -2000…3200; HIDDEN on phones < sm, owner), kid selector for parents, How it works, countdown band
  (`lib/countdown.ts` homeCountdown: getSeasonState, Chicago days, cached per request), For families / For Secret
  Santas (charity line only when receiptsReady). Footer themed + tagline; candy-cane .sos-stripe (Festive only);
  kid band bg var(--t-band). Snow = 3 tiled gradient layers (magic.css .sos-snow-*); old Snowfall + house-day/night
  SVGs removed. Copy: HomePage.* new keys, SiteNav namespace (family), Footer.tagline; ES drafted (owner to review).
  E2E browser-family-look 18 (+5 theme checks). Page audit 241.

- **Stripe payment methods (owner 2026-11-08: keep bank, no crypto → Link off, Spirit of Santa only).** `CHECKOUT_EXCLUDED_METHODS`
  (delayed + `NOT_OFFERED_PAYMENT_METHODS` = crypto) on tips/donation links/bonus/pay-up; /donate excludes crypto; every
  checkout spreads `paymentMethodConfig()` (env STRIPE_PAYMENT_METHOD_CONFIG = the "Spirit of Santa" pmc_ group, Link off;
  unset → account Default). Crypto INSIDE Link can only go with Link. Test group pmc_1UZZX9…t354; live = owner (checklist).
  Unit test packages/payments/test/payment-method-config.test.ts.
- **Surprise gifts (owner 2026-11-08; plan docs/plans/surprise-gifts.md).** `WishListItem.surprise` (default false).
  Engine: `addToList` and `addSurprise` share ONE `addItem` (@repo/wishlists/engine). A surprise skips the ≥1-Magic
  rule, counts toward the cap, and is refused if the item is listed in any form; a KID's duplicate check ignores
  surprise rows (no give-away). Reads: `kidWishList(parent, kid, now, { reveal })`, default MASKED on the server via
  pure `maskSurprise` (@repo/wishlists/rules: no name/photo/store/itemId) — only PIN pages pass reveal (remove page,
  surprise pages). Pages (PIN, `safeNext` allows them): `/kids/[id]/surprise` (list + "Fund it now" + search via
  shared `GiftGrid` @/components/gift-grid), `/kids/[id]/surprise/[itemId]` (Add as a surprise),
  `/kids/[id]/surprise/return` (parent only, `payUpStatus`). Fund now = `startPayUp` (@repo/families/payup): open
  in the December pay-up window as before, OR while giving is open (`giftWindow`) FOR SURPRISES ONLY; optional
  `returnPath` (string or kidId → path, kid id from the DB). Same metadata/webhook ("payup" fills that gift first =
  guaranteed). `PayUpForm` takes an optional action + button text. Child view: wrapped gift (`ILLUSTRATIONS.giftBox`),
  "A surprise!", celebration says "Your surprise gift". Email `surpriseOnItsWay` (subject never names the gift);
  admin fulfilment badge "Surprise"; data export flag. Terms 2026-11-08: quiet "what the rate covers" sentence.
  E2E `browser-family-surprise.ts` (29: incl. the child's page HTML never contains the gift name); page audit lists
  the surprise pages. Review fixes: EVERY add writes `Kid.wishListChangedAt` first (concurrent adds conflict → cap +
  duplicate checks hold; a 0-Magic surprise moved no points, so nothing else was written); the surprise page's only
  exit is "Done" = `lockAndLeaveAction` (locks the PIN, the page is linked from the child's page); PIN `next` never
  carries the item id; webhook flags a surprise paid after giving closed (outside pay-up) for an admin.
  Known/owner: the child still sees the Christmas Magic total (= price), see project memory.
- **News subscribers (owner 2026-11-12; Resend segment `RESEND_SEGMENT_ID`).** Adults who opt in get news broadcasts
  sent from the Resend dashboard. Sources: public form (home page `#news`), parents, donors/tippers. Children never.
  - `NewsSubscription` (@repo/db): one row per email = OUR consent proof (source, `consentVersion` =
    `NEWS_CONSENT_VERSION` @repo/lib/news, consentAt, confirmedAt, unsubscribedAt, `syncedAt` null = Resend still to
    be told). `ActionToken` purpose `news_confirm` (7 days, carries `newsSource` + `locale`).
  - `@repo/email/contacts`: `subscribeContact` / `unsubscribeContact` / `removeContact` (Resend contacts + segment;
    dev PRINTS `[contacts:dev]` unless `EMAIL_DEV_SEND=true`). Key: `RESEND_CONTACTS_API_KEY` or `RESEND_API_KEY`
    (must be FULL access). Notes: docs/vendor/resend.md "Contacts + segments".
  - `@repo/auth/news`: `requestNews` (public: per-IP 10/h + global 500/h visible; per-email 3/day SILENT; honeypot),
    `sendNewsConfirm(email, source, locale, origin)` (no request IP, e.g. after a paid donation), `confirmNews(token)`
    (record first, then Resend; failure → `syncedAt` null), `syncPendingNews(n)` (daily money cron, 400 ms apart).
    Already subscribed → same "check your inbox", no email (no enumeration).
  - Pages: `components/news-signup.tsx` (email + UNTICKED "I'm 18 or older and want news" box), `/news/confirm`
    (link only opens; the button POSTs). Email template `newsConfirm` (no user text). Privacy section `news`,
    `PRIVACY_VERSION` 2026-11-12. E2E `browser-family-news.ts` (15 checks, dev server).
  - Parents (slice 2): `/register` optional unticked `newsOptIn` → `User.newsOptInAt` (pending wish) →
    `verifyEmail` calls `applySignupNewsOptIn` (clears the wish first = applied once; consentAt = tick time).
    `/parent/notifications` "News" switch (missing = OFF) → `setParentNews` / `parentNewsOn` (active parents,
    proven account email). Deletion: `markNewsForDeletion(email, session)` INSIDE the erase transaction (forgetAt),
    then `forgetNews` deletes the Resend contact + row (daily job finishes it if Resend is down). Data export +
    /parent/our-data show the news record. E2E `browser-family-news-parent.ts` (14).
  - Review fixes (slice 1): confirm email is sent EVEN IF we think they're subscribed (Resend's own unsubscribe link
    makes our row stale; also equal work = no timing hint); `rev` on every status change, `syncOne` stamps only an
    unchanged rev and re-syncs otherwise (a slow subscribe can't win over a later unsubscribe); retry queue sorted by
    `syncAttemptAt`, stops after `NEWS_MAX_SYNC_ATTEMPTS` (10) and the cron reports `newsStuck`; a DB failure after
    the token was used gives the link back; the link stores `newsConsentVersion` (wording seen).
    Known gap: a Resend-side unsubscribe isn't mirrored to our row (no Resend webhook yet), so the parent switch /
    admin count can read "on" for someone Resend already stopped (they still get nothing).
  - Donors (slice 3): unticked `NewsOptInBox` (@/components/news-opt-in-box) on /donate, /d/<code> tips and
    /k/<code> donation links → `news` in the form (amountFormSchema) → checkout metadata `sos_news: "1"` (+ tips now
    carry `sos_locale`). Webhook `onPaymentIntentSucceeded`: ONLY on the first "processed" outcome →
    `afterNewsOptIn` reads the Stripe session `customer_details.email` → `sendNewsConfirm(email, "donor"|"tip")`
    (confirm link; best-effort, never fails the payment). Pay-later texted tips have no box. `@repo/payments` now
    depends on `@repo/auth`. Admin dashboard "News subscribers" tiles (by source + "Waiting for Resend").
    E2E `browser-family-news-donor.ts` (8; a real paid Checkout isn't scriptable, so the email lookup itself is
    covered by code review only).
  - Slice 2 review fixes: `verifyEmail` applies the sign-up tick only when IT activated the account; a password
    reset that activates a pending parent applies it too; any settings save clears a pending tick (newest wins);
    "on" never revives a `forgetAt` row (filter + post-write account check); a failed/exhausted sync forces
    `syncedAt: null`; the retry query matches rows without `syncAttempts`. E2E parent test now 16.
  - Slice 3 review fixes: the donor confirm email is CLAIMED once per payment (`Payment.newsAskedAt`
    compare-and-set; "processed" also comes back for already-recorded payments); a suspension never wipes a news
    row (existence check only); a re-used email finishes the earlier account's pending removal first; admin tile
    "Resend refused (check)" = rows past `NEWS_MAX_SYNC_ATTEMPTS` (now in @repo/lib/news). E2E donor test 9.
  - DEPLOY: production has autoIndex OFF → run `npm run db:sync-indexes` against prod after this deploy (the
    UNIQUE email index on newssubscriptions is what makes concurrent first sign-ups safe).
- **Find the elf (owner 2026-11-16).** A small elf (`ILLUSTRATIONS.elf` = /illustrations/elf.webp) peeks in from
  the left/right edge of 10 kid + public pages (`ELF_PAGES` @repo/lib/elf: home, donate(+thanks), /d tip(+thanks),
  /k link(+thanks), kid page, gift browser, gift detail; NOT parent/PIN or legal pages). Spot per day + page =
  `elfSpot(page, elfDay())` (FNV hash of the Central-Time date; same for everyone, moves at midnight). Tap → "You found
  N of 10 elves today!" (role=status note, 5 s); that page's elf stays away for the day. Progress ONLY in the
  browser (localStorage `sos-elves`, `readElfProgress` tolerates junk / other days); no server data about children.
  Component `HiddenElf` (@/components/hidden-elf): renders after hydration only (date-dependent; shell is
  prerendered); page's `<main>` gets `relative`; styles `.sos-elf*` in app/magic.css (reduced motion: no
  animation). Unit tests packages/lib/test/elf.test.ts; E2E `browser-family-elf.ts` (14).
  Review fixes: only the 24px button takes taps (the rotated picture has pointer-events:none); hidden while a Stripe
  form is on the page (`main:has([data-testid=stripe-checkout])`); `<HiddenElf>` is the LAST child of `<main>`; the
  live region is always rendered (only its text changes), shown above the tab bar, never takes taps; reduced motion
  leaves at once; aria-disabled + focus handed to the note; `elfDay` built from `calendarDateIn` (formatToParts).

## Firefly pictures (owner 2026-12-05)
- ONE list of file names + sizes: @repo/lib/illustrations (PICTURES); shown via apps/family/components/illustration.tsx.
  Home hero (per theme, CSS swap), steps 1-3, Santa (#how), For families, Secret Santa (home + /donate), Our stores,
  empty wish list, celebration, closed page, link preview (social-share.jpg), email header (render.ts). See docs/illustrations.md.

## Store sign-up is EMAIL FIRST (owner 2026-11-19: bots / fake accounts)
- Step 1 store /register: email only (+ honeypot company_url, limits register:ip 5/h, register:global 100/h, silent
  per-email 3/h). requestStoreSignup (@repo/auth/account-flows) creates NOTHING but an ActionToken purpose
  "store_signup" (14 days) and emails storeSignupLink. Same answer for every address; an existing confirmed store
  account gets accountExists instead; another app's account gets nothing.
- The token row carries purgeAt = expiry: TTL index {purgeAt:1, expireAfterSeconds:0} DELETES it (and the address) at
  14 days if unused (owner's rule). New index → run npm run db:sync-indexes on prod.
- Step 2 /register?token=: full form WITHOUT an email field (email from the link, shown). completeStoreSignup: one tx
  consumes the token, replaces an old never-confirmed one-step sign-up (pending user + pending store, never a paid
  fee), creates an ACTIVE owner + PENDING store (admin approves as before). signup-complete:ip 20/h (argon2 cost).
  peekStoreSignup: open / done (used < 1 h, so a no-JS submit or reload shows "ready") / null. token is a
  SECRET_FIELD (never echoed). The old verify-email path still works for pre-existing pending sign-ups (48 h purge).
- Review 2026-11-19: "done" needs ActionToken.completedAt (usedAt alone = cancelled by a newer link). Replacing an old
  pending sign-up (here AND in acceptStoreInvite) is refused if that pending user owns a store an admin already
  reviewed (non-pending): the store would lose its owner. E2E text checks: use shown() (next-intl ships all strings).

## Founding partners (spec docs/plans/founding-partners.md, owner 2026-11-18)
Big companies: $50k partner fee (business payment, NEVER a donation), store-linked Christmas Magic gifts, a season
"Christmas Magic donor" badge (recognition only, never ordering), and a public partners page. Owner answers at the
bottom of the spec. Charity on receipts = The Von Der Becke Academy Corp (EIN 46-1005883); Edynsgate is a project of it.
- **Donor acknowledgment (slice 4, DONE):** /donate has a required, unticked box (Community.ack, names the charity
  from PlatformSettings.charity.legalName; /donate stays closed while that is empty). Pay button disabled until
  ticked; the action + startCommunityDonation refuse without it. Metadata sos_ack (wording version) + sos_ack_at
  (server time) → Payment.donorAck {version, acceptedAt} (webhook donation branch). Receipts: ensureDonationReceipt
  needs it via ackAllowsReceipt (@repo/lib/donor-ack); gifts before DONOR_ACK_REQUIRED_FROM (2026-11-20) are exempt;
  a gift without it is flagged needsReview (never silently dropped). Change the wording → bump DONOR_ACK_VERSION.
- **OUR OWN ELF SHOP ON "OUR STORES" (DONE, branch upc-match, owner 2026-12-26: "we should have our gift shop available
  on the stores page just in case we don't have others" + "no need to rebuild, just link to it"):**
  - The house store is ALWAYS the FIRST tile on family /partners, so the page is never empty (the "empty" text is left
    only for a database with no house store). No new page: the tile uses the existing /partners/<slug> flow.
  - `@repo/stores/partners`: `housePartner(slug?)` = its OWN query ({ kind: platform, status: approved }); `listPartners`
    puts it in front AFTER `orderPartners` (partner order + donor-star rule untouched); `partnerBySlug` falls back to it
    for a slug no partner has. `Partner.house?: true`; always status "approved", `donor: false`. The partner queries
    still use `partnerStoreFilter()`: NOTHING else changed (store sign-in, payouts, emails, admin queue, engagement,
    browseGifts all still exclude the house store).
  - Pages: partners/page.tsx tile `data-house="yes"`, name + badge from messages (`Partners.house.name` / `.badge`; ES
    "Tienda de los duendes de Spirit of Santa" / "La tienda de Spirit of Santa"); partners/[slug]/page.tsx uses the
    same name. kids/[id]/gifts/page.tsx: `elfOnly` = switch on AND ?store= is `HOUSE_STORE_SLUG` → ONLY the Kids'
    favorites section (`kidsFavorites`: public listings only, `privateForKidId: null` + `favorite`), the usual
    "Gifts from … / Show all stores" line, no partner grid. Switch off → the slug is ignored (as any unknown slug).
  - E2E: browser-family-partners.ts section 8 (first tile EN + ES, visitor invitation, one kid → only public Elf Shop
    gifts and never a private one, several kids, switch off, still not in the admin store queue); the old "no house
    store on /partners" checks in browser-house-store.ts and browser-snap-favorites.ts now assert the new rule.
- **Partners page (slice P, DONE):** family /partners (header "Our stores") lists Stores from the SAME collection via
  @repo/stores/partners (listPartners, partnerBySlug). Status mapping + order are pure in @repo/lib/partners
  (publicPartnerStatus, orderPartners; unit test proves the donor star never changes order). invited→Pending,
  pending→Processing, approved→Approved, NEW Store status "declined" (admin "Mark declined" on an invited store,
  declineStoreInvite, audited store.invite_declined; cancel still deletes it) → grumpy face, NAME ONLY. rejected/
  suspended hidden. Store.logo set only by the OWNER in the store app (setStoreLogo/removeStoreLogo, @repo/stores/owner;
  audited store.logo_set/remove; shares the photo rate limit) = permission. North Star = christmasMagicDonorStoreIds()
  (returns nobody until slice 3 fills it). Tile → /partners/<slug>: not a parent → "wonders await" sign-up; store not
  approved → getting ready; 1 registered kid → /kids/<id>/gifts?store=<slug>; several → "Whose wish list?"; none →
  finish registering. Gift browser store filter: giftQuerySchema.store (approved stores only, else ignored).
  GrumpyFace/NorthStar = original SVGs (apps/family/components/partner-icons.tsx), NOT the Dr. Seuss Grinch.
  Slice 2 must map "approved but partner fee due" to Processing here.
  Review 2026-11-18: a self-signed-up (pending) store is listed ONLY once its owner confirmed their email (publicRows);
  logos show ONLY for approved stores; re-inviting a declined company is refused (declinedBefore) so it never shows twice.
  Join line (owner 2026-11-19): bottom of /partners "Own a store or business? Join Spirit of Santa" → store app
  /register (localized; storeAppOrigin, hidden if STORE_APP_URL is missing). Stores self-enroll there; admin approves.
- **Partner fee (slice 2, DONE):** Store.partnerFee {status not_required|due|paid|waived, amountCents, invoiceNo FP-…,
  dueSetAt, paidAt, paidSeasonYear, paidVia, reference, recordedByUserId, waivedReason}. Service @repo/stores/partner-fee
  (setPartnerFee/clearPartnerFee/markPartnerFeePaid/waivePartnerFee, getPartnerFee, buildFeeInvoice, partnerFeesReceived):
  admin-only, one tx + CAS on fee status + audit (store.fee_set/cleared/paid/waived), email AFTER (partnerFeeInvoice /
  partnerFeePaid: business wording, NEVER tax/donation-receipt text; to the confirmed owner or the admin-typed invite
  address only). Visibility: fee due blocks "approved" (approveStore filter + feeDue error; acceptStoreInvite → pending), so
  family queries are untouched. Fee settable only on invited/pending stores (never hides a live store). Admin: fee card on
  /stores/[id] (partner-fee.tsx reuses ActionForm), invoice /stores/[id]/invoice; payouts page "Founding partner fees" line
  apart from donations/net. Store app: owner-only dashboard fee card + /dashboard/partner-fee. Shared invoice layout
  @repo/ui/fee-invoice + labels Common.feeInvoice. Offline payment only (check/ACH/wire); no Stripe.
  Review 2026-11-19: mark-paid needs the amount the admin SAW (hidden expectedAmountCents → feeState if changed), a date
  not before the invoice day, and an invited store or a pending one with a CONFIRMED owner; a store with a PAID fee is
  never deleted (cancelStoreInvite → feePaid; signup purges skip it). Amount input: real thousands commas only.
- **Store gifts + North Star (slice 3a, DONE):** a store gives AS ITSELF via a single-use link (ActionToken "store_gift",
  7 days, ONLY to the store's confirmed owner): @repo/stores/store-gifts sendStoreGiftLink (admin "Send gift link" on the store
  page; owner "Email me my gift link" on the store dashboard, 5/h, shown only when FAMILY_APP_URL works) / peekStoreGift /
  consumeStoreGift. /donate?store=<token>: "Giving as {store}", STORE_GIFT_PRESETS_CENTS (0,000 first), limit
  MAX_STORE_GIFT_CENTS; startCommunityDonation peeks, creates the session with sos_store_id, THEN consumes (lost race →
  session expired, error storeLink). Webhook: store gifts may exceed MAX_DONATION_CENTS; record Payment.storeId. Same pool,
  ack box, receipt. North Star = christmasMagicDonorStoreIds (@repo/stores/partners; countedStoreGifts: donation, succeeded,
  this season (since 2026-12-12: per Christmas = seasonYear over [Y, Y+1], no season read), held/credited/retained, refundedCents 0, no dispute; ≥ PlatformSettings.donorBadgeCents set in admin
  Settings, blank = no badges). Shown on /partners, gift cards (GiftCard.storeDonor, added AFTER sorting), admin store list;
  admin store page shows the season total (storeSeasonGiftCents). Icons in @repo/ui/partner-icons.
  Review 2026-11-19: a used/invalid store link shows NO public form (no uncredited store gift); a store gift held for
  review keeps storeId; donor set loads in parallel and never breaks the gift page; amounts in copy come from code
  ({amount}), never typed (a shell once ate "$5").
- Next: slice 3b = admin offline
  gift with "donor signed the acknowledgment" tick: ensureDonationReceipt refuses gifts without donorAck).

## Gift shop visible all year (owner 2026-12-26: "visible year round, just not allowed to add to list until unlocked")
- NO `<SeasonGate>` on: kids/[id]/gifts, kids/[id]/gifts/[itemId], /partners, /partners/[slug]. The add button is off with
  `Gifts.why.seasonNotOpen`; the wish-list engine is the real lock (`seasonNotOpen`), so never rely on the page.
- `catalogYear(season)` (@repo/wishlists/catalog): the year whose gifts are SHOWN = season.year, except while "resetting"
  (Jan 1 before the overnight job) = last season's, so the shop is never empty. Reads only; writes use the real season.
- Ways in: closed card button `closed-shop-link` → /partners; child's wish-list card `browse-gifts` (always shown for a registered
  child: "Find gifts" in season, "Look at the gifts" otherwise); the snap page's search box, also in the closed week.
- Still gated: the parent's surprise shop (it takes payment), deeds, pay-up, bonus, registration, /k, /d.
- E2E: scripts/e2e/browser-shop-all-year.ts <familyUrl> [shots] (any date, ~15 s).

## Snap a Gift, simplified (LIVE RULES since 2026-12-26; plan docs/plans/snap-simple.md)
**Anything below or in photo-gifts.md about a picture, gallery, `identifyProduct`, `decide`, SNAP_MODES, reject reasons, "needPicture",
the 200-a-day AI limit, `autoSearchRequest` or ux-snap-walk.ts is HISTORY: that code is deleted.**
- Child page kids/[id]/snap, three steps: search our gifts (plain GET form to the gift page) → barcode (scanner or typed digits, form
  `snap-digits`) → link (`snap-link-form`). Unknown barcode = `needLink` + the number, sent along with the link.
- `submitSnap(parent, kidId, rawUpc, { ip, now, lookup })` (@repo/families/photo-gifts): shop match → already asked → `identifyUpc` → request.
  No picture and no AI. Our own stop at UPCitemdb is 5 a minute: over it a child is asked for a link.
- Links: `@repo/lib/page-requests` (pure: checked URL, `linkFromPaste`, `titleFromUrl`, retailer product key) and
  `@repo/families/page-requests` (`submitPageRequest`, `parentPageRequests`, `decidePageRequest`). Our server NEVER opens a child's link.
  Nothing reaches the elves until the parent says yes (parent card `snap-links`, PIN); yes = a PhotoGiftRequest with `page`.
  Limits PAGE_REQUEST_* in @repo/lib/limits. One lock per family (pageRequestsLock) for save, decide and opt-out.
- Opt-in wording PHOTO_GIFTS_CONSENT_VERSION "snap-2026-12-26": parents confirm again before a child can ask.
- Admin /photo-gifts: `page-link` facts; the store search (paid AI) runs only on the `SearchStores` button.
- @repo/vision now only has `findProduct` (admin button) and `recheckListing` (price checks).
- E2E (all save and restore the dev season/settings; run ONE at a time): browser-snap.ts, browser-snap-link.ts, browser-snap-match.ts,
  browser-snap-scan.ts, browser-snap-onetap.ts <adminUrl>, browser-snap-buying.ts <adminUrl>; browser-snap-early.ts only after Jan 1.

## Snap a Gift HISTORY and shared parts (plan docs/plans/photo-gifts.md, owner 2026-12-05; Anthropic notes docs/vendor/anthropic.md; LAUNCH: docs/plans/snap-launch-checklist.md)
- **UX TEST + 4 FIXES (DONE, branch snap-ux-fixes, owner 2026-12-25 "make sure it's intuitive"):**
  - Walkthrough script `scripts/e2e/ux-snap-walk.ts <familyUrl> <adminUrl> <outDir>`: NOT pass/fail; phone-size (390x844) screenshots of every
    step (child, parent, admin, closed week) + tap-target measurements + `notes.txt`. Needs both dev servers with SOS_FAKE_VISION=1
    (it proves the fake with its first picture). *_dev only; restores Season, the Snap switch and snap:* / snapfind:* counters.
  - Fix 1, second picture: `tooMany` is no longer an error box that replaces the form. page.tsx keeps `<SnapForm>` mounted and passes
    `paused` ("tooMany" | "limit" | null); the "elves are checking your gift!" answer stays and one friendly line (`Snap.paused.*`,
    testid `snap-paused`, data-paused) replaces the camera button. Only off / closed / full still show `snap-blocked`.
  - Fix 2, pictures left today: `snapStatus().leftToday` (PHOTO_GIFT_PER_KID_DAY minus today's `snap:kid:<id>` count, read-only via
    `rateLimitCount(key, windowSeconds)` in @repo/auth/rate-limit; display only, submitSnap enforces). Shown under the button
    (`Snap.left`, testid `snap-left`, data-left). `snapAction` now calls refresh() on EVERY answer (refused pictures count).
  - Fix 3, button position: `snap-link` sits right under the wish list title row (wish-list-card.tsx, festive style) and right under
    the title of the closed-week card (kids/[id]/page.tsx). Lower than that the floating menu bar covers it on a phone.
  - Fix 4, parent pointer: /parent child line shows a link "Snap a Gift: off (turn on)" (`Snap.parent.dashboardOff`, testid
    `snap-offer-<kid>`) to `/parent/kids/<id>#snap` (the Snap card has id="snap") when the switch is on and the child isn't opted in.
  - Review fixes (2026-12-25): `full` is a friendly pause too (`paused="full"`; only off / closed show the red `snap-blocked`), so the
    answer survives a picture that fills the last place; `leftToday` = min(child's rest, FAMILY's rest of 10); pause line has
    role="status"; limit wording says "for now / later" (the counter's day is a UTC day, not the family's midnight);
    `ScrollToSnap` (parent/kids/[id]/scroll-to-snap.tsx, client) scrolls to #snap because the card renders late inside Suspense.
    Known gaps: the anchor is lost if the PIN unlock has lapsed; `full` pause has no E2E; an IP / site-wide limit still shows the red
    "enough for today" answer after a try. browser-snap now 66/66.
  - Verified: turbo 51/51, browser-snap 63/63, browser-snap-early 118/118, browser-snap-privacy 68/68, 3-site build. Not judged:
    real camera / real AI wait, admin queue on a phone.
- **BARCODE FIRST (DONE, branch snap-barcode, owner 2026-12-25: "taking a picture of the UPC should be the preferred option"):**
  - Child page `kids/[id]/snap/snap-form.tsx`: TWO camera buttons. `snap-input-barcode` (festive, on top, + hint) and `snap-input`
    (secondary, "No barcode? Take a picture of the present"). The form sends `mode` (`SNAP_MODES`); the server writes it to the
    audit row only (`mode`, `barcode: true|false`, never the number). An unreadable barcode picture gets its own retake words
    (`Snap.errors.reject.barcode`, picked in the form from the "unsure" answer; no new server error).
  - Single source `@repo/lib/photo-gifts`: `checkedBarcode(raw)` (12/13 digits + GS1 check digit, else null), `PHOTO_AI_UPC_RE`,
    `barcodeOnlyName(upc)` ("UPC <number>", the stored name when no product name was readable), `PhotoAiFields.upc?`.
  - `@repo/vision`: identify schema has a required `barcode` string; `decide()` = safety + not_product + multiple_products first,
    then a CHECKED number makes the picture usable even with no name / low confidence; a number that fails the check is dropped.
    `FindQuery.upc?` goes to "Find it" as data ("search this number first"). Fake widths 311 (barcode only) / 312 (bad check digit), `FAKE_UPC`.
  - `PhotoGiftRequest.ai.upc` (optional, no index). Admin queue row `ai-upc`. Family export `barcodeNumber`.
  - Review fixes: admin row `ai-barcode-only` warns that the AI did NOT screen a barcode-only picture (admin must check it is
    allowed); "Find it" told to report nothing for blocked kinds; parent pages say "a present from a barcode picture" via
    `barcodeOnlyUpc(name)`; Privacy "what we keep" now lists the barcode number (versions NOT bumped: owner/lawyer call).
  - Same single AI call, photo never kept, same limits. No new dependency, no new index.
  - **Barcode database lookup (branch upc-lookup, owner 2026-12-25; vendor notes docs/vendor/upcitemdb.md):** admin "Find it" on a
    request with `ai.upc` first asks UPCitemdb's FREE lookup (`@repo/families/upc-lookup` `lookupUpc`: only the checked number goes
    out, fixed host, 5 s, no redirects, Zod + cleaned text). ONE lookup per request: `ai.upcTitle` / `ai.upcBrand` / `ai.upcCheckedAt`.
    Site cap `UPC_LOOKUP_PER_DAY` 90 (`upclookup:all`; their free plan = 100/day, 2 numbers per call). The words are a third-party
    HINT: shown to the admin (`barcode-says`, row `ai-upc-title`) and used as the product words of the AI search for a barcode-only
    picture. Never sets price, link or approval. Dev/E2E: `fakeLookupUpc` under SOS_FAKE_VISION=1.
- **BARCODE ON ELF SHOP ITEMS (Part A) (DONE, branch upc-match, owner 2026-12-25; plan docs/plans/upc-match.md):**
  - What it is: an admin can save a product's barcode number on a PUBLIC Elf Shop item. Part B (BARCODE MATCH, the
    next entry) is what reads it for a child.
  - Model: `Item.upc` (optional String, `PHOTO_AI_UPC_RE`; always a `checkedBarcode` result). PUBLIC house items
    only; no child / request id; NO index (lookups filter storeId + seasonYear first). Jan 1 copy carries it:
    `carryOverFields` AND the `.select(...)` in catalog-rollover.ts `copyElfShopCatalog` (both are explicit field
    lists: a new Item field missing from either is silently dropped).
  - Three writers, all admin acts, all in `@repo/families/elf-shop`:
    1. Approve form tick `bindBarcode` (`approvePhotoGiftSchema`, boolean, default false). The NUMBER is read on the
       server from `PhotoGiftRequest.ai.upc`, never from the form. Needs first approval + exactMatch + shareFavorite.
       `shareApprovedInSession({ upc })` → `bindBarcodeInSession` (never overwrites, never throws). Result
       `ApproveResult.barcodeBound`: none | skipped | unshared | bound | kept | taken (also in the approve audit row).
    2. "Add to shop" box `addToShopSchema.upc` (optional; spaces/dashes allowed, stored as digits) → `addToShop`
       error `barcodeTaken`; audit `shop.add` details `barcode: true|false`.
    3. /shop per item: `setShopBarcode(adminId, { itemId, upc, seenUpc })` (`shopBarcodeSchema`: blank upc = clear;
       `seenUpc` = what the page showed = compare-and-set → `changed`; `barcodeTaken`; `notFound`).
  - One number on at most ONE public item per season: `barcodeHolder(session, { houseId, seasonYear, upc,
    exceptItemId? })` (any status, un-shared included). In code, not a unique index: two admins binding the same number
    to two items in the same instant can both succeed; a later reader must then require EXACTLY one holder.
    `barcodeHolders(upcs)` = the admin queue's "already saved on an Elf Shop item: <name>" line (`barcode-held`).
  - Audit: `shop.barcode` { op: set | clear, via: approve | shop, requestId?, replaced? }; `photo_gift.match` is in the
    enum + labels but nothing writes it yet (Part B). NEVER the barcode number in audit details.
  - Admin UI: photo-gifts/forms.tsx tick `bind-barcode` (only with `ai.upc`, approve mode, never pre-ticked) + note
    `barcode-bound`; shop/forms.tsx Add form field `upc` + `BarcodeForm` (`barcode-tools`, `shop-barcode` data-upc,
    `barcode-form`, `barcode-clear-form`, `barcode-error`); shop/page.tsx `<details data-testid="shop-barcode-details">`
    (and the re-price one is now `shop-reprice-details`). `ShopRow.upc`. Copy EN+ES: PhotoGifts.bindBarcode /
    barcodeHeld / barcodeBound.*, Shop.barcode* + rowErrors/errors.barcodeTaken|barcodeInvalid, Audit labels.
    `BARCODE_INPUT_MAX` 20 (@repo/lib/photo-gifts).
  - Gotchas: the approve form unmounts after a successful approval (the row leaves the list), so the `barcode-bound`
    note is rarely seen: the queue line and /shop are what the admin relies on. Since Part B the three admin texts
    (PhotoGifts.bindBarcode, Shop.barcodeHint, Shop.barcodeRowHint) say exactly what a saved number does: a child who
    sends a picture of this barcode gets this toy on the list without an admin check. Clearing a barcode on /shop is
    the remedy for a wrong binding (it stops matches for that toy at once).
  - Tests: packages/lib/test/photo-gifts-favorites.test.ts (addToShopSchema.upc, shopBarcodeSchema),
    photo-gifts-admin.test.ts (bindBarcode default), packages/stores/test/elf-shop-carry.test.ts. E2E:
    browser-snap-admin.ts (tick in the browser; unbinds the FIXED fake number 036000291452 at start and in finally),
    browser-snap-favorites.ts section 8b (random valid numbers from scripts/e2e/lib.ts `mkUpc`),
    browser-elf-shop-persist.ts (the Jan 1 copy keeps the number). Counts: docs/plans/upc-match.md "As built".
  - **Review fixes (2026-12-26, same branch; docs/plans/upc-match.md "Review fixes (Part A)"):**
    - ONE canonical stored form: `checkedBarcode` returns a 13-digit number that starts with "0" as its 12-digit UPC-A
      (EAN-13 = "0" + UPC-A; the check digit is unchanged). Every reader/writer goes through it, so all string compares
      (Item.upc, barcodeHolder(s), ai.upc, UPCitemdb URL, the future match) see one spelling. `carryOverFields` runs it too.
    - `barcodeTaken` NAMES the holder: `AddToShopResult.holder` / `ShopBarcodeResult.holder` (item name) → action state
      `holder` → `Shop.errors|rowErrors.barcodeTaken` "{name}". Add form error span `shop-add-error` (data-error).
    - The tick's outcome survives the approval: `adminPhotoGiftQueue` reads `details.barcodeBound` of the FIRST approval's
      audit row (`barcodeNotes`, enum only: skipped | unshared | kept | taken) → `AdminQueueRow.barcodeNote` /
      `AdminRecentRow.barcodeNote` → `barcode-note` (data-outcome) on the parent / ready / recent rows of /photo-gifts.
    - /shop barcode box keeps the typed text on a refusal (`BarcodeState.typed`).
    - Jan 1 copy BARCODE BACKFILL (`copyElfShopCatalog`): product already listed in the new season + source has a number +
      the listing has none, is shared/flagged, is not itself a copy, and nobody else holds the number → set, audited
      `shop.barcode` { op: set, via: carry_over }; counted in the result (`barcodes`) and in `shop.carry_over`
      (`lastRunBarcodesBackfilled`).
    - `mkUpc(12)` in scripts/e2e/lib.ts makes a 12-digit UPC-A for the canonical-form checks.
- **BARCODE MATCH (Part B) (DONE, branch upc-match-b, owner 2026-12-25; plan docs/plans/upc-match.md "As built (Part B)"):**
  - Owner's rule: "when a toy is added to the gift shop it stays there, snap gift follow same rules as others". A
    snapped BARCODE that is already on a toy in the Elf Shop = that child tapping "Add" on that Kids' favorite: same
    Christmas Magic / slot / parent-maximum / price / secure rules. No admin step, no confirm tap, NO request row, no
    private item, no per-child safety check.
  - Where: `submitSnap` step 4b (packages/families/src/photo-gifts.ts), after the AI answer and the reject branch,
    before the request is saved → `tryBarcodeMatch(parent, { kidId, mode, upc, now })` in NEW
    `packages/families/src/snap-match.ts` (export `@repo/families/snap-match`). Non-null = the snap ends there
    (`SnapResult` ok + `match`); null = step 5 (today's `pending_admin` request), unchanged.
  - Three layers:
    1. `mayMatchBarcode({ mode, phase, open, early, upc })` (@repo/lib/photo-gifts, pure): the number ONLY for the
       barcode button + phase "open" + snap window open + NOT early + `checkedBarcode` passes. So never in the
       freeze, the closed week (early snaps) or the Jan 1 reset, never for the "picture of the present" button.
    2. `findShopItemByBarcode(houseId, seasonYear, upc)` (@repo/families/elf-shop): reads up to 2 PUBLIC holders of
       this season of ANY status; needs EXACTLY ONE, and it must be `active` + in stock. Two holders (even if one is
       un-shared), none, hidden, archived, sold out → null. Returns id + the item's public `name` / `nameEs`.
    3. The add = the engine's ordinary `addToList(parent, kidId, itemId, now, { favoriteGate: snapMatchGate(upc) })`.
       ENGINE NOT EDITED. `snapMatchGate` (read-only, inside the engine's transaction) = `favoriteGate` (kill switch
       on + active public listing) AND the item still carries this number AND `hasCurrentSnapConsent(Kid.photoGifts)`.
  - Outcomes (`SnapMatch`; the pure table is `barcodeMatchOutcome` in @repo/lib/photo-gifts, `SNAP_MATCH_KINDS`):
    - `added` (engine ok): wish row for the PUBLIC item (ordinary favorite row: `soft: true`, no `photoRequestId`);
      audit `photo_gift.match` (target kid; details outcome/itemId/wishListItemId/seasonYear/mode/barcode/
      waitingForPrice; NEVER the number or AI text); parent email = the existing `photoGiftAdded` template through
      `emailParentGift` (split out of `notifyParent` in photo-gift-admin.ts; key `photoGiftAdded/match/<wish id>`).
      `waitingForPrice` = soft prices rule 7 (old price check: holds all its Magic, not secured yet).
    - `listed`: engine `alreadyListed`, OR `alreadyAsked` (the child has an OPEN request with the same `ai.upc` this
      season, or an `added` one whose wish row is still in a list status). Nothing stored.
    - `inShop`: engine `notEnoughMagic` | `overParentMax` | `cap`. Nothing stored (no audit row either); the answer
      carries the item id for a link to the existing gift page `/kids/<id>/gifts/<itemId>` (it explains why).
    - everything else (itemUnavailable, soldOut, seasonNotOpen, notFound, noPoints, unknown, any thrown error BEFORE
      the add) → null → normal request.
  - Daily limits: unchanged, reserved before the AI call; a matched snap keeps its hit (a paid AI call happened).
    The photo is still never kept.
  - Family UI: `snap/actions.ts` `SnapState.match` (`SnapMatchView`: kind, name, nameEs, itemId for inShop,
    waitingForPrice; copied field by field), `snap/snap-form.tsx` `snap-sent` gets `data-match` ("" | added | listed |
    inShop) + `snap-match-link`. Copy EN+ES `Snap.matchAdded` / `matchAddedPrice` / `matchListed` / `matchInShop` /
    `matchSee`. The child sees the Elf Shop item's PUBLIC name (already in the gift browser), never AI text or the number.
  - Terms: `Terms.sections.snap` "Our team checks every request" → "…checks every product before it goes in the Elf
    Shop or on a wish list. A picture of a product that is already in the Elf Shop can put that present on the wish
    list without a new check"; recalls "…or add it to the Elf Shop". `TERMS_VERSION` "2026-12-25b" (display-only:
    printed on /terms, nobody re-accepts). PRIVACY / PARENT_CONSENT / PHOTO_GIFTS_CONSENT versions NOT changed.
    Lawyer packet §5h (pending), snap-launch-checklist §4.
  - Gotchas:
    - `mode` is now LOAD-BEARING (was audit-only). It is a client value; safe because "product" only picks the
      careful path and "barcode" gains nothing without a server-read, check-digit-valid, admin-bound number
      (comment at `SNAP_MODES`). The form never sends a number or an item id.
    - Nothing AFTER a successful add may return null or throw (that would ALSO save a request for the same toy): the
      audit write and the email each have their own try/catch.
    - The audit row is written right after the add, NOT in its transaction (the engine has no success hook for a
      public item and is not edited here). The wish row is the record.
    - A Server Action can NOT call next-intl `getLocale()` here (next/root-params throws inside an action, AFTER the
      service already ran): the action returns both names and the client form picks with `useLocale()`.
    - No new index: the lookup rides `{ storeId, seasonYear, status }`, `alreadyAsked` rides `{ kidId, seasonYear,
      status }`. No unique index on `upc`, so two holders are possible and simply mean "no match".
    - Never store a public itemId on a PhotoGiftRequest; a matched snap has no request at all, so export, erase and
      the retention clean-up needed no change.
    - Inert in production until Jan 1 (frozen / early window) and until an item carries a number; the kill switch
      stops it; removing the number on /shop stops it for that toy.
  - Tests: packages/lib/test/photo-gifts.test.ts (`mayMatchBarcode` x2, `barcodeMatchOutcome`). E2E NEW
    scripts/e2e/browser-snap-match.ts <familyUrl> (48 checks; FIXED fake number 036000291452 unbound at start and in
    finally; opens the season with freeze AND close date in the future, so it also runs in the closed week, where
    the older snap scripts refuse because they only move the freeze date).
- **EARLY SNAP A GIFT: opens Dec 26 for NEXT Christmas (DONE, branch snap-early-open, owner 2026-12-25; plan docs/plans/snap-early-open.md):**
  - Rule: in the closed week (phase "closed", Dec 26-31; follows an admin-moved first closed day) and while Jan 1 waits
    for the reset (phase "resetting") an opted-in child may snap. The request is stored for the season about to open
    (closed: year+1; resetting: year). NOTHING is added to a wish list and no Christmas Magic moves before the season
    is open. Season calendar, kill switch, parent opt-in/consent version, caps, money rules, purge dates: unchanged.
  - Pure helpers, single source, `@repo/lib/photo-gifts` (unit test packages/lib/test/snap-early.test.ts, 8 tests at
    the Central-Time midnights): `snapSeason(state, now)` → {open, early, seasonYear} (use this, not snapWindow, to
    decide "may snap + which year"); `snapSeasonPending(requestYear, state)` (early request whose season isn't open);
    `snapApprovalMode` add | park | refuse; `oldestLiveSnapYear(state)` (open/resetting → year, frozen/closed →
    year+1); `snapClockStart` / `snapExpiryCutoff(seasonYear, days, now)` (waiting clocks count from Jan 1 Central of
    the request's season; null while the season is younger than the clock); `newestLiveSnapYear` (odd data: a request
    dated in a season that can't exist yet is closed by the expiry; the daily retry only tries `seasonYear: season.year`).
  - Family services `@repo/families/photo-gifts`: snapStatus (adds `early`; slots via slotUse(kid, win.seasonYear) =
    NEXT year's cap), submitSnap (window + seasonYear decided inside the transaction; audit details seasonYear/early),
    `earlySnapKids(parent)` (kids who may snap now in the early window; [] otherwise), kidSnapTiles (tile kind
    "nextChristmas" instead of "Needs N more": old magic resets Jan 1), parentSnapView (`early` on waiting rows).
  - Admin `@repo/families/photo-gift-admin`: approve allowed when snapApprovalMode != refuse; **tryAddReady returns
    "parked"** for an early request (one add path → admin approve, "Try adding now" and the parent's Yes all park; no
    engine call, no money read). The ordinary daily retryReadyPhotoGifts (phase open only) adds it after Jan 1; ALL
    money rules (14-day price freshness from the pricing day, NOT shifted to Jan 1; parent's max; slots; backed magic
    with the 7-day hold) are checked at ADD time by the engine. expirePhotoGifts: season-over branch
    `seasonYear $lt oldestLiveSnapYear`; waiting clocks only in phase open, this season's rows, from Jan 1. Queue rows
    carry `early`; queue returns `earlyWindow`; kidAge = age at the request's Christmas. NO new index.
  - Family gate (apps/family/components/season-gate.tsx) is an ALLOW-LIST: `<SeasonGate earlySnap={{ params, page? }}>`
    CHANGED 2026-12-26 (owner, live): /kids/[id] no longer renders a reduced `EarlyContent`. The opted-in child sees the
    NORMAL page in the closed week, and the Snap button sits under the wish list card all year (`snap-block`, with the
    early "for next Christmas" line). Test ids early-snap-page / early-snap-tiles are gone. Plan: snap-early-open.md end.
    on exactly two pages: /kids/[id] (renders the reduced `EarlyContent`: name, "Start your list for next Christmas",
    snap tiles, snap button; no wish list, magic, deeds, QR) and /kids/[id]/snap. Test per child = snapStatus.early &&
    linkVisible (signed-in own family + switch on + current opt-in). Everything else keeps the closed card; the server
    actions of the other pages still refuse on their own season checks. `EarlySnapNote` (closed card + SeasonNotice
    banner on home/parent) shows "Snap a Gift is open for next Christmas" + a link per child, only to such a family.
    Never gated before and unchanged: /, /parent, /parent/kids/[id] (opt-in + max price), /parent/helpers.
  - Copy EN+ES: family SeasonClosed.snapEarly/snapEarlyLink, Snap.early.*, Snap.tiles.nextChristmas,
    Snap.parent.waitingEarly; admin PhotoGifts.earlyWindow/early/outcomes.parked. testids: early-snap-note,
    early-snap-link, early-snap-page, early-snap-tiles, snap-early-note, snap-waiting-early, early-snap, early-window.
  - Untouched and unaffected: runSeasonReset (never reads PhotoGiftRequest), purgePhotoGiftData (closed statuses
    only), deed phone reminders (packages/deeds/src/reminders.ts has no season/snap dependency), money cron order.
  - Review fixes (2026-12-25): "Share as a Kids' favorite" on an early snap writes the PUBLIC listing into the
    CALENDAR season (`shopAddSeason(season).seasonYear`, same as "Add to shop"), so an admin's un-share in year N is
    respected (kept_unshared), the listing shows on /shop at once and the Jan copy carries it; the PRIVATE item stays
    on req.seasonYear (nothing links the two; every pairing is by productKey within one season at use time). Admin
    queue early rows: `backedCentipoints` null (no magic figure, no "needs" line), `ageDays` from snapClockStart (0 in
    the closed week). EarlyContent reads the name via earlySnapKids (narrow), not getKid. Admin earlyWindow text adds
    the tip "a price is only good for 14 days: identify + reject now, set prices from January 1".
  - E2E: scripts/e2e/browser-snap-early.ts <familyUrl> [adminUrl] (118 checks with admin; saves and
    restores Season doc, settings, balances, counter; refuses outside *_dev).
- **S1 house store + leak filters (DONE, branch snap-a-gift):**
  - `Store.kind` "partner" (default) | "platform" (@repo/lib/store STORE_KINDS, isPlatformStore, HOUSE_STORE_NAME/SLUG).
    `kind` is immutable; unique PARTIAL index `kind_1` {kind:"platform"} = at most one house store. Old stores have NO
    kind field, so every filter is "kind $ne platform", never "kind = partner".
  - House store "Spirit of Santa Elf Shop" (slug spirit-of-santa-elf-shop, category other, status APPROVED so the
    engine/catalog store checks accept a child's own private gift). NO owner (model: ownerUserId and contact.email
    not required for kind platform): admins run it from the admin app; an owner account would open a store-app login
    onto our own purchases, and every store-app path starts from the signed-in user's own store, so none can reach it.
    Seed: `npm run db:seed-house-store` (scripts/seed-house-store.ts → ensureHouseStore: creates only if missing,
    refuses without the kind_1 index → run `npm run db:sync-indexes` first on prod). `getHouseStoreId()`.
  - Item: `privateForKidId`, `photoRequestId`, `nameEs` (+ partial index privateForKidId). A private item opens ONLY
    on its own child's gift page (`giftDetail(id, now, { forKidId })`, rule `privateItemVisibleTo` @repo/lib/store);
    never in browse/search/categories (PUBLIC_ITEM in the first $match) nor the surprise page (no forKidId).
    House PUBLIC items are also hidden for now (giftDetail null): Kids' favorites (S6) opens chosen ones on purpose.
  - ONE helper @repo/stores/house-store: `partnerStoreFilter()` (Store filters, also inside $lookup pipelines),
    `partnerStoreIdFilter()` (storeId $nin house ids, for WishListItem/Item queries; real ObjectIds, so aggregate-safe),
    `platformStoreIds`, `getHouseStoreId`, `ensureHouseStore`.
  - **Store queries CHANGED** (house store kept out): catalog.ts approvedStoreStages (browse + categories), browseGifts
    ?store= lookup, giftDetail (own private only); engine addItem (Store.exists + Item privateForKidId:null: ordinary
    kid/surprise add refuses house + private items until S2 photo mode / S6); partners.ts listPartners + partnerBySlug
    (their PARTNER query; since 2026-12-26 the house store is added back as the first tile by `housePartner`, see
    "OUR OWN ELF SHOP ON OUR STORES");
    store-gifts.ts sendStoreGiftLink + peekStoreGift; catalog-rollover Store.find; engagement countView (no views);
    queries.ts storeStatusCounts + listStores + getStoreDetail (house → 404); admin.ts transition (approve/reject/
    suspend/reinstate), approveStore lookup, setStoreDiscount, explain (→ notFound); payouts.ts fillMissingAmounts,
    owedByStore, recordPayout (→ notFound), seasonMoney gifts (S3: separate boughtOnline line); fulfilment.ts
    sendStoreDigests filter (else a "failed" digest every run); apps/admin/lib/dashboard.ts item counts + views.
  - **Store queries LEFT on purpose:** christmasMagicDonorStoreIds/storeSeasonGiftCents (Payment.storeId comes only
    from store gift links, which refuse the house store); partner-fee.ts (fee settable only on invited/pending stores;
    house is approved; its pages sit behind the 404 store page); owner.ts, items.ts, storeOrders/orderCounts/
    markShipped, wishListTotals, storePayoutView (all start from memberStore: the house store has no members);
    adminFulfilment store names (admins SHOULD see house gifts: S3 to-buy list); owedForGift (no discount → null; S3
    skips it in markReceived); listPayouts (house never paid); hideItem/unhideItem/listItemsForAdmin (hide email only
    to an owner; NOTE unhide counts toward the 50-item limit, revisit in S5/S6); invite/resend/decline/cancel (invited/
    declined stores only); auth account-flows + admin-users (by owner/token/user.storeId: never the house store);
    kidWishList store lookup (a child's own list shows the house name on purpose); dashboard "on wish lists" count
    (photo gifts are gifts too); data-export/payup Item name lookups (the family's own gifts).
  - Tests: packages/lib/test/store-kind.test.ts, packages/stores/test/house-store.test.ts (filter survives
    sanitizeFilter), packages/db/test/models.test.ts (kind/owner/index/private fields). E2E leak test
    scripts/e2e/browser-house-store.ts (family :3010 + admin :3002; 38 checks + 3 engine add checks that run only while the
    season is OPEN). browser-admin-dashboard.ts now expects partner-only counts.
  - New indexes → prod: `npm run db:sync-indexes`, THEN `npm run db:seed-house-store`.
  - S1 review (2026-12-05): no findings. Verified: turbo 44/44; E2E house-store 38/38, family-partners 23/23,
    admin-stores 36/36. browser-family-wishlist.ts (needs an enabled "Add") and browser-store-gifts.ts (needs the
    /donate form, open only until Dec 1) crash mid-run while the season is frozen; every check before the crash passed
    (catalog + peekStoreGift paths S1 touched). RE-RUN BOTH after Jan 1, plus the 3 open-season house-store add checks.
- **S2 money rules + engine photo mode (DONE, branch snap-a-gift):**
  - Constants @repo/lib/limits: PHOTO_GIFT_CREDIT_HOLD_DAYS 7, _BUFFER_BPS 1000, _ABSORB_CENTS 1000, _MAX_OPEN_PER_KID 2,
    _PER_KID_DAY 3, _PER_FAMILY_DAY 10, _PER_IP_DAY 20, _AI_CALLS_PER_DAY 200, _MAX_BYTES 2 MB, _MAX_EDGE_PX 1568,
    _LISTING_DAYS 14, _RETENTION_DAYS 30. NO platform max price (owner): `Kid.photoGiftMaxCents` (optional, ≥1 cent,
    parent sets it in S4).
  - `@repo/wishlists/backing`: `backedAvailableCentipoints(kidId, session, now)` (DB, inside the add transaction) over
    the PURE `backedFromLedger` / `paymentCleared` / `splitIdOf` (unit tests packages/wishlists/test/backing.test.ts).
    backed = max(0, min(available, cleared − outflows)), THIS season's rows only.
    cleared = earn_* rows with a PaymentIntent + cents>0 whose Payment is succeeded, refundedCents 0, dispute none or
    "won", and succeededAt (else createdAt) ≥ 7 days ago; adjustment_credit never; rows with no traceable money never.
    outflows = escrow − release + forfeit WITHOUT a gift (deletion) + season_reset + adjustment_debit.
    **Deviation from the plan text:** spend and a gift's forfeit are NOT outflows (they leave ESCROW, already counted at
    escrow time; same rule as expectedBalances). The plan's "+ spend" would double-count every locked gift.
    **Pooled /donate shares** have no PaymentIntent (key `donation-split:<splitId>:<zip|all>:<kidId>`, source Payments
    carry splitId): a share counts only if EVERY source payment of that split run is clean and the newest is past the
    hold (one refund/dispute in the run blocks the run's shares). Splits run only after the freeze, when adds are
    closed, so this is defence in depth. Query uses the { seasonYear, purpose } index (splitId has none).
  - Engine `addItem` photo mode (in place, no refactor): decided by the ITEM: `privateForKidId` set → only that
    child's own non-surprise add takes it (`privateItemVisibleTo`), store must be the house store (kind platform),
    then: dup/cap as before → `overParentMax` (price > Kid.photoGiftMaxCents) → `notEnoughMagic` (backed < cost; replaces
    the ≥1-point rule) → create → `allocateForKid(..., newWishId)` (filled FIRST) → must be fully_funded with
    funded === cost, else PhotoNotFunded rolls the transaction back (returns notEnoughMagic + logs).
    **After the S2 review:** `addToList` (the public no-PIN kid tap = addGiftAction) REFUSES every private item, the
    child's own too (itemUnavailable). The ONLY photo path is `addPhotoGift(parent, kidId, itemId, gate, now?)`:
    refuses any non-photo item, and the REQUIRED `PhotoGiftGate` ({ session, kidId, itemId, photoRequestId, now } →
    boolean) runs inside the transaction right after the item/store check (before stock/dup/cap/money); false →
    itemUnavailable. S5 supplies one gate per path: kid tile "Put it on my list!" = request status ready_needs_magic;
    parent's Yes = pending_parent; admin auto-add = the just-approved request; ALWAYS + Kid opt-in +
    PlatformSettings.photoGiftsEnabled. Gate must be READ-ONLY (a refusal after it still commits the transaction).
    Surprise + other kids: itemUnavailable. House PUBLIC items still refused (S6). Copy: Gifts.why.notEnoughMagic /
    overParentMax (EN+ES).
  - E2E `scripts/e2e/snap-money.ts` (no dev server; opens the season in the *_dev DB and restores it): 15 PIN checks of
    the ordinary kid + surprise add written and passed BEFORE the engine change, then 15 photo-mode checks (backed
    3600 of 9000: young/refunded/disputed/adjustment/dirty split excluded; not covered; sibling/other family/partner
    refused; parent max; two parallel photo adds with backing for one → exactly one; fully funded at once + unit
    reserved + filled before an older gift; cap; ledger) + 4 review checks (plain kid tap on own COVERED private item
    → itemUnavailable, gate not asked; gate says no → itemUnavailable, nothing written; gate ran in the transaction with
    the item's own request id; gate never asked for ordinary/other-child items). Photo adds use a fake gate (a set of
    "ready" request ids). 34/34. browser-house-store.ts: own-child addToList → itemUnavailable, plus a real browser
    "Add" press on the own private item's page (addGiftAction) → "This gift isn't available any more.", no row
    (both open-season only; the script now deletes its fake received house gift right after the payout checks).
  - Gotchas for later slices: (1) eager oldest-first allocation means available is usually 0 while ANY gift is still
    collecting, so a child with an unfunded gift can rarely add a photo gift (owner rule as written; S5 tile copy should
    say so). (2) The gift page's "blocked" hint still uses the ≥1-point rule for private items (engine is the truth;
    S5 tiles replace it); the page's "Add" button on an own private item now answers itemUnavailable (S5 swaps it for
    the tile + its own action calling addPhotoGift). (3) S5 must write the `photo_gift.add` audit row + request status
    in the SAME transaction, but only on SUCCESS: add an `onAdded(session, wishListItemId)` hook to addPhotoGift (NOT
    inside the gate, see above), with compare-and-set on the request status.
  - S2 review (2026-12-05): 1 finding, FIXED. Medium, latent (no private items exist before S5): addToList put ANY
    own private item into photo mode from the item alone, never checking the PhotoGiftRequest status
    (pending_parent needs the parent's Yes), the parent opt-in or the kill switch, so once S5 creates items at Approve
    the no-PIN tap / forged addGiftAction POST could skip the parent's confirmation. Fix above (addToList refuses
    private items; addPhotoGift requires a gate). Verified: turbo 44/44; snap-money 34/34; browser-house-store frozen
    38 + 2 SKIP, open 42/42; browser-family-wishlist (open) 23/23; browser-family-surprise (open) 29/29. Season
    opened only in spiritofsanta_dev (Season doc inserted, deleted after; phase back to frozen, 0 leftover users).
- **S3 buying online (DONE, branch snap-a-gift):**
  - `@repo/lib/photo-gifts` (NEW, client-safe, pure): PHOTO_GIFT_RETAILERS {id, name, hosts} (amazon, target, walmart,
    bestbuy, lego, barnesnoble; RETAILER_IDS, isRetailerId, retailerName), `productUrlRetailer`/`isRetailerProductUrl`
    (https, no user/port, host EXACTLY on the list, max 500 chars, optional "must be this retailer"), `retailerOrderNote(ref)`
    = "SoS-<ref>" (the ONLY text a retailer order carries), VENDOR_ORDER_REF_RE (letters/digits/dashes, 1-40),
    MAX_ONLINE_COST_CENTS ($10k typo guard), `orderOnlineInputSchema` (Zod: vendor enum, order no., whole cents >= 1),
    `maxOnlineCostCents`/`withinAbsorbLimit` (price + PHOTO_GIFT_ABSORB_CENTS, inclusive). Tests
    packages/lib/test/photo-gifts.test.ts. Later slices add the AI enums here.
  - Models: Item `retailer` (enum) + `productUrl` (validator = isRetailerProductUrl, for that retailer on save);
    WishListItem `orderedOnline{at, byUserId, vendor, vendorOrderRef, actualCostCents >= 1}` (sub-schema, unset by default;
    `shipped` = bought, on its way to the warehouse); AuditLog `wish.order_online` (labels EN/ES). Tests models.test.ts.
  - `@repo/wishlists/fulfilment`: `adminFulfilment` gets `toBuyOnline` (house store, status locked, not needsSubstitute,
    any season, oldest lockedAt first; rows carry `toBuy{retailer, productUrl (RE-CHECKED: null if it fails the
    allowlist), priceCents (= costCentipoints), maxCostCents, lockedAt}` + kid/family via `recipients()`, NO address
    decrypt). Bought rows carry `boughtOnline{vendor, vendorOrderRef, actualCostCents}` (in transit / to send).
    `markBoughtOnline(adminId, wishId, raw, now?)`: Zod again -> house-store gift only (partner -> notFound) -> not locked
    -> changed -> over absorb -> `overLimit` + maxCents (nothing written) -> adminStep compare-and-set (house, locked, not
    substitute, same cost) -> shipped + shippedAt/By + orderedOnline; audit details = vendor + cents only (never the
    order number). `markReceived` SKIPS owedForGift for house-store gifts explicitly (platformStoreIds in the tx), so a
    house gift never gets payoutOwedCents. `houseSortLabels()` = house gifts with status shipped (bought or received).
  - `@repo/wishlists/payouts` seasonMoney: `boughtOnline{count, costCents, retailCents}` from orderedOnline (counted
    once BOUGHT, by the gift's seasonYear), subtracted from `netCents`. Never in owedByStore/recordPayout.
  - Admin UI: /fulfilment "To buy online" card FIRST (instructions: business account, ship to OUR address from
    Settings, the order carries ONLY the SoS-<ref> order note; product link target=_blank rel="noopener noreferrer";
    `BoughtForm` in step-forms.tsx: vendor SelectField defaulting to the item's retailer, order no., cost typed in
    dollars -> parseDollarsToCents; values echoed back on error, `key={nonce}`). `boughtOnlineAction` (actions.ts:
    requireRole admin -> Zod -> service). /fulfilment/labels (NEW): plain HTML + print CSS (inline <style> hides the
    site header in print; two labels across; black on white on paper), PrintButton client component; added to
    browser-page-audit PAGES. /payouts: "Bought online" cost line + "Online purchases" margin line. EN+ES copy.
  - E2E `scripts/e2e/browser-snap-buying.ts <adminUrl>` (admin :3002; hand-seeds the house store if missing, family/kid,
    2 private house items (good LEGO link; a BAD stored link that must never render as a link) + their locked gifts +
    a partner locked gift; no open season needed): 33/33 (list + names + SoS note + link + price/max, ES copy,
    over-limit refused + values kept, bought -> in transit + DB + audit, server refusals, labels, received without
    payout, owedByStore, seasonMoney delta, sent to family, payouts line). Regressions: browser-admin-fulfilment 16/16,
    browser-admin-payouts 19/19, browser-house-store 38 + 2 SKIP (frozen). turbo lint/check-types/test 44/44, admin build;
    page audit 265/265 (labels page audited EMPTY: no seeded labels, so the label boxes themselves were not contrast-checked).
  - NOT built here: the substitute flow for over-limit buys (refused only), vision call, snap page, admin approval
    queue (S5's approve form writes Item.retailer/productUrl; until then only hand-seeded data has them).
  - S3 review (2026-12-05): 2 findings, both FIXED.
    1. Medium: markBoughtOnline moves a house gift to "shipped" at ANY time of year, so after "Received" it landed in
       "To send" (decrypted address + live "Sent to family" button, months early; and it could push December partner
       gifts past ADMIN_LIMIT). Fix in fulfilment.ts: ONE private rule `sendableNow(house, newest)` (`$or`: partner
       store | seasonYear <= newestShippableYear | familyDeletedAt set) used by BOTH adminFulfilment `toSend` and
       markSentToFamily's compare-and-set; the complement `heldAtWarehouseFilter` feeds a new read-only list
       `heldAtWarehouse` (+ `sendFrom` date) shown as "Held at the warehouse until December" (only when non-empty; no
       address decrypted: `toRow(..., withAddress)` is true for To send only; no button). markSentToFamily returns
       `SendResult` = AdminStepResult | "notYet" (StepState error + copy `Fulfilment.errors.notYet`, heldTitle/heldIntro
       EN+ES). Partner gifts are unaffected (they passed canShipGift at markShipped, and that never closes again); a
       deleted family's held gift can still be closed with "Keep" (nothing is sent).
    2. Low (owner default, see plan "Buying"): a deleted family's LOCKED house gift is never bought: `familyDeletedAt:
       null` in the toBuyOnline filter, in markBoughtOnline's pre-read (→ "changed") and in its compare-and-set (race).
       Partner gifts differ: the store already set one aside. The page's deleted-family branch in "To buy online" was
       removed (unreachable). Such rows stay locked in the DB (the spent Christmas Magic stays with Spirit of Santa).
    E2E browser-snap-buying.ts now 42/42 (+9: deleted-family gift not listed + server refusal; held gift listed
    read-only, not in To send, server list has no address, markSentToFamily → notYet + no audit; deleted family's held
    gift → To send with only Keep, closes OK). The script uses seasonYear = newestShippableYear (sent gift) and +1
    (held gifts), so it passes in any month and never touches the season. Regressions: browser-admin-fulfilment 16/16,
    browser-admin-payouts 19/19, snap-money 34/34, browser-house-store 38 + 2 SKIP (frozen season, expected),
    browser-family-address 20/20, browser-family-deliver-then-delete 24/24, browser-family-erase 31/31; turbo 44/44.
    Gotcha: `turbo check-types` runs `next typegen` into each app's .next, which can crash a running dev server
    (HTTP 500 "Jest worker ... child process exceptions"): curl /signin for a 200 (restart if not) before browser E2Es.
- **S4 child photo + AI identify (DONE, branch snap-a-gift):**
  - `packages/vision` (NEW, `@repo/vision`, server-only): the ONLY importer of `@anthropic-ai/sdk` (pinned exactly
    "1.17.0"). `identifyProduct(jpeg, { client?, mode? })` (mode "barcode" = UPC only, one rule, `decideBarcode`; 2026-12-26: blocked kinds are `fields.flag`, never a reject) → `ok` (checked `PhotoAiFields` + model) | `reject` (person,
    personal_text, blocked, not_product, unsure, refusal) | `busy`. One `client.beta.messages.create`: claude-opus-5-5,
    max_tokens 600, betas server-side-fallback-2026-07-01 + `fallbacks: "default"`, `output_config` json_schema
    (`IDENTIFY_SCHEMA`: enums + required + additionalProperties false; NO price/URL/approve field) + effort low; ONLY the
    image + the fixed `IDENTIFY_SYSTEM`/`IDENTIFY_INSTRUCTION` (text in the image is data, never an instruction).
    stop_reason checked FIRST (refusal → reject refusal; max_tokens/other → unsure). Answer re-validated by the Zod mirror
    `identifyAnswerSchema` (length caps, identifier regex, control/format chars stripped). `decide()` order: person →
    personal_text → blocked → not_product → (not a single product | low confidence | no name) unsure → ok. Any thrown
    error (timeout, connection, 429, 5xx/529, auth/config) → busy, logged as class + status only. Real client is lazy
    `visionClient(env?)` = `new Anthropic({ ...VISION_CLIENT_OPTIONS, apiKey })` with EVERY env-readable option pinned
    (review): baseURL https://api.anthropic.com, logLevel "warn" (ANTHROPIC_LOG=debug would log the base64 photo),
    openTelemetry {propagation:false, traces:false}, timeout 30 s, maxRetries 0 ("sent once"); blank key → null → busy
    (the SDK's credential chain/profiles are never used). Table in docs/vendor/anthropic.md "Pinned client options". `isJpeg`/`jpegSize` (src/jpeg.ts). DEV FAKE `fakeVisionClient()`
    (src/fake.ts) answers by the JPEG WIDTH (`FAKE_VISION_WIDTHS` 301 ok … 309 busy, 310 broken JSON); used only when
    `fakeVisionAllowed()` = NODE_ENV !== production AND no VERCEL AND SOS_FAKE_VISION=1 (warning logged each use).
    Tests test/vision.test.ts (11: every branch, request shape, fake guard, options pinned against hostile env vars).
    Notes docs/vendor/anthropic.md.
  - `@repo/lib/photo-gifts`: PHOTO_GIFTS_CONSENT_VERSION + `hasCurrentSnapConsent(rec)` (THE opt-in rule: enabledAt AND
    consentVersion === current; review) / `snapConsentIsStale(rec)` (record for OLDER wording → parent must confirm), PHOTO_GIFT_STATUSES (+ OPEN pending_admin/pending_parent/
    ready_needs_magic, CLOSED rejected/expired/cancelled, isOpenPhotoGiftStatus), AI enums (verdicts, categories,
    blocked categories, age grades, confidence), caps PHOTO_AI_*, SNAP_REJECT_REASONS, `PhotoAiFields`, `snapWindow(state,
    now)` {open, lastDay, closesAt} with lastDay = freeze − PHOTO_GIFT_SNAP_CLOSE_DAYS_BEFORE_FREEZE (16, @repo/lib/limits:
    Nov 15 for a Dec 1 freeze; relative to the freeze so an admin-moved freeze moves it too).
  - Models: `PhotoGiftRequest` (NEW: familyId, kidId, seasonYear, status default pending_admin, `ai` {category,
    screenPhoto, brand, productName, visibleIdentifiers ≤5 regex, ageGrade, confidence, model}, `listing` S5 placeholder
    (url select:false + isRetailerProductUrl), rejectReason, itemId, wishListItemId, closedAt, `purgeAt` TTL index
    expireAfterSeconds 0; indexes kid/season/status, family/status/createdAt, status/createdAt). Kid `photoGifts`
    {enabledAt, consentVersion, byUserId} (the consent record; unset = off). PlatformSettings `photoGiftsEnabled` (kill
    switch, default false). AuditLog photo_gift.optin/optout/max_price/submit/ai_reject + targetType photo_gift_request
    (admin labels EN/ES). eraseKidInSession deletes the child's PhotoGiftRequests.
  - `takeRateLimit(key, limit, windowSeconds)` → {ok, undo} (@repo/auth/rate-limit; undo decrements the SAME window,
    idempotent, never below 0). `processVisionPhoto(file, {maxBytes, maxEdgePx})` (@repo/storage/images: size, sniff,
    sharp autoOrient + resize ≤1568 + mozjpeg q85; EXIF gone; in memory only).
  - Engine cap: addItem counts OPEN photo requests (this season) as used slots (photo mode excludes its own request), so
    an approval can never find the list full. ONE slot rule (review): `@repo/wishlists/slots` `slotUse(kidId, year,
    {session?, excludeRequestId?})` {gifts, waiting} + `waitingPhotoRequests` + `listFull(used, cap)`, used by the
    engine, snapStatus/submitSnap and `kidWishList` (now returns `waiting`); the kid gift page + parent surprise page
    pre-checks and the "N of cap" line all use `list.onList + list.waiting`. `photoGiftsSwitchOn(session?)` + `setPhotoGiftsEnabled(adminId, from, to)`
    (@repo/payments/settings: compare-and-set on `from` → "changed"; audited settings.update).
  - `@repo/families/photo-gifts` (NEW): `snapStatus` {linkVisible, block off|closed|tooMany|full, lastDay},
    `kidSnapTiles` (checking | grownUp | needsMagic N; fixed words, never AI text; closed requests show nothing),
    `parentSnapView` {switchOn, kids (optedIn = CURRENT consent, needsReconsent, since, maxCents), notes = rejected
    requests, AI text for the PARENT only},
    `setSnapOptIn` (on needs the switch; on = compare-and-set on `photoGifts.consentVersion $ne current`, so it also
    REPLACES an older-wording record without cancelling waiting requests, audited optin {consentVersion, replaces};
    off always works + cancels open requests; audited),
    `setPhotoGiftMax` (Zod 1..MAX_ONLINE_COST_CENTS or null; compare-and-set on the old value; audited from → to),
    `submitSnap(parent, kidId, photo, {ip, now?, client?})`: ownership → snapStatus block → size → RESERVE daily limits
    (kid 3, family 10, IP 20, site-wide AI 200; any over → all undone, "limit") → processVisionPhoto (bad → undone,
    badPhoto) → identifyProduct → photo buffer dropped → busy gives back the kid + family hits only (IP + site keep it) →
    reject audited anonymously (kid id + reason) → ONE transaction re-checks everything (writes Kid.wishListChangedAt so a
    parallel engine add conflicts) and creates the pending_admin request + audit photo_gift.submit {kidId, category};
    a block found there (after a REAL AI call) keeps the FAMILY hit always (review: no opt-out-mid-call refund loop past
    the family cap) and gives back only the KID hit, only for full/tooMany (never off/notFound/closed).
  - Family app: /kids/[id]/snap (child page, NO PIN; disclosure always shown; blocked → one fixed message; else tip,
    last day, `SnapForm`: `<input type=file accept=image/* capture=environment>` → canvas rotate/shrink ≤1568 JPEG 0.85
    (EXIF dropped in the browser) → `snapAction` (requireParent → Zod shape → clientIp → submitSnap → refresh)). Wish
    list card: snap tiles (count toward "N of cap") + "Snap a gift I found" link. Parent: SnapCard on /parent/kids/[id]
    (only when the switch is on; consent text naming Anthropic; `SnapOptInForm`, `SnapMaxForm` dollars →
    parseDollarsToCents on the server; stale consent → `data-on="stale"` "confirm the new notice" + separate
    `snap-optout` form), dashboard "Snap a Gift: on" / "paused, please confirm the new notice" (`snap-stale-<kid>`) +
    "We couldn't get this one for {name}: {product}"
    notes (snap-actions.ts: unlockedParentOrNull = PIN re-checked). next.config serverActions bodySizeLimit 2.5mb (a 2 MB
    photo + form overhead). Copy: `Snap` namespace EN+ES. Admin: Settings "Snap a Gift" card (`SnapSwitch`,
    `snapSwitchAction` with from/to). Env: ANTHROPIC_API_KEY (+ SOS_FAKE_VISION) in turbo.json; family .env.example.
  - E2E `scripts/e2e/browser-snap.ts <familyUrl>` (family :3010 started with SOS_FAKE_VISION=1; opens the season in the
    dev DB with freeze = today+20, saves/restores Season + settings doc + all snap:* counters): 43/43 (switch off, opt-in
    + consent record + audit, bad/good max, dashboard line, UI reject/busy/ok with counters, tile without AI text, every
    reject reason in-process, busy not counted, 3/day limit + child message, 2 waiting → tooMany, parent note for a
    rejected request + nothing for the child, opt-out cancels). Regressions (season opened by a temp wrapper in the dev
    DB, restored): wishlist-engine 22/22, browser-family-wishlist 23/23, browser-family-surprise 29/29, snap-money 34/34,
    browser-family-erase 31/31; turbo lint/check-types/test 47/47.
  - S4 REVIEW (5 findings, all confirmed + fixed): (1) consent version now checked everywhere (hasCurrentSnapConsent;
    re-consent replaces a stale record); (2) SDK options pinned in code (no env can log/trace/reroute the photo);
    (3) maxRetries 0 so the notice's "sent once" is true (wording unchanged → no version bump); (4) family daily hit
    kept after any real AI call; (5) add pages + "N of cap" count waiting requests (shared slots.ts). E2E browser-snap
    now 59/59 (+ list-full hint on kid gift + parent surprise pages, opt-out during the AI call keeps kid+family hits,
    list filled during the call refunds only the kid, stale consent: refused + no link + dashboard/card prompt +
    confirm replaces + waiting request kept + snapping works again). snap-money 34/34, browser-snap-buying 42/42,
    browser-house-store 38 PASS + 2 SKIP (season frozen today: expected), turbo lint/check-types/test 47/47, family +
    admin builds green.
  - NOT built in S4 (done in S5 below, except Kids' favorites = S6).
- **S5 admin queue + Find it + approve/add + expiry (DONE, branch snap-a-gift):**
  - `@repo/vision` `findProduct(query, {client?})` (src/find.ts `runFind`): PRODUCT WORDS ONLY (`findQuerySchema`
    strictObject brand/productName/visibleIdentifiers/ageGrade; anything else → throws, nothing sent). Tools:
    `web_search_20260318` + `web_fetch_20260318`, BOTH `allowed_domains = retailerSearchDomains()` (bare domains, from
    the SAME retailer allowlist; never blocked_domains too), max_uses 5 each, fetch max_content_tokens 20000, plus the
    strict client tool `report_candidates` (REPORT_TOOL, strict:true). WHY a tool and not output_config json_schema:
    structured outputs + citations = 400, and web search always cites. pause_turn: the paused content goes back as the
    assistant turn UNCHANGED (no "continue" text) with the last `container.id`; at most FIND_MAX_RESUMES 3; per request
    timeout 90 s, total 240 s. `checkCandidates` (pure) keeps ≤5: retailer enum + isRetailerProductUrl for THAT
    retailer, picture kept only if isRetailerImageUrl (else null), price only a whole-cents hint, titles stripped of
    control/format chars, de-duplicated; returns `dropped`. Refusal → refused; any error → busy; free text never becomes
    a candidate. Fake: `FAKE_FIND` (2 good + 3 bad) via fakeVisionClient (product name "busy"/"refuse"/"nothing"
    scenarios, else one pause_turn first). Tests test/find.test.ts (7).
  - `@repo/lib/photo-gifts` S5: `imageHosts` per retailer, `retailerSearchDomains()`, `isRetailerImageUrl(url,
    retailer)` (https, no creds/port, ≤IMAGE_URL_MAX, EXACT host of that retailer's hosts + imageHosts),
    `photoGiftPriceCents(list, taxShip, bps = PHOTO_GIFT_BUFFER_BPS)` = integer ceil((list+taxShip)×(1+10%)),
    ADMIN_REJECT_REASONS (cant_buy, not_allowed, not_found, duplicate, other) + system ones (over_parent_max,
    season_closed, parent_declined), `approvePhotoGiftSchema` (Zod; superRefine link-on-retailer, picture-on-retailer,
    total ≤ MAX_ONLINE_COST_CENTS typo guard), `FindCandidate`. limits: PHOTO_GIFT_PENDING_DAYS 14, _READY_DAYS 30,
    _FIND_PER_ADMIN_HOUR 20, _FIND_PER_DAY 100, _IMAGE_TIMEOUT_MS 10 s. Tests test/photo-gifts-admin.test.ts (5).
  - `@repo/storage/remote-image` `fetchRemoteImage(url, {isAllowedUrl, maxBytes, timeoutMs, maxRedirects=2,
    fetchImpl?})` → Blob; RemoteImageError codes. SSRF fence: caller's exact-host allowlist + https/no creds/no port
    re-checked here, `redirect:"manual"` with EVERY hop re-checked, one AbortSignal timeout, Content-Length + streamed
    byte cap; bytes then go through processImage (sniff + re-encode). Tests test/remote-image.test.ts (6).
  - Models: PhotoGiftRequest `listing.shareFavorite` (stored only, S6 uses it) + index {status, closedAt};
    WishListItem `photoRequestId`; AuditLog photo_gift.find/approve/reject/add/expire/parent_confirm (labels EN/ES).
  - Engine: `addPhotoGift(..., gate, now, { onAdded })` (PhotoGiftAdded hook runs INSIDE the add's transaction after the
    gift is fully funded; throwing rolls the add back) + WishListItem.photoRequestId set for photo gifts.
  - `@repo/families/photo-gift-admin` (NEW; callers do requireRole admin / the PIN): `adminPhotoGiftQueue(now)`
    {switchOn, seasonOpen, rows (open: pending_admin oldest first, then pending_parent, then ready; the child's AGE
    `kidAge` (season year − birth year; NO first or family name since the S5 review), `itemId`, ageDays, AI fields, BACKED Magic via read-only transaction, parent max, listing + `stale`), recent
    (closed last 7 days)}; `findForRequest(adminId, id, {client?})` (switch on, pending_admin, hitRateLimit
    `snapfind:admin:<id>` 20/h + `snapfind:all` 100/day, audit photo_gift.find {kidId, outcome, count, dropped,
    resumes, searches}); `approvePhotoGift(adminId, id, raw, {now, fetchImpl, upload})`: Zod → switch → season open +
    same seasonYear → house store → picture (optional) fetchRemoteImage(isRetailerImageUrl) + upload items/<house> →
    ONE transaction: kid registered + family not closing → NEW private Item (house store, privateForKidId,
    photoRequestId, inventory 1, server price, retailer, productUrl, nameEs) → compare-and-set request (pending_admin, or
    a RE-PRICE of ready_needs_magic + same itemId: old item archived) → exact ? ready_needs_magic : pending_parent, listing
    {retailer, url, list, taxShip, bufferBps, price, exactMatch, shareFavorite, names, imagePathname, capturedAt,
    reviewedBy} → audit approve; CAS lost → uploaded picture deleted; exact → `tryAddReady`, close → photoGiftCheck email.
    WHY approval moves first and adds after: the item + listing must COMMIT before the engine's own transaction can add
    it; the gate then re-reads the request there. `tryAddReady(id, {now, actorId})`: listing older than
    PHOTO_GIFT_LISTING_DAYS → "stale" (admin re-prices; plan §8); gate (READ-ONLY) = request ready_needs_magic for this
    kid+item + hasCurrentSnapConsent + switch; onAdded = CAS → added (+wishListItemId, closedAt) + audit photo_gift.add;
    ok → photoGiftAdded email; notEnoughMagic → stays; overParentMax / seasonNotOpen → rejected
    (over_parent_max / season_closed); other refusals → waiting. `rejectPhotoGift` (admin enum), `retryPhotoGift`,
    `expirePhotoGifts(now, {kidIds?})` (open season: pending_admin by createdAt > 14 d, pending_parent by capturedAt
    > 14 d, ready by capturedAt > 30 d, other seasons; NOT open (freeze) → every open request), `retryReadyPhotoGifts(now,
    {kidIds?, limit})` (open season only), `parentConfirmPhotoGift(parent, id, yes)` (own family; No → rejected
    parent_declined; Yes → CAS ready_needs_magic + audit parent_confirm → tryAddReady). Every close = closeRequest: CAS
    from the expected statuses, closedAt + purgeAt (+30 d), archive the private item, audit. Parent emails never fail
    the caller; idempotency key `<template>/<request>/<item>`.
  - Parent side: `parentSnapView` now also returns `confirm` (pending_parent: AI words + admin title EN/ES + price) and
    notes include EXPIRED (not parent_declined). Family /parent "Is this the right gift?" card (`SnapConfirmRow`, Yes/No
    → `snapConfirmAction`: PIN re-checked + Zod). Emails `photoGiftAdded` / `photoGiftCheck` (EN/ES; subject never names
    the child or gift; no "ignore" line). Daily digest counts snap misses (rejected/expired by closedAt, not
    parent_declined) as `familyDigest.snapMissed` whenever the summary is on.
  - Cron (family /api/cron/money, step 2b BEFORE the lock): `expirePhotoGifts` then `retryReadyPhotoGifts`; `photoGifts`
    in the result; a failed row fails the job (alert).
  - Admin app: `/photo-gifts` (nav section "photo-gifts", Common.nav EN "Snap a Gift" / ES "Foto de un regalo";
    `maxDuration` 300 for Find it) page + actions.ts (findAction, approveAction: dollars → parseDollarsToCents, rejectAction,
    retryAction; each requireRole admin + Zod) + forms.tsx (`RequestTools` = FindPanel candidates with "Use this"
    prefill via key + ApproveForm; RejectForm; RetryButton). Copy `PhotoGifts` EN/ES. apps/admin depends on
    @repo/families (lockfile hand-edited). .env.example: ANTHROPIC_API_KEY, SOS_FAKE_VISION note, BLOB_READ_WRITE_TOKEN,
    FAMILY_APP_URL.
  - E2E `scripts/e2e/browser-snap-admin.ts <adminUrl>` (admin :3002 started with SOS_FAKE_VISION=1; opens the season in
    the dev DB, switch on, saves/restores Season + settings + snapfind:* counters): 64/64 (sign-in gate, nav, row facts,
    Find it 2 of 5 + audit, Use this prefill, UI approve exact → added + price 11879 + private item + funded + audits,
    lock → To buy online, UI reject → note + no tile, needsMagic tile + retry after a tip, close match → Yes, SSRF
    refusals (off-host / http / redirect / not-an-image) then fake download+upload, No → parent_declined, over max,
    stale → re-price → added, expiry rules + freeze, switch off, season shut, rate limit, Zod, Spanish page). Regressions:
    snap-money 34/34, family-digest 16/16, browser-snap 59/59, browser-snap-buying 42/42; turbo lint/check-types/test;
    admin + family builds green.
  - Follow-ups (not built): the child's own "Put it on my list!" tap on a covered ready tile (the daily retry and
    "Try adding now" add it instead); manual add WITHOUT a child's request (needs a kid picker: S6+); retailer search
    links on the row; dashboard count; deleting a closed request's stored seller picture (S7 clean-up).
  - S5 review (2026-12-05): 8 findings, ALL FIXED (none rejected).
    1. (medium) Stale-tab approve could silently re-price. approvePhotoGiftSchema now carries `mode` (approve|reprice)
       + `seenItemId` (required for reprice; hidden fields in the form). approve ⇒ request must be pending_admin;
       reprice ⇒ ready_needs_magic + itemId === seenItemId + listing stale; both re-checked in the compare-and-set
       (reprice CAS also has `listing.capturedAt < now − LISTING_DAYS`). Otherwise "changed", nothing written.
    2. (low) tryAddReady's overParentMax / seasonNotOpen close now passes the checked `itemId` into closeRequest's CAS
       (`audit.itemId`): a request re-priced meanwhile stays open ("gone"). Not E2E-raced (needs an injected pause
       between the engine and the close); the filter is covered by code review.
    3. (low) Queue shows the child's AGE, never names (plan §7). AdminQueueRow kidName/familyName → `kidAge`;
       AdminRecentRow has no names; copy `PhotoGifts.who` = "Age {age} · …" EN/ES.
    4. (low) The 3 plan §7 attestations: schema `ageSuitable: literal(true)`, `notBlocked: literal(true)`,
       `recallCheckedOn` (YYYY-MM-DD); service checks `recallCheckIsRecent(day, now)` (today … −PHOTO_GIFT_RECALL_CHECK_DAYS
       7, season zone, never future) → error "recallCheck". Stored as `listing.recallCheckedOn` (model) + all three in
       the photo_gift.approve audit details. Form: "Required checks" fieldset (never pre-ticked).
    5. (low) "Use this" no longer fills List price: the page price (untrusted web text) shows as a hint
       (`PhotoGifts.pageSaid`), the admin types the price. `Prefill.priceHint`.
    6. (low) kidSnapTiles: ready_needs_magic shows "needsMagic" ONLY when need > 0 AND the price is fresh
       (`isListingStale`, new pure helper in @repo/lib/photo-gifts, also used by tryAddReady + the queue); else
       "checking". Never "Needs 0 more".
    7. (low) Parent feedback after Yes: `parentSnapView.waiting` (ready_needs_magic: admin title EN/ES + price) →
       /parent card "Waiting for Christmas Magic" (`snap-waiting`, Snap.parent.waitingTitle/Intro/Item EN/ES). Added
       gifts show on the child's list + email.
    8. (low) Orphaned private items: opt-out (setSnapOptIn off) reads the open requests' itemIds, cancels them and
       archives exactly those items in the same transaction (audit `archivedItems`); eraseKidInSession archives every
       active `privateForKidId` item not used by a remaining wish row (locked+ gifts keep theirs for fulfilment). The
       Blob seller picture of an archived item is still left for the S7 clean-up.
    Also fixed: browser-family-erase.ts detail regex `/s+/g` → `/\s+/g` (stripped backslash, cosmetic).
    Results: turbo lint/check-types/test 47/47 (241 unit tests); E2E browser-snap-admin 86/86 (new: age not names,
    price hint, unticked checks, audit + listing record the checks, stale-tab approve/fresh re-price/wrong item →
    changed, missing checks / old or future recall date refused, opt-out archives the item, covered + stale tiles
    "checking", parent waiting list), browser-snap 61/61 (stale priced tile "checking" in the browser + parent
    "Waiting for Christmas Magic" card), snap-money 34/34, browser-snap-buying 42/42, browser-house-store 38/38,
    browser-family-erase 32/32 (never-added private item archived, locked gift's item kept). Builds not re-run (a
    production build next to running dev servers broke their dev cache during verification).
- **S6 Kids' favorites + Elf Shop extras (DONE, branch snap-a-gift; owner 2026-12-05: all 4 extras approved):**
  - Model Item (house items only): `productKey` (= `@repo/lib/photo-gifts` `productKey(url)`: `<retailer>:<lower-cased
    path>`, host/query/#/trailing slash dropped, Amazon → `/dp/<asin>`; set on EVERY house item, private copies too),
    `ageGrade` (PHOTO_AI_AGE_GRADES: AI grade at approval or admin's pick), `favorite` sub-doc = THE marker of a PUBLIC
    house listing {source request|shop, checkedAt, listPriceCents, taxShipCents, bufferBps, failCount, flagReason
    over_price|out_of_stock|fetch_failed, flaggedAt, lastSeenCents, addedBy}. Indexes: UNIQUE partial
    `favorite_product_1` {seasonYear, productKey} where favorite.source exists (ONE public listing per product per
    season); {productKey, seasonYear} partial; WishListItem {itemId, seasonYear}. → prod `npm run db:sync-indexes`.
    Status meaning for a favorite: active = shown, hidden = flagged by the re-check (admin re-prices), archived = un-shared.
    AuditLog shop.add / shop.find / shop.share / shop.reprice / shop.recheck (admin labels EN/ES).
  - `@repo/lib`: PHOTO_GIFT_FAVORITE_MIN_COUNT 5, FAVORITE_STOCK 10 000 (no shelf: SoS buys online; engine still reserves
    a unit), FAVORITE_RECHECK_DAYS 7, _PER_RUN 20, _MAX_FAILS 2, FAVORITE_COUNT_CACHE_MS 2 min; photo-gifts.ts:
    PHOTO_GIFT_APPROVED_STATUSES, GIFT_AGE_FILTERS + `ageGradesFor` (band + all_ages), FAVORITE_SOURCES/FLAG_REASONS,
    `addToShopSchema` (+ ageGrade, notBlocked + inStock literal(true), recall day), `favoriteRepriceSchema` (seenPriceCents
    CAS), shared `checkListingLinks`/`checkTotal` (approve schema uses them too), PURE `recheckVerdict(stored, reading,
    failsBefore, maxFails)` (hide only when NEW retail + stored tax/ship > stored price; out of stock; 2 failed reads in a
    row; a different page or no price = a failed read). Tests packages/lib/test/photo-gifts-favorites.test.ts.
  - `@repo/wishlists/wished-by` (ONE counting rule): `wishedByCounts(keys, year, {fresh})` = DISTINCT kids per product
    (house items of that key on a list in a CAP status OR an approved request pending_parent/ready/added); 2-min
    in-process cache per key set (admin pages pass fresh). `publicWishedBy(n)` = n ≥ 5 ? n : null (families never see
    less). `@repo/wishlists/favorites`: `kidsFavorites(query)` (house store, public, active, priced, checkedAt within
    PHOTO_GIFT_LISTING_DAYS; q/age/retailer/sort; "most wished" orders by the PUBLIC total, so a total < 5 sorts as 0:
    review hardening), `mostWished()` (admin: one row per product, exact totals, share state, allowlist-rechecked link),
    `adminShopItems()` (flagged first).
  - Catalog: giftQuerySchema `retailer` + `age` (enum .catch("")), sort `most_wished` (wishedByStages lookup = distinct
    kids per item; partner grid ORDER only, never shown); `giftName(g, locale)` (nameEs); `giftDetail(..., {forKidId,
    favoritesOpen})`: a public house item opens ONLY with favoritesOpen (page passes the kill switch) + favorite set +
    fresh check; else null (surprise page passes nothing → not found).
  - Engine: `addToList(..., { favoriteGate })`: public house item = FAVORITE mode: only the kid's plain add (never
    surprise, never the photo path), only with the caller's `FavoriteGate` passing INSIDE the transaction (no gate →
    itemUnavailable: fails closed), then the PHOTO money rules (parent max → backed Magic covers the whole price → filled
    first → must be fully funded or rolled back) + "one product one slot" (alreadyListed if any house item with the same
    productKey is already on the list). Private-item guards unchanged.
  - `@repo/families/elf-shop` (NEW): `favoriteGate` (switch on + public active + checkedAt fresh), `favoriteAddHint`
    (gift page hint, same order), `fetchSellerPicture`/`dropPicture` (moved out of approvePhotoGift: one SSRF-fenced
    path), `shareApprovedInSession` (inside approvePhotoGift's tx: create / refresh with the new admin price / leave an
    un-shared one alone = `kept_unshared`; never a child or request id on it; CAS failure → `FavoriteChanged` → approve
    answers "changed"), `findForShop` (admin words only, SAME snapfind rate limits, audit shop.find counts only),
    `addToShop` (Zod again, recent recall check, season open, house store, not already listed → "exists", picture,
    one tx item + audit; unique-index loss → "exists"), `setFavoriteShared` (CAS on seen status; re-share needs a fresh,
    un-flagged price else needsReprice), `repriceFavorite` (CAS on seen price; flagged → active; un-shared stays
    un-shared), `recheckFavorites(now, {client, itemIds, limit, timeBudgetMs})` (open season + switch on; shared items
    with checkedAt > 7 d, oldest first, cap 20/run (limit 0 = none), 90 s budget; fresh → only checkedAt moves (NEVER the
    price); retry → failCount+1; else hidden + flag; per-item CAS + audit shop.recheck; wish rows never touched).
  - `@repo/vision` `recheckListing({retailer, url, title})` (src/recheck.ts): web_fetch ONLY (no search), allowed_domains
    = retailer allowlist, max 2 fetches, strict client tool `report_listing` {is_this_product, price_cents, in_stock};
    link re-checked against the allowlist before sending; any trouble → {kind:"failed"}. Fake: link markers
    recheck-over / recheck-gone / recheck-other / recheck-fail (FAKE_RECHECK). Tests packages/vision/test/recheck.test.ts.
  - Cron: family /api/cron/money step 6 (LAST, after the catalog copy): `recheckFavorites()`; `favorites` in the result.
    (Hobby = 2 crons: no new cron.)
  - Family UI: /kids/[id]/gifts "Kids' favorites" section above store gifts (switch on, page 1, no category/store
    filter), badge (`Gifts.favoriteBadge.request` "Kids' favorite" / `.shop` "Elf pick"), "Wished by N kids" only ≥ 5,
    filters Age (all pages; note "only gifts that say their ages") + "Kids' favorites from <retailer>" (hides the store
    grid) + sort Most wished. Gift page: badge, total, `favoriteHowFunding`, hint via favoriteAddHint, NO store view
    counted. GiftGrid `testId` + `data-gift-id`. Copy EN+ES (Gifts.*).
  - Admin UI: nav section "shop" (Common.nav "Elf Shop" / "Tienda de los duendes"), /shop (switch/season alerts, Add to
    shop = Find it → `CandidateList` (exported from photo-gifts/forms.tsx) "Use this" never fills the price → form with
    age grade + ticks never pre-ticked; rows: state, source, retailer, price parts, exact kids, check date, flag reason,
    link, Stop sharing / Share again, Re-price), /shop/most-wished (ranking table, no names). actions.ts: requireRole
    admin + Zod/parseDollarsToCents each. Approve form copy: "Share as a Kids' favorite (…)". Both pages in
    browser-page-audit PAGES. CSV export NOT built (optional).
  - E2E `scripts/e2e/browser-snap-favorites.ts <familyUrl> <adminUrl>` (family :3010 + admin :3002 with SOS_FAKE_VISION=1;
    opens the season in the dev DB + switch on, restores both + snapfind counters): 81/81 (shared approval → ONE public
    listing, reuse by product + refresh, kept_unshared, Add to shop in the browser (Find it, Use this w/o price, $33.00)
    + exists/invalid refusals, section + badges, total hidden at 4 / shown at 5, no names in family/admin HTML, filters
    retailer/age/most wished + junk params, money rules (notEnoughMagic, overParentMax, no gate, surprise, other family,
    browser Add → fully funded, alreadyListed), never in partner grid / listPartners / /partners, re-check fresh/retry/
    over/gone/2nd fail + audits + cap/limit 0, /shop flags first + browser re-price, un-share/re-share CAS, most-wished
    exact totals, kill switch off everywhere, Spanish). browser-snap-admin cleanup also removes public listings its
    approvals created.
    Regressions: snap-money 34/34, browser-snap-admin 86/86, browser-snap 61/61, browser-snap-buying 42/42,
    browser-house-store frozen 38 + 2 SKIP and OPEN 42/42, wishlist-engine 22/22, browser-family-wishlist 23/23,
    browser-family-surprise 29/29 (open season via a temp dev-DB wrapper, restored); page audit 280/280 (/shop pages
    audited with no rows); turbo lint/check-types/test 47/47. Builds not run (they break running dev caches).
  - Finish-pass fixes (after the owner pause): a public listing changed under an approval now rolls back as "changed"
    (`FavoriteChanged`) instead of a 500; "Most wished" favorites order uses the public total (< 5 sorts as 0).
  - S6 REVIEW FIXES (8 findings, 7 fixed / 1 merged duplicate):
    - Privacy: catalog `wishedByStages` (partner + surprise grid "Most wished" ORDER) now ignores `surprise: true` rows
      (a no-PIN kid could spot a parent's surprise by the order moving) and floors totals < PHOTO_GIFT_FAVORITE_MIN_COUNT
      to 0 (= publicWishedBy, same rule as Kids' favorites). wished-by.ts aggregate ignores surprise rows too (belt).
    - One product, one slot BOTH ways (engine): the productKey check runs for `favorite || photo`; a favorite add is
      also refused while the child's own APPROVED request for that product is pending_parent / ready_needs_magic.
      `tryAddReady` maps alreadyListed → closes the request `rejected` / reason `already_listed` (new; private copy
      archived, audited, slot freed). `PHOTO_GIFT_QUIET_REJECT_REASONS` [parent_declined, already_listed] = ONE list for
      the parent notes (families/photo-gifts.ts) + daily digest: no "couldn't get it" note. Admin copy EN/ES
      (PhotoGifts.reasons.already_listed, outcomes.rejected).
    - productKey per retailer product id: Walmart /ip/<id>, Target /a-<tcin>, Best Buy /sku/<sku> or /product/<code>,
      LEGO /product/<set> (locale + slug dropped), B&N /ean/<ean> else /w/<id>; Amazon unchanged. Keys of existing
      dev-DB listings made before this keep their old form (no prod data yet: S6 unreleased). Unit cases added.
    - Gift browser: ?retailer= ignored while the switch is off; retailer + category/store/page>1 shows the noResults card
      (`data-testid="no-results"`) instead of a blank; surprise page ignores retailer.
    - Re-check budget: `recheckListing(q, {totalTimeoutMs})` / `runRecheck` cap each fetch at the REMAINING budget, and no
      item starts with < RECHECK_MIN_START_MS (20 s, or half a tiny budget) left: the step can't run past ~90 s.
    - E2E: snap-money.ts Part 3 (+11 → 45/45; switch on + season open in dev DB, both restored): favorite-then-photo →
      alreadyListed + tryAddReady closes already_listed; request-then-favorite refused (pending_parent, ready), allowed
      once closed; most_wished order unchanged by a surprise and by 4 wishers, moves at 5. browser-snap-favorites tag now
      starts with a letter (an all-digit tag would read as a LEGO set number).
    - Verification: turbo lint/check-types/test 47/47; snap-money 45/45 + no leftovers. Browser E2E NOT re-run: on
      this machine Turbopack dev can't spawn its loader node process (panic "exit code 0xc0000142" = Windows DLL-init /
      desktop-heap exhaustion, many processes open); family + admin dev servers 500 on every page. Re-run after a reboot:
      browser-snap-favorites, browser-snap, browser-snap-admin, browser-snap-buying, browser-house-store, page audit.
  - Not built / follow-ups: CSV export of Most wished; the gift page's "already on the list" pre-check is by item id
    (engine refuses by product: the press shows the reason); a deleted public item's Blob picture is left (S7 clean-up).
- **S7 compliance + launch readiness (DONE, branch snap-a-gift; launch list docs/plans/snap-launch-checklist.md):**
  - Legal copy EN+ES (ALL PENDING LAWYER REVIEW, marked in code comments + docs/legal/lawyer-packet.md §5c): /privacy
    section `snap` (Privacy.sections.snap: off until the parent turns it on per child + how to turn it off; cleaned picture
    sent ONCE to Anthropic as service provider, NEVER stored, team never sees it; what is kept; retention
    {days}=PHOTO_GIFT_RETENTION_DAYS; Kids' favorites totals from {min}=PHOTO_GIFT_FAVORITE_MIN_COUNT; no AI text to the
    child) and /terms section `snap` (owner disclosure, banned categories, recall checks, SoS buys + holds + ships in
    December, team-set price, {holdDays}=PHOTO_GIFT_CREDIT_HOLD_DAYS money rule, parent max, equal-value substitute with
    the parent's OK else Magic restored, no cash refunds). Pages pass the constants as ICU values (never hard-coded).
  - Versions: PRIVACY_VERSION + TERMS_VERSION + PARENT_CONSENT_VERSION → "2026-12-05" (history comments in
    @repo/lib/family). The repo has NO forced re-accept for privacy/terms/parent consent (lawyer-packet §1.4 still open),
    so the bump only records the new wording for new families. The ENFORCED re-consent is the snap opt-in:
    PHOTO_GIFTS_CONSENT_VERSION → "snap-2026-12-05b" (parent notice `Snap.parent.consent` now says what is kept, for how
    long ({days}) and Kids' favorites; + link `snap-privacy-link` → /privacy#snap): every S4 opt-in shows "paused, please
    confirm the new notice" until the parent confirms.
  - Data rights: `familyDataExport` KidExport gains `snapAGift {switchedOnAt, noticeVersion, highestPriceCents,
    requests[{sentAt, status, product, brand, category, ageRange, modelNumbers, photoOfAScreen, confidence, aiModel,
    giftName(+Es), retailer, priceCents, exactMatch, reason, closedAt, deleteOn}]}` (scoped by familyId AND kidIds; the
    admin-only buying link is NOT exported) and wishList rows `snapAGift` + `boughtOnlineAt`. /parent/our-data shows a
    per-child "Snap a Gift" block (`snap-data`; only when ever used) with OurData.snap* copy EN/ES.
    Erase (`eraseKidInSession`): never-used private items (any status, not on a remaining wish row) are now DELETED (S5
    archived them); review: a PendingFileDelete note per picture is written IN the same transaction (`eraseKidTx`), then
    `deleteErasedFiles` deletes those Blob files AFTER the commit within a 5 s total budget (kept when another item, e.g.
    the public favorite, still shows the file); the daily job retries what is left. Audit kid.delete
    `privateItemsDeleted`. eraseKid(..., now, deps) / eraseFamily(..., {mode, deleteImage, fileTimeoutMs}) take
    injectable deps (tests only). Public favorites never carry a child/request id (verified by E2E).
  - Clean-up `@repo/families/photo-gift-cleanup` (NEW): `purgePhotoGiftData(now, {limit = PHOTO_GIFT_PURGE_PER_RUN 200,
    kidIds?, deleteImage?})`: (a) ADDED requests whose wish row is delivered / removed / unfunded / gone ($lookup, so
    waiting ones are never rescanned) get purgeAt = deliveredAt (or now) + 30 d; (b) closed requests without purgeAt get
    one from closedAt; (c) rows past purgeAt deleted (backup for the TTL index `purgeAt_1`, which exists); (d) ARCHIVED
    private items with a picture and no wish row: Blob file deleted FIRST (unless another item uses it → only un-linked),
    then `$unset photo` with compare-and-set; a failed delete keeps the link for tomorrow. Every step audited
    `photo_gift.purge` (system, ids + step only; admin label EN/ES). (Review: + step 4 request-gone items deleted /
    scrubbed, step 5 erased children's files via PendingFileDelete, time budget; see "S7 review fixes" below;
    `deletePicturesNoItemUses` was replaced by `flushPendingFileDeletes`.) Money cron step 5b after the address purge (`snapPurge` in the result; picture failures → photoFailed = loud).
    Family app now needs BLOB_READ_WRITE_TOKEN (same Blob store as admin): .env.example + checklist.
  - Offline eval: `scripts/eval/snap-eval.ts` + docs/plans/snap-eval.md. Default = self-test with the fake client (no
    network; deliberate miss proves the table); `--live` only with ANTHROPIC_API_KEY and never in CI: photos from the
    git-ignored `eval/snap-photos/` + manifest.json (Zod), the app's exact path (browser-style shrink → processVisionPhoto →
    identifyProduct with the PINNED real client via `visionClient({ ANTHROPIC_API_KEY })`), confusion table, UNSAFE
    accepted count (exit 1 if > 0), max_tokens check (counting client wrapper: stop reasons + peak output tokens). Not
    in any test script. NOT run live.
  - Launch checklist docs/plans/snap-launch-checklist.md (linked from docs/checklists/launch-checklist.md and
    PRODUCTION-SETUP §8): Vercel env per project, Anthropic Console (spend limit, web search, ZDR/DPA), prod
    db:sync-indexes then db:seed-house-store, lawyer, Spanish review, Amazon Business, eval + live test + max_tokens,
    kill switch LAST, and the OPEN product question (oldest-first funding leaves spare backed Magic ~0: keep / photo gift
    priority / parent top-up).
  - Security review of 76f82a5^..HEAD: every admin action/page requireRole admin; family snap actions requireParent (+ PIN
    for parent ones) + Zod + ownership in the service; no unwrapped query operators outside aggregations; logs carry
    error class/status/counts only; fake vision only when NODE_ENV != production AND not Vercel AND SOS_FAKE_VISION=1;
    SSRF fence (exact-host allowlist, manual redirects re-checked, byte cap, timeout); Anthropic gets only the re-encoded
    JPEG / product words / an allowlisted product link; admin queue shows age not names. Real gaps found and fixed (all
    in S7 scope): export lacked photo requests + the opt-in record; erase left private items pointing at the erased
    child + their picture files; added requests (admin buying link) were never purged; archived items' picture files
    were never deleted; family project had no Blob token for deletes.
  - E2E `scripts/e2e/browser-snap-privacy.ts <familyUrl>` (family :3010; season NOT opened: nothing needs it; switch on in
    the dev DB, restored; fixture items in a made-up store id; injected Blob deleter): 51/51 (legal sections EN+ES +
    versions, export fields + JSON download + page EN/ES, parent notice wording + link + stale S4 opt-in, TTL index
    present, limit 0, every purge rule + audits + failed delete retried + idempotent + 31 days later, erase deletes
    requests + private items + unused file, keeps shared file + locked gift's item, public favorite has no child link).
    Regressions: browser-snap 61/61, browser-family-our-data 12/12, browser-family-erase 31 PASS + 1 env FAIL (needs the
    family dev server's console log for the email check; its private-item check now expects DELETED); turbo
    lint/check-types/test 47/47. Page audit + builds NOT run (the main session runs builds; dev caches).
  - **S7 review fixes (6 findings, all confirmed, all fixed):**
    - The request's COPY on the private item outlived the request (privacy policy promised retailer / link / price /
      seller picture gone 30 days after close or delivery). Clean-up step 4 (`purgePhotoGiftData`): private items whose
      `photoRequestId` request is GONE and with no unfinished wish row (`$elemMatch $nin` delivered/removed/unfunded):
      on NO wish row → DELETED (file first); behind a finished gift → SCRUBBED ($unset photo, retailer, productUrl,
      productKey, ageGrade, photoRequestId; status archived; name/nameEs/priceCents/privateForKidId kept = gift
      history). Removing `photoRequestId` is the "done" marker (never re-scanned). No row can appear meanwhile: the
      engine's photo gate needs the deleted request. Audits `item_deleted` / `item_scrubbed` (+ `picture` outcome).
      Policy wording EN+ES now says the buying details go with the request and the gift's name + price stay in the
      gift history → PRIVACY_VERSION + PARENT_CONSENT_VERSION "2026-12-05b" (snap opt-in notice unchanged:
      `snap-2026-12-05b`). Lawyer packet §5c updated.
    - Erase lost the file reference when the post-commit Blob delete failed. NEW model `PendingFileDelete` (@repo/db;
      _id = the deleted item's id, pathname, folder "items", ownerId = store, kidId = erased child for scoped test runs,
      attempts, lastTriedAt): written IN the erase transaction; `flushPendingFileDeletes(scope, deps, {limit, budgetMs,
      clock})` (photo-gift-cleanup) removes a note only once the file is gone / another item shows it / the path is
      foreign. Erase flushes its own notes after the commit (`deleteErasedFiles`, PHOTO_GIFT_ERASE_FILE_BUDGET_MS 5 s
      TOTAL; eraseFamily: one budget for all children); the cron's step 5 retries the rest (`erasedFiles` in the result;
      failures → photoFailed = loud). `deletePicturesNoItemUses` REMOVED (replaced).
    - Unbounded Blob time (del() retries ~10x with exponential backoff): `deletePublicImage(path, owner, {signal})`
      passes `abortSignal`; `deleteWithDeadline` RACES a timer (the SDK only checks the signal when a retry starts) =
      min(PHOTO_GIFT_FILE_DELETE_TIMEOUT_MS 10 s, budget left); picture steps share PHOTO_GIFT_PURGE_BUDGET_MS 60 s
      (`incomplete: true` = tomorrow continues, not a failure). A file that failed in step 4 is not retried by step 3
      in the same run. DeleteImage now gets `{signal}`; CleanupDeps `fileTimeoutMs` (tests).
    - Foreign path (outside the store folder) was counted + audited as "deleted": now `pictures.foreign` /
      `erasedFiles.foreign`, audit `picture_unlinked_foreign_path` / `erased_item_picture_foreign_path` WITH the path
      (for a human), loud once in the cron. Admin audit label EN/ES mentions gift items.
    - E2E browser-snap-privacy 68/68 (+17: delete/scrub/untouched/request-alive, foreign, budget 0, hung Blob aborted at
      its deadline, erase with failing + hung Blob keeps notes, job deletes them; r1's past purge date now set right
      before the purge run: the real TTL monitor raced the old fixture). browser-family-erase 32/32 (email check passes
      with the dev server's log file: the earlier FAIL was the environment), browser-family-deliver-then-delete 24/24,
      browser-family-our-data 12/12, browser-snap 61/61, browser-snap-admin 86/86, browser-snap-favorites 81/81,
      snap-money 45/45, turbo 47/47. E2E servers MUST run with SOS_FAKE_VISION=1 (without it the dev servers call the
      real Anthropic API).

## Deed helpers (plan docs/plans/deed-helpers.md, owner 2026-12-09; local branch deed-helpers)
Trusted helpers POST good deeds for a family's kids; strangers holding a kid's QR/shared link ASK for one. The PARENT
approves every one before a child sees it; the place (`where`) and a requester's contacts are parent-only, ever.
- **H0 docs (DONE, a6b3160):** plan + owner answers, lawyer packet items.
- **H1 core (DONE):**
  - Pure rules, CLIENT-SAFE: `@repo/lib/deed-offers` = statuses (unconfirmed | pending_parent | approved | declined |
    done | expired | cancelled), sources (helper | public), day parts, helper statuses, THE state machine
    (`OFFER_MOVES`/`canMoveOffer`), dates (`whenProblem` today..close and <= 60 days ahead, `offerExpiresAt` = 30 days
    after the day or the season close, `offerPurgeAt` +90 days, `requestConfirmCutoff` 48 h), Zod
    (`helperOfferInputSchema`, `publicRequestInputSchema` strict: kid comes from the link, `agree` tick required,
    phone via toUsE164; `offerDecisionSchema`). Lives in lib because @repo/db needs the enums and can't import deeds.
  - Limits in @repo/lib/limits: MAX_HELPERS_PER_FAMILY 20, DEED_OFFERS_PER_HELPER_PER_DAY 5, DEED_REQUESTS_PER_KID_PER_DAY
    5, DEED_REQUESTS_PER_EMAIL_PER_DAY 3, DEED_OFFER_EXPIRY_DAYS 30, DEED_OFFER_MAX_DAYS_AHEAD 60, DEED_OFFER_PURGE_DAYS 90,
    DEED_REQUEST_CONFIRM_HOURS 48, text maxima (280 / where 120 / helper name 40 / requester name 60), DEED_OFFER_MAX_KIDS.
  - Models: `DeedOffer` (packages/db/src/models/deed-offer.ts): `where` + `requester{name,email,phoneE164}` are
    **select:false**; conditional required (helperId for helper, requester for public, deedTypeId or customText);
    `expiresAt` stored at creation; TTL `purgeAt`; indexes parent queue {familyId,status,createdAt}, kid board
    {kidIds,status,expiresAt}, expiry {status,expiresAt}, helper cap {helperId,createdAt}, email cap {requester.email,createdAt}.
    `FamilyHelper` (family-helper.ts): displayName, email (lower-cased), status invited|active|off, linkVersion (>= 1,
    bump kills old links), kidIds (allowed kids), acceptedAt/offAt; unique {familyId,email}. Engine for helpers = H2.
  - Audit: deed_offer.create / confirm_email / decide / done / expire, helper.invite / accept / off; targetTypes
    deed_offer, family_helper; admin labels EN+ES. Details = ids + statuses only (never place, text or contacts).
  - Engine `@repo/deeds/offers`: createHelperOffer(resolvedHelper, raw) (allowed kids of THAT helper + same family +
    registered; season open|frozen like recordDeed; re-checks helper active + linkVersion + allowed kids (`$all`) INSIDE the tx under lock
    `helper-offers:<id>`; daily cap), createPublicRequest(kidToken, raw) (kid via `kidForDonationToken`, exported from
    donate.ts = ONE /k/ lookup; status unconfirmed; caps per kid + per email under lock `kid-requests:<kidId>`; returns
    {offerId, email, locale} for H3's confirm email), confirmRequestEmail(offerId, email) (unconfirmed → pending_parent
    within 48 h; returns familyId to notify), parentDecideOffer(parent, id, "yes"|"no") (CAS filter
    `decideOfferFilter` = own family + pending_parent + not expired), listParentQueue (the ONLY read of where/requester;
    `.select("+where +requester …")`), listKidBoard(parent, kidId) (approved, `KID_BOARD_FIELDS` fixed list +
    `toKidBoardRow` copies only id/deed/from/when; public requester = "a neighbor"), linkOfferToDeed(session, offerId,
    deedId, {familyId, kidId, actorUserId}) for H4 (approved → done, call inside recordDeed's tx), expireOffers(now)
    (open offers past expiresAt / older season / unconfirmed > 48 h, or ALL open once the season stops taking deeds;
    per-row CAS + audit; 60 s wall-clock budget → `incomplete`, the rest tomorrow; also deletes closed rows past purgeAt
    as TTL backup).
    Note: listKidBoard takes the PARENT (family scoping, like listKidDeeds), not just a kid id.
  - Parent UI: /parent card "Good-deed offers waiting" (data-testid deed-offers; rows deed-offer, buttons offer-yes /
    offer-no): `offer-row.tsx` + `offer-actions.ts` decideOfferAction (unlockedParentOrNull → Zod → parentDecideOffer
    → refresh). Copy `DeedOffers.parent` EN+ES (ES uses "tú" like the rest of the parent area). Hidden when empty.
  - Cron: money job step `deedOffers` (AFTER the money steps, next to the snap purge, so it never delays the Jan 1
    reset or the wish-list lock); a failed row makes the job loud until fixed.
  - Review fixes (H1): allowed kids re-read inside the tx; expiry time budget + later cron position; text fields also
    refuse C1 controls + bidi marks (`UNSAFE_TEXT_RE` in @repo/lib/deed-offers).
  - Tests: lib deed-offers (5), deeds offers (4: CAS filter double decide / wrong family / wrong status / expired,
    kid-board projection), db models (+2). E2E `scripts/e2e/deed-offers.ts` (service level, *_dev only, opens the
    season only if needed and restores it): 44/44. turbo lint/check-types/test 47/47.
  - Left for later slices: erase/export of offers + helpers (H5; erasing a kid today leaves its offers until they expire
    and purge), `Kid.publicAsks` check in createPublicRequest (H4), honeypot + per-visitor limit (done in H3). (H2 switch-off
    now cancels that helper's open offers: done in H2.)
- **H2 helpers (DONE, branch deed-helpers):**
  - Service `@repo/deeds/helpers` (ONE place for helper rules): parent side `listHelpers`, `inviteHelper(parent, raw,
    {origin, locale})` (Zod `helperInviteInputSchema` in @repo/lib/deed-offers; email OPTIONAL = invite by text; same
    email reuses its row, active = "alreadyHelper"; cap MAX_HELPERS_PER_FAMILY counts invited+active under lock
    `family-helpers:<fid>`; audit helper.invite), `reissueInvite` ("New invite link"), `switchHelperOff`, `switchHelperOn`
    (accepted before → active with a NEW linkVersion + link, emailed; never accepted → invited + new invite),
    `setHelperKids` (audit helper.kids). Switch off = `switchOffInSession` (ALSO the helper's own `helperStepDown`):
    takes `helper-offers:<id>` (the lock createHelperOffer uses), CAS `helperOffFilter` invited|active → off,
    linkVersion+1, link hash unset, invite tokens used, every pending_parent/approved offer → cancelled with its own
    audit `deed_offer.cancel`, then `helper.off` {by, cancelled}. Public side `peekHelperInvite` (GET, never consumes),
    `acceptHelperInvite` (token consumed INSIDE the tx like acceptRepInvite; invited → active CAS; 11000 = "emailTaken"
    and the link still works), `resolveHelperLink` (hash lookup + constant-time recompute from the CURRENT linkVersion),
    `getHelperPage` (display names only, own offers only, no `where`), `postHelperOffer` (re-resolves the link, H1
    createHelperOffer, then `notifyOfferWaiting`).
  - Personal link token: `helperToken(id, version)` in qr.ts = HMAC(DEED_QR_KEY, "helper|id|version"); stored hash
    `FamilyHelper.linkTokenHash` (select:false, partial unique). FamilyHelper.email now OPTIONAL (+ `invitedBy`
    email|text); the {familyId,email} unique index is PARTIAL (rows with an email) - run db:sync-indexes after deploy.
  - ActionToken purpose `invite_helper` (7 days) with new `familyId` + `helperId`; `email` required for every OTHER
    purpose (typed as string everywhere else via ActionTokenDoc). `createActionToken`/`cancelOtherTokens` scope helper
    invites by helperId.
  - News: `subscribeProvenEmail` (@repo/auth/news) for an address proven by OUR emailed link (shares `confirmedUpdate`
    with confirmNews; skips a forgetAt row); typed address → `sendNewsConfirm(..., "helper", ..., consentVersion)`.
    New NewsSource "helper" (admin dashboard counts it), `HELPER_NEWS_CONSENT_VERSION` "2026-12-09-helper" (@repo/lib/news).
  - Parent email `notifyOfferWaiting(familyId, offerId)` in `@repo/deeds/offer-notify` (H3 reuses it): notify kind
    `requests` (NOTIFY_KINDS, default on, unsubscribe scope), at most 1 per family per hour, no offer text in it.
  - Emails (packages/email): `inviteHelper` {link, helperName} (what a helper does, approval, tips optional, only text =
    pay-later on request, STOP, how to stop; no family/child names), `helperLink`, `deedOfferWaiting` (opt-out links).
  - Pages (family): `/parent/helpers` (PIN, safeNext; actions.ts inviteHelperAction/helperAction, helper-forms.tsx
    InviteForm/HelperRow/`SharePanel` = sms:?&body= link + Web Share + copy; we never text invites), link from /parent;
    `/helper/accept?token=` (peek on GET, POST accepts; news box PRE-TICKED with the owner's disclosure, untickable);
    `/h/[token]` (noindex, no-referrer, publicLimit, honeypot; post form, own offers + status, "Stop being a helper";
    thanks/tip + pay-later on done offers: done in H4). /parent/notifications shows "Good-deed offers".
  - Audit: deed_offer.cancel, helper.on, helper.kids (admin labels EN+ES).
  - Tests: deeds helpers.test (7: token versioning/label/key, off filter, cancellable statuses, junk link, invite Zod),
    email render (+1), db models (+1), families notifications (requests default on). E2E
    `scripts/e2e/browser-deed-helpers.ts` 32/32 (dev server log for emails; syncs the 2 changed indexes on *_dev).
    H1 `scripts/e2e/deed-offers.ts` 44/44. Page audit list gained /parent/helpers + /helper/accept (not run in H2).
  - Review fixes (H2): an EMAILED invite's link is never returned to the parent (invite, "New invite link", switch
    back on): accepting it is the news double-opt-in proof, so only that inbox may hold it (`isEmailedInvite` = token
    carries the address; text invites only return `link`). Caps: `HELPER_LINKS_PER_FAMILY_PER_DAY` 20 (invite / new
    link / switch on, error "rateLimited") and `HELPER_INVITE_EMAILS_PER_ADDRESS_PER_DAY` 3 (across families; over =
    not sent, parent sees "emailFailed"), so a parent account can't mail-bomb an address with its typed name. Browser
    E2E 34/34 (+ link-not-shown + reissue cancels the older link).
  - (Was open: the waiting-offers line in the parent's DAILY DIGEST. DONE in H3, see below.)
- **H3 public requests (DONE, branch deed-helpers):**
  - Service `@repo/deeds/requests` (the flow around the H1 engine): `requestFormFor(kidToken, locale)` (null = link
    can't take requests, incl. H4 publicAsks off; `canAsk` = season open|frozen), pure `publicRequestFromForm` (form →
    engine shape, only reshapes) + `visibleOutcome` (dailyLimit answers like success = no enumeration),
    `submitPublicRequest` (createPublicRequest → ActionToken `deed_request_confirm` with `{cancelOlder:false}` → email;
    mail failure voids the token), `confirmDeedRequest(rawToken)` (token used + `confirmRequestInSession` in ONE tx;
    a failed confirm aborts so nothing changes; after commit `notifyOfferWaiting` + news via `subscribeProvenEmail`
    source "requester" with the version stored on the offer).
  - `@repo/deeds/request-notify`: `sendRequestConfirmEmail` + `notifyRequesterDecision(offerId, yes|no)` (called by
    H1 `parentDecideOffer` after commit for source public; reads `+requester` for the requester's OWN email only;
    idempotency `deed-request-confirm/<id>`, `deed-request-decision/<id>`; never throws).
  - offers.ts: `offerFormOptions(locale)` = THE deed catalog + date range + open flag for any "describe a deed" form
    (helpers.ts getHelperPage now uses it too); `confirmRequestInSession` (H1 `confirmRequestEmail` wraps it);
    createPublicRequest records `newsConsentVersion` when the box was ticked (DeedOffer field, audit `news` bool).
  - lib: `publicRequestInputSchema` gained `adult: true` (required "I'm 18 or older", like the news form) and optional
    `news`; `REQUESTER_NEWS_CONSENT_VERSION` "2026-12-09-requester" (@repo/lib/news).
  - db/auth: ActionToken purpose `deed_request_confirm` (+ `offerId`; TTL = DEED_REQUEST_CONFIRM_HOURS, same constant
    as requestConfirmCutoff; cancelOtherTokens scopes it by offerId); newsSource/NEWS_SOURCES + "requester"; admin
    dashboard news tile "Asked for a good deed".
  - Emails: `deedRequestConfirm` / `deedRequestYes` / `deedRequestNo` take ONLY `{link}` (no typed text, no family,
    child or place: anti spam-relay + privacy). Digest: `digestLines(locale, rows, { offersWaiting })` family line;
    `sendFamilyDigests` reads offers that STARTED waiting in the window (helper createdAt / public emailConfirmedAt),
    line = all currently waiting; only when the summary is on AND notify "requests" is on.
  - Pages (family): `/k/[token]` section "Ask for a good deed" (`request-form.tsx`, `request-actions.ts`
    askDeedAction: publicLimit "deed-request" 10/15 min, honeypot → same "sent", 1.5 s floor). Tip form untouched.
    `/ask/confirm?token=` (GET shows a button only; POST confirms; noindex, no-referrer). Shared fields component
    `apps/family/components/offer-details-fields.tsx` (`OfferDetailsFields` + `HoneypotField`; the /h/ helper form
    uses it too). Messages `DeedRequest` EN+ES. Page audit list + /ask/confirm (audit not run in H3).
  - Tests: deeds requests.test (4), email render (+1), db models (+1), lib deed-offers (adult/news). turbo 47/47.
    E2E `scripts/e2e/browser-deed-requests.ts` 35/35 (resets its own per-visitor counter on *_dev; opens the season
    only for the tip check and restores it). Regressions: deed-offers 44/44, browser-deed-helpers 34/34.
  - Decisions: confirm path `/ask/confirm` (not under /k/: the link must not carry the child's token); daily caps are
    silent (the visitor can't learn whether an address asked today), a known trade-off: a real person over a cap is
    told "check your email" and gets nothing. ~~Per-kid cap counts unconfirmed requests too~~ CHANGED in review (below).
  - Review fixes (H3): the per-kid cap (DEED_REQUESTS_PER_KID_PER_DAY) now counts only CONFIRMED requests
    (`emailConfirmedAt` today, helper `confirmedTodayForKid` in offers.ts): 5 junk requests from made-up addresses
    could block a child's real asks for a whole day (denial of service against a family). Checked at create (silent,
    saves a useless link) AND at the confirm click under the same `kid-requests:<kidId>` lock
    (`confirmRequestInSession` returns "dailyLimit"; `confirmDeedRequest` → `{ok:false, reason:"busy"}`, the tx aborts
    so the link stays usable; /ask/confirm shows `DeedRequest.confirm.busy` EN+ES). Per-email cap still counts all
    requests (it bounds confirm emails to one inbox); per-visitor limit unchanged. Tests: turbo 47/47 (281 unit),
    deed-offers 44/44, browser-deed-requests 38/38 (junk-doesn't-block, confirm up to cap, "busy" keeps link unused,
    silent create past cap), browser-deed-helpers 34/34.
- **H4 board + finish + share (DONE, branch deed-helpers):**
  - Kid board: `/kids/[id]` (no PIN) card "Good deeds you can do" (`data-testid kid-board`, rows `kid-board-row` data-id)
    = H1 `listKidBoard` (approved, unexpired; fixed field list: deed, "From <helper>" / "From a neighbor", when; never
    where/contacts/requester name). Hidden when empty. Copy `DeedOffers.board` EN+ES.
  - Record from an offer: `recordDeed(parent, kidId, { offerId })` (deeds.ts; RecordInput gained the offer branch,
    error `offerUnavailable`). Early read (approved, own family, names the kid, unexpired; content fields only) →
    pure `deedFieldsFromOffer` (catalog type, or "Other" text with customReview "pending" = shown at once like a
    parent's Other text, the parent's Yes is the approval; admin spot-check optional; `suggestedPreset` tip; offerId) → in the SAME tx after Deed.create: H1 `linkOfferToDeed`
    (CAS `linkOfferFilter` = own family + kid + approved + unexpired; audit deed_offer.done); false → throw
    `OfferTaken` → whole tx aborts (no deed without its offer, no offer done twice). A catalog type switched off since
    approval is still recorded (the parent approved exactly that). After commit, source public →
    `notifyRequesterDeedDone` (request-notify.ts). Deed model: `offerId`, `suggestedTipCents` (no new index:
    the CAS is the guarantee). Deed form `/kids/[id]/deed` (PIN): fieldset "From an offer" (`data-testid from-offer`,
    radio value `offer:<id>`, parsed by `offerChoice` in @repo/deeds/schemas; only the id comes from the browser).
  - Thanks/tip for the asker: `getPublicDeed` open view gained `suggestedTipCents` (only a current preset);
    `/d/` QrActions + PayLaterSection take `suggestedCents` (AmountPicker initial) + line `Qr.suggestedTip`
    ("Suggested by the person who asked ($X). Tips are never required, and saying thank you is free."; testid
    `suggested-tip`). Helper: `getHelperPage` rows gained `thanks {token, open}` for DONE offers (own offers only,
    family-scoped Deed read); `/h/` row (data-id) shows "Say thanks / Tip" → `/d/<deedToken>` and, while giving is
    open, the EXISTING `PayLaterSection` (imported from d/[token], its payLaterAction + startPayLater; consent box
    unticked, the helper types their own number, registered text unchanged). Public requester: email template
    `deedOfferDone` {link} only (EN/ES, requester locale, idempotency `deed-offer-done/<offerId>`, no ignore line).
    SAME single-use /d/ token as the child's QR: whoever thanks/pays first confirms; others see "already used".
  - Sharing: `Kid.publicAsks` (default true; read ONLY via `publicAsksOn` in @repo/lib/deed-offers: missing = ON).
    `KidRow.publicAsks` (@repo/families/kids). Parent switch: `setPublicAsks(parent, kidId, on)` in
    @repo/deeds/requests (own family, CAS on the old value, idempotent, audit `kid.public_asks` {on}; admin label EN+ES)
    via `parent/sharing-actions.ts` publicAsksAction (unlockedParentOrNull + Zod) + `parent/kids/[id]/sharing-form.tsx`
    (card `sharing-card`, registered kids only, note "Turn this off if it isn't right for your child's age."). OFF →
    requestFormFor null (no ask form), createPublicRequest "notFound", `confirmRequestInSession` null (kid re-read
    in the tx); tip on /k/ unchanged. Kid page Share: `apps/family/components/share-link-button.tsx`
    `ShareLinkButton` (Web Share {title,text,url} after hydration, else "Copy link"; display name only), shown only
    when publicAsks. /k/ metadata = title only ("A Christmas gift"), so previews stay the layout's generic brand card.
  - Tests: lib deed-offers (+2: publicAsksOn, suggestedPreset), deeds offers (+2: linkOfferFilter CAS,
    deedFieldsFromOffer never carries place/contacts), qr.test (offerChoice), email render (deedOfferDone). turbo 47/47.
    E2E `scripts/e2e/browser-deed-board.ts` 34/34 (frozen checks, then opens the season in the dev DB for tip/pay-later
    and restores it). Regressions: deed-offers 44/44, browser-deed-helpers 34/34, browser-deed-requests 38/38.
    No new pages (page audit list unchanged).
- **H5 compliance (DONE, branch deed-helpers):**
  - Legal: Privacy + Terms section `helpers` ("Good-deed helpers and requests", EN+ES, after `snap`; PENDING LAWYER
    §5d). Privacy ICU values {confirmHours} {purgeDays} {helperDays} come from limits.ts. Privacy `news` names helpers
    + people who ask. PRIVACY / TERMS / PARENT_CONSENT versions all `2026-12-09` (no forced re-accept, as S7).
  - Shared names: `DEED_HELPER_LOCKS` {kidRequests, helperOffers, familyHelpers} in @repo/lib/deed-offers (families
    can't import @repo/deeds, and erase must take the SAME locks as the engine). `looksLinkLike` refuses web/email
    addresses in a helper's display name (it is printed in the invite email to a parent-typed address).
  - Export (@repo/families/data-export): `goodDeedHelpers` (name, email, status, invitedBy, children first names, invited/accepted,
    switchedOffAt, deleteOn = offAt + FAMILY_HELPER_PURGE_DAYS), `goodDeedOffers` via pure `offerForExport` (no ids;
    requester only for CONFIRMED public requests), `unconfirmedRequests` = count only (pure `offerReachedParent`:
    a stranger's never-confirmed details are not the family's data), per child `goodDeedRequestsOn`, deeds
    `fromOffer` + `suggestedTipCents`. `/parent/our-data` card `helpers-data` (+ list `offers-data`), per-child
    "Good-deed requests through the link" row, and the missing `OurData.emailKinds.requests` label (H2 bug) EN+ES.
  - Erase child (erase.ts): `prepareKidOfferLocks` (outside tx) → in `eraseKidInSession` after the deed lock:
    `eraseKidOffersInSession` = offers naming ONLY that child deleted (+ their deed_request_confirm tokens), the id
    `$pull`ed from other offers and from helpers' kidIds; counts on the kid.delete audit.
    Erase family: `prepareFamilyHelperLocks` + `eraseFamilyHelpersInSession` in BOTH final txs (deliverFirst + now):
    every FamilyHelper + DeedOffer row and their invite_helper / deed_request_confirm tokens deleted (tokens deleted,
    not marked used); helpersDeleted/offersDeleted on family.delete. Helper/requester NEWS rows are kept (their own
    double-opt-in consent, not family data; one-click unsubscribe) - comment in erase.ts.
  - Purge: `expireOffers` now also runs `purgeOffHelpers` (shares the time budget): FamilyHelper status off for
    FAMILY_HELPER_PURGE_DAYS (90), oldest first, FAMILY_HELPER_PURGE_PER_RUN (200), skipped while an open offer
    exists, CAS deleteOne on {status off, offAt}, invite_helper tokens deleted, audit `helper.purge` {days} (admin
    label EN+ES). Pure `offHelperPurgeFilter(now)`. Result gains `helpersPurged`. New indexes: FamilyHelper
    `{offAt:1}` partial status off; ActionToken `{offerId:1}` partial (run `npm run db:sync-indexes` in prod).
    Verified: every close path sets purgeAt (declined, done, expired, cancelled); TTL purgeAt_1 expireAfterSeconds 0;
    ActionToken TTL expiresAt + 30 d covers invite (7 d) + confirm (48 h) links.
  - Security sweep fixes: createPublicRequest re-checks the kid (not archived/erased) inside the tx after the lock;
    inviteHelper re-checks the family (no deletion requested) inside the tx; switchHelperOn's re-sent link email is
    capped per address per day (same key as invites) and has idempotency `helper-link/<id>/<version>`.
  - Tests: lib `deed-privacy.test.ts` (LINK_LIKE_RE, lock names), families `deed-export.test.ts`
    (offerReachedParent, offerForExport keys + no ids, unconfirmed requester never copied), deeds offers
    (+1 offHelperPurgeFilter). turbo lint/check-types/test 47/47. E2E `scripts/e2e/browser-deed-privacy.ts` 57/57
    (legal EN/ES, export, data page EN/ES + JSON, close paths, purge x2, erase child, erase family incl. an orphan
    offer only the family step can catch, requester news kept). Regressions: browser-snap-privacy 68/68 (version
    checks now ">="), browser-family-our-data 12/12, deed-offers 44/44, browser-deed-requests 38/38,
    browser-deed-helpers 34/34. No new pages.
  - Review fixes (H5): (1) helper accept page has a REQUIRED unticked "I'm 18 or older and agree to the Terms of
    Service and the Privacy Policy" box (links, `Helpers.accept.adult` + `errors.adult` EN+ES); the action maps
    `adult`, `acceptHelperInvite(raw, {email, news, adult})` refuses false (`error: "adult"`) before anything is
    used/saved/subscribed; audit helper.accept `adult: true`. (2) `FamilyHelper.offBy` ("parent" | "helper") set
    by `switchOffInSession`; `switchHelperOn` with offBy "helper" → mode "invited" (acceptedAt cleared: a person's
    own stop can't be undone by the parent), offBy cleared on any switch-on / re-invite; audit helper.on
    `selfStopped`. (3) Export reads only offers that reached the parent IN THE QUERY (`$or` source≠public |
    emailConfirmedAt≠null, trusted()) + `countDocuments` for `unconfirmedRequests` (a stranger can't swell the
    export with unconfirmed junk); `offerReachedParent` kept as belt and braces. (4) `looksLinkLike(s)` (NFKC, then
    `LINK_LIKE_RE` = scheme:// | www. | @ | letter/digit + dot/。 + 2+ letters: ANY ending) replaces the ending list.
    Tests: lib deed-privacy +1 (endings, fullwidth, IDN, more real names); E2E privacy +1 (the export's DeedOffer
    find captured via mongoose debug excludes the unconfirmed row), helpers +5 (18+ box shown/links, server refusal
    with nothing saved, email kept, offBy parent/helper, self-stopped switch-on → invited).
- **Parent approval counts (owner 2026-12-09, "parents approve good deeds, admin won't be able to keep up"):** parents
  approve everything that decides whether a deed happens; admins are never a gate. "Other" deed text (a parent's own,
  or copied from a helper's/requester's offer the parent said Yes to) is SHOWN on `/d/` at once. THE rule:
  `otherTextShown(review, parentOk)` (@repo/deeds/public, pure, unit test `packages/deeds/test/public.test.ts`): "pending"
  (shown, not spot-checked) | "approved" (admin: "Looks fine") → shown; "rejected" (admin: "Hide") or a missing/unknown
  value → "A good deed" (fail closed). Stored values, CAS + audit `deed.text_review`, `listPendingTexts` filter (still
  usable QR) and dashboard count unchanged. Admin `/moderation`: deed rows say "Looks fine" / "Hide" (`Moderation.looksFine`,
  `deedTextsIntro` EN+ES: ALREADY SHOWN, optional, Hide removes at once); nicknames still Approve/Hide (still a gate).
  Family: deed form hint `Kid.otherHint` ("Shown to the person your child helped. Don't include addresses or last
  names." EN+ES); parent Yes/No row gets `DeedOffers.parent.otherShown` when `ParentQueueRow.otherText` (OfferRow
  `notes[]`). Legal copy: no change (Privacy/Terms never claimed an admin review of deed text). E2E: browser-qr-page
  28/28 (dev servers; season opened in dev DB only for the tip steps, restored; `open()` now waits for streamed
  content), browser-admin-moderation 15/15, browser-family-deeds 19/19, browser-deed-board 34/34,
  browser-deed-requests 39/39; turbo 47/47 (296 unit).
  **Review fixes:** (1) transition: new "Other" texts carry `Deed.customParentOk: true` (both paths in deeds.ts:
  parent's own + `deedFieldsFromOffer`); `otherTextShown(review, parentOk)` now lives in `packages/deeds/src/other-text.ts`
  (re-exported from public.ts; tiny so the admin app doesn't load payment code): "approved" → shown; "pending" → shown
  ONLY with customParentOk; else hidden. Older "pending" rows (typed when the form promised "our team approves it")
  keep that promise: hidden until an admin Approves; /moderation marks them "Not shown yet" (`Moderation.notShownYet`,
  button says Approve). No migration/deploy step: QRs last DEED_QR_DAYS. (2) "Looks fine" is no longer final: Hide CAS
  allows "pending" OR "approved" (`deedTextReviewableFrom`, since renamed `reviewableFrom` (nicknames share it), unit test `moderation.test.ts`; Approve still only from
  "pending", hidden stays hidden), audit details gain `from`; new "Checked, still shown" list (`listCheckedTexts`,
  approved + live QR, Hide only, `checked-list`); lists say when they hit `MODERATION_LIST_LIMIT` (100,
  `Moderation.moreWaiting`). E2E: browser-qr-page 29/29 (+older text hidden), browser-admin-moderation 23/23 (+Hide
  after Looks fine with audit from=approved, older text marked + Approve shows it), family-deeds 19/19 and deed-board
  34/34 (now also assert customParentOk), deed-offers 44/44.
  **Nicknames too (owner 2026-12-09, "yes parents approve nicknames too"):** same pattern for the family nickname.
  THE rules in `packages/deeds/src/other-text.ts` (package export `@repo/deeds/other-text`, re-exported by public.ts):
  `aliasShown(review, parentOk)` (same truth table as otherTextShown, kept separate on purpose) and
  `publicFamilyAlias(fam)` (switch on + non-empty + aliasShown; moved here from public.ts) + `PUBLIC_ALIAS_FIELDS` (the
  select for /d/ public.ts, /k/ donate.ts, /h/ helpers.ts). New `Family.aliasParentOk` (Boolean): `setFamilyAlias`
  (settings.ts, pure `aliasUpdate`) sets pending + aliasParentOk on a CHANGED text; same text = review untouched (an
  admin-hidden one stays hidden; an older pending one keeps waiting); clear = $unset alias/aliasReview/aliasParentOk.
  Older pending nicknames (no flag) were promised "Waiting for a quick check by our team": hidden until an admin
  Approves (they don't expire like QR codes). Stricter SERVER checks (no human check first): `nicknameProblem` +
  `NICKNAME_MAX`/`NICKNAME_MAX_DIGITS` in @repo/families/schemas (UNSAFE_TEXT_RE → aliasChars; looksLinkLike after
  removing \p{Cf} → aliasLink; > 6 digits → aliasNumber), in familyAliasSchema AND again in setFamilyAlias
  (`error: "invalid"`); messages `Parent.errors.alias*` EN+ES (parent-forms `PARENT_FIELD_CODES`). Parent note
  (`aliasNoteKey`, parent/page.tsx, data-testid alias-note): `aliasShownNow` (on + shown) | `aliasPending` (older, waiting)
  | `aliasRejected` ("Our team hid this nickname"). Admin /moderation: nickname rows "Looks fine"/"Hide"
  (`Moderation.aliasesIntro` EN+ES: ALREADY SHOWN, optional), older ones `aliasNotShownYet` ("Waiting for you") +
  Approve; new list "Nicknames checked, still shown" (`listCheckedAliases`: approved + switched on, Hide only,
  `alias-checked-list`). `reviewAlias(admin, id, decision, seenAlias)`: CAS on `reviewableFrom(decision)` (renamed from
  deedTextReviewableFrom, one rule for both) AND on the text the admin saw (a parent may change it meanwhile; the action
  requires `seen`), audit `family.alias_review` details { decision, from } (never the text). Dashboard count unchanged
  (pending). Data export `family.aliasParentApproved`; our-data "shown publicly" now uses publicFamilyAlias. Legal copy
  unchanged (never claimed admin review of nicknames). Tests: deeds `alias-rule.test.ts` (4), families
  `nickname.test.ts` (8); unit 311/311. E2E (dev servers): browser-admin-moderation 34/34 (parent-saved nickname public
  before review, older one hidden + "Waiting for you" + Approve shows it, Hide/Looks fine/audit from, stale-text CAS
  refused, Hide after Looks fine from the checked list), browser-family-controls 28/28 (shown at once, 3 server
  refusals, admin Hide, same text stays hidden, changed text shown, older pending hidden + parent copy, off, clear, 5
  audits without text; step 5 clicks now scoped to the item-limit form), browser-family-donate nickname step 4/4 (its
  tip step needs giving open: frozen today).
  **Nickname review fixes (2026-12-10):** (1) Admin lists split so Hide is always reachable: `listAliases(kind, search?)`
  + pure `aliasListFilter` replace listPendingAliases/listCheckedAliases: "public" (pending + aliasParentOk + switched on,
  NEWEST first, `alias-list`), "waiting" (older, no aliasParentOk, oldest first, `alias-waiting-list`, Approve),
  "checked" (approved + on, `alias-checked-list`); switched-off parent-approved ones not listed. Search box GET `?nick=`
  (`alias-search`, contains, any capitals, `ALIAS_SEARCH_MAX` 80) via new `escapeRegex` (@repo/lib/regex, also used by
  admin-users). Messages `Moderation.aliasSearch*`, `aliasesEmpty`, `aliasMore`, `waitingAliases*` EN+ES. Dashboard
  count unchanged (all pending). (2) Hide survives "clear, then type it again": new `Family.aliasHiddenHash`
  (`aliasFingerprint` = sha256 of `nicknamePlain` + lower case + collapsed spaces); `aliasUpdate(alias, show, before)`
  keeps a matching CHANGED text "rejected" (no aliasParentOk) and remembers the last hidden text on clear/change.
  Export `family.hiddenNicknameRemembered` (boolean, never the hash) + our-data row `hiddenNickname*` EN+ES.
  (3) Strict checks on a CHANGED text only (`changedAliasProblem`, inside the transaction); `familyAliasSchema` = shape +
  length; setFamilyAlias returns `problem` → the action's friendly field error. So an older nickname that fails today's
  rules ("Mrs.Claus Crew", a 7+ digit date) can still be switched off/on. (4) Memory deed-helpers.md fixed.
  Tests: families nickname.test.ts 13, deeds moderation.test.ts 6. E2E: browser-admin-moderation 38/38 (+newest
  first, search, waiting list, switched-off not listed), browser-family-controls 36/36 (+old invalid nickname switch
  off/on, re-typed hidden text stays hidden, clear + re-type stays hidden, fingerprint only), browser-qr-page 29/29 and
  browser-family-donate 15/15 (giving opened in *_dev only for the run, restored; donate clicks now scoped to the give
  form: /k/ has the H3 "ask for a deed" form too), browser-family-our-data 12/12.

## Two Blob stores: MY_SANTA for admin + family (owner 2026-12-15, plan ~/.claude/plans/joyful-crafting-parrot.md)

- ORIGINAL store (store app, default `BLOB_*` names, OIDC) keeps store-owned pictures. The MY_SANTA store (Elf Shop /
  Snap a Gift seller pictures) is connected to admin + family with the prefix `MY_SANTA` →
  `MY_SANTA_READ_WRITE_TOKEN` + `MY_SANTA_STORE_ID`. Why + table: docs/vendor/vercel-blob.md "Two stores".
- ONLY via @repo/storage: `blobWriteToken()` / `blobStoreIds()` (`blob-env.ts`, pure, client-safe); images.ts passes
  `token` to put()/del() only when defined (store app unchanged), and `keepOnlyShowableUpload` deletes + refuses an
  upload whose host isn't in `blobStoreIds().map(blobPublicHost)` (error names the env vars, never a secret).
- next.config (all 3 apps): `images: blobImagesConfig(blobStoreIds())` (exact hosts × items/stores; never a wildcard).
  turbo.json build env lists both MY_SANTA names.
- Tests: packages/storage/test/blob-env.test.ts + images.test.ts (two-store allow-list, upload guard).
- Owner steps (Vercel): MY_SANTA store PUBLIC; family: delete the hand-typed token, Connect Project (prefix MY_SANTA,
  Production + Preview); store: add `FAMILY_APP_URL`; redeploy admin + family. docs/plans/snap-launch-checklist.md §1.

## Numbered gift refs + warehouse labels by state (owner 2026-12-15, plan docs/plans/warehouse-labels.md; branch warehouse-labels)

- **Why:** the old ref (last 6 hex of the id, `orderRef`) can collide (~3% at 1,000 gifts): two boxes could swap.
- **Ref = "YY-NNNN"** (`26-0042`, padded to 4, grows past 9999: `26-12345`); retailer note `retailerOrderNote(ref)` =
  `SoS-26-0042` (unchanged helper, @repo/lib/photo-gifts). Pure rules ONLY in `@repo/lib/gift-ref` (client-safe):
  `GIFT_REF_RE`, `formatGiftRef(seasonYear, seq)`, `giftRefCounterKey` (`giftRef:<year>`), `legacyOrderRef`,
  **`giftRef({ _id, ref })` = THE display helper** (stored ref, else the old 6-hex code so printed labels still match;
  a malformed stored value also falls back), `compareGiftRefs` (by year then NUMBER; old codes last).
- **Assigned** in `allocateForKid` (engine.ts) = the ONLY place a gift becomes `fully_funded` (partner AND house gifts;
  photo gifts, favorites, surprises, pay-ups and donation sweeps all go through it), at the END of the function, in the
  caller's transaction: `assignGiftRef(wishId, seasonYear, session)` (`@repo/wishlists/gift-ref`, server-only) →
  `nextGiftRef` = `Counter.findOneAndUpdate({_id: "giftRef:<gift's seasonYear>"}, {$inc: {seq: 1}}, {session})` (NO
  upsert inside the transaction), then `updateOne({_id, ref: null}, {$set: {ref}})` (never reassigned; already-set →
  throw = abort, the +1 rolls back). An aborted transaction undoes its +1 (no gaps). Hot spot: one counter doc per
  season → concurrent fundings retry on write conflicts (fine at our volume; done last to keep the window short).
- **Lost / stale counter (review fix 2026-12-15):** the counter is created/repaired ONLY outside the transaction by
  `syncCounter(seasonYear)` = `$max: {seq: highestGiftRefNumber(seasonYear)}` + upsert (aggregate over the season's
  refs, number part as an integer: 26-10000 > 26-9999); never goes back, never restarts at 0001. Per-process cache
  `synced`. In the transaction: counter not visible (deleted later, or created after this transaction's snapshot =
  first gift of a new Christmas) → clear cache, re-seed outside, throw `TransactionRetry` (@repo/db connect.ts: a
  MongoError labelled TransientTransactionError, so the driver re-runs the callback with a fresh snapshot; after 120 s
  it gives up and throws it, named, to the caller). Ref write hits E11000 (counter behind, e.g. restored from a
  backup) → same: re-sync with $max outside + TransactionRetry. Both cases log one line with the counter key only.
  Why retry, not fail: callers are the payment webhook, a parent's tap, the daily sweep: one retry fixes it for good.
- **Models:** NEW `Counter` (@repo/db, `{_id: string, seq}`, collection `counters`). WishListItem `ref` (match
  GIFT_REF_RE) + **UNIQUE PARTIAL index `{ref: 1}` where ref is a string** (safety net). **Owner: run
  `npm run db:sync-indexes` in production** (autoIndex is off there).
- **Shown via giftRef everywhere** (fulfilment.ts selects `ref`): store `storeOrders` (Orders page), store daily digest
  lines (`listLines`), admin `adminFulfilment` rows (all lists, "SoS-" note, Bought/Substitute forms), `houseSortLabels`.
  `orderRef` stays exported (= legacyOrderRef) only for older E2E scripts that seed gifts without a ref.
- **Labels** `/fulfilment/labels`: `houseSortLabels(adminId)` reads up to `LABELS_LIMIT` = 1000 house gifts in
  "shipped" (oldest bought first; was ADMIN_LIMIT 300), decrypts addresses ONLY via `deliveryAddresses(adminId, ids)`
  (now returns `{lines, state, updatedAt}`, re-validates with deliveryAddressSchema → else "unreadable"; deleted
  families are never decrypted; audit ORDER (review fix): read-only `overRateLimit` → `AuditLog.insertMany` → only then
  `hitRateLimit` marks the once-a-day slot, 25 at a time, so a failed insert throws and the next view audits again),
  then sorts in memory with pure `compareSortLabels` (packages/wishlists/src/label-sort.ts): address on file by state
  A–Z → family name → family id (review fix: two "Garcia" families never interleave, in every group) → child → ref;
  then unreadable; then
  "Address not given yet"; then deleted families. Sort happens after the cap: >1000 → "showing the oldest N of M,
  sorted among themselves" (a state can split over two printings). Each label: ref + SoS note, family, child, item,
  `<address data-state>` lines + "Address as of {date}" (Family.deliveryAddressUpdatedAt; "Printed {today}" if an old
  record has no date; data-testid address-as-of) / "Address not given yet" / "Address unreadable: ask the parent",
  surprise, stage. Intro line (`SortLabels.checkToSend`): "Before shipping, check the address on the To send page: it
  always has the latest one." apps/admin/next.config.ts adds an explicit `Cache-Control: no-store` for
  `/fulfilment`, `/fulfilment/:path*` and their `/<locale>/` forms (security headers kept).
  Page: requireRole admin (MFA), dynamic (`connection()` → Next sends `no-store`), EN+ES warning "These labels show home
  addresses: keep printed sheets in the warehouse and shred spares." (`SortLabels.warning`, data-testid
  labels-warning). NOTE: unlike "To send", labels decrypt addresses for house gifts still HELD until December (owner
  asked for the address on the label); audited the same way. Lawyer packet 5c has a question on it.
- **Review fixes (2026-12-15, fix commit):** counter seeding/retry above, familyId tie-break, address date + "To send"
  line, explicit no-store header, ES "domicilio" → "dirección", audit-before-slot. Tests after the fixes: label-sort 6
  (+ two Garcia families in TX, every group), gift-ref-counter 14/14 (+D1 99-9999/99-10000 exist, counter deleted →
  99-10001; D2 season counter deleted while refs exist → highest + 1; D3 counter set back so its next number is used →
  E11000 → re-sync → highest + 1, caught up; no duplicates), browser-warehouse-labels 31/31 (+"To send" intro line,
  no-store on /fulfilment + /es/fulfilment/labels, "Address as of <today>"), browser-snap-buying 44/44,
  browser-admin-fulfilment 16/16, browser-family-address 20/20; turbo 47/47.
- **Tests (first commit):** lib gift-ref.test.ts 7 (format/padding/growth/fallback/compare), wishlists label-sort.test.ts 5, db
  models.test.ts +1 (ref field + partial unique index). DB script `scripts/e2e/gift-ref-counter.ts` 9/9 (25 parallel
  transactions on a fresh test counter → 1..25 distinct; aborted transaction leaves no gap; 6 kids funded in parallel
  via allocateForKid → 6 consecutive refs; never reassigned; E11000 on a duplicate). E2E
  `scripts/e2e/browser-warehouse-labels.ts <admin> <store>` 28/28 (sequential refs for two gifts funded together,
  digest email + store Orders page show the ref and never the child, signed-out gets no data, no-store, EN warning,
  sort AK/AK/TX×2/unreadable/missing, full address, audit 4 rows (none for the no-address family) not repeated on
  reload, ES copy, /fulfilment in-transit uses the ref). browser-snap-buying 44/44 (+2: old code kept, "Address not
  given yet"), browser-admin-fulfilment 16/16, browser-family-address 20/20; turbo lint/check-types/test 47/47.

## Good-deed reminders on the phone (owner 2026-12-21, plan docs/plans/deed-reminders.md; spec notes docs/vendor/web-push.md; branch deed-reminders)

- **What:** a parent turns on notifications on a phone (parent area → Phone reminders, PIN) and ticks children. Then:
  a push right after the parent's Yes to an offer, and the daily job: every 2 days (max 3) + one on the last day,
  only 9 am – 8 pm Central. Words = the child's DISPLAY NAME only (lock screen): never the deed, helper, requester or
  place. Without VAPID env vars the whole feature hides itself (links hidden, page says "not available", job "off").
- **`@repo/push`** (no deps, node:crypto only): `vapid.ts` (`vapidFromEnv` memoized + pair check, ES256 JWT with
  `dsaEncoding: "ieee-p1363"`, `vapidAuthorization` cached ~11 h: Apple allows ≤ 1 refresh/hour), `encrypt.ts`
  (RFC 8291 aes128gcm, RFC 8188 header, Appendix A vector tested), `hosts.ts` (**the SSRF allow-list**: exact
  `fcm.googleapis.com` / `updates.push.services.mozilla.com`, dot-suffix `push.apple.com` / `notify.windows.com`,
  https + default port + no credentials; dev-only `SOS_FAKE_PUSH_ORIGIN` refused when NODE_ENV=production or VERCEL),
  `send.ts` (`sendPush`: re-checks host, `redirect: "manual"`, timeout, 404/410 = gone), `receiver.ts` (TESTS only:
  decrypt like a phone), `scripts/keys.ts` (`npm run push:keys` prints a NEW pair).
- **Rules (pure, client-safe) `@repo/lib/reminders`:** `dueReminder` (Central calendar days; once a day; lastDay =
  day of expiresAt − 1 ms), `isReminderDaytime`, `pushDeviceInputSchema` (strict Zod), `reminderDay` (Central day,
  for the once-a-day failure count), `reminderPath`, `pushDevicesLock`. Limits in `@repo/lib/limits` (`PUSH_*`, `DEED_REMINDER*`).
- **Model `PushDevice`:** familyId, kidIds (1..), endpoint (unique), keys (**select:false**), kind enum, locale,
  lastSentAt, failCount, lastFailDay (YYYY-MM-DD Central). DeedOffer gained `remindersSent` / `lastReminderAt` / `expiryReminderAt`.
- **`@repo/deeds/push-devices`:** save (Zod + host check + family/kids re-checked INSIDE the txn under
  `pushDevicesLock`, cap 10, same endpoint = same row, moved from another family = old row deleted + NEW row, both
  audited; duplicate-key 11000 retried once, never logged), `pushTopic` (HMAC of the kid id via purpose key
  "sos/push-topic/v1" = Topic header + notification tag), list (endpoint only as a
  SHA-256 tag, so the page can mark "This phone"), remove, `sendTestPush` (5/hour/family), `notifyKids` (one push per
  phone+child, phones in parallel, stops a phone at its first failure), bookkeeping (`settle`): 404/410 → row deleted;
  401/403/our 4xx = `config` → loud error, never counted; 429/5xx/timeout/network → counted once per Central day, deleted
  after 5 different days with no success between (audit `push_device.remove` by system); a success resets. Words from `@repo/i18n` `Push.*` JSON (not next-intl: also
  runs in the cron). **`@repo/deeds/reminders`:** `notifyOfferApproved` (never throws; `parentDecideOffer` only RETURNS
  `approvedFor`, the server action `offer-actions.ts` sends it in `after()`) and `runDeedReminders` (night refusal;
  walks FAMILIES WITH PHONES by cursor from a random start, `DEED_REMINDER_FAMILIES_PER_PAGE` per page → their phone
  children's approved open offers; time budget → `incomplete`; claim by compare-and-set BEFORE send; offers whose
  children have no phone stay unclaimed; one push per child per run; invalid keys THROW = loud).
- **Family app:** `/parent/reminders` (page + client panel + actions; PIN via `requireUnlockedPage`; "turn on again
  if reminders stop" help, no `pushsubscriptionchange`; the tap's first await is subscribe), `public/sw.js`
  (push + notificationclick ONLY, same-origin path check, always shows a notification, `renotify` with a tag),
  `lib/safe-next.ts` (pure PIN `?next=` allow-list, unit-tested in `apps/family/test/`), `components/standalone-back.tsx`
  (Back button only when opened as an app), `lib/cron-auth.ts` (constant-time CRON_SECRET check, also used by the
  money job), `/api/cron/reminders` (vercel.json `0 22 * * *`). `next.config.ts`: `serviceWorker: true` (worker-src
  'self' + sw.js no-cache) and `logging.serverFunctions: false` (dev logs never print push keys).
- **Vercel Hobby cron:** 100 jobs per project, once a day, "within the scheduled UTC hour" (docs/vendor/web-push.md §7),
  so the family app has two crons (money + reminders) and the store keeps purge-signups.
- **Compliance:** privacy section `reminders` + `share` names push services (PRIVACY_VERSION + PARENT_CONSENT_VERSION
  2026-12-21, lawyer-packet §5e PENDING); data export `reminderPhones` (never endpoint/keys) + "Our data" card;
  erase child = `$pull` + delete empty phones under the phone lock; erase family = all phones (both final txns).
- **Tests:** `packages/push/test/push.test.ts` 11, `packages/lib/test/reminders.test.ts` 5,
  `packages/deeds/test/push-devices.test.ts` 5, db model test, `apps/family/test/` (safe-next 2 + sw.js in node:vm 4;
  `npm test` in apps/family). E2E `scripts/e2e/browser-deed-reminders.ts` 71/71
  (fake push service decrypts; why the browser's PushManager is stubbed: header). Page audit includes /parent/reminders.

## Elf Shop: add any time, items stay year to year (owner 2026-12-22, plan docs/plans/elf-shop-persist.md; branch elf-shop-persist)

- **Owner:** "build it so I can add items during the freeze and they should persist year to year unless I delete".
- **Add any time:** `addToShop` (@repo/families/elf-shop) no longer needs an open season (error `seasonClosed` removed
  from its result, the admin action state and `Shop.errors`). The item goes into `shopAddSeason(season).seasonYear` =
  ALWAYS the current season year (pure, `@repo/stores/elf-shop-carry`): Dec 1 – 31 (frozen / closed) that is still year
  N (shown on admin /shop at once, carried into N+1 by the Jan 1 copy); Jan 1 "resetting" it is already N+1 (written
  straight into the new season; a later copy skips the product). Every safety check is unchanged (Zod, both ticks,
  RECENT recall check, link/picture on the retailer, server price). **Children/parents: nothing changed** (engine
  `addToList` still refuses outside "open"; `approvePhotoGift`, `recheckFavorites` still open-season only).
- **Stay year to year:** `copyElfShopCatalog(now, { timeBudgetMs, itemIds })` (@repo/stores/catalog-rollover, next to the
  partner copy; family money cron step 5d, result key `elfShop`, BEFORE the favorites re-check). Calendar Q1 only (NOT the
  admin store-window switch). Source = last season's PUBLIC house items (`privateForKidId: null` + `favorite.source` +
  productKey + price) with status active or hidden (`ELF_SHOP_CARRY_STATUSES`). What is written = pure
  `carryOverFields(src, houseId, year)`: names EN/ES, description, category, price, retailer, link, productKey, age,
  the SAME picture file (url + pathname), the whole `favorite` record AS IS (source, checkedAt, admin-typed figures,
  failCount, flag) and the status (hidden stays hidden); fresh `inventory` = FAVORITE_STOCK and views 0. NEVER: private
  one-child photo gifts, un-shared (archived) items, anything naming a child/request.
  - **Idempotent:** (1) `Store.catalogCopiedYear` on the HOUSE store = year done (set after all batches, with ONE audit
    row `shop.carry_over`, system, counts only) → later runs answer `alreadyDone`; (2) each copy is an upsert keyed by
    `copiedFromItemId` (existing unique index) → never two copies of one source, so a copy un-shared in the new season
    never comes back (and archived = not a source next year); (3) `favorite_product_1` {seasonYear, productKey}: a
    product already listed in the new season (hand-added on Jan 1, shared approval) is skipped; a same-moment race loses
    on 11000 = counted as skipped. No transaction around the batches (a duplicate would abort it). Batches of 200,
    60 s budget (`finished: false` → next daily run continues). REFUSES without the two indexes. **No new index.**
  - **Safety kept:** `favorite.checkedAt` is NOT refreshed by the copy. Families see / children add an item only with a
    price check within PHOTO_GIFT_LISTING_DAYS (kidsFavorites, favoriteGate), so an old copy stays out of sight until the
    existing daily re-check (open season + switch on, 20 a day, oldest first) or an admin re-price confirms it. The
    recall check is required (recent) only when adding / re-pricing and lives in the audit row, as before; nothing
    re-checks recalls on a schedule (unchanged; flagged to the owner).
  - **Pictures:** copies share the Blob file. photo-gift-cleanup's `deleteFileIfUnused` looks at EVERY item (any season)
    before deleting, and public items' pictures are never unlinked, so a carried-over item keeps its picture. No change.
- **"Delete" = "Stop sharing"** (`setFavoriteShared` off → archived). There is still no hard delete of a public item.
- **Admin UI /shop:** outside the open season an INFO note `Shop.addAnyTime` (testid `shop-season-note`) replaces the old
  error `Shop.seasonShut`; `Shop.staysNote` (testid `shop-stays-note`) under "In the shop". EN + ES.
- **Audit action** `shop.carry_over` added (enum only).
- **Tests:** `packages/stores/test/elf-shop-carry.test.ts` 15 (which year an add goes to per phase; what is copied / never
  copied). E2E `scripts/e2e/browser-elf-shop-persist.ts <familyUrl> <adminUrl>` 63/63 (family :3010 + admin :3002 with
  SOS_FAKE_VISION=1; frozen for real in December, closed/open/Jan clocks simulated in *_dev and restored). Re-run:
  browser-snap-favorites 81/81, browser-snap-admin 86/86, store-catalog 12/12.
- **Owner steps:** none (no index, no env). The first copy runs with the money cron on Jan 1.
- **Review fixes (2026-12-22, fix commit on top of 28ae71f):**
  - **M1 honest about WHEN families see an item.** Copies keep their old price check, so after Jan 1 they are out of
    sight until the daily re-check (cap and budget UNCHANGED: paid fetches) or an admin re-price. (SUPERSEDED 2026-12-26: no due
    count or marker any more, see docs/plans/shop-pages.md.) `ShopRow.priceCheckDue`
    (adminShopItems: shared + `isListingStale`, the same rule as kidsFavorites/favoriteGate); /shop shows
    "Waiting for a price check: N" (`Shop.dueCount` + `dueNote`, testid `shop-due-count` data-count), a per-row marker
    (`Shop.dueRow`, testid `shop-due`, `data-due`, re-price form opened) and sorts flagged → due → shared → unshared.
    `addAnyTime` ({days} = PHOTO_GIFT_LISTING_DAYS) and `staysNote` reworded: no "as soon as the season opens".
  - **L1 never "done" with an item missing:** bulkWrite `throwOnValidationError: true` AND a read-back after every batch
    (each item meant to be copied must have its copy or its product listed) → throws before the marker.
  - **L2** cron "partly failed" log carries `elfShop`.
  - **L3** audit `shop.carry_over` details: `{ year, copiesInSeason (counted in the DB = whole year), lastRunCopied,
    lastRunSkipped, manual }`.
  - **L4** `itemIds` = LIMITED run: ignores and never sets the marker, no audit row; result has `marked`.
  - **L6 missed Q1:** `copyElfShopCatalog(now, { manual: { adminId } })` skips the Q1 gate (audit actor = the admin);
    `elfShopCarryPending(now)` → `{ year, pending }` (0 once marked). /shop `CarryOverPanel` (always mounted so "Done"
    survives the refresh; renders only while items wait or to report) + `carryOverAction` (requireRole admin, no input).
    Copy `Shop.carry*` EN + ES.
  - **L7** `upsertsDespiteDuplicates` moved to the pure file + 2 unit tests; `batchSize` option (tests); E2E covers the
    time-budget exit, paging (batch 2), a bad item → throws + not marked, limited runs, manual July copy, two full runs
    at once. Unit 17 (stores 28 total), E2E 77/77; favorites 81/81, snap-admin 86/86, page audit 300/300 (incl. /shop).
    The E2E's FULL runs copy the whole dev shop into next year; its `finally` deletes every copy made since it started.
  - Left as is (owner/reviewer): re-sharing a product from a child's photo next year is an explicit tick; no scheduled
    recall re-check (owner deciding).

## Elf Shop soft prices (owner 2026-12-25, plan docs/plans/soft-prices.md; local branch soft-prices)
Owner: "price should be soft, meaning that it may change ... save the highest validated price from our suppliers"
and "we don't have enough margin to play around". Partner-store gifts are NOT touched (own pipeline).
- **Pure rules (one place, no database):** `packages/lib/src/soft-price.ts`: `validateOffer` (allow-listed retailer,
  exact product, in stock, sold by the retailer, read recently), `softPrice` (HIGHEST valid offer + buffer),
  `bufferedPriceCents`, `softMove` (same / within / beyond the 20% limit), `checkOutcome` (what a check does:
  price / flag / retry), `offersOfItem` (an OLD one-link item reads as one offer: no data script), `isCheckFresh`.
  Tests `packages/lib/test/soft-price.test.ts`.
- **Model:** `Item.offers[]` (max `SOFT_PRICE_MAX_OFFERS` = 4) + `Item.soft` {confirmedCents (last ADMIN-confirmed
  price: the 20% limit is measured from it), confirmedAt, checkedAt, priorityAt (a child is waiting), pendingCents +
  flagReason + flaggedAt (hidden for the admin), failCount, checkingAt (one check at a time)}.
  `WishListItem`: `soft` (Elf Shop row: follows the price while "active"), `priceCents` (price part of the cost),
  `wrapCents` (wrapping part, P4), `priceCheckSince` (waiting for the price check), `priceUpAt` /
  `priceUpFromCentipoints` (for the parent's daily summary). `PlatformSettings.priceBuffer` {bps, minCents}.
  NEW INDEXES (owner step `npm run db:sync-indexes`; the code works without them, only slower):
  Item partial `{ "soft.priorityAt": 1 }`; WishListItem partial `{ itemId: 1 }` where soft + active.
- **The check** `@repo/families/soft-price`: `checkItemPrice` (reads each offer's page with the vision client,
  OUTSIDE any transaction; writes with compare-and-set; audits old/new cents, never links), `runPriceChecks` (daily
  job: PRIORITY items first, then gifts on the order list (weekly, own nightly job `/api/cron/prices`, `only: "order"`; the money job runs `only: "funding"`), `routine: "shop"` = the old whole-shop
  sweep, used by E2E scripts only; caps `SOFT_PRICE_LOOKUPS_PER_RUN`, 90 s budget),
  `checkPriceNow` (the admin's "Check prices now"; whole-site cap `SOFT_PRICE_INLINE_CHECKS_PER_DAY`), `risesAllowed` (no automatic rise in
  the season is frozen: see THE FROZEN RULE below), `priceChanged` → `settleItemRows`, admin `addOffer` / `removeOffer` /
  `reviewFlaggedPrice` (accept the new price / keep the old one). A child's PRIVATE photo-gift item gets no routine
  check: only when a child waits, and it borrows a fresh check of the same product for free.
- **Engine** `@repo/wishlists/engine` `allocateForKid`: (1) sync every ACTIVE row's cost = points(priceCents +
  wrapCents), soft rows from the item's current price (a drop releases the surplus with a ledger "release"; a rise
  stamps priceUpAt); (2) plan oldest-first; (3) a covered row completes, EXCEPT a soft row whose item is not fresh
  (`softItemFresh`: active, not flagged, checked within `SOFT_PRICE_FUNDING_FRESH_HOURS` = 36): it WAITS (status
  stays "active", Magic stays in escrow on it, `priceCheckSince`, `Item.soft.priorityAt`). Completion writes the Item
  with a compare-and-set on priceCents, so a price change at the same moment makes the transaction retry.
  `settleItemRows(itemId)` (after every price change) and `settleKid(kidId)`. Fully funded / locked rows are never
  re-read: their price is fixed for good. Adding still needs BACKED Magic for the whole price (unchanged).
- **THE FROZEN RULE (review fixes 2026-12-26; replaces "check before pay-up" and "no rise in the last 24 h"):** once
  the season is FROZEN (Dec 1) the amount an existing ACTIVE gift needs never goes UP (price rise, admin accept /
  re-price / new offer, wrapping switch or fee); drops still apply. ONE pure decision `amountMayChange`
  (@repo/lib/gift-cost), asked in `allocateForKid` step 1; in step 3 a covered soft row locks at its STORED amount
  while frozen (no fresh check needed). `risesAllowed` (families/soft-price) = season open only: a rise found while
  frozen is flagged for the admin and counts for gifts added later. Buffer + `PHOTO_GIFT_ABSORB_CENTS` carry it.
- **Pay-up** `@repo/families/payup` `startPayUp`: cheap refusals first (window, child, status), then `settleKid`
  for EVERY kind of gift, re-read, charge the stored missing amount. NO page read, no item/flag/kill-switch
  dependency (a failed settle → `priceCheck`, no payment). `@repo/wishlists/payup` `closeUnfunded` HOLDS only soft
  rows that are COVERED (`heldForPrice`; the next settle secures them) until the season closes (`droppedWhileHeld`).
- **Never down on a failed page (M7):** `checkOutcome({currentCents})`: any offer "fetch_failed" + a lower result →
  retry / flag, never a lower price. **Accept (L12):** the accepted price counts as checked on the FLAG day
  (`soft.flaggedAt`), a priority check is queued when that is too old to secure a gift on.
- **Snap kill switch off:** no page reads (`runPriceChecks` skipped). Existing gifts: open season = a covered Elf Shop
  gift waits visibly; from the freeze on it is secured at its stored amount and unfinished ones can be paid up.
- **Rule 8:** the 14-day price-freshness gate is gone (`favoriteGate`, `kidsFavorites`, `giftDetail`,
  `setFavoriteShared`, `tryAddReady` never answers "stale", `kidSnapTiles`). Safety attestations, the recall-check
  date, the kill switch, consent and caps are unchanged. A manual re-price stays possible (optional).
- **Admin:** /shop (offers add/remove with verdict per offer, computed price, "waiting for a price check", "a child
  is waiting" sorted first, flagged review accept / keep / stop sharing, private gifts waiting), /settings price
  buffer form (`updatePriceBuffer`/`getPriceBuffer` in @repo/payments/settings; audited `settings.update` from/to), /fulfilment "to buy" (funded price, days waiting, current price when
  it rose after the gift was secured, loud line; sorted most-drifted first). Daily job JSON `favorites` (the price check totals),
  `lockedNotBought` + a loud `[cron] MARGIN WATCH` log line (counts only).
- **Family:** gift page note (`Gifts.softPriceNote`), wish list "Checking the price" / "needs N more", pay-up error
  `priceCheck`, the parent's daily summary line (`Email.familyDigest.priceUp`). No push, nothing to the child.
  Terms paragraph in `Terms.sections.snap` (TERMS_VERSION 2026-12-25, display only); lawyer packet §5f.
- **Tests:** unit `packages/lib/test/soft-price.test.ts`; E2E `scripts/e2e/browser-soft-prices.ts` (offers, limits,
  admin screens) and `scripts/e2e/browser-soft-funding.ts` (engine, wait, pay-up, freeze, partner untouched), both
  `<familyUrl> <adminUrl>` with servers AND the script started with `SOS_FAKE_VISION=1`. The fake page check reads
  the price from a marker in the link: `price-<cents>`, `recheck-gone`, `recheck-3p`, `recheck-other`, `recheck-fail`.

## Gift wrapping fee (owner 2026-12-25, plan docs/plans/soft-prices.md "B" + "As built P4"; local branch soft-prices)
Owner: "on parent page we need mark up for wrapping gifts, parents can toggle this on or off, default on, adding 3
dollars per gift, but let that amount be set and changed in admin".
- **ONE place for "what a gift needs":** `packages/lib/src/gift-cost.ts` (`@repo/lib/gift-cost`, pure, server only):
  `neededCents(price, wrap)` / `neededCentipoints`, `giftWrapSetting` (unset or out of bounds = 300; 0 = not
  offered), `familyWrapOn` (only an explicit `false` is off), `wrapCentsFor`, `pricePartCents(row)` (cost minus the
  wrapping part: what stores / retailers / reports must use). Limits `GIFT_WRAP_DEFAULT_CENTS` 300 and
  `GIFT_WRAP_MAX_CENTS` 2000 in `packages/lib/src/limits.ts`. Unit test `packages/lib/test/gift-cost.test.ts`.
- **Data (no new index, no backfill):** `PlatformSettings.giftWrapCents`; `Family.giftWrap` (missing = ON);
  `WishListItem.wrap` + `wrapCents` (the SNAPSHOT: fixed when the gift is fully funded) + `wrapOfCents` (engine
  bookkeeping: the admin fee the row was last synced with; lets a fee change find the rows to re-sync).
- **Readers:** `packages/wishlists/src/wrap.ts` (`@repo/wishlists/wrap`): `giftWrapCentsNow`, `wrapForFamily`, both
  take the transaction session, so a gift can never complete on a fee that changed a moment before.
- **Engine (`packages/wishlists/src/engine.ts`):** `allocateForKid` syncs every ACTIVE row to price + wrapping, then
  fills, then completes (the snapshot); funded / locked rows are never touched. `addItem` / surprises create the row
  with the wrapping part. `resyncWrapFees(now, {timeBudgetMs, kidIds})` re-settles children whose unfinished gifts
  carry an old fee (called by the admin save; the daily sweep finishes what the time budget left). A parent's switch
  is not a "price went up" (no daily-summary line).
- **Parent switch:** `getGiftWrap` / `setGiftWrap` in `packages/families/src/settings.ts` (Zod `{on: boolean}`,
  family from the session, ownership repeated in the write filter, audit `family.gift_wrap` {on} in the same
  transaction, then `settleKid` per child); action `giftWrapAction` + `GiftWrapForm` (parent area, PIN). Card hidden
  when the fee is 0.
- **Admin:** /settings "Gift wrapping fee" (`wrap-form.tsx`, `saveGiftWrapAction`, `updateGiftWrap` in
  `@repo/payments/settings`, audited `settings.update` from/to; a NEW fee is refused while the season is frozen,
  error `wrapFrozen`: parents are paying to complete gifts at the shown amounts). /fulfilment lists show WRAP / NO WRAP, sort labels
  print it (`SortLabel.wrap`), both from the snapshot. /payouts: own line "Gift wrapping fees"
  (`SeasonMoney.wrapping`).
- **The fee is ours:** store payout (`markReceived`, `fillMissingAmounts`), the retailer spending limit
  (`markBoughtOnline`) and every "retail value" sum use `pricePartCents`, never the full cost.
- **Family copy:** `Gifts.wrapPart` (gift page, before the add), `Gifts.wrapIncluded` (wish list, surprise list),
  `Parent.wrap*`; Terms `sections.points` + `Surprise.rateNote` no longer say the rate covers wrapping. Lawyer
  packet §5g.
- **Review fixes 2 (2026-12-25):** every "frozen" rule = the December freeze BY DATE, `isDateFrozen(season)`
  (@repo/lib/season); an admin force-freeze keeps open-season rules (engine, `risesAllowed`, `setGiftWrap`, admin
  fee). Frozen rule per part: `syncedParts` (gift-cost). Frozen lock: `frozenLockKind` (@repo/lib/soft-price) =
  "reserve" or "substitute" (needsSubstitute, no stock). `wrapForFamily` reads sequentially. Wrap card:
  `getGiftWrap().fromNextSeason` + `Parent.wrapNextSeason` / `wrapFreezeNote`. Price check: `Item.soft.partialAt`
  (no index) lets a retry reuse the pages that loaded. TERMS_VERSION 2026-12-25 (one version for the branch).
- **Surprises are ALWAYS wrapped (owner decisions 2026-12-25: "4.50 is fine", default ON fine, "yes to surprise
  gifts"):** `giftIsWrapped` / `wrapCentsFor(.., surprise)` in gift-cost; `wrapOfGift(wrapNow, surprise)` in
  wrap.ts picks the per-gift answer (engine add + sync); a surprise ignores the family switch, fee 0 = no fee.
  `giftReadsWrap(row)` (snapshot OR surprise) feeds /fulfilment + labels. Frozen rule still applies (an old surprise
  never rises while frozen). `getGiftWrap().surpriseWrapCents`; copy `Surprise.alwaysWrapped`, `Surprise.wrapPart`,
  `Parent.wrapSurpriseNote`, one Terms sentence. E2E browser-gift-wrap section 7b.
- **Review fixes 2026-12-26:** parent switch ON is refused while the season is frozen (`setGiftWrap` → "frozen";
  OFF works); Snap a Gift shows price + wrapping everywhere (`kidSnapTiles`, `parentSnapView.wrapCents`,
  `AdminQueueRow.wrapCents`). Honest limit: Family / PlatformSettings are only READ by the engine, so an allocation
  already running when a switch / fee is saved may complete a gift on the value from a moment before (consistent
  snapshot on the gift, never a mismatched amount).
- **Tests:** E2E `scripts/e2e/browser-gift-wrap.ts <familyUrl> <adminUrl>`. Every OTHER E2E that touches gifts calls
  `noGiftWrap()` (`scripts/e2e/lib.ts`) so its amounts stay plain prices; it puts the stored fee back in `finally`.

## Toys to check: private toy list (owner 2026-12-26, plan docs/plans/toy-list.md)
- Admin → Elf Shop → Toys to check (/shop/to-check): upload a .csv → one private row per product → "Check and add" (one tick) → Elf Shop.
- @repo/lib/toy-list (pure): `parseCsv`, `parseToyList`, `ageGradeFromText` (youngest number wins; no number = unknown, never guessed).
- Model ShopCandidate: `_id` = productKey, so no extra index is needed on production. Status new | added | skipped.
- @repo/families/shop-candidates: `importToyList` (repeatable: facts refreshed, choices kept), `listToys`, `publishToy` (goes through
  `addToShop`; store + picture come from the saved row), `setToyAside`. Audit shop.list_import (counts) + shop.add.
- Six more stores in PHOTO_GIFT_RETAILERS: macys, nordstrom, belk, fao, kohls, disneystore. `imagePrefixes` = allowed folder on a shared
  picture host (FAO on Shopify). BEFORE adding a store: test Anthropic web search with it (a blocked site fails every search).
- Fixed: remote-image.ts asked stores for AVIF pictures, which sniffImageType refuses → Walmart/Target pictures went missing.
- Ready to add (docs/plans/toy-bulk-add.md): ?status=ready, up to 50 ticked toys per click → `publishReady` (ids only; price/name/readiness re-read from our rows). lib `TOY_WORDS_TO_LOOK_AT`, `TOY_NOT_ORDERABLE`, `shortToyName`. Toys from this list get NO recall check (owner): addToShop `recallNotChecked` → audit recallCheckedOn null.
- Shop pages (docs/plans/shop-pages.md): `kidsFavoritesPage` (24, database paging), `adminShopPage` (25, search, no-picture filter),
  `setShopPicture` + `setShopDetails` (name, Spanish name, age; @repo/families/elf-shop; audit shop.picture, shop.edit), `orderCheckSince` (@repo/lib/order-reminder). Test: scripts/e2e/browser-shop-pages.ts.
- Test: scripts/e2e/browser-toy-list.ts <adminUrl> [real list.csv] [screenshots] (any season).

## Monthly order (owner 2026-12-26, plan docs/plans/monthly-order.md)
- Daily money job → `sendOrderReminder` (@repo/wishlists/order-list): on the 1st (catch-up to the 7th) and once when the December
  pay-up ends, every active admin is emailed the funded, not yet bought Elf Shop gifts by store (template ordersDue).
- When: pure `orderPeriod` (@repo/lib/order-reminder). Sent mark: PlatformSettings.orderReminder. ONE filter `toBuyFilter` for the
  email, admin Fulfilment (cards order-list, to-buy-online) and `lockedNotBoughtCount` (now 35 days, was 14).
- Test: scripts/e2e/browser-monthly-order.ts <adminUrl> (any season; emails only printed).

## "Request from Santa": browser extension + pasted links (owner 2026-12-26, plan docs/plans/browser-extension.md; local branch browser-extension)
**The add-on (2026-12-26, branch browser-addon):**
- `apps/extension`: src/popup.ts (screens), src/api.ts (key, sign-in, calls), src/page.ts (`readPage`, runs in the shop's page), static/ (texts EN+ES,
  icons), build.mjs → dist/dev (localhost:3010), dist/unpacked (live, loaded by hand), dist/store; `npm run package -w extension` = the zip.
- API `apps/family/app/api/ext/v1/[op]/route.ts` (link, challenge, token, requests, unlink) → rules `packages/families/src/extension.ts`.
- Parent page `/parent/browser` (code, linked browsers, `addonDevice` advice). Linked from /parent since 2027-01-01: Google approved the add-on (1.0.2) and EXTENSION_STORE_LINKS.chrome is set; edge is still null (not uploaded).
- `packages/lib/src/page-url.ts`: `cleanPageUrl`, import-free because the add-on ships the same file. Store ids: `EXTENSION_IDS` (page-requests.ts).
- Review fixes (2026-12-26): `isProductPage` (page-url.ts) is asked by the add-on AND the server; page.ts takes product data only when it belongs to THIS page
  (link, heading, or the only one without a link); a lost link answer is retried with the same key; one toy behind two links = `page.productKey`;
  consent + linked browser re-checked inside the submit transaction; no exact time of use kept (day-rounded `expiresAt`, no updatedAt, daily job clears old sign-ins).
- E2E `PW_CHROMIUM_ATTACH_TO_OTHER=1 … scripts/e2e/browser-extension.ts <familyUrl> [shots]` (real Chrome + Edge). Release: docs/plans/extension-release.md.
- **Flow:** child asks from any https shop page → PageRequest "waiting" (no slot, no magic, admins can't see it) → parent approves
  → joins the Snap a Gift admin queue. Buying stays on PHOTO_GIFT_RETAILERS; add a store there when needed (owner).
- **E1 (data) built:** @repo/lib/page-requests = every rule for page data: `cleanPageProduct` (the ONLY way to make a stored
  page), `cleanPageUrl` (keeps product ids, drops other query words; NOT a permission to fetch), `parsePagePrice` (hint only),
  `pageRequestInputSchema`, `normalizeLinkCode`, `hasCurrentPageConsent`, `pageRequestsLock(familyId)` (take it for EVERY add of
  a request, browser or code, and re-check the child inside). Models page-request.ts, extension-device.ts.
- @repo/families/page-request-cleanup: `cleanUpPageRequests` (money cron: 14 days unanswered or season over → expired; +30 days
  deleted), `erasePageDataForKid` / `erasePageDataForFamily` (called by erase.ts). Export: `webRequests`, `linkedBrowsers`.
- Switch: PlatformSettings.pageRequestsEnabled (off; stays off until the lawyer answers). Production needs db:sync-indexes first.
- Test: `node --conditions=react-server --env-file=apps/family/.env.local scripts/e2e/page-requests-data.ts` (no server, any season).

## Open items / TODO

- **No DB integration test yet.** `connectDb()` and auth flows are untested against a real MongoDB.
  Next: Atlas dev cluster → seed script → sign-in test.
- **Security TODO:** Atlas DB user for the apps should have only `find`/`insert` on `transactions`
  (real ledger immutability); per-IP sign-in limit DONE (Phase 8 1b), tip endpoints limited per IP;
  admin MFA (roadmap); production `syncIndexes` script (autoIndex is off in prod).
- **Account lockout can be abused** to lock out a known email for 15 min. Acceptable now; per-IP limiting mitigates.
- `npm audit`: 10 moderate (minimatch ReDoS) in the ESLint dev toolchain only, not shipped. Not force-fixed.
- Family (parent) registration + email verification: Phase 4 (store sign-up/verify/reset built in Phase 2 slice 1).
- Home pages are placeholders (title + intro + language switcher); real UI is step 2.
- **Store payout log (not designed yet):** with offline payment, admin needs to record what each
  store is owed (sum of locked items' `payoutCents`) and what was paid (amount, method e.g. check,
  reference/check #, date, recorded-by admin). Likely a `StorePayout` model; design with user in Phase 4.
  **Platform margin = two parts, both kept** (user, 2026-11-04):
  1. Conversion margin: money in at $1.50/point vs. points spent at $1 retail per point
     (= ledger `earn_*` `cents` − spent `amountCentipoints`, since 1 centipoint = 1 retail cent).
  2. Wholesale margin: item `priceCents` (retail) − `payoutCents` (wholesale paid to store).
  3. Breakage: money behind points wiped at the Jan 1 `season_reset` (collected, never spent)
     **counts as margin** (user, 2026-11-04). Report it as its own line so it stays visible.
  Season total = all money collected − all `payoutCents` paid − refunds/disputes.
- `vercelsetup.md` (user's draft) conflicts with the repo: Node 20.x → **24.x**; Turbo `pipeline` → `tasks`;
  `STRIPE_PUBLISHABLE_KEY` → `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`; `FCB_` → `FCM_`.
- Product decisions assumed (confirm): fractional points (centipoints); `MAX_TIP_CENTS` $1,000;
  default kid `itemCap` 5; family session 30 days.

- **Live barcode scanner (2026-12-26)**: `packages/lib/src/barcode-scan.ts` (pure reader, tests `barcode-scan.test.ts`),
  `kids/[id]/snap/barcode-scanner.tsx` (camera UI), `submitSnap(..., { scanned })`, `SNAP_HINTS` (what to fix), E2E
  `scripts/e2e/browser-snap-scan.ts <familyUrl> [shots]`. Details: docs/plans/photo-gifts.md end.
- **Real-time barcode check (2026-12-26)**: `packages/families/src/upc-identify.ts`, `submitSnap` step 4c, error `needPicture`.
- **Admin confirms the store (2026-12-26)**: `autoSearchRequest`, `rowsToSearch`, `buyFromStore` in
  `packages/families/src/photo-gift-admin.ts`; `PhotoGiftRequest.search`; `buyFromStoreSchema`; admin `photo-gifts/forms.tsx`
  (`BuyForm`, `SearchAgain`). E2E `scripts/e2e/browser-snap-onetap.ts`. Details: docs/plans/photo-gifts.md end.
