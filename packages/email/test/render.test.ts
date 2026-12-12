import { test } from "node:test";
import assert from "node:assert/strict";
import { assertSafeLink, digestLines, renderEmail } from "../src/render.ts";

const LINK = "https://store.spiritofsanta.com/verify?token=abc123";

test("renders English and Spanish with subject, text and html", () => {
  const en = renderEmail("verifyEmail", { link: LINK }, "en");
  assert.equal(en.subject, "Confirm your email for Spirit of Santa");
  assert.ok(en.text.includes(LINK));
  assert.ok(en.html.includes('lang="en"') && en.html.includes(LINK));
  const es = renderEmail("verifyEmail", { link: LINK }, "es");
  assert.equal(es.subject, "Confirma tu correo para Spirit of Santa");
  assert.ok(es.html.includes('lang="es"'));
  // Unknown locale from a bad DB value falls back to English instead of failing.
  assert.equal(renderEmail("resetPassword", { link: LINK }, "xx").subject, "Reset your Spirit of Santa password");
});

test("user-supplied values are escaped in HTML", () => {
  // The link is the only value in these templates; it is escaped as an attribute and as text.
  const r = renderEmail("resetPassword", { link: LINK + '&x="><script>alert(1)</script>' }, "en");
  assert.ok(!r.html.includes("<script>"), "raw tags must not appear");
});

test("links must point to our hosts (or localhost in dev)", () => {
  assert.equal(assertSafeLink("http://localhost:3001/verify?token=x"), "http://localhost:3001/verify?token=x");
  assert.ok(assertSafeLink("https://admin.spiritofsanta.com/x"));
  assert.ok(assertSafeLink("https://spiritofsanta.com/es/reset"));
  for (const bad of [
    "https://evil.example/verify",
    "https://spiritofsanta.com.evil.example/x",
    "http://spiritofsanta.com/x", // must be https outside localhost
    "javascript:alert(1)",
    "not a url",
  ]) {
    assert.throws(() => assertSafeLink(bad), bad);
  }
  assert.throws(() => renderEmail("resetPassword", { link: "https://evil.example" }, "en"));
});

test("notification emails get the opt-out footer links (escaped), only when given; foreign links refused", () => {
  const links = { optOut: "https://www.spiritofsanta.com/unsubscribe?t=a.b.c", oneClick: "https://www.spiritofsanta.com/api/unsubscribe?t=a.b.c", manage: "https://www.spiritofsanta.com/parent/notifications" };
  const r = renderEmail("giftOnItsWay", { link: LINK, kidName: "Mia", itemName: "Kite" }, "en", links);
  assert.ok(r.text.includes(`Stop emails like this: ${links.optOut}`) && r.text.includes(links.manage));
  assert.ok(r.html.includes("unsubscribe?t=a.b.c") && r.html.includes("Choose which emails you get"));
  const plain = renderEmail("giftOnItsWay", { link: LINK, kidName: "Mia", itemName: "Kite" }, "en");
  assert.ok(!plain.text.includes("Stop emails like this"));
  assert.throws(() => renderEmail("giftOnItsWay", { link: LINK, kidName: "Mia", itemName: "Kite" }, "en", { ...links, optOut: "https://evil.example/x" }));
});

test("email colours are the site's Winter Night palette (kept in step with packages/ui/src/theme.css)", async () => {
  const { readFile } = await import("node:fs/promises");
  const { EMAIL_COLORS } = await import("../src/render.ts");
  const css = (await readFile(new URL("../../ui/src/theme.css", import.meta.url), "utf8")).toLowerCase();
  // #e2e8f0 (the footer rule line) is email-only; every other colour must be a site colour.
  for (const [name, hex] of Object.entries(EMAIL_COLORS)) {
    if (name === "rule") continue;
    assert.ok(css.includes(hex.toLowerCase()), `${name} ${hex} is not in theme.css`);
  }
});

