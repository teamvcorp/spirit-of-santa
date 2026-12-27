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
  /** "Barbie &amp; Ken" in product data → "Barbie & Ken". DOMParser runs no scripts and loads nothing. */
  const decode = (s: string) => {
    if (!/&#?\w{2,8};/.test(s)) return s;
    try {
      return new DOMParser().parseFromString(s.replace(/</g, "&lt;"), "text/html").documentElement.textContent ?? s;
    } catch {
      return s;
    }
  };
  const text = (v: unknown, max: number) => (typeof v === "string" || typeof v === "number" ? decode(String(v).slice(0, 5000)).replace(/\s+/g, " ").trim().slice(0, max) : "");
  const meta = (...names: string[]) => {
    for (const n of names) {
      const c = document.querySelector<HTMLMetaElement>(`meta[property="${n}"], meta[name="${n}"]`)?.content.trim();
      if (c) return c;
    }
    return "";
  };
  const has = (o: Obj, type: RegExp) => list(o["@type"]).some((t) => typeof t === "string" && type.test(t));
  // The last part of the path is enough: "/collections/toys/products/a" and "/products/a" are the same present.
  const lastPart = (path: string) => path.replace(/\/+$/, "").split("/").pop()!.toLowerCase();
  const here = lastPart(location.pathname);
  const isHere = (u: unknown) => {
    try {
      const x = new URL(String(u), location.href);
      return here !== "" && lastPart(x.pathname) === here && (x.search === "" || x.search === location.search);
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
  const linksOf = (p: Obj) => [p.url, p["@id"], ...offersOf(p).map((o) => o.url)].filter((u) => u != null);
  const atThisPage = (p: Obj) => linksOf(p).some(isHere);
  // Pages also describe OTHER toys ("you may also like"), and some keep the last page's data. Taking the wrong one would
  // send its name and barcode. So: the product that links to this page, else the one named like this page's heading,
  // else a single product that doesn't say it lives elsewhere, else none (the share tags are used).
  const heading = text(document.querySelector("h1")?.textContent, 300).toLowerCase();
  const main = found.find(atThisPage) ?? found.find((p) => heading !== "" && text(p.name, 300).toLowerCase() === heading) ?? (found.length === 1 && linksOf(found[0]!).length === 0 ? found[0] : undefined);
  // Sizes and colours: the one this page shows, if the shop says which.
  const p = (main && list(main.hasVariant).filter(isObj).find(atThisPage)) ?? main;

  let price = "";
  let currency = "";
  let barcode = "";
  if (p) {
    // One clear price only. Different prices for different sizes or sellers = no price (better none than a wrong one).
    const prices = new Set<string>();
    for (const o of offersOf(p)) {
      // Not the crossed-out price.
      const spec = list(o.priceSpecification).filter(isObj).find((s) => !/ListPrice|SRP|MSRP|Strikethrough/i.test(text(s.priceType, 100)));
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
    // Big shops without product data (checked 2026-12-26: Walmart, Target; Amazon from its known page layout): the price a
    // visitor sees. The shop's own main price first; a general price mark only if the page shows a single one.
    if (!price) {
      const shown = (sel: string) => [...document.querySelectorAll(sel)].map((e) => text(e.textContent, 60)).filter((s) => s !== "");
      const marked = [...new Set(shown('[itemprop="price"]'))];
      const label = shown('[itemprop="price"][data-seo-id="hero-price"], [data-test="product-price"], #corePrice_feature_div .a-offscreen, #corePriceDisplay_desktop_feature_div .priceToPay')[0] ?? (marked.length === 1 ? marked[0]! : "");
      const amounts = label.match(/\$\s?\d[\d,]*(?:\.\d\d)?/g) ?? []; // "Now $24.97" = one; "$10 - $20" = two = no clear price
      if (amounts.length === 1) price = amounts[0]!;
    }
    // Their barcode sits in the page's own data. That data may still be the LAST toy's, so it must name this page's number.
    try {
      const digits = (v: unknown) => (/^\d{12,14}$/.test(String(v)) ? String(v) : "");
      if (/(?:^|\.)walmart\.com$/.test(location.hostname)) {
        const item = JSON.parse(document.querySelector("#__NEXT_DATA__")?.textContent ?? "{}")?.props?.pageProps?.initialData?.data?.product;
        if (here !== "" && String(item?.usItemId) === here) barcode = digits(item.upc);
      } else if (/(?:^|\.)target\.com$/.test(location.hostname) && /^a-\d+$/.test(here)) {
        const own = [...document.scripts].map((s) => s.textContent ?? "").filter((s) => s.includes(here.slice(2)));
        const codes = new Set(own.flatMap((s) => [...s.matchAll(/primary_barcode\W{1,10}(\d{12,14})\b/g)].map((m) => m[1]!)));
        if (codes.size === 1) barcode = digits([...codes][0]); // several = several colours or sizes: we can't tell which
      }
    } catch {
      // no barcode: the elves look the present up by name
    }
  }
  const picture = list(p?.image)[0];
  let image = "";
  try {
    const src = text(isObj(picture) ? (picture.url ?? picture.contentUrl) : picture, 2000) || meta("og:image") || (document.querySelector<HTMLImageElement>("#landingImage")?.src ?? "");
    if (src) image = new URL(src, location.href).href;
  } catch {
    // no usable picture address
  }
  // "Toy X - Shop.com" → "Toy X", when the heading says "Toy X".
  const h1 = text(document.querySelector("h1")?.textContent, 300);
  const og = text(meta("og:title"), 300);
  const shareTitle = h1 !== "" && og.toLowerCase().startsWith(h1.toLowerCase()) ? h1 : og;
  // Amazon has no share tags, and its first heading is a general one ("Product summary…"): it marks the name itself.
  const amazonName = text(document.querySelector("#productTitle")?.textContent, 300);
  return {
    url: location.href,
    title: text(p?.name, 300) || text(main?.name, 300) || amazonName || shareTitle || text(document.querySelector("h1")?.textContent, 300) || text(document.title, 300),
    price: text(price, 40),
    currency: text(currency, 10),
    image: image.length <= 1000 ? image : "",
    barcode,
    product: !!p || /product/i.test(meta("og:type")) || !!document.querySelector('[itemtype$="/Product"], #productTitle'), // #productTitle = Amazon, which has no product data
  };
}
