import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital ledger entry copies", () => {
  test("mutating a returned entry does not rewrite the ledger", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "join-1", t: 0, type: "member_joined", member: "m1", age: 30 });
    ledger.record({ id: "rev-1", t: 1, type: "review_completed", member: "m1", items: 3 });
    const before = ledger.balance("m1");
    expect(before).toBeGreaterThan(0);
    const entries = ledger.all() as { amount: number; provenance: { counterparts: string[] } }[];
    expect(entries).toHaveLength(1);
    entries[0]!.amount = 999;
    entries[0]!.provenance.counterparts.push("mallory");
    expect(ledger.balance("m1")).toBe(before);
    expect(ledger.all()[0]!.amount).toBe(before);
    expect(ledger.all()[0]!.provenance.counterparts).toEqual([]);
    expect(ledger.internalEntries("m1")[0]!.amount).toBe(before);
  });
});
