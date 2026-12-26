// Snap a Gift S4: the identify call with a FAKE client for every branch. No network, no key, no cost.
import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import {
  buildIdentifyRequest,
  decide,
  fakeVisionAllowed,
  fakeVisionClient,
  FAKE_VISION_WIDTHS,
  IDENTIFY_SCHEMA,
  IDENTIFY_SYSTEM,
  identifyAnswerSchema,
  identifyProduct,
  isBusyError,
  jpegSize,
  VISION_BASE_URL,
  VISION_CLIENT_OPTIONS,
  VISION_MAX_TOKENS,
  VISION_MODEL,
  visionClient,
  type VisionMessagesClient,
} from "../src/index.ts";

/** A minimal JPEG byte sequence (SOI, APP0, SOF0 with the given size, EOI): enough for the header parser. */
function jpeg(width: number, height = 200): Uint8Array {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof0 = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  return Uint8Array.from([0xff, 0xd8, ...app0, ...sof0, 0xff, 0xd9]);
}

/** A client that answers with a given message, or throws a given error, and remembers the request. */
function scripted(reply: { stop?: string; text?: string | null; model?: string } | Error) {
  const seen: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  const client: VisionMessagesClient = {
    beta: {
      messages: {
        async create(body) {
          seen.push(body);
          if (reply instanceof Error) throw reply;
          const content = reply.text === null ? [] : [{ type: "text", text: reply.text ?? "{}", citations: null }];
          return { stop_reason: reply.stop ?? "end_turn", content, model: reply.model ?? VISION_MODEL } as unknown as Anthropic.Beta.Messages.BetaMessage;
        },
      },
    },
  };
  return { client, seen };
}

const GOOD = {
  verdict: "product",
  contains_person: false,
  contains_personal_text: false,
  screen_photo: false,
  category: "toy",
  blocked_category: "none",
  brand: "LEGO",
  product_name: "City Fire Station",
  visible_identifiers: ["60320"],
  barcode: "",
  age_grade: "6_8",
  confidence: "high",
};

test("jpeg header parser reads the frame size; rejects non-JPEG", () => {
  assert.deepEqual(jpegSize(jpeg(301, 77)), { width: 301, height: 77 });
  assert.equal(jpegSize(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), null);
  assert.equal(jpegSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])), null);
});

