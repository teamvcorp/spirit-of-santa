// The AI client's safety rules (pinned options, no fake in production) + what the store search sends. No network, no key.
import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { fakeVisionAllowed, VISION_BASE_URL, VISION_CLIENT_OPTIONS, visionClient } from "../src/index.ts";

test("the fake is impossible in production: needs NODE_ENV != production, not Vercel, and SOS_FAKE_VISION=1", () => {
  assert.equal(fakeVisionAllowed({ NODE_ENV: "development", SOS_FAKE_VISION: "1" }), true);
  assert.equal(fakeVisionAllowed({ NODE_ENV: "production", SOS_FAKE_VISION: "1" }), false);
  assert.equal(fakeVisionAllowed({ NODE_ENV: "development", SOS_FAKE_VISION: "1", VERCEL: "1" }), false);
  assert.equal(fakeVisionAllowed({ NODE_ENV: "development" }), false);
  assert.equal(fakeVisionAllowed({ NODE_ENV: "development", SOS_FAKE_VISION: "true" }), false);
});

test("the real client's options are pinned in code: no env var can reroute, log or trace our requests (S4 review)", () => {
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
    assert.equal(c.maxRetries, 0); // no hidden, paid second attempt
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

test("barcode first: Find it sends the checked number as data, and only when there is one", async () => {
  const { buildFindRequest } = await import("../src/find.ts");
  const text = (q: Parameters<typeof buildFindRequest>[0]) => JSON.stringify(buildFindRequest(q).messages);
  const q = { brand: "", productName: "UPC 036000291452", visibleIdentifiers: [] as string[], ageGrade: "unknown" as const };
  assert.match(text({ ...q, upc: "036000291452" }), /\\"upc\\":\\"036000291452\\"/);
  assert.ok(!text(q).includes("upc\\\""));
});
