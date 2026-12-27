# Production setup checklist (as of 2026-11-05, end of Phase 2 slice 4)

Everything needed before real stores use the site. Templates with comments:
`apps/<app>/.env.example`. Never put production secrets in `.env.local` or in git.

## 1. Vercel projects and domains

| Project (root dir) | Domain |
|---|---|
| family (`apps/family`) | `spiritofsanta.com` (pick apex OR www and redirect the other; Stripe needs the exact host) |
| store (`apps/store`) | `store.spiritofsanta.com` |
| admin (`apps/admin`) | `admin.spiritofsanta.com` |

Node.js version: 24.x (Project → Settings → General).

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

| Variable | family | store | admin | Value / where to get it |
|---|:-:|:-:|:-:|---|
| `MONGODB_URI` | ✓ | ✓ | ✓ | Atlas, database **`spiritofsanta`** (not `_dev`), `&appName=sos-<app>` |
| `MONGODB_DB` | ✓ | ✓ | ✓ | `spiritofsanta`. REQUIRED when the URI has no database name (the Vercel Atlas integration URI has none); the apps refuse to start without one |
| `NEXTAUTH_SECRET` | ✓ | ✓ | ✓ | NEW random value per app (don't reuse dev ones) |
| `NEXTAUTH_URL` | `https://www.spiritofsanta.com` | `https://store.spiritofsanta.com` | `https://admin.spiritofsanta.com` | this app's public URL |
| `RESEND_API_KEY` | ✓ | ✓ | ✓ | Resend → API Keys (sending access, fyht4.com only) |
| `RESEND_FROM` | opt | opt | opt | blank = `Spirit of Santa <no-reply@fyht4.com>` |
| `RESEND_REPLY_TO` | opt | opt | opt | a monitored inbox (recommended) |
| `BLOB_STORE_ID` | ✓ | auto | ✓ | not secret; the ORIGINAL Blob store (store items/photos); store project gets it by connecting that store |
| `BLOB_READ_WRITE_TOKEN` | – | auto/✓ | – | connect the ORIGINAL Blob store to the **store** project only (OIDC); token only if not using OIDC |
| `MY_SANTA_READ_WRITE_TOKEN` | auto | – | auto | SECRET. The MY_SANTA Blob store (Elf Shop pictures: admin uploads, family deletes unused ones). Storage → MY_SANTA store → Connect Project, prefix `MY_SANTA`, Production + Preview. Never hand-type it. The store must be PUBLIC (owner 2026-12-15; docs/vendor/vercel-blob.md) |
| `MY_SANTA_STORE_ID` | auto | – | auto | not secret; added by the same connection. next.config allows its picture host (family gift pages show Elf Shop pictures) |
| `CRON_SECRET` | ✓ | ✓ | – | long random string (protects the daily jobs: store sign-up cleanup; family money job) |
| `FAMILY_APP_URL` | ✓ | ✓ | ✓ | `https://www.spiritofsanta.com` (link in the parent's "gift on its way" email, Phase 6; admin: photo-gift emails; **store**: founding-partner store gift links, which refuse with "not configured" without it, packages/stores/src/store-gifts.ts) |
| `STORE_APP_URL` | ✓ | opt | ✓ | `https://store.spiritofsanta.com` (links in store emails: admin invites/approvals; the family app's daily store-orders email, Phase 6). In the **store** project it's optional: only the link-preview address, which otherwise uses Vercel's production domain |
| `ADDRESS_ENCRYPTION_KEY` | ✓ | – | ✓ | NEW random value (same command as MFA below), the SAME value in family + admin. Encrypts families' delivery addresses. If lost, saved addresses can't be read: parents are asked to enter them again (they're short-lived anyway). **Check it matches:** admin → Settings → "Address key check" (compares one-way codes, never the key; the family daily job records its code, or run it from Vercel → family → Settings → Cron Jobs) |
| `MFA_ENCRYPTION_KEY` | – | – | ✓ | NEW random value (command below). Encrypts admin authenticator secrets. Keep a copy somewhere safe: if it's lost, every admin re-runs setup |
| `STRIPE_SECRET_KEY` | ✓ | – | – | Stripe live secret key |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | ✓ | – | – | Stripe live publishable key |
| `STRIPE_WEBHOOK_SECRET` | ✓ | – | – | `whsec_` of the endpoint below |
| `STRIPE_PAYMENT_METHOD_CONFIG` | ✓ | – | – | NOT secret. The `pmc_…` id of the Stripe payment-method group **"Spirit of Santa"** (Link off; owner 2026-11-08). Production = the LIVE group's id; Preview = the test one `pmc_1UZZX9FOfT7vP5JsYfCJt354`. Unset → the account Default (Link shows). **A wrong id (test id with live keys, or a deleted group) makes Stripe refuse every checkout**: test one payment after setting it |
| `DEED_QR_KEY` | ✓ | – | – | NEW random value (same command as secrets). Key for kids' QR links; changing it voids unused QR codes |
| `FAMILY_PROMO_CODE` | ✓ | – | – | Optional. Families who enter it pay the $5 child registration once (first child). Blank = promo off |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` | ✓ | – | – | Twilio console. Number in E.164 (`+1…`). Pay-later texts; without them no texts are sent |
| `VAPID_PUBLIC_KEY` | ✓ | – | – | Good-deed reminders (web push, 2026-12-21). NOT secret. From `npm run push:keys` on your own computer (a NEW pair; never reuse one). All three VAPID values blank = reminders hidden. Production + Preview |
| `VAPID_PRIVATE_KEY` | ✓ | – | – | SECRET (mark **Sensitive**). Same `npm run push:keys` output. Changing the pair later = every phone turns reminders on again |
| `VAPID_SUBJECT` | ✓ | – | – | `mailto:` + the program's support address (Apple refuses pushes without a mailto:/https: contact) |

Never set `SOS_FAKE_PUSH_ORIGIN` or `SOS_FAKE_VISION` in Vercel (dev/E2E only; refused in production anyway).


**Vercel UI gotcha:** after saving, the list may not refresh. Retrying then fails with "already exists
… on branch". Press Ctrl+F5 before re-adding anything; to change a value use ⋯ → Edit.

**Build fails with `$'\342\200\242': command not found` / exit 127:** the project's Build Command
(Settings → Build and Deployment) was pasted WITH backticks: `` `cd ../.. && npx turbo run build --filter=admin` ``.
Backticks mean "run this, then run its output" in the shell, so after the build Vercel tries to execute
turbo's printed "•" bullet (bytes \342\200\242). Type it without backticks, or turn the override off and let
Vercel's Turborepo detection build it. Check all three projects.

Generate a secret: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`

## 3. Services

- **Stripe** → Workbench → Webhooks → endpoint `https://spiritofsanta.com/api/webhooks/stripe`,
  "Your account", **Snapshot**, API version **`2026-09-30.endive`**, the 10 events listed in
  `docs/vendor/stripe.md`. Copy its `whsec_` to the family project.
- **Resend**: domain `fyht4.com` verified (done). Sending-only API key.
- **Vercel Blob**: TWO public stores (owner 2026-12-15, docs/vendor/vercel-blob.md). The ORIGINAL store → connect to
  the **store** project (all environments; default `BLOB_*` names). The **MY_SANTA** store (Elf Shop pictures) →
  connect to **admin** and **family** with the prefix `MY_SANTA` (Production + Preview). Both stores must be PUBLIC.
- **Vercel Cron** (4 jobs). The team is on **Pro** (checked 2026-12-26). `/api/cron/prices` runs three times a night, which Hobby
  REFUSES (once a day at most: docs/vendor/web-push.md §7): on Hobby the family site would no longer deploy.
  - store: `apps/store/vercel.json` → `/api/cron/purge-signups` (unconfirmed sign-ups).
  - family: `apps/family/vercel.json` → `/api/cron/money` 08:00 UTC (donation split, Jan 1 season end, pay-later link
    expiry, waiting tax receipts). Lives in the family app because it has the Stripe/Twilio/email secrets.
  - family: `/api/cron/prices` 01:00, 03:00, 05:00 UTC: weekly price check of the gifts to buy (docs/plans/shop-pages.md).
  - family: `/api/cron/reminders` 22:00 UTC (4–5 pm Central in winter): good-deed reminders on phones. Refuses to send
    outside 9 am–8 pm Central whatever the schedule; does nothing without the VAPID keys.
  All need `CRON_SECRET` (same long random value is fine) in their Vercel project.

- **Twilio (family project):** `TWILIO_ACCOUNT_SID` (AC…), `TWILIO_AUTH_TOKEN` (or `TWILIO_API_KEY_SID` + `TWILIO_API_KEY_SECRET`),
  `TWILIO_PHONE_NUMBER` in E.164 (+1…) or `TWILIO_MESSAGING_SERVICE_SID`. Texts only go out once Toll-Free Verification
  is approved. See docs/vendor/twilio.md.
- **Before Dec 1 (admin):** set the platform fee in /settings (the split refuses to run without it), and
  for tax receipts the charity name + EIN + "receipts cover gifts from" day.
- **MongoDB Atlas**: allow Vercel to connect (Network Access). Recommended: one DB user per app
  (least privilege), and for the ledger, a role with only find/insert on `transactions` and
  `auditlogs` (see CODEMAP "Security TODO").

## 4. One-time database step (required)

Production doesn't build indexes automatically. Unique indexes prevent double-crediting
payments and reuse of email links; TTL indexes run the cleanups. Run once (and after any
index change), with the PRODUCTION URI:

```powershell
$env:MONGODB_URI = "<production URI>"; npm run db:sync-indexes; Remove-Item Env:MONGODB_URI
```

## 5. First admin account

There's no public admin sign-up (by design). From your computer, with the PRODUCTION URI:

```powershell
$env:MONGODB_URI = "<production URI>"; $env:ADMIN_EMAIL = "you@example.com"; $env:ADMIN_PASSWORD = "<long passphrase>"
npm run admin:create
Remove-Item Env:MONGODB_URI, Env:ADMIN_EMAIL, Env:ADMIN_PASSWORD
```

Then sign in at `https://admin.spiritofsanta.com/signin` (leave the code box blank the first time).
You'll be asked to set up two-step sign-in: scan the QR code with an authenticator app
(Google/Microsoft Authenticator, 1Password), type the code, and **save the 10 recovery codes**.
**Sign-in says "That didn't work" but the account was created?** (2026-11-06) Every SERVER error during sign-in shows
that same message on purpose. Vercel → admin → Logs shows the real reason: `[auth] sign-in refused (admin): <reason> · db=<database>`
(reasons: no_account, bad_password, locked, not_active, wrong_app, code_missing/code_wrong/code_reused) or
`[auth] sign-in error:` for a crash. `no_account · db=test` = MONGODB_URI has no database name (since 2026-11-06 the apps REFUSE to start without one).
**All three projects (since 2026-12-26): MONGODB_URI comes from the linked Vercel database resource `santaAdmin`, so never paste one.
`MONGODB_DB=spiritofsanta` is set beside it** (the linked address has no database name).
**Change the database password:** `vercel integration resource secrets rotate santaAdmin --delay-old-secrets-expiration 3h`, then redeploy
all three projects before the 3 hours end, then `npm run db:set-local` for the .env.local files on your PC. Sign-in check:
1. `npm run admin:check` (read-only, same env vars as admin:create) using the EXACT `MONGODB_URI` from the
   Vercel admin project: must say database "spiritofsanta", account found, `password matches: YES`.
   "no account" → the site uses another database/cluster than the one you created the admin in.
2. Atlas → Network Access must allow Vercel (`0.0.0.0/0`; Vercel IPs change). Log shows `MongooseServerSelectionError`.
3. `MFA_ENCRYPTION_KEY` (32 bytes base64url) set in the admin project, and the project REDEPLOYED after any env change.

Lost phone and recovery codes? Re-run `npm run admin:create` for that email: it resets the password
and two-step sign-in. (The password is hashed with argon2id and
never printed; re-running resets it and signs out old sessions.)

## 6. Store item window and season dates

Admin app → **Season** (`/season`). Stores can add/price items Jan 1 – Mar 31 automatically; to onboard
stores earlier, set the store item window to **Open now** (and back to **Automatic** later). Season dates
(open / freeze / close) can be changed there until that season opens; after that they lock and only the
**emergency freeze** switch is available. Every change is in the audit log.

## 7. Before announcing

- Review the DRAFT store agreement wording (`apps/store/messages/*.json` → `StoreAgreement`).
- Confirm the sender address and set `RESEND_REPLY_TO`.
- Smoke test on production: store sign-up → confirm email → admin approve → add an item.

## 8. Snap a Gift (built, switched off)

Before switching it on, follow `docs/plans/snap-launch-checklist.md`: `ANTHROPIC_API_KEY` (family + admin),
the MY_SANTA Blob store connected to family + admin (`MY_SANTA_READ_WRITE_TOKEN` + `MY_SANTA_STORE_ID`), `FAMILY_APP_URL` (admin + store), Anthropic Console
spend limit + web search, `npm run db:sync-indexes` then `npm run db:seed-house-store`, lawyer + Spanish review, the
offline eval, and the admin kill switch LAST.

## 8b. Good-deed reminders on the phone (built, off until the keys are set)

1. `npm run push:keys` on your own computer prints a NEW key pair: paste `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and
   `VAPID_SUBJECT` (a `mailto:` address you read) into Vercel **family** (Production + Preview), then redeploy. Without
   them the feature hides itself. Never set `SOS_FAKE_PUSH_ORIGIN` in Vercel (test-only; production refuses it anyway).
2. `npm run db:sync-indexes` with the production URI (section 4) for the new `pushdevices` indexes.
3. On an iPhone: open the site in Safari → Share → **Add to Home Screen** → open it from the new icon → sign in →
   Parent area → Phone reminders → tick children → Turn on reminders → Send a test. (An icon added before this
   release opens the browser: delete it and add it again.) Android/computers work from the browser too.
4. Lawyer review of the privacy section (lawyer-packet §5e) before announcing it.

## 9. Rolling back a deployment (Vercel "Instant Rollback")

- **Family app, December 1 to December 31: do NOT roll back past the "Donations open all year" change** (commit
  702b097 and its review fixes, plan docs/plans/donate-year-round.md) unless /donate is paused first:
  1. Admin → **Season** → **emergency freeze** (force-freeze) ON. /donate stops opening new checkouts.
  2. Wait 24 hours: every checkout already open expires (they live at most 23.5 hours), and check in the Stripe
     dashboard (Developers → Webhooks) that no delivery to the family app is failing or waiting for a retry.
  3. Then roll back. Switch the freeze off only after rolling forward again.

  Why: the older code files every community gift it records under the CALENDAR year and does not know
  "whole program" gifts. In December that is the pool already shared out on Dec 1, so a gift paid in an open
  checkout, or a webhook Stripe redelivers, would be stranded there (never shared, then kept by the Jan 1 season end),
  and a whole-program gift would be pooled for kids.
- Any other month, or the store/admin apps: rolling back is safe for the pool year (old and new code agree from
  January 1 until the freeze date), but the older code would still pool a whole-program gift for all kids: prefer
  rolling forward with a fix.
