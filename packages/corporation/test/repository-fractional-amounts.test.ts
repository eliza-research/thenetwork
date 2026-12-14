import { describe, expect, test } from "vitest";
import { createMemoryCorpRepository } from "../src/repository.ts";

const ledger = (over: Record<string, unknown> = {}) => ({
  id: "led_1", city: "nyc", appId: "ntwrk" as const, entryType: "revenue" as const,
  amountCents: 100, balanceAfterCents: 100, currency: "USD" as const,
  metadata: {}, createdAtMs: 1_700_000_000_000, ...over,
});

describe("MemoryCorpRepository whole-number amounts", () => {
  test("fractional cents are refused instead of stored", async () => {
    const repo = createMemoryCorpRepository();
    await expect(repo.insertTreasuryLedger(ledger({ amountCents: 10.5 }))).rejects.toThrow(/whole number/);
    await expect(repo.insertTreasuryLedger(ledger({ balanceAfterCents: 0.5 }))).rejects.toThrow(/balance_after_cents/);
    await repo.insertTreasuryLedger(ledger());
    expect(await repo.listTreasuryLedger()).toHaveLength(1);
  });

  test("fractional units and counts are refused", async () => {
    const repo = createMemoryCorpRepository();
    await expect(repo.upsertOwnershipUnit({
      id: "own_1", holderId: "m1", holderKind: "member", units: 1.5, vestedUnits: 0,
      minorExcluded: true, reason: "grant", grantedAtMs: 1, updatedAtMs: 1,
    })).rejects.toThrow(/units/);
    await expect(repo.insertAssemblyVote({
      id: "vote_1", proposalId: "p1", voterId: "m1", choice: "for", weightUnits: 1.5,
      minorExcluded: true, castAtMs: 1,
    })).rejects.toThrow(/weight_units/);
  });
});
