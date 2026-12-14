import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("CapitalLedger fraud penalty member view", () => {
  it("does not expose the other fraud-ring members to a member reading their own entries", () => {
    const ledger = new CapitalLedger();
    for (const member of ["a", "b", "c"])
      ledger.record({ id: `join:${member}`, t: 0, type: "member_joined", member, age: 30 });
    ledger.record({ id: "fraud:1", t: 1, type: "fraud_confirmed", members: ["a", "b", "c"] });

    const own = ledger.entriesFor({ member: "a" }, "a").find(e => e.category === "fraud");
    expect(own?.provenance.counterparts).toEqual([]);

    const staff = ledger.entriesFor({ staff: "ops", role: "reviewer", reason: "fraud review" }, "a")
      .find(e => e.category === "fraud");
    expect(staff?.provenance.counterparts).toEqual(["b", "c"]);
  });
});