test("Snap a Gift S5: digest line for presents the elves couldn't get, and the two parent emails (EN + ES)", () => {
  assert.equal(digestLines("en", [{ kid: "Mia", snapMissed: 1 }]), "Mia: 1 Snap a Gift present Santa's elves couldn't get");
  assert.equal(digestLines("es", [{ kid: "Mia", deeds: 2, snapMissed: 2 }]), "Mia: 2 buenas acciones agradecidas · 2 regalos de Foto de un regalo que los duendes no pudieron conseguir");
  for (const locale of ["en", "es"]) {
    for (const template of ["photoGiftAdded", "photoGiftCheck"] as const) {
      const e = renderEmail(template, { link: "https://www.spiritofsanta.com/parent", kidName: "<Mia>", itemName: "Fire & Station" }, locale);
      assert.ok(e.html.includes("&lt;Mia&gt;") && e.html.includes("Fire &amp; Station"), `${template}/${locale} escapes values`);
      assert.ok(!e.subject.includes("Mia") && !e.subject.includes("Fire"), "the subject never names the child or the gift");
    }
  }
});

test("deed helpers H2: the invite escapes the parent-typed helper name and explains texts + STOP in both languages", () => {
  const link = "https://www.spiritofsanta.com/helper/accept?token=abc";
  const en = renderEmail("inviteHelper", { link, helperName: "<b>Rose</b>" }, "en");
  assert.ok(!en.html.includes("<b>Rose</b>") && en.html.includes("&lt;b&gt;Rose&lt;/b&gt;"), "name escaped in HTML");
  assert.ok(en.text.includes("STOP") && en.text.includes("pay later") && en.text.includes("never required"));
  const es = renderEmail("inviteHelper", { link, helperName: "Rosa" }, "es");
  assert.ok(es.text.includes("STOP") && es.text.includes("nunca obligatorias"));
  // The parent's "offer waiting" note is a notification (opt-out links), with no "ignore this email" advice.
  const links = { optOut: "https://www.spiritofsanta.com/unsubscribe?t=a.b.c", oneClick: "https://www.spiritofsanta.com/api/unsubscribe?t=a.b.c", manage: "https://www.spiritofsanta.com/parent/notifications" };
  const wait = renderEmail("deedOfferWaiting", { link: "https://www.spiritofsanta.com/parent" }, "en", links);
  assert.ok(wait.text.includes("Stop emails like this") && !wait.text.includes("you can ignore this email"));
});

test("deed helpers H3: requester emails carry only our link (no typed text), both languages; digest offers line", () => {
  const link = "https://www.spiritofsanta.com/ask/confirm?token=abc";
  for (const locale of ["en", "es"] as const) {
    const c = renderEmail("deedRequestConfirm", { link }, locale);
    assert.ok(c.text.includes(link) && c.text.includes("48"), "confirm link + its 48 h lifetime");
    // Unknown extra values must never be printed (the template has no slot for any typed text).
    const sneaky = renderEmail("deedRequestConfirm", { link, name: "BUY CHEAP PILLS" } as never, locale);
    assert.ok(!sneaky.text.includes("BUY CHEAP") && !sneaky.html.includes("BUY CHEAP"));
    const yes = renderEmail("deedRequestYes", { link: "https://www.spiritofsanta.com/" }, locale);
    const no = renderEmail("deedRequestNo", { link: "https://www.spiritofsanta.com/" }, locale);
    assert.ok(!yes.text.includes("you can ignore this email") && !no.text.includes("you can ignore this email"));
  }
  assert.ok(renderEmail("deedRequestYes", { link: "https://www.spiritofsanta.com/" }, "en").text.includes("A parent will contact you"));
  assert.ok(renderEmail("deedRequestNo", { link: "https://www.spiritofsanta.com/" }, "en").text.includes("can't do it this time"));
  assert.ok(renderEmail("deedRequestYes", { link: "https://www.spiritofsanta.com/" }, "es").text.includes("se pondrán en contacto contigo"));
  // H4: "your good deed is done" carries ONLY the deed's /d/ link (no names); tips never required; no "ignore" line.
  for (const locale of ["en", "es"] as const) {
    const done = renderEmail("deedOfferDone", { link: "https://www.spiritofsanta.com/d/abc" }, locale);
    assert.ok(done.text.includes("https://www.spiritofsanta.com/d/abc") && done.html.includes("https://www.spiritofsanta.com/d/abc"));
    assert.ok(!done.text.includes("you can ignore this email"));
  }
  assert.ok(renderEmail("deedOfferDone", { link: "https://www.spiritofsanta.com/d/abc" }, "en").text.includes("Tips are never required"));
  assert.equal(digestLines("en", [{ kid: "Mia", deeds: 1 }], { offersWaiting: 2 }), "Mia: 1 good deed thanked\n\n2 good-deed offers are waiting for your answer in the parent area.");
  assert.equal(digestLines("es", [], { offersWaiting: 1 }), "1 oferta de buena acción espera tu respuesta en el área de padres.");
  assert.equal(digestLines("en", [{ kid: "Mia", deeds: 1 }]), "Mia: 1 good deed thanked", "no offers line without offers");
});

