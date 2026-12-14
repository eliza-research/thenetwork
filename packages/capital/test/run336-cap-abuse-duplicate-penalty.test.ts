import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-abuse-duplicate-penalty", () => {
  test("cap-abuse-duplicate-penalty", () => {
    const ledger = new CapitalLedger(); ledger.record({ id: "j1", t: 1, type: "member_joined", member: "a", age: 30 });
    ledger.record({ id: "a1", t: 2, type: "abuse_confirmed", member: "a", kind: "spam" });
    ledger.record({ id: "a2", t: 3, type: "abuse_confirmed", member: "a", kind: "spam" });
    expect(ledger.all().filter(e => e.category === "abuse")).toHaveLength(1);
  });
});
