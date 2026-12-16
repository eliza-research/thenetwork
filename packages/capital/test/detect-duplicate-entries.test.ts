import { describe, expect, it } from "vitest";
import { detectGaming } from "../src/detect.ts";
import type { LedgerEntry } from "../src/types.ts";

const NOW = 10_000_000;
function help(id: string, member: string, confirmedBy: string[]): LedgerEntry {
  return {
    id, member, t: NOW - 1000, category: "help", sign: 1, amount: 1, base: 1, multiplier: 1,
    provenance: { eventId: id, eventType: "help_confirmed", counterparts: confirmedBy, confirmedBy, outcome: "help confirmed useful" },
  } as LedgerEntry;
}
function reciprocal(n: number): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  for (let i = 0; i < n; i++) out.push(help(`m-${i}`, "m", ["p"]), help(`p-${i}`, "p", ["m"]));
  return out;
}

describe("detectGaming duplicate entries", () => {
  it("a duplicated entry id is one credit, not two", () => {
    const entries = reciprocal(3);
    expect(detectGaming([...entries, ...entries], NOW)).toEqual([]);
  });
  it("distinct reciprocal credits still flag a ring", () => {
    expect(detectGaming(reciprocal(5), NOW).map(f => f.kind)).toContain("reciprocal_ring");
  });
});
