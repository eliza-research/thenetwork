import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-need-staff-case", () => {
  test("cap-ledger-need-staff-case", () => {
    const ledger = new CapitalLedger(); ledger.record({ id: "j1", t: 0, type: "member_joined", member: "m1", age: 30 });
    const out = ledger.record({ id: "n1", t: 1, type: "need_answered", member: "m1", needId: "need1", confirmedBy: "Staff" }); expect(out.length).toBe(1); expect(out[0]!.category).toBe("needs_answered");
    const ledger2 = new CapitalLedger(); ledger2.record({ id: "j1", t: 0, type: "member_joined", member: "m1", age: 30 }); expect(ledger2.record({ id: "n1", t: 1, type: "need_answered", member: "m1", needId: "need1", confirmedBy: "m2" }).length).toBe(0);
  });
});
