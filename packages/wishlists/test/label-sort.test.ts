import { test } from "node:test";
import assert from "node:assert/strict";
import { compareSortLabels, type LabelSortKey } from "../src/label-sort.ts";

const L = (ref: string, familyName: string, kidName: string, state: string | null, extra: Partial<LabelSortKey> = {}): LabelSortKey => ({
  ref,
  familyName,
  // Default: one id per family NAME (tests that need two same-name families pass familyId).
  familyId: `id-${familyName.toLowerCase()}`,
  kidName,
  state,
  address: state ? "ok" : "missing",
  familyDeleted: false,
  ...extra,
});
const order = (labels: LabelSortKey[]) => [...labels].sort(compareSortLabels).map((l) => l.ref);

test("sorted by state A–Z, then family A–Z, then child, then ref", () => {
  const labels = [
    L("26-0005", "Zed", "Ann", "TX"),
    L("26-0001", "Adams", "Bo", "TX"),
    L("26-0004", "Brown", "Cy", "AK"),
    L("26-0003", "Adams", "Al", "TX"),
    L("26-0002", "Adams", "Al", "TX"),
    L("26-0006", "Young", "Di", "CA"),
  ];
  assert.deepEqual(order(labels), ["26-0004", "26-0006", "26-0002", "26-0003", "26-0001", "26-0005"]);
});

test("families with no address print LAST; unreadable before missing; deleted families at the very end", () => {
  const labels = [
    L("26-0001", "Aaron", "Al", null), // no address yet
    L("26-0002", "Zimmer", "Zo", "WY"),
    L("26-0003", "Abbot", "Ab", null, { address: "unreadable" }),
    L("26-0004", "Aardvark", "Aa", null, { familyDeleted: true, address: "missing" }),
    L("26-0005", "Baker", "Bea", "AL"),
  ];
  assert.deepEqual(order(labels), ["26-0005", "26-0002", "26-0003", "26-0001", "26-0004"]);
});

test("names compare like people read them: case and accents don't split a family", () => {
  const labels = [L("26-0003", "álvarez", "Eva", "TX"), L("26-0001", "Alvarez", "Ana", "TX"), L("26-0002", "BAKER", "Bo", "TX")];
  assert.deepEqual(order(labels), ["26-0001", "26-0003", "26-0002"]);
});

test("same family + child: by ref NUMBER, old 6-hex codes after numbered refs", () => {
  const labels = [L("ABC123", "Lee", "Max", "OR"), L("26-10000", "Lee", "Max", "OR"), L("26-9999", "Lee", "Max", "OR")];
  assert.deepEqual(order(labels), ["26-9999", "26-10000", "ABC123"]);
});

test("missing-address group is itself sorted by family, child, ref", () => {
  const labels = [L("26-0002", "Moss", "Bo", null), L("26-0001", "Moss", "Al", null), L("26-0003", "Hart", "Cy", null)];
  assert.deepEqual(order(labels), ["26-0003", "26-0001", "26-0002"]);
});

test("two families with the SAME name never interleave (family id tie-break), in every group", () => {
  // Two different "Garcia" families in TX: the kids' names would interleave them (Ana, Ben, Cruz, Dani) without the id.
  const tx = [
    L("26-0001", "Garcia", "Ben", "TX", { familyId: "fam-b" }),
    L("26-0002", "Garcia", "Ana", "TX", { familyId: "fam-a" }),
    L("26-0003", "Garcia", "Dani", "TX", { familyId: "fam-b" }),
    L("26-0004", "Garcia", "Cruz", "TX", { familyId: "fam-a" }),
  ];
  assert.deepEqual(order(tx), ["26-0002", "26-0004", "26-0001", "26-0003"]);
  // Same in the "unreadable" and "no address yet" groups.
  for (const extra of [{ address: "unreadable" as const }, { address: "missing" as const }]) {
    const g = tx.map((l) => ({ ...l, state: null, ...extra }));
    assert.deepEqual(order(g), ["26-0002", "26-0004", "26-0001", "26-0003"], extra.address);
  }
});
