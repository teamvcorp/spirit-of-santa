/**
 * "Request from Santa": the add-on's window. Three screens: link this browser → pick a child and send → the answer.
 * Page text is only ever put on screen with textContent, never as HTML, so a shop's page can't inject anything here.
 */
import { cleanPageUrl, isProductPage } from "../../../packages/lib/src/page-url.ts";
import { forgetLink, link, savedLink, sendRequest, signIn, unlink, type Kid } from "./api.ts";
import { SITE } from "./config.ts";
import { readPage, type RawPage } from "./page.ts";

const t = (name: string, ...values: string[]) => chrome.i18n.getMessage(name, values);
const root = document.querySelector("main")!;
const LAST_KID = "last-kid";

/** Small helper: an element with text, attributes and children. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}
/** Replace the screen; focus goes to its heading, so a screen reader reads the new screen. */
function show(screen: string, heading: string, ...children: (Node | string)[]) {
  const h = el("h1", { tabIndex: -1 }, heading);
  root.dataset.screen = screen;
  root.replaceChildren(h, ...children);
  h.focus();
}
const p = (text: string, className = "") => el("p", { className }, text);
const siteLink = (text: string, path: string) => el("a", { href: SITE + path, target: "_blank", rel: "noreferrer" }, text);

const KNOWN = ["badCode", "limit", "tooMany", "badLink", "tooManyWaiting", "off", "closed", "full", "notFound", "offline"];
const errorText = (code: string) => t(`error_${KNOWN.includes(code) ? code : "other"}`);
const errorBox = () => el("p", { className: "error", role: "alert", hidden: true });
function fail(box: HTMLElement, code: string) {
  box.dataset.error = code;
  box.textContent = errorText(code);
  box.hidden = false;
}

function linkScreen(note = "") {
  const code = el("input", { id: "code", autocomplete: "off", spellcheck: false, maxLength: 12, required: true });
  const box = errorBox();
  const go = el("button", { type: "submit" }, t("agree"));
  const form = el("form", {}, el("label", { htmlFor: "code" }, t("codeLabel")), code, box, go);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    go.disabled = true;
    const r = await link(code.value).catch(() => ({ ok: false, error: "other" }) as const);
    if (r.ok) return void begin();
    go.disabled = false;
    fail(box, r.error);
  });
  show("link", t("linkTitle"), ...(note ? [p(note, "note")] : []), p(t("linkWhat")), p(t("linkHow")), form, siteLink(t("codeWhere"), "/parent/browser"), siteLink(t("privacy"), "/privacy"));
}

/** The open page, or null (a browser page, a PDF, our own site, a page without a web address). */
async function openPage(): Promise<{ raw: RawPage; url: string; host: string } | null> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === undefined) return null;
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPage });
    const clean = r?.result && cleanPageUrl(r.result.url);
    return clean && isProductPage(clean.url) && clean.host !== new URL(SITE).hostname ? { raw: r.result!, ...clean } : null;
  } catch {
    return null;
  }
}

type Linked = NonNullable<Awaited<ReturnType<typeof savedLink>>>;

function unlinkButton(l: Linked) {
  const b = el("button", { type: "button", className: "quiet" }, t("unlink"));
  let sure = false;
  b.addEventListener("click", async () => {
    if (!sure) {
      sure = true;
      b.textContent = t("unlinkSure");
      return;
    }
    b.disabled = true;
    const r = await unlink(l);
    // Our server didn't do it: keep the link, or the parent's list would still show this browser as linked.
    if (!r.ok && r.error !== "unlinked") {
      b.disabled = false;
      b.textContent = errorText(r.error);
      return;
    }
    await forgetLink();
    linkScreen(t("unlinked"));
  });
  return b;
}

function askScreen(l: Linked, kids: Kid[], page: NonNullable<Awaited<ReturnType<typeof openPage>>>) {
  const last = localStorage.getItem(LAST_KID);
  const first = kids.length === 1 ? kids[0]!.id : last;
  const radios = kids.map((k) => el("input", { type: "radio", name: "kid", value: k.id, required: true, checked: k.id === first }));
  const who = el("fieldset", {}, el("legend", {}, t("who")), ...kids.map((k, i) => el("label", { className: "kid" }, radios[i]!, el("span", {}, k.name))));
  const box = errorBox();
  const go = el("button", { type: "submit", className: "big" }, t("send"));
  const form = el("form", {}, who, box, go);
  // Made once per screen: pressing again after "no internet" can't make a second request.
  const clientRequestId = crypto.randomUUID();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const kidId = radios.find((r) => r.checked)?.value;
    if (!kidId) return;
    localStorage.setItem(LAST_KID, kidId);
    go.disabled = true;
    const { title, price, currency, image, barcode, url } = page.raw;
    // Only the CLEANED link leaves the browser; linkCut says that something was dropped, never what.
    const r = await sendRequest(l, { kidId, clientRequestId, url: page.url, linkCut: new URL(url).search !== "" || new URL(url).hash !== "", title, price, currency, image, barcode });
    if (!r.ok) {
      if (r.error === "unlinked") return lostLink();
      go.disabled = false;
      return fail(box, r.error);
    }
    const shop = r.kind === "inShop" && r.itemId ? [siteLink(t("inShopLink"), `/kids/${kidId}/gifts/${r.itemId}`)] : [];
    show(r.kind ?? "sent", t(r.kind === "sent" ? "sentTitle" : "goodNews"), p(t(r.kind === "inShop" ? "inShop" : r.kind === "listed" ? "listed" : "sent")), ...shop);
  });
  const card = el("div", { className: "present" }, el("strong", {}, page.raw.title || t("noName")), el("span", {}, page.host));
  show("ask", t("askTitle"), ...(page.raw.product ? [] : [p(t("isPresent"), "note")]), card, form, p(t("askNote"), "small"), unlinkButton(l));
}

async function lostLink() {
  await forgetLink();
  linkScreen(t("linkAgain"));
}

async function start() {
  const l = await savedLink();
  if (!l) return linkScreen();
  const [me, page] = await Promise.all([signIn(l), openPage()]);
  if (!me.ok) {
    if (me.error === "unlinked") return lostLink();
    const again = el("button", { type: "button" }, t("tryAgain"));
    again.addEventListener("click", () => {
      again.disabled = true; // a second sign-in at the same moment would spoil the first
      void begin();
    });
    return show("error", t("oops"), p(errorText(me.error)), again);
  }
  if (me.kids.length === 0) return show("no-kids", t("oops"), p(t("error_off")), unlinkButton(l));
  if (!page) return show("no-page", t("noPageTitle"), p(t("noPage")), unlinkButton(l));
  askScreen(l, me.kids, page);
}

/** Something unexpected (the browser's storage is broken or full): say so instead of showing "…" for ever. */
const begin = () => start().catch(() => show("error", t("oops"), p(errorText("other"))));

document.documentElement.lang = t("lang");
document.title = t("name");
void begin();
