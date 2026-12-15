import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-eligible-padded-member", () => {
  test("cap-ledger-eligible-padded-member", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "j1", t: 1000, type: "member_joined", member: "a", age: 30 });
    expect(ledger.isEligible(" a ")).toBe(true);
    expect(ledger.isEligible("nobody")).toBe(false);
  });
});
