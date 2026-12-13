import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";
describe("CapitalLedger balance/eligibility trimming", () => {
  test("a padded member id reads the same balance and eligibility", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "join-1", t: 0, type: "member_joined", member: "m1", age: 30 });
    ledger.record({ id: "rev-1", t: 1, type: "review_completed", member: "m1", items: 3 });
    expect(ledger.balance("m1")).toBeGreaterThan(0);
    expect(ledger.balance(" m1 " as never)).toBe(ledger.balance("m1"));
    expect(ledger.isEligible(" m1 " as never)).toBe(true);
    expect(ledger.isEligible(" nobody " as never)).toBe(false);
  });
});
