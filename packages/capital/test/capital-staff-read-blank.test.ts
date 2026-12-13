import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital staff read audit fields", () => {
  it("refuses blank staff, role or reason and records nothing", () => {
    const ledger = new CapitalLedger();
    expect(() => ledger.entriesFor({ staff: "ops", role: "reviewer", reason: "   " }, "m1")).toThrow(/staff reads need/);
    expect(() => ledger.entriesFor({ staff: " ", role: "reviewer", reason: "audit" }, "m1")).toThrow(/staff reads need/);
    expect(() => ledger.entriesFor({ staff: "ops", role: "", reason: "audit" }, "m1")).toThrow(/staff reads need/);
    expect(ledger.audit()).toHaveLength(0);
  });
  it("records trimmed audit fields for a real read", () => {
    const ledger = new CapitalLedger();
    ledger.entriesFor({ staff: " ops ", role: " reviewer ", reason: " audit " }, "m1");
    expect(ledger.audit()[0]).toMatchObject({ staff: "ops", role: "reviewer", reason: "audit" });
  });
});
