import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-ledger-entries-padded-member", () => {
  test("cap-ledger-entries-padded-member", () => {
    const ledger = new CapitalLedger();
    expect(ledger.entriesFor({ member: " m1 " }, "m1")).toEqual([]);
    expect(() => ledger.entriesFor({ member: "m2" }, "m1")).toThrow("private");
    expect(() => ledger.entriesFor({ member: " " }, " ")).toThrow("private");
  });
});
