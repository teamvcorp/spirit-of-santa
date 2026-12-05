# Anthropic (Claude API): notes for Snap a Gift

Saved 2026-12-05 from the Claude API reference (claude-api skill, cached 2026-11-03). Used ONLY by `packages/vision`
(the one place that imports `@anthropic-ai/sdk`; owner rule: Anthropic's official SDK is the only new outside dependency).

## Package + credentials
- `npm install @anthropic-ai/sdk` (TypeScript SDK). Pin an EXACT version in `packages/vision/package.json`.
- Server-only env `ANTHROPIC_API_KEY` (family + admin Vercel projects; turbo.json; .env.example). Never `NEXT_PUBLIC_`.
  Locally: `ant auth login` also works (the zero-arg client picks it up), or set the key.
- `new Anthropic({ timeout: 30_000, maxRetries: 1 })`. Timeout is in MILLISECONDS in TypeScript.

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
`Anthropic.APIError` (base, `.status`). On 429/529/timeout after the SDK's retry: tell the child "the elves are busy", keep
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
- Call: `client.beta.messages.create({ model: "claude-opus-5-5", max_tokens: 600, betas: ["server-side-fallback-2026-07-01"],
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