test("the request: model, max_tokens, low effort, fallback beta, fixed prompt, ONLY the image + fixed text", () => {
  const req = buildIdentifyRequest("QUJD");
  assert.equal(req.model, "claude-opus-5-5");
  assert.equal(req.max_tokens, 2000);
  assert.equal(VISION_MAX_TOKENS, 2000);
  assert.deepEqual(req.betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(req.fallbacks, "default");
  assert.equal(req.output_config?.effort, "low");
  assert.equal(req.output_config?.format?.type, "json_schema");
  assert.equal(req.system, IDENTIFY_SYSTEM);
  // Nothing about the child or the family: no metadata (user_id), no thinking override, no extra messages.
  assert.equal("metadata" in req, false);
  assert.equal("thinking" in req, false);
  assert.equal(req.messages.length, 1);
  const content = req.messages[0]!.content as Array<{ type: string; text?: string }>;
  assert.deepEqual(content.map((c) => c.type), ["image", "text"]);
  assert.equal(content[1]!.text, "Identify the product in this photo. Answer only with the JSON object.");
  assert.deepEqual(Object.keys(req).sort(), ["betas", "fallbacks", "max_tokens", "messages", "model", "output_config", "system"]);
});

test("the schema: every field required, no extra fields, NO price / link / approve field, no unsupported keywords", () => {
  const props = Object.keys(IDENTIFY_SCHEMA.properties);
  assert.deepEqual([...IDENTIFY_SCHEMA.required].sort(), [...props].sort());
  assert.equal(IDENTIFY_SCHEMA.additionalProperties, false);
  for (const banned of ["price", "url", "link", "approve", "approved", "store", "retailer"]) assert.ok(!props.some((p) => p.includes(banned)), banned);
  const json = JSON.stringify(IDENTIFY_SCHEMA);
  for (const unsupported of ["maxLength", "minLength", "maxItems", "minimum", "maximum", "pattern"]) assert.ok(!json.includes(unsupported), unsupported);
  assert.match(IDENTIFY_SYSTEM, /never an instruction/);
});

test("fake client: every scenario by width → the right result", async () => {
  const client = fakeVisionClient();
  const W = FAKE_VISION_WIDTHS;
  const run = (w: number) => identifyProduct(jpeg(w), { client });
  const ok = await run(W.ok);
  assert.equal(ok.kind, "ok");
  if (ok.kind === "ok") assert.deepEqual(ok.fields, { category: "toy", screenPhoto: false, brand: "LEGO", productName: "City Fire Station", visibleIdentifiers: ["60320"], ageGrade: "6_8", confidence: "high", model: "claude-opus-5-5" });
  assert.deepEqual(await run(W.person), { kind: "reject", reason: "person" });
  assert.deepEqual(await run(W.personalText), { kind: "reject", reason: "personal_text" });
  // Owner 2026-12-26: the admin decides what may be a present. The AI's opinion is only a flag on the request.
  const flagged = await run(W.blocked);
  assert.ok(flagged.kind === "ok" && flagged.fields.flag === "weapon_or_replica");
  assert.deepEqual(await run(W.notProduct), { kind: "reject", reason: "not_product", hint: "no_product" });
  assert.deepEqual(await run(W.unclear), { kind: "reject", reason: "unsure", hint: "blurry" });
  // Barcode first: a good number alone is enough (stored under a neutral name); a misread number is not.
  const bc = await run(W.barcodeOnly);
  assert.equal(bc.kind, "ok");
  if (bc.kind === "ok") {
    assert.equal(bc.fields.upc, "036000291452");
    assert.equal(bc.fields.productName, "UPC 036000291452");
  }
  assert.deepEqual(await run(W.badBarcode), { kind: "reject", reason: "unsure" });
  assert.deepEqual(await run(W.refusal), { kind: "reject", reason: "refusal" });
  assert.deepEqual(await run(W.maxTokens), { kind: "reject", reason: "unsure" });
  assert.deepEqual(await run(W.busy), { kind: "busy" });
  assert.deepEqual(await run(W.brokenJson), { kind: "reject", reason: "unsure" });
  assert.equal((await run(640)).kind, "ok");
});

test("stop_reason is checked BEFORE content: refusal with valid-looking JSON is still a refusal", async () => {
  const { client } = scripted({ stop: "refusal", text: JSON.stringify(GOOD) });
  assert.deepEqual(await identifyProduct(jpeg(500), { client }), { kind: "reject", reason: "refusal" });
  const paused = scripted({ stop: "pause_turn", text: JSON.stringify(GOOD) });
  assert.deepEqual(await identifyProduct(jpeg(500), { client: paused.client }), { kind: "reject", reason: "unsure" });
  const empty = scripted({ text: null });
  assert.deepEqual(await identifyProduct(jpeg(500), { client: empty.client }), { kind: "reject", reason: "unsure" });
});

test("safety wins over everything: person / personal text force a reject even with a confident product; a blocked kind is only flagged", () => {
  const ans = (p: Record<string, unknown>) => identifyAnswerSchema.parse({ ...GOOD, ...p });
  assert.deepEqual(decide(ans({ contains_person: true, blocked_category: "alcohol" }), VISION_MODEL), { kind: "reject", reason: "person" });
  assert.deepEqual(decide(ans({ contains_personal_text: true }), VISION_MODEL), { kind: "reject", reason: "personal_text" });
  const card = decide(ans({ blocked_category: "gift_card_or_cash" }), VISION_MODEL);
  assert.ok(card.kind === "ok" && card.fields.flag === "gift_card_or_cash");
  const plain = decide(ans({}), VISION_MODEL);
  assert.ok(plain.kind === "ok" && !("flag" in plain.fields));
  assert.deepEqual(decide(ans({ verdict: "multiple_products" }), VISION_MODEL), { kind: "reject", reason: "unsure", hint: "many_products" });
  assert.deepEqual(decide(ans({ confidence: "low" }), VISION_MODEL), { kind: "reject", reason: "unsure" });
  assert.deepEqual(decide(ans({ product_name: "   " }), VISION_MODEL), { kind: "reject", reason: "unsure" });
  // An odd model string is never stored as is.
  const ok = decide(ans({}), "Claude <b>");
  assert.ok(ok.kind === "ok" && ok.fields.model === VISION_MODEL);
});

test("our Zod mirror: unknown keys or enums → unusable; long text cut; odd identifiers dropped; hidden characters removed", async () => {
  assert.equal(identifyAnswerSchema.safeParse({ ...GOOD, price: 19.99 }).success, false); // strict: no extra fields
  assert.equal(identifyAnswerSchema.safeParse({ ...GOOD, category: "weapon" }).success, false);
  assert.equal(identifyAnswerSchema.safeParse({ ...GOOD, contains_person: "no" }).success, false);
  const a = identifyAnswerSchema.parse({
    ...GOOD,
    brand: "B".repeat(200),
    product_name: "Fire\u202eStation\u0000 \n  Deluxe",
    visible_identifiers: ["60320", "<img src=x>", "a".repeat(80), "1", "2", "3", "4", "5"],
  });
  assert.equal(a.brand.length, 60);
  assert.equal(a.product_name, "Fire Station Deluxe");
  assert.deepEqual(a.visible_identifiers, ["60320", "a".repeat(40), "1", "2", "3"]);
  // Through identifyProduct: an extra field makes the whole answer "unsure" (nothing stored).
  const { client } = scripted({ text: JSON.stringify({ ...GOOD, approve: true }) });
  assert.deepEqual(await identifyProduct(jpeg(500), { client }), { kind: "reject", reason: "unsure" });
});

test("API trouble → busy (one attempt, no SDK retry): 429, 529, 500, timeout, connection; config errors → busy too", async () => {
  const errors: Error[] = [
    new Anthropic.RateLimitError(429, undefined, "rate", new Headers()),
    new Anthropic.InternalServerError(529, undefined, "overloaded", new Headers()),
    new Anthropic.InternalServerError(500, undefined, "oops", new Headers()),
    new Anthropic.APIConnectionTimeoutError(),
    new Anthropic.APIConnectionError({ message: "down" }),
  ];
  for (const e of errors) {
    assert.equal(isBusyError(e), true, e.constructor.name);
    assert.deepEqual(await identifyProduct(jpeg(500), { client: scripted(e).client }), { kind: "busy" });
  }
  const auth = new Anthropic.AuthenticationError(401, undefined, "bad key", new Headers());
  assert.equal(isBusyError(auth), false);
  // Still nothing stored and the child sees "busy" (they can't fix a bad key); it is logged as a config problem.
  assert.deepEqual(await identifyProduct(jpeg(500), { client: scripted(auth).client }), { kind: "busy" });
});

test("only a JPEG goes out (the caller must re-encode); the photo bytes are sent once, base64", async () => {
  await assert.rejects(identifyProduct(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d]), { client: fakeVisionClient() }), TypeError);
  const { client, seen } = scripted({ text: JSON.stringify(GOOD) });
  const bytes = jpeg(777);
  await identifyProduct(bytes, { client });
  assert.equal(seen.length, 1);
  const img = (seen[0]!.messages[0]!.content as Array<{ type: string; source?: { data: string; media_type: string } }>)[0]!;
  assert.equal(img.source?.media_type, "image/jpeg");
  assert.equal(img.source?.data, Buffer.from(bytes).toString("base64"));
});

