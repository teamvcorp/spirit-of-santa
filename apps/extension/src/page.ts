/** What the open page says about a present. Raw text: our SERVER decides what is kept (packages/lib/src/page-requests.ts). */
export type RawPage = { url: string; title: string; price: string; currency: string; image: string; barcode: string; /** the page itself says it sells ONE product */ product: boolean };

/**
 * Runs INSIDE the shop's page, once, when the add-on is opened. The browser copies this function's text there, so it
 * must not use anything from outside itself. It only reads; it changes nothing and sends nothing.
 * Shops describe a product in three ways, best first: product data for search engines (JSON-LD), share tags, headings.
 */
export function readPage(): RawPage {
  type Obj = Record<string, unknown>;
  const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);
  const text = (v: unknown, max: number) => (typeof v === "string" || typeof v === "number" ? String(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
  const meta = (...names: string[]) => {
    for (const n of names) {
      const c = document.querySelector<HTMLMetaElement>(`meta[property="${n}"], meta[name="${n}"]`)?.content.trim();
      if (c) return c;
    }
    return "";
  };
  const has = (o: Obj, type: RegExp) => list(o["@type"]).some((t) => typeof t === "string" && type.test(t));
  const herePath = location.pathname.replace(/\/+$/, "");
  const isHere = (u: unknown) => {
    try {
      const x = new URL(String(u), location.href);
      return x.pathname.replace(/\/+$/, "") === herePath && (x.search === "" || x.search === location.search);
    } catch {
      return false;
    }
  };

  const found: Obj[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 4 || found.length > 30) return;
    for (const o of list(v)) {
      if (!isObj(o)) continue;
      if (has(o, /(?:^|\/)Product(?:Group)?$/)) found.push(o);
      else for (const k of ["@graph", "mainEntity"]) walk(o[k], depth + 1);
    }
  };
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      walk(JSON.parse(s.textContent ?? ""), 0);
    } catch {
      // broken product data: the next way of reading is used
    }
  }
  const offersOf = (p: Obj) => list(p.offers).filter(isObj);
  const atThisPage = (p: Obj) => [p.url, p["@id"], ...offersOf(p).map((o) => o.url)].some((u) => u != null && isHere(u));
  const main = found.find(atThisPage) ?? found[0];
  // Sizes and colours: the one this page shows, if the shop says which.
  const p = (main && list(main.hasVariant).filter(isObj).find(atThisPage)) ?? main;

  let price = "";
  let currency = "";
  let barcode = "";
  if (p) {
    // One clear price only. Different prices for different sizes or sellers = no price (better none than a wrong one).
    const prices = new Set<string>();
    for (const o of offersOf(p)) {
      const spec = list(o.priceSpecification).find(isObj);
      const one = has(o, /AggregateOffer$/) ? (text(o.lowPrice, 40) === text(o.highPrice, 40) ? o.lowPrice : "") : (o.price ?? spec?.price);
      prices.add(text(one, 40));
      currency ||= text(o.priceCurrency ?? spec?.priceCurrency, 10);
    }
    if (prices.size === 1) price = [...prices][0]!;
    const code = [p, ...offersOf(p)].flatMap((o) => [o.gtin13, o.gtin12, o.gtin14, o.gtin]).map((g) => text(g, 20).replace(/\D/g, "")).find((g) => g.length >= 12);
    barcode = (code ?? "").replace(/^0(?=\d{13}$)/, "");
  } else {
    price = meta("product:price:amount", "og:price:amount") || text(document.querySelector('[itemtype$="/Product"] [itemprop="price"]')?.getAttribute("content"), 40);
    currency = meta("product:price:currency", "og:price:currency");
  }
  const picture = list(p?.image)[0];
  let image = "";
  try {
    const src = text(isObj(picture) ? (picture.url ?? picture.contentUrl) : picture, 2000) || meta("og:image");
    if (src) image = new URL(src, location.href).href;
  } catch {
    // no usable picture address
  }
  return {
    url: location.href,
    title: text(p?.name, 300) || text(main?.name, 300) || text(meta("og:title"), 300) || text(document.querySelector("h1")?.textContent, 300) || text(document.title, 300),
    price: text(price, 40),
    currency: text(currency, 10),
    image: image.length <= 1000 ? image : "",
    barcode,
    product: !!p || /product/i.test(meta("og:type")) || !!document.querySelector('[itemtype$="/Product"]'),
  };
}
