import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital-staff-read-blank-reason", () => {
  test("capital-staff-read-blank-reason", () => {
    const L = new CapitalLedger();
    expect(() => L.entriesFor({ staff: "  ", role: "audit", reason: "check" }, "m1")).toThrow();
    expect(() => L.entriesFor({ staff: "s1", role: "audit", reason: "   " }, "m1")).toThrow();
    expect(L.entriesFor({ staff: "s1", role: "audit", reason: "check" }, "m1")).toEqual([]);
    expect(L.audit()).toHaveLength(1);
  });
});
