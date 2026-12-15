import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-staff-role-invalid", () => {
  test("cap-staff-role-invalid", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "j1", t: 1000, type: "member_joined", member: "a", age: 30 } as never);
    expect(() => ledger.entriesFor({ staff: "s1", role: "banana", reason: "audit" } as never, "a")).toThrow("role");
    expect(ledger.entriesFor({ staff: "s1", role: "audit", reason: "audit" }, "a")).toEqual([]);
  });
  test("run349 follow-up", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "j1", t: 1000, type: "member_joined", member: "a", age: 30 } as never);
    expect(() => ledger.entriesFor({ staff: "s1", role: "banana", reason: "audit" } as never, "a")).toThrow("role");
    expect(ledger.audit()).toEqual([]);
    expect(ledger.entriesFor({ staff: "s1", role: "reviewer", reason: "review" }, "a")).toEqual([]);
    expect(ledger.audit().length).toBe(1);
  });
});
