import { describe, expect, test } from "vitest";
import { TreasuryEngine } from "../src/treasury.ts";

describe("treasury getter copies", () => {
  test("mutating returned history/ledger/audit rows does not rewrite the store", () => {
    const engine = new TreasuryEngine();
    const metered = engine.meterCashflow(10_000, 1_000, 100);
    expect(metered.ok).toBe(true);
    const history = engine.getCashflowHistory() as unknown as Array<Record<string, unknown>>;
    const ledger = engine.getLedgerEntries() as unknown as Array<Record<string, unknown>>;
    const audit = engine.getAuditLog() as unknown as Array<Record<string, unknown>>;
    expect(history.length).toBeGreaterThan(0);
    expect(ledger.length).toBeGreaterThan(0);
    const revenue = history[0]!.revenueCents;
    history[0]!.revenueCents = 999_999;
    history.push({ revenueCents: 1 });
    ledger[0]!.amountCents = 1;
    ledger.push({ entryId: "fake" });
    audit.push({ action: "fake" });
    (engine.getPayouts() as unknown as unknown[]).push({ payoutId: "fake" });
    (engine.getAssemblyVotes() as unknown as unknown[]).push({ voteId: "fake" });
    (engine.getSponsorshipBookings() as unknown as unknown[]).push({ dealId: "fake" });
    expect(engine.getCashflowHistory()).toHaveLength(1);
    expect(engine.getCashflowHistory()[0]!.revenueCents).toBe(revenue);
    expect(engine.getLedgerEntries().some((r) => r.entryId === "fake")).toBe(false);
    expect(engine.getAuditLog().some((r) => r.action === "fake")).toBe(false);
    expect(engine.getPayouts()).toHaveLength(0);
    expect(engine.getAssemblyVotes()).toHaveLength(0);
    expect(engine.getSponsorshipBookings()).toHaveLength(0);
  });
});
