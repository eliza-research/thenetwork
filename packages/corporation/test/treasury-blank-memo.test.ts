import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { TreasuryEngine } from "../src/treasury.ts";
describe("treasury blank memo fallback", () => {
  test("whitespace memos use the default ledger memo", () => {
    const treasury = new TreasuryEngine({ clock: new SimClock(Date.UTC(2026, 11, 13)) });
    expect(treasury.meterCashflow(1_000_000, 0, 100).ok).toBe(true);
    expect(treasury.postDoubleEntry({ fromAccount: "cash_operating", toAccount: "ar_net60", entryCents: 100, memo: "   " }).ok).toBe(true);
    expect(treasury.accrueCommonsSurplus({ preTaxSurplusCents: 100_000, memo: "   " }).ok).toBe(true);
    expect(treasury.spend(100, "OperatingSpend" as never, { memo: "   " }).ok).toBe(true);
    const memos = treasury.getLedgerEntries().map(e => e.memo);
    expect(memos.some(m => m.startsWith("Transfer "))).toBe(true);
    expect(memos).toContain("26% corporate tax reserve accrual");
    expect(memos.every(m => m.trim().length > 0)).toBe(true);
    expect(treasury.postDoubleEntry({ fromAccount: "cash_operating", toAccount: "ar_net60", entryCents: 100, memo: " rent " }).ok).toBe(true);
    expect(treasury.getLedgerEntries().at(-1)?.memo).toBe("rent");
  });
});
