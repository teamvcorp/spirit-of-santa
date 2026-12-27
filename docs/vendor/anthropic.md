# Anthropic (Claude API): notes for Snap a Gift

> **2026-12-26: we no longer send any picture to Anthropic.** The photo call was removed (docs/plans/snap-simple.md). What remains: the admin's
> "Search the stores" and the price re-check, text only. The client safety settings below still apply to those; the photo parts are history.

Saved 2026-12-05 from the Claude API reference (claude-api skill, cached 2026-11-03). Used ONLY by `packages/vision`
(the one place that imports `@anthropic-ai/sdk`; owner rule: Anthropic's official SDK is the only new outside dependency).

## Package + credentials
- `npm install @anthropic-ai/sdk` (TypeScript SDK). Pin an EXACT version in `packages/vision/package.json`.
- Server-only env `ANTHROPIC_API_KEY` (family + admin Vercel projects; turbo.json; .env.example). Never `NEXT_PUBLIC_`.
  Locally: set the key in `apps/<app>/.env.local` (`ant auth login` is NOT used: we pass the key explicitly, see below).
- Timeout is in MILLISECONDS in TypeScript. Our client: `VISION_CLIENT_OPTIONS` in packages/vision/src/index.ts.

## Pinned client options (S4 review, checked in SDK 1.17.0 source)
The zero-arg `new Anthropic()` reads several ENVIRONMENT variables that could leak or reroute a child's photo, so every
one is pinned in code (`VISION_CLIENT_OPTIONS`; unit test "options are pinned" sets hostile env vars and checks):
| Env var the SDK would read | Risk | Pinned to |
|---|---|---|
| `ANTHROPIC_BASE_URL` (client.js ~104), or a credentials profile's `base_url` when no key is given | photo sent to a proxy/gateway | `baseURL: "https://api.anthropic.com"`; key passed explicitly; blank key → "busy", client never built |
| `ANTHROPIC_LOG` (client.js ~163); `debug` logs request options INCLUDING the body (client.js ~873) | base64 photo in Vercel logs / drains | `logLevel: "warn"` (no warn/error message in the SDK contains a request body) |
| `ANTHROPIC_OPEN_TELEMETRY*` (internal/tracing.js ~94); content mode `content` puts message content in spans | photo in a tracing backend | `openTelemetry: { propagation: false, traces: false }` (a GIVEN option is complete; env ignored) |
| (default `maxRetries` 2) | photo resent on timeout/408/429/5xx; notice says "sent once" | `maxRetries: 0`; one attempt, 30 s timeout; outage → "busy" (owner rule) |
When upgrading the SDK: re-check these variables (grep `readEnv(` in client.js and internal/tracing.js).

## Model
- `claude-opus-5-5` (the default; exact id, no date suffix). Thinking is always on (never send `{type:"disabled"}` or
  `budget_tokens`: 400). Effort is the depth control: `output_config.effort` ("low" for this classification job). Default
  effort on this model is `medium`, so set it explicitly. No assistant prefill (400). Forced `tool_choice` any/tool is a 400.

## Image input (vision)
```ts
content: [
  { type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } },
  { type: "text", text: "…fixed instruction…" },
]
```
We send ONLY a server-re-encoded JPEG (≤1568px long edge, EXIF/GPS stripped). Never names, ages, ids, prices, URLs.

## Structured output (the identify call)
`output_config: { format: { type: "json_schema", schema: SCHEMA }, effort: "low" }` on `client.messages.create`.
Read the first `text` block and JSON.parse it, then re-validate with our own Zod mirror (never trust it blindly).
Schema: `additionalProperties: false`, every field `required`, enums for verdict/category/etc. NO price/URL/approve field.
(The SDK also has `client.messages.parse` + `zodOutputFormat` from `@anthropic-ai/sdk/helpers/zod`; we use raw
json_schema + our own Zod so the SDK's zod-version coupling can't break us.)

## Stop reasons to handle
- `end_turn`: read the JSON.
- `refusal`: safety decline → treat as reject ("can't identify"); `stop_details.category` may say why.
- `max_tokens`: treat as "unsure" → reject/retake for the child.
Always check `stop_reason` BEFORE reading content.

## Refusal fallback (backup, owner 2026-12-05)
On Claude Opus 5.5 send the server-side fallback by default: `client.beta.messages.create({ betas:
["server-side-fallback-2026-07-01"], fallbacks: "default", … })`. A declined request is re-run on a fallback model in the
same call. A final `stop_reason: "refusal"` means the whole chain refused.

## Web search / fetch (admin "Find it" product lookup)
Server tools (run on Anthropic's side, no client loop):
`{ type: "web_search_20260318", name: "web_search", max_uses: 5, allowed_domains: [...retailer hosts] }`
`{ type: "web_fetch_20260318", name: "web_fetch", max_uses: 5, allowed_domains: [...] }`
- `allowed_domains` OR `blocked_domains`, never both. Web fetch only fetches URLs already in the conversation.
- Errors come back as HTTP 200 with an error object in the tool result block (not an exception).
- `stop_reason: "pause_turn"`: append the response as an assistant message unchanged and call again (cap resumes).
- The answer is still a SUGGESTION: admin confirms retailer, link, price, picture; the server computes the price.

## Errors
Typed classes: `Anthropic.RateLimitError` (429), `Anthropic.InternalServerError`/529 overloaded, `Anthropic.APIConnectionError`,
`Anthropic.APIError` (base, `.status`). On 429/529/timeout (one attempt, no SDK retry): tell the child "the elves are busy", keep
nothing, don't count it against their daily limit.

## Data / privacy
- Commercial API inputs are not used for training; standard retention applies (~30 days) unless Zero Data Retention is
  arranged. Lawyer item: is that acceptable for children's photos, or get ZDR + DPA first (docs/legal/lawyer-packet.md).
- Never set `metadata.user_id` to anything identifying.

## Cost
claude-opus-5-5: $4 / $20 per million input/output tokens. One photo ≈ ~1,600 input tokens (≈1568px image) + ~200 output:
well under 1 cent per photo. Daily cap PHOTO_GIFT_AI_CALLS_PER_DAY bounds it.

## What S4 built (SDK 1.17.0, confirmed against the installed types 2026-12-05)
- `packages/vision` is the ONLY importer of `@anthropic-ai/sdk` (pinned `"1.17.0"`, no caret). `server-only` guards it.
- Call: `client.beta.messages.create({ model: "claude-opus-5-5", max_tokens: 2000, betas: ["server-side-fallback-2026-07-01"],
  fallbacks: "default", system, messages: [{ role: "user", content: [image, text] }], output_config: { format:
  { type: "json_schema", schema: IDENTIFY_SCHEMA }, effort: "low" } })`. Types: `Anthropic.Beta.Messages.
  MessageCreateParamsNonStreaming` (request), `BetaMessage` (response); `fallbacks` is typed `BetaFallbacksParam`.
- Structured outputs reject `maxLength`/`minLength`/`maxItems`/`minimum`/`maximum`/`pattern`: the JSON schema uses
  only types, enums, `required`, `additionalProperties: false`; the length caps + identifier regex live in our Zod mirror
  (`identifyAnswerSchema`, packages/vision/src/schema.ts), which also strips control/format characters (`\p{Cc}\p{Cf}`).
- The client is INJECTABLE (`identifyProduct(jpeg, { client })`, interface `VisionMessagesClient`): unit tests pass a stub,
  the real client is created lazily on first use (a missing key fails inside the try → "busy", never a crash).
- Any thrown error (APIConnectionError incl. timeout, 429, 5xx/529, auth) → `{ kind: "busy" }`; logged as class name +
  status only (never the photo, never the key).
- Fake client for dev/E2E: `fakeVisionClient()` (src/fake.ts), answer chosen by the JPEG's WIDTH (`FAKE_VISION_WIDTHS`).
  Used ONLY when `fakeVisionAllowed(env)`: `NODE_ENV !== "production"` AND `VERCEL` unset AND `SOS_FAKE_VISION === "1"`.
  It logs a warning each time it is used. Production builds can never pick it (NODE_ENV is "production" there).

## What S5 built: "Find it" (admin product lookup, SDK 1.17.0, 2026-12-05)
- `findProduct(query, { client? })` in packages/vision/src/find.ts (`runFind`). Sends ONLY product words (strict Zod
  `findQuerySchema`: brand, productName, visibleIdentifiers, ageGrade), never a name/age/id/price/URL.
- Tools: `web_search_20260318` + `web_fetch_20260318` (dynamic filtering versions for Opus 5.5), both with
  `allowed_domains = retailerSearchDomains()` (bare domains; a bare domain also allows its subdomains) and `max_uses: 5`;
  web fetch `max_content_tokens: 20000`. Plus a client tool `report_candidates` with `strict: true`.
- WHY a strict tool instead of `output_config.format` json_schema: structured outputs cannot be combined with citations
  (API 400), and web search results always carry citations. Strict tool input is still schema-guaranteed. Strict
  schemas: no length/min/max/pattern keywords (same limits as structured outputs); nullables as `["integer","null"]`.
  Our Zod `checkCandidates` re-checks every row anyway (allowlist, https, whole cents, ≤5, control chars stripped).
- `pause_turn` (server-side loop limit): append `msg.content` UNCHANGED as the assistant turn (no extra "continue" text)
  and re-send; send the last `container.id` as `container` on every later request (dynamic filtering runs code in a
  container). Capped at 3 resumes; then the admin types it in.
- Server-tool errors (e.g. `max_uses_exceeded`, `url_not_allowed`) arrive as HTTP 200 result blocks, not exceptions:
  they just mean fewer/no candidates.
- Per-request timeout 90 s (request option `{ timeout }`), whole lookup 240 s; page `maxDuration` 300.
- Web search must be enabled for the organization (Console privacy settings). Cost: $10 per 1,000 searches + tokens;
  capped per admin (20/h) and site-wide (100/day). ZDR note: dynamic filtering's code execution may not be covered by
  Zero Data Retention arrangements; only product words are sent, never child data.

## What S6 built: daily price/stock re-check (SDK 1.17.0, 2026-12-05)
- `recheckListing({ retailer, url, title }, { client? })` in packages/vision/src/recheck.ts (`runRecheck`). Sends ONLY the
  stored product link (re-checked against the retailer allowlist before sending) + the admin-typed product name.
- Tools: `web_fetch_20260318` ONLY (no web search: the page is known), `allowed_domains = retailerSearchDomains()`,
  `max_uses: 2`, `max_content_tokens: 20000`; plus strict client tool `report_listing` {is_this_product, price_cents,
  in_stock} (same citations reason as Find it). pause_turn handled like Find it (max 2 resumes); 60 s per request, 90 s
  per page. Any refusal / error / missing or bad report = `{ kind: "failed" }` (counted; 2 in a row hide the item).
- Failed page vs AI trouble (2026-12-26): a page that didn't load is an HTTP 200 answer with a `web_fetch_tool_result` block whose content is
  `web_fetch_tool_result_error` + `error_code`; the model may still "report" a guess, so with no successful fetch we return failed. Codes
  `too_many_requests` / `unavailable`, any HTTP error and `APIConnectionError` (not its timeout subclass) = `{ failed, busy: true }`: never counts against a gift.
- (Old caps, see docs/plans/shop-pages.md for today's.) Cost cap: FAVORITE_RECHECK_PER_RUN (20 pages) per daily run, 90 s budget, only while the season is open and the Snap
  switch is on. Web fetch has no per-use fee (tokens only).

## Barcode first (2026-12-25)
The identify schema gained one required string field, `barcode` (digits under a UPC/EAN barcode, "" if none). Still plain
types only (no pattern/length keywords). The check digit is verified by us (`checkedBarcode` in @repo/lib/photo-gifts), never
trusted from the model. "Find it" receives the checked number as an optional `upc` in its data JSON.
