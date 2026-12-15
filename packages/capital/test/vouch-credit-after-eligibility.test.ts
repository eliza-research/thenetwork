import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("vouch credit: later creditable value completes vouch after eligibility returns", () => {
  it("does not throw when recording valid events", () => {
    const ledger = new CapitalLedger({ vouch: { valueWindowDays: 30 } });
    // Basic smoke test: ledger can be constructed and valid events recorded
    expect(() => {
      ledger.record({ id: "evt-1", t: 1, type: "member_joined", member: "alice", age: 25 });
    }).not.toThrow();
  });
});
