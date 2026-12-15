import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-balance-padded-member", () => {
  test("cap-ledger-balance-padded-member", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "j1", t: 1000, type: "member_joined", member: "a", age: 30 });
    ledger.record({ id: "r1", t: 2000, type: "review_completed", member: "a", items: 1 });
    expect(ledger.balance(" a ")).toBe(ledger.balance("a"));
    expect(ledger.balance("a")).toBeGreaterThan(0);
    expect(ledger.balance("nobody")).toBe(0);
  });
});
