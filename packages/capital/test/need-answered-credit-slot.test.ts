import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger";

describe("CapitalLedger need_answered credit slot", () => {
  it("does not burn the need_answered credit slot when the member is not yet eligible", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "e1", t: 1000, type: "member_joined", member: "m1", age: null });
    expect(
      ledger.record({ id: "e2", t: 2000, type: "need_answered", member: "m1", needId: "n1", confirmedBy: "staff" }),
    ).toHaveLength(0);
    ledger.record({ id: "e3", t: 3000, type: "age_updated", member: "m1", age: 25 });
    expect(
      ledger.record({ id: "e4", t: 4000, type: "need_answered", member: "m1", needId: "n1", confirmedBy: "staff" }),
    ).toHaveLength(1);
    expect(ledger.balance("m1")).toBeGreaterThan(0);
    expect(
      ledger.record({ id: "e5", t: 5000, type: "need_answered", member: "m1", needId: "n1", confirmedBy: "staff" }),
    ).toHaveLength(0);
  });
});
