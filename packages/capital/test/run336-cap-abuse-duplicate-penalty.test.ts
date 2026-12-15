import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-abuse-duplicate-penalty", () => {
  test("cap-abuse-duplicate-penalty", () => {
    const ledger = new CapitalLedger(); ledger.record({ id: "j1", t: 1, type: "member_joined", member: "a", age: 30 });
    ledger.record({ id: "a1", t: 2, type: "abuse_confirmed", member: "a", kind: "spam" });
    ledger.record({ id: "a2", t: 3, type: "abuse_confirmed", member: "a", kind: "spam" });
    expect(ledger.all().filter(e => e.category === "abuse")).toHaveLength(1); const deferred = new CapitalLedger(); deferred.record({ id: "j2", t: 1, type: "member_joined", member: "b", age: 17 }); deferred.record({ id: "b1", t: 2, type: "abuse_confirmed", member: "b", kind: "spam" }); deferred.record({ id: "u1", t: 3, type: "age_updated", member: "b", age: 30 }); deferred.record({ id: "b2", t: 4, type: "abuse_confirmed", member: "b", kind: "spam" }); deferred.record({ id: "b3", t: 5, type: "abuse_confirmed", member: "b", kind: "spam" }); expect(deferred.all().filter(e => e.category === "abuse")).toHaveLength(1);
  });
});