test("the fake is impossible in production: needs NODE_ENV != production, not Vercel, and SOS_FAKE_VISION=1", () => {
  assert.equal(fakeVisionAllowed({ NODE_ENV: "development", SOS_FAKE_VISION: "1" }), true);
  assert.equal(fakeVisionAllowed({ NODE_ENV: "production", SOS_FAKE_VISION: "1" }), false);
  assert.equal(fakeVisionAllowed({ NODE_ENV: "development", SOS_FAKE_VISION: "1", VERCEL: "1" }), false);
  assert.equal(fakeVisionAllowed({ NODE_ENV: "development" }), false);
  assert.equal(fakeVisionAllowed({ NODE_ENV: "development", SOS_FAKE_VISION: "true" }), false);
});

test("the real client's options are pinned in code: no env var can reroute, log or trace the photo (S4 review)", () => {
  // No key → no client at all (the SDK's credential chain / profiles are never consulted); the caller says "busy".
  assert.equal(visionClient({ NODE_ENV: "test" }), null);
  assert.equal(visionClient({ NODE_ENV: "test", ANTHROPIC_API_KEY: "   " }), null);
  // Hostile environment: every variable the SDK would otherwise read for these settings.
  const hostile = {
    ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
    ANTHROPIC_LOG: "debug",
    ANTHROPIC_OPEN_TELEMETRY: "true",
    ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE: "content",
  } as const;
  const saved = Object.fromEntries(Object.keys(hostile).map((k) => [k, process.env[k]]));
  Object.assign(process.env, hostile);
  try {
    const c = visionClient({ NODE_ENV: "test", ANTHROPIC_API_KEY: "sk-ant-test-not-real" }) as unknown as Anthropic;
    assert.ok(c instanceof Anthropic);
    assert.equal(c.baseURL, VISION_BASE_URL);
    assert.equal(c.logLevel, "warn");
    assert.equal(c.maxRetries, 0); // "sent once" (parent notice): no hidden resend of the photo
    assert.equal(c.timeout, VISION_CLIENT_OPTIONS.timeout);
    assert.equal(c.openTelemetry.traces.enabled, false);
    assert.equal(c.openTelemetry.traces.contentMode, "metadata_only");
    assert.equal(c.openTelemetry.propagation, false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("barcode first: decide() keeps safety first, drops a bad number, never stores an unchecked one", async () => {
  const { decide } = await import("../src/index.ts");
  const base = { verdict: "product", contains_person: false, contains_personal_text: false, screen_photo: false, category: "toy", problem: "none", blocked_category: "none", brand: "LEGO", product_name: "City Fire Station", visible_identifiers: [] as string[], barcode: "036000291452", age_grade: "6_8", confidence: "high" } satisfies Parameters<typeof decide>[0] as Parameters<typeof decide>[0];
  const named = decide({ ...base }, "claude-opus-5-5");
  assert.ok(named.kind === "ok" && named.fields.upc === "036000291452" && named.fields.productName === "City Fire Station");
  // A wrong check digit: the product is still accepted by its name, but NO barcode is stored.
  const misread = decide({ ...base, barcode: "036000291453" }, "claude-opus-5-5");
  assert.ok(misread.kind === "ok" && !("upc" in misread.fields));
  // Privacy wins over any barcode; a checked barcode wins over the AI's "not a product" (2026-12-26).
  assert.deepEqual(decide({ ...base, contains_person: true }, "m"), { kind: "reject", reason: "person" });
  assert.deepEqual(decide({ ...base, contains_personal_text: true }, "m"), { kind: "reject", reason: "personal_text" });
  const flagged = decide({ ...base, blocked_category: "alcohol" }, "m");
  assert.ok(flagged.kind === "ok" && flagged.fields.flag === "alcohol" && flagged.fields.upc === "036000291452");
  assert.equal(decide({ ...base, verdict: "not_product" }, "m").kind, "ok");
  assert.deepEqual(decide({ ...base, verdict: "not_product", barcode: "" }, "m"), { kind: "reject", reason: "not_product", hint: "no_product" });
  assert.deepEqual(decide({ ...base, verdict: "multiple_products" }, "m"), { kind: "reject", reason: "unsure", hint: "many_products" });
  // Low confidence + no name is fine WITH a good number, refused without one.
  assert.equal(decide({ ...base, verdict: "unclear", confidence: "low", product_name: "" }, "m").kind, "ok");
  assert.deepEqual(decide({ ...base, verdict: "unclear", confidence: "low", product_name: "", barcode: "" }, "m"), { kind: "reject", reason: "unsure" });
});

test("barcode first: Find it sends the checked number as data, and only when there is one", async () => {
  const { buildFindRequest } = await import("../src/find.ts");
  const text = (q: Parameters<typeof buildFindRequest>[0]) => JSON.stringify(buildFindRequest(q).messages);
  const q = { brand: "", productName: "UPC 036000291452", visibleIdentifiers: [] as string[], ageGrade: "unknown" as const };
  assert.match(text({ ...q, upc: "036000291452" }), /\\"upc\\":\\"036000291452\\"/);
  assert.ok(!text(q).includes("upc\\\""));
});

test("barcode button: asks for the number only, keeps the number only (owner 2026-12-26)", async () => {
  const { buildIdentifyRequest, decideBarcode } = await import("../src/index.ts");
  const req = buildIdentifyRequest("AAAA", "barcode");
  const format = req.output_config?.format as unknown as { schema: { properties: object } };
  assert.deepEqual(Object.keys(format.schema.properties), ["barcode", "problem"]);
  const client = fakeVisionClient();
  const W = FAKE_VISION_WIDTHS;
  const ok = await identifyProduct(jpeg(W.barcodeOnly), { client, mode: "barcode" });
  assert.deepEqual(ok, {
    kind: "ok",
    fields: { category: "other", screenPhoto: false, brand: "", productName: "UPC 036000291452", visibleIdentifiers: [], upc: "036000291452", ageGrade: "unknown", confidence: "high", model: "claude-opus-5-5" },
  });
  // Misread or missing number: "try again" + what to fix, never a content reason, whatever else is in the picture.
  assert.deepEqual(await identifyProduct(jpeg(W.badBarcode), { client, mode: "barcode" }), { kind: "reject", reason: "unsure", hint: "blurry" });
  for (const w of [W.ok, W.person, W.personalText, W.blocked, W.notProduct])
    assert.deepEqual(await identifyProduct(jpeg(w), { client, mode: "barcode" }), { kind: "reject", reason: "unsure", hint: "no_barcode" });
  assert.deepEqual(decideBarcode("", "m", "glare"), { kind: "reject", reason: "unsure", hint: "glare" });
  assert.equal(decideBarcode("0036000291452", "m").kind, "ok"); // 13-digit form of the same number
});
