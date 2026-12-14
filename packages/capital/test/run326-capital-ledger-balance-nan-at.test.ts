import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("capital-ledger-balance-nan-at", () => {
  test("capital-ledger-balance-nan-at", () => {
    const ledger = new CapitalLedger(); ledger.record({ id: "j1", t: 1, type: "member_joined", member: "m", age: 30 } as never); expect(() => ledger.balance("m", Number.NaN)).toThrow(RangeError);
    const ledger2 = new CapitalLedger(); expect(ledger2.balance("nobody")).toBe(0); expect(ledger2.balance("nobody", 0)).toBe(0);
  });
});
