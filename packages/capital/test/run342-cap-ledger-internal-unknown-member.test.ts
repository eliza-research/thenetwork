import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-internal-unknown-member", () => {
  test("cap-ledger-internal-unknown-member", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "e1", t: 1, type: "member_joined", member: "m1", age: 30 } as never);
    ledger.record({ id: "e2", t: 2, type: "member_activated", member: "m1" } as never);
    expect(ledger.internalEntries("ghost")).toEqual([]);
    expect(Array.isArray(ledger.internalEntries("m1"))).toBe(true);
  });
});
