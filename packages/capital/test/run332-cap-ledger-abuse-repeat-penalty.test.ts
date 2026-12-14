import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-abuse-repeat-penalty", () => {
  test("cap-ledger-abuse-repeat-penalty", () => {
    const ledger = new CapitalLedger(); ledger.record({ id: "j", t: 0, type: "member_joined", member: "m", age: 30 }); ledger.record({ id: "a1", t: 1000, type: "abuse_confirmed", member: "m", kind: "spam" }); ledger.record({ id: "a2", t: 2000, type: "abuse_confirmed", member: "m", kind: "spam" }); expect(ledger.balance("m")).toBe(-20);
    ledger.record({ id: "a3", t: 3000, type: "abuse_confirmed", member: "m", kind: "scam" }); expect(ledger.balance("m")).toBe(-40);
  });
});
