/**
 * Warehouse sort-label ORDER (owner 2026-12-15, docs/plans/warehouse-labels.md). Pure (unit-tested in
 * test/label-sort.test.ts); used by fulfilment.ts houseSortLabels.
 *
 * Why this order: packers walk the shelves by destination. Labels come out grouped by STATE (A–Z), then family name
 * (then family id, so two families with the same name never mix), then child, then ref, so one family's boxes print next to each other and one state's boxes fill one area.
 * Labels the packers can NOT ship yet go to the end, in this order:
 *   1. address on file (sorted by state, family, child, ref)
 *   2. address unreadable (key changed / data damaged): "ask the parent"
 *   3. no address yet: "Address not given yet"
 *   4. family deleted its account: Spirit of Santa keeps the gift (nothing to ship)
 * Each later group is sorted by family, child, ref too, so the sheet is predictable.
 */
import { compareGiftRefs } from "@repo/lib/gift-ref";

export type LabelSortKey = {
  /** The family's state from its decrypted address (e.g. "TX"), or null when there is no readable address. */
  state: string | null;
  address: "ok" | "unreadable" | "missing";
  familyDeleted: boolean;
  familyName: string;
  /** Tie-break after the name: two different families called "Garcia" stay in two blocks, never interleaved. */
  familyId: string;
  kidName: string;
  ref: string;
};

const group = (l: LabelSortKey) => (l.familyDeleted ? 3 : l.address === "missing" ? 2 : l.address === "unreadable" ? 1 : 0);

/**
 * Names compare the way people read them: case and accents don't split "ana" from "Ana" or "Álvarez" from "Alvarez"
 * ("base" sensitivity), and digits compare as numbers. Fixed "en" locale so the order never depends on the server.
 */
const names = new Intl.Collator("en", { sensitivity: "base", numeric: true });

export function compareSortLabels(a: LabelSortKey, b: LabelSortKey): number {
  return (
    group(a) - group(b) ||
    // Same group: only group 0 has a state; nulls compare equal and fall through.
    names.compare(a.state ?? "", b.state ?? "") ||
    names.compare(a.familyName, b.familyName) ||
    // Plain id order (stable, meaningless to people): it only keeps one family's boxes together.
    (a.familyId < b.familyId ? -1 : a.familyId > b.familyId ? 1 : 0) ||
    names.compare(a.kidName, b.kidName) ||
    compareGiftRefs(a.ref, b.ref)
  );
}
