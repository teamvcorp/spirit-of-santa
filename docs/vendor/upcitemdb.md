# UPCitemdb (barcode number -> product) — notes, read 2026-12-25

Used by: admin "Find it" for a Snap a Gift request that carries a checked barcode number
(`packages/families/src/upc-lookup.ts`). Only the barcode number is sent. Never a child, family, admin or price.

## Plans (devs.upcitemdb.com, 2026-12-25)
| Plan | Price | Lookups | Burst |
|---|---|---|---|
| FREE ("Explorer") | $0, no sign-up, no key | 100 requests/day (combined) | 6 lookups/minute, 1 connection |
| DEV | $99/month | 20,000/day | 15 per 30 s |
| PRO | $699/month | 150,000/day | 12 per second |

We use FREE. Our own caps are `UPC_LOOKUP_PER_DAY` (90) and `UPC_LOOKUP_PER_MINUTE` (5), so we stop before theirs.
FREE takes up to 2 numbers per call (comma separated); we send one. The 100/day is counted by caller IP (no key), and
Vercel's outgoing IPs are shared, so others can use it up: watch audit rows with `upcLookup: "unavailable"`.

## Endpoint
- FREE: `GET https://api.upcitemdb.com/prod/trial/lookup?upc=<digits>` — headers `Accept: application/json` only.
- Paid: `GET https://api.upcitemdb.com/prod/v1/lookup?upc=<digits>` — extra headers `user_key: <key>`, `key_type: 3scale`.
  To move to DEV: add the two headers from a server-only env var and change `/trial` to `/v1`. Nothing else changes.

## Response
`{ code, total, offset, items: [ { ean, title, upc?, brand, model, category, description, images[], offers[] ... } ] }`
We read ONLY `title`, `brand`, `category` of the first item that has a title (plain text, cleaned and cut). Images and offer links are ignored:
FREE offer links are redirected through upcitemdb.com (affiliate), and Amazon/eBay data is not in the API.

## Errors
`{ code, message }`: 400 INVALID_QUERY / INVALID_UPC, 404 NOT_FOUND, 429 EXCEED_LIMIT (daily) / TOO_FAST (burst: must
back off or the block is extended), 5xx SERVER_ERR (may be HTML). Headers: `X-RateLimit-Limit`, `-Remaining`, `-Reset`.
We treat 404 / empty items as "not in the database" and everything else as "couldn't ask right now"; no retry.

## Terms (devs.upcitemdb.com/termsofservice)
Licence "solely for Customer's operations"; no accuracy warranty. No explicit clause found on storing results. We keep
only the title and brand on the one request they belong to (deleted with the request). Ask info@upcitemdb.com before
building a larger cache.

## Security notes
- Fixed https host in code, 5 s timeout, `redirect: "error"`, response size capped, Zod-checked, text cleaned.
- The answer is third-party text: shown to the ADMIN only as plain text, as a hint. It never sets a price, a link or
  an approval, and it is passed to the AI "Find it" call as data, like the words read off the box.