// Owner 2026-12-12: a December gift waits for NEXT Christmas; its receipt (dated the gift day) names that Christmas.
test("donation receipt names next Christmas only when the gift is for a later year", () => {
  const v = { link: "https://spiritofsanta.com/donate", receiptNo: "SOS-2026-ABC", amount: "$50.00", date: "December 12, 2026", donorName: "Pat", orgName: "Test Charity", ein: "12-3456789", orgAddress: "1 Main St", designation: "none", zip: "" };
  const later = renderEmail("donationReceipt", { ...v, christmas: "2027" }, "en");
  assert.ok(later.text.includes("This gift will be shared with children for Christmas 2027."));
  assert.ok(later.text.includes("Date: December 12, 2026") && later.text.includes("Receipt number: SOS-2026-ABC"));
  const same = renderEmail("donationReceipt", { ...v, christmas: "none" }, "en");
  assert.ok(!same.text.includes("Christmas 20") && !same.text.includes("none"));
  assert.ok(same.text.includes("a program of Test Charity.\n\nReceipt number:"), "no empty extra paragraph");
  const es = renderEmail("donationReceipt", { ...v, christmas: "2027" }, "es");
  assert.ok(es.text.includes("para la Navidad de 2027"));
  assert.ok(!renderEmail("donationReceipt", { ...v, christmas: "none" }, "es").text.includes("Navidad de"));
});

// Owner 2026-12-12: the receipt says what the gift is for. General = unrestricted; ZIP = children in that ZIP.
test("donation receipt names the designation (unrestricted / ZIP / all children); older rows say nothing", () => {
  const v = { link: "https://spiritofsanta.com/donate", receiptNo: "SOS-2026-ABC", amount: "$50.00", date: "December 12, 2026", donorName: "Pat", orgName: "Test Charity", ein: "12-3456789", orgAddress: "1 Main St", christmas: "none" };
  assert.ok(renderEmail("donationReceipt", { ...v, designation: "general", zip: "" }, "en").text.includes("This is an unrestricted gift"));
  assert.ok(renderEmail("donationReceipt", { ...v, designation: "zip", zip: "50588" }, "en").text.includes("children registered in ZIP code 50588"));
  assert.ok(renderEmail("donationReceipt", { ...v, designation: "allKids", zip: "" }, "en").text.includes("for all registered children"));
  assert.ok(renderEmail("donationReceipt", { ...v, designation: "general", zip: "" }, "es").text.includes("donación sin restricciones"));
  const old = renderEmail("donationReceipt", { ...v, designation: "none", zip: "" }, "en").text;
  assert.ok(!old.includes("unrestricted") && old.includes("a program of Test Charity.\n\nReceipt number:"));
});
