import { describe, expect, test } from "vitest";
import { TreasuryEngine } from "../src/treasury.ts";

describe("corp-treasury-fractional-entry", () => {
  test("corp-treasury-fractional-entry", () => {
    const engine = new TreasuryEngine();
    const bad = engine.postDoubleEntry({ fromAccount: "CashOperating", toAccount: "TaxReserve26Pct", entryCents: 100.9 } as never);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe("INVALID_ENTRY_AMOUNT");
  });
});
