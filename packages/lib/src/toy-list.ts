/**
 * Reads a toy list file (.csv) for the admin's "Toys to check" page (docs/plans/toy-list.md). PURE: no database, no
 * network. The file is DATA from outside: everything is cut to length and cleaned, unknown stores are reported, and a
 * link that is not on that store's own website is dropped (the admin must then paste the right one).
 *
 * Columns are found by their TITLE, so extra or re-ordered columns are fine. Needed: Store, Product, Price, Buy link.
 */
import { MAX_PRICE_CENTS, parseDollarsToCents } from "./format.ts";
import { isRetailerImageUrl, isRetailerProductUrl, PHOTO_GIFT_RETAILERS, PHOTO_GIFT_TITLE_MAX, productKey, type PhotoAiAgeGrade, type RetailerId } from "./photo-gifts.ts";

/** File bytes → text. Excel's plain "CSV" is not UTF-8 but Windows-1252: without this, "Pokémon" would arrive broken. */
export function decodeToyList(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Below Next's 1 MB Server Action limit; the 2027 file is 190 KB. */
export const TOY_LIST_MAX_BYTES = 900_000;
export const TOY_LIST_MAX_ROWS = 2000;
export const TOY_NAME_MAX = 200;
export const TOY_TEXT_MAX = 200;
/** Cut a long store title at a word, so it fits the shop's name limit. */
export const shortToyName = (s: string) => (s.length <= PHOTO_GIFT_TITLE_MAX ? s : s.slice(0, PHOTO_GIFT_TITLE_MAX).replace(/[\s,]+\S*$/, ""));

/**
 * Words in a toy's name that keep it OFF the "Ready to add" page (docs/plans/toy-bulk-add.md): things we never buy for a
 * child, and toys a grown-up should judge one by one (blasters, magnet balls, water beads). It can still be added alone.
 * Also used inside a database query, so it stays plain: no lookbehind, no named groups.
 */
export const TOY_WORDS_TO_LOOK_AT =
  /\b(guns?|rifles?|pistols?|shotguns?|revolvers?|blasters?|airsoft|paintball|slingshots?|crossbows?|swords?|knife|knives|daggers?|machetes?|ammo|bullets?|fireworks?|vapes?|vaping|tobacco|cigars?|cigarettes?|cannabis|cbd|thc|wine|beer|vodka|whiske?y|liquor|alcohol|medicine|melatonin|supplements?|gift ?cards?|e-?gift|crypto|bitcoin|digital (download|code)|used|refurbished|renewed|pre-?owned|open box|water ?beads?|magnet(ic)? balls?|live (animals?|insects?|ants?|butterfly|butterflies|caterpillars?))\b/i;
/** The list itself says this toy can't simply be ordered online. */
export const TOY_NOT_ORDERABLE = /(store only|check stores|back ?order|out of stock|sold out|unavailable|discontinued)/i;
/** Longest row id (`_id` = the product key, or "<store>:name:<slug>" when the file has no usable link). */
export const TOY_KEY_MAX = 600;

export type ToyRow = {
  key: string;
  retailer: RetailerId;
  name: string;
  brand: string;
  /** Exactly what the file says ("3+", "Check page"). */
  ageText: string;
  /** Our age band from that text; "unknown" = the admin must choose. */
  ageGrade: PhotoAiAgeGrade;
  priceCents: number | null;
  regularCents: number | null;
  availability: string;
  soldBy: string;
  /** The file names another seller than the store itself (we only buy from the store itself). */
  thirdParty: boolean;
  /** null = no link on the store's own website in the file. */
  productUrl: string | null;
  imageUrl: string | null;
  outlook: string;
  trend: string;
  notes: string;
  /** "YYYY-MM-DD" the facts were read, "" when missing. */
  checkedOn: string;
};
export type ToyListResult = { ok: true; rows: ToyRow[]; /** facts whose column the file does not have (an update must leave those alone) */ absent: (keyof ToyRow)[]; /** rows we could not use: file line + why */ skipped: { line: number; why: "store" | "name" | "duplicate" }[] } | { ok: false; error: "columns" | "tooMany" | "empty" };

/**
 * Split CSV text into rows of cells (RFC 4180): a cell in "quotes" may hold commas and line breaks, and "" inside it is
 * one quote. Teaching note: `line.split(",")` breaks on the first toy name with a comma in it.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/^\uFEFF/, ""); // Excel puts this invisible mark at the start of a file
  const endRow = () => {
    row.push(cell);
    cell = "";
    if (row.some((c) => c.trim() !== "")) rows.push(row);
    row = [];
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (s[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") endRow();
    else if (ch !== "\r") cell += ch;
  }
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

/**
 * The age band a toy STARTS at ("3-8 years" → ages 3 to 5). The YOUNGEST number wins, because that is the maker's
 * safety limit (small parts). Months are turned into years ("36 months+" is a toy for 3 and up, NOT for babies).
 * No number → "unknown", never a guess.
 */
export function ageGradeFromText(text: string): PhotoAiAgeGrade {
  const s = text.toLowerCase();
  if (/not under 3/.test(s)) return "3_5";
  if (/from birth|newborn/.test(s)) return "0_2";
  // A number is months when "month" is the next word after it, also through a range or "+": "12-36 months", "36+ months".
  const nums = [...s.matchAll(/(\d+(?:\.\d+)?)(?=([^a-z]*)([a-z]*))/g)].map((m) => Number(m[1]) / (m[3]!.startsWith("mo") ? 12 : 1));
  if (nums.length === 0) return /adult|teen/.test(s) ? "13_plus" : "unknown";
  const from = Math.min(...nums);
  return from < 3 ? "0_2" : from < 6 ? "3_5" : from < 9 ? "6_8" : from < 13 ? "9_12" : "13_plus";
}

const clean = (s: string, max: number) =>
  s
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
/** The row id of a toy without a usable link. When a later list has its link, importToyList finds the old row by this. */
export const toyNameKey = (retailer: RetailerId, name: string) => `${retailer}:name:${plain(name)}`;
/** "2026-12-26", or Excel's own "12/26/2026" → "YYYY-MM-DD"; anything else → "". */
const day = (s: string) => {
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  return us ? `${us[3]}-${us[1]!.padStart(2, "0")}-${us[2]!.padStart(2, "0")}` : /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
};
const cents = (s: string) => {
  const c = parseDollarsToCents(s);
  return c !== null && c >= 1 && c <= MAX_PRICE_CENTS ? c : null;
};

export function parseToyList(text: string): ToyListResult {
  const all = parseCsv(text);
  const head = (all[0] ?? []).map((h) => h.trim().toLowerCase());
  // "startsWith": the availability column carries its date ("Availability 12/26/2026").
  const col = (name: string) => head.findIndex((h) => h.startsWith(name));
  const at = { store: col("store"), name: col("product"), brand: col("brand"), age: col("age"), price: col("price"), regular: col("regular price"), stock: col("availability"), soldBy: col("sold by"), link: col("buy link"), image: col("image link"), outlook: head.findIndex((h) => h.includes("outlook")), trend: col("trend"), notes: col("notes"), checked: col("date checked") };
  if ([at.store, at.name, at.price, at.link].some((i) => i < 0)) return { ok: false, error: "columns" };
  if (all.length < 2) return { ok: false, error: "empty" };
  if (all.length - 1 > TOY_LIST_MAX_ROWS) return { ok: false, error: "tooMany" };

  const rows: ToyRow[] = [];
  const skipped: Extract<ToyListResult, { ok: true }>["skipped"] = [];
  const seen = new Set<string>();
  all.slice(1).forEach((cells, i) => {
    const line = i + 2; // row 1 = the titles
    const get = (c: number, max = TOY_TEXT_MAX) => (c < 0 ? "" : clean(cells[c] ?? "", max));
    const store = PHOTO_GIFT_RETAILERS.find((r) => plain(r.name) === plain(get(at.store)));
    if (!store) return void skipped.push({ line, why: "store" });
    const name = get(at.name, TOY_NAME_MAX);
    if (name.length < 2) return void skipped.push({ line, why: "name" });
    const link = (cells[at.link] ?? "").trim();
    const productUrl = isRetailerProductUrl(link, store.id) ? link : null;
    const key = (productUrl && productKey(productUrl)) || toyNameKey(store.id, name);
    if (key.length > TOY_KEY_MAX || seen.has(key)) return void skipped.push({ line, why: "duplicate" });
    seen.add(key);
    const image = at.image < 0 ? "" : (cells[at.image] ?? "").trim();
    const soldBy = get(at.soldBy);
    const seller = plain(soldBy).replace(/com$/, "");
    rows.push({
      key,
      retailer: store.id,
      name,
      brand: get(at.brand),
      ageText: get(at.age),
      ageGrade: ageGradeFromText(get(at.age)),
      priceCents: cents(get(at.price)),
      regularCents: cents(get(at.regular)),
      availability: get(at.stock),
      soldBy,
      thirdParty: seller !== "" && seller !== plain(store.name) && !seller.startsWith("check"),
      productUrl,
      imageUrl: isRetailerImageUrl(image, store.id) ? image : null,
      outlook: get(at.outlook),
      trend: get(at.trend),
      notes: get(at.notes),
      checkedOn: day(get(at.checked)),
    });
  });
  const from: [number, (keyof ToyRow)[]][] = [[at.brand, ["brand"]], [at.age, ["ageText", "ageGrade"]], [at.regular, ["regularCents"]], [at.stock, ["availability"]], [at.soldBy, ["soldBy", "thirdParty"]], [at.image, ["imageUrl"]], [at.outlook, ["outlook"]], [at.trend, ["trend"]], [at.notes, ["notes"]], [at.checked, ["checkedOn"]]];
  return { ok: true, rows, absent: from.filter(([c]) => c < 0).flatMap(([, keys]) => keys), skipped };
}
