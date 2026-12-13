import { describe, expect, test } from "vitest";
import { MemoryCorpRepository } from "../src/repository.ts";
describe("MemoryCorpRepository list filter trimming", () => {
  test("padded city, holder, contributor and day filters find their rows", async () => {
    const repo = new MemoryCorpRepository();
    await repo.insertTreasuryLedger({ id: "led1", city: "nyc", appId: "ntwrk", entryType: "revenue", amountCents: 100, balanceAfterCents: 100, currency: "USD", metadata: {}, createdAtMs: 1000 } as never);
    await repo.upsertOwnershipUnit({ id: "own1", holderId: "h1", holderKind: "member", units: 10, vestedUnits: 5, minorExcluded: true, reason: "grant", grantedAtMs: 1000, updatedAtMs: 1000 } as never);
    await repo.upsertComputeBatch({ id: "cb1", contributorId: "c1", providerKind: "cloud_gpu", modelName: "m", tokenCount: 10, toplocDigest: "d", verified: true, payoutCents: 5, minorSafetyRoutingProhibited: true, minorExcluded: true, status: "verified", createdAtMs: 1000 } as never);
    await repo.upsertCostPerMauDaily({ day: "2026-12-13", appId: "ntwrk", city: "nyc", costCategory: "llm", activeMau: 10, totalCostMicros: 100, costPerMauMicros: 10, throttleMode: "normal", updatedAtMs: 1000 } as never);
    expect(await repo.listTreasuryLedger(" nyc ")).toHaveLength(1);
    expect(await repo.listOwnershipUnits(" h1 ")).toHaveLength(1);
    expect(await repo.listComputeBatches(" c1 ")).toHaveLength(1);
    expect(await repo.listCostPerMauDaily(" 2026-12-13 ")).toHaveLength(1);
    expect(await repo.listTreasuryLedger("   ")).toHaveLength(1);
    expect(await repo.listTreasuryLedger(" sf ")).toHaveLength(0);
  });
});
