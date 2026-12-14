import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital-ledger-staff-viewer-identity", () => {
  test("capital-ledger-staff-viewer-identity", () => {
    const ledger = new CapitalLedger(); expect(() => ledger.entriesFor({ staff: "  ", role: "reviewer", reason: "audit" } as never, "m")).toThrow(); expect(() => ledger.entriesFor({ staff: "ops-1", role: "admin", reason: "audit" } as never, "m")).toThrow(); expect(() => ledger.entriesFor({ staff: "ops-1", role: "audit", reason: "   " } as never, "m")).toThrow();
    const ledger2 = new CapitalLedger(); expect(ledger2.entriesFor({ staff: "ops-1", role: "reviewer", reason: "initial audit" }, "m")).toEqual([]);
  });
});
