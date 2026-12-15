import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-internal-padded-member", () => {
  test("cap-ledger-internal-padded-member", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "j1", t: 1000, type: "member_joined", member: "a", age: 30 });
    ledger.record({ id: "r1", t: 2000, type: "review_completed", member: "a", items: 1 });
    expect(ledger.internalEntries(" a ").length).toBe(ledger.internalEntries("a").length);
    expect(ledger.internalEntries("a").length).toBeGreaterThan(0);
  });
});
