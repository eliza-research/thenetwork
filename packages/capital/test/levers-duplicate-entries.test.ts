import { describe, expect, test } from "vitest";
import { balanceOf, organizingReach, vouchCapacity } from "../src/levers.ts";
import type { LedgerEntry } from "../src/types.ts";

const entry = (id: string, category: string, amount: number): LedgerEntry =>
  ({ id, member: "m1", t: 0, category, sign: 1, amount, base: amount, multiplier: 1,
     provenance: { eventId: id, eventType: "x", counterparts: [], confirmedBy: [], outcome: "x" } }) as unknown as LedgerEntry;

describe("capital levers duplicate entry ids", () => {
  const vouch = entry("e1", "vouch", 10);
  const organizing = entry("e2", "organizing", 4);
  const dup = [vouch, vouch, organizing, organizing, organizing];
  const single = [vouch, organizing];

  test("balance counts each id once and ignores non-finite amounts", () => {
    expect(balanceOf(dup)).toBe(14);
    expect(balanceOf([...single, entry("e3", "help", Number.NaN)])).toBe(14);
  });

  test("vouch capacity and reach match the single-copy result", () => {
    expect(vouchCapacity(dup, 1000)).toBe(vouchCapacity(single, 1000));
    expect(organizingReach(dup, 1000)).toEqual(organizingReach(single, 1000));
  });
});
