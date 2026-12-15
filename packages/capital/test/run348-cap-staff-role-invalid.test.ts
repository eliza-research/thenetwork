import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-staff-role-invalid", () => {
  test("cap-staff-role-invalid", () => {
    const ledger = new CapitalLedger();
    ledger.record({ id: "j1", t: 1000, type: "member_joined", member: "a", age: 30 } as never);
    expect(() => ledger.entriesFor({ staff: "s1", role: "banana", reason: "audit" } as never, "a")).toThrow("role");
    expect(ledger.entriesFor({ staff: "s1", role: "audit", reason: "audit" }, "a")).toEqual([]);
  });
});
