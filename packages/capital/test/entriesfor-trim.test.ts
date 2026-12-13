import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";
describe("CapitalLedger entriesFor trimming", () => {
  test("padded self and staff reads resolve to the clean member", () => {
    const ledger = new CapitalLedger();
    expect(ledger.entriesFor({ member: " m1 " } as never, "m1" as never)).toEqual([]);
    expect(() => ledger.entriesFor({ member: " m2 " } as never, "m1" as never)).toThrow(/private/);
    expect(ledger.entriesFor({ staff: "ops", role: "reviewer", reason: "audit" } as never, " m1 " as never)).toEqual([]);
    expect(ledger.audit()[0]?.member).toBe("m1");
  });
});
