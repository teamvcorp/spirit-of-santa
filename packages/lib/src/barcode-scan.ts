/**
 * Reads a retail barcode (UPC-A / EAN-13) from camera pixels, in plain TypeScript (owner 2026-12-26: "auto snap the
 * picture once we see the upc"). Runs in the CHILD'S BROWSER on live camera frames: no picture leaves the phone.
 * Ours on purpose: iPhone Safari has no built-in `BarcodeDetector`, and we add no third-party libraries.
 *
 * Teaching note, how the stripes work: a barcode is 95 equal "modules" wide:
 *   start 101 · 6 digits × 7 modules · middle 01010 · 6 digits × 7 modules · end 101
 * Every digit is 4 stripes (white/black alternating) whose widths add up to 7, for example 0 = 3,2,1,1. So along one
 * line of pixels we only measure stripe WIDTHS and look for the nearest digit; the size on screen doesn't matter.
 * An EAN-13's first digit has no stripes: it is hidden in which left digits use the mirrored ("G") widths.
 * A UPC-A is an EAN-13 that starts with 0. `checkedBarcode` verifies the check digit; the caller also wants the same
 * number twice before believing it.
 */
import { checkedBarcode } from "./photo-gifts.ts";

const L = [[3, 2, 1, 1], [2, 2, 2, 1], [2, 1, 2, 2], [1, 4, 1, 1], [1, 1, 3, 2], [1, 2, 3, 1], [1, 1, 1, 4], [1, 3, 1, 2], [1, 2, 1, 3], [3, 1, 1, 2]] as const;
const FIRST = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];
/** Stripes of a whole code: 3 + 6×4 + 5 + 6×4 + 3. */
const RUNS = 59;
/** How far a digit's stripes may be from the ideal widths (sum over its 4 stripes, in modules). */
const MAX_ERROR = 1.7;

/** Stripe widths along one line, dark and light by turns, starting with a LIGHT stripe (maybe 0 wide). */
function stripes(line: ArrayLike<number>): number[] {
  const n = line.length;
  // Compare each pixel with the middle between the darkest and the lightest pixel AROUND it, not with one fixed grey:
  // a shadow across the box is then harmless. Darkest / lightest are kept per block of pixels, to stay fast.
  const BLOCK = 8;
  const blocks = Math.ceil(n / BLOCK);
  const lo = new Float64Array(blocks).fill(255);
  const hi = new Float64Array(blocks);
  for (let i = 0; i < n; i++) {
    const k = (i / BLOCK) | 0;
    lo[k] = Math.min(lo[k]!, line[i]!);
    hi[k] = Math.max(hi[k]!, line[i]!);
  }
  const reach = Math.max(2, Math.round(n / 20 / BLOCK));
  const cut = new Float64Array(blocks);
  for (let k = 0; k < blocks; k++) {
    let min = 255;
    let max = 0;
    for (let j = Math.max(0, k - reach); j <= Math.min(blocks - 1, k + reach); j++) {
      min = Math.min(min, lo[j]!);
      max = Math.max(max, hi[j]!);
    }
    // Nearly one shade = plain paper (or camera noise): all of it counts as light.
    cut[k] = max - min < 30 ? -1 : (min + max) / 2;
  }
  const runs: number[] = [];
  let dark = false;
  let edge = 0; // where the current stripe began, in pixels AND fractions of a pixel
  let before = 0;
  for (let i = 0; i < n; i++) {
    const v = line[i]! - cut[(i / BLOCK) | 0]!; // below 0 = dark
    if (v < 0 !== dark) {
      // The true edge lies BETWEEN two pixels: a straight line through both values says where. Thin stripes (3 pixels)
      // can only be told apart this way.
      const at = i === 0 || v === before ? i : Math.max(edge, i - Math.min(1, Math.max(0, v / (v - before))));
      runs.push(at - edge);
      edge = at;
      dark = !dark;
    }
    before = v;
  }
  runs.push(n - edge);
  return runs;
}

