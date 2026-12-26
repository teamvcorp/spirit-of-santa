import assert from "node:assert/strict";
import { test } from "node:test";
import { readBarcodeFrame, readBarcodeLine } from "../src/barcode-scan.ts";

const Lb = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const FIRST = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];
const inv = (s: string) => [...s].map((c) => (c === "0" ? "1" : "0")).join("");
const rev = (s: string) => [...s].reverse().join("");
/** Real EAN-13 modules, written independently of the reader. */
function modules(code: string) {
  const e = code.padStart(13, "0");
  const p = FIRST[+e[0]!]!;
  const left = [...e.slice(1, 7)].map((d, i) => (p[i] === "L" ? Lb[+d]! : rev(inv(Lb[+d]!)))).join("");
  return `101${left}01010${[...e.slice(7)].map((d) => inv(Lb[+d]!)).join("")}101`;
}
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
/** One camera line: `m` pixels per module (any fraction), blurred, with noise and a shadow from left to right. */
function line(code: string, m: number, { noise = 8, blur = 1 } = {}) {
  const bits = modules(code);
  const pad = Math.round(m * 14);
  const n = Math.round(95 * m) + pad * 2;
  const raw = Array.from({ length: n }, (_, i) => {
    const k = Math.floor((i - pad) / m);
    return bits[k] === "1" && i >= pad ? 45 : 205;
  });
  return raw.map((_, i) => {
    let s = 0;
    for (let d = -blur; d <= blur; d++) s += raw[Math.min(n - 1, Math.max(0, i + d))]!;
    return (s / (2 * blur + 1)) * (1 - (0.4 * i) / n) + (rnd() - 0.5) * noise;
  });
}

test("reads UPC-A and EAN-13 at many sizes, blurred, noisy, in shadow, both directions", () => {
  for (const code of ["673419340526", "036000291452", "9780306406157", "4006381333931"])
    for (const m of [3, 3.7, 5, 8.4]) {
      assert.equal(readBarcodeLine(line(code, m)), code, `${code} @${m}`);
      assert.equal(readBarcodeLine(line(code, m).reverse()), code, `${code} @${m} upside down`);
    }
});

test("no barcode, a cut-off barcode or a wrong check digit is never a number", () => {
  assert.equal(readBarcodeLine(Array.from({ length: 900 }, () => 120 + (rnd() - 0.5) * 90)), null);
  assert.equal(readBarcodeLine(line("673419340526", 5).slice(0, 380)), null);
  assert.equal(readBarcodeLine(line("673419340527", 5)), null);
  let made = 0; // random stripes: print-like, but not a barcode
  for (let t = 0; t < 3000; t++) {
    const l: number[] = [];
    for (let dark = false; l.length < 700; dark = !dark) for (let k = 0, w = 3 + Math.floor(rnd() * 12); k < w; k++) l.push(dark ? 40 : 210);
    if (readBarcodeLine(l)) made++;
  }
  assert.equal(made, 0);
});

test("a whole frame: across, sideways, and the brightness", () => {
  const row = line("673419340526", 5);
  const w = row.length;
  const h = 240;
  const across = new Uint8ClampedArray(w * h * 4);
  const down = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      across.fill(row[x]!, (y * w + x) * 4, (y * w + x) * 4 + 4);
      down.fill(row[x]!, (x * h + y) * 4, (x * h + y) * 4 + 4);
    }
  assert.equal(readBarcodeFrame(across, w, h).upc, "673419340526");
  assert.equal(readBarcodeFrame(down, h, w).upc, "673419340526");
  const black = readBarcodeFrame(new Uint8ClampedArray(320 * 200 * 4), 320, 200);
  assert.deepEqual(black, { upc: null, light: 0 });
});