/** The digit whose widths are nearest to these 4 stripes; `g` = the mirrored set. null = no digit is near enough. */
function digitAt(runs: number[], at: number, allowG: boolean): { d: number; g: boolean } | null {
  const total = runs[at]! + runs[at + 1]! + runs[at + 2]! + runs[at + 3]!;
  let best: { d: number; g: boolean } | null = null;
  let bestErr = MAX_ERROR;
  for (let d = 0; d < 10; d++)
    for (const g of allowG ? [false, true] : [false]) {
      let err = 0;
      for (let k = 0; k < 4; k++) err += Math.abs((runs[at + k]! * 7) / total - L[d]![g ? 3 - k : k]!);
      if (err < bestErr) {
        bestErr = err;
        best = { d, g };
      }
    }
  return best;
}

function decodeRuns(runs: number[]): string | null {
  // Odd indexes are dark stripes. A code needs a quiet light margin before its first dark stripe.
  for (let s = 1; s + RUNS <= runs.length; s += 2) {
    const unit = (runs[s]! + runs[s + 1]! + runs[s + 2]!) / 3;
    if (runs[s - 1]! < unit * 4) continue;
    if ([0, 1, 2].some((k) => Math.abs(runs[s + k]! - unit) > unit * 0.6 + 0.5)) continue;
    let width = 0;
    for (let k = 0; k < RUNS; k++) width += runs[s + k]!;
    if (Math.abs(width / 95 - unit) > unit * 0.35 + 0.4) continue;
    let left = "";
    let sets = "";
    let right = "";
    for (let i = 0; i < 6; i++) {
      const a = digitAt(runs, s + 3 + i * 4, true);
      const b = digitAt(runs, s + 32 + i * 4, false);
      if (!a || !b) break;
      left += a.d;
      sets += a.g ? "G" : "L";
      right += b.d;
    }
    const first = FIRST.indexOf(sets);
    if (right.length !== 6 || first < 0) continue;
    const upc = checkedBarcode(`${first}${left}${right}`);
    if (upc) return upc;
  }
  return null;
}

/** One line of grey pixels (0 = black, 255 = white), read in both directions (the box may be upside down). */
export function readBarcodeLine(line: ArrayLike<number>): string | null {
  const runs = stripes(line);
  const forward = decodeRuns(runs);
  if (forward) return forward;
  const back = [...runs].reverse();
  if (runs.length % 2 === 0) back.unshift(0); // it ended in a dark stripe: keep "starts with light"
  return decodeRuns(back);
}

export type BarcodeFrame = { upc: string | null; /** average brightness 0-255, for the "too dark" tip */ light: number };

/** A camera frame as canvas RGBA pixels: tries lines across it, then down it (a box held sideways). */
export function readBarcodeFrame(rgba: ArrayLike<number>, width: number, height: number): BarcodeFrame {
  const grey = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return (rgba[i]! * 77 + rgba[i + 1]! * 150 + rgba[i + 2]! * 29) >> 8;
  };
  let total = 0;
  let count = 0;
  for (let y = 4; y < height; y += 16)
    for (let x = 4; x < width; x += 16) {
      total += grey(x, y);
      count++;
    }
  const light = count ? total / count : 0;
  const LINES = 13;
  for (const across of [true, false]) {
    const len = across ? width : height;
    const other = across ? height : width;
    const line = new Float32Array(len);
    for (let n = 0; n < LINES; n++) {
      // From the middle outwards: that is where the child aims.
      const step = ((n + 1) >> 1) * (n % 2 ? 1 : -1);
      const at = Math.min(other - 2, Math.max(1, Math.round(other / 2 + (step * other) / (LINES + 1))));
      // Average of 3 neighbouring lines: less camera noise.
      for (let i = 0; i < len; i++) line[i] = across ? (grey(i, at - 1) + grey(i, at) + grey(i, at + 1)) / 3 : (grey(at - 1, i) + grey(at, i) + grey(at + 1, i)) / 3;
      const upc = readBarcodeLine(line);
      if (upc) return { upc, light };
    }
  }
  return { upc: null, light };
}
