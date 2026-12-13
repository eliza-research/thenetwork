import { describe, expect, test } from "vitest";
import { createPgCorpRepository } from "../src/repository.ts";
function stubSql() {
  const calls: unknown[][] = [];
  const sql = Object.assign(
    ((_strings: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([]); }) as never,
    { array: (v: unknown) => v },
  );
  return { sql, calls };
}
describe("PG repository write trimming B", () => {
  test("padded ids and day reach SQL trimmed", async () => {
    const { sql, calls } = stubSql();
    const repo = createPgCorpRepository(sql as never);
    await repo.upsertDemandOffer({ id: " off1 ", city: " nyc ", appId: "ntwrk", desireLane: "help", kSize: 25, epsilonScaled: 1, minorExcluded: true, offerCents: 100, status: "open", topTags: [], createdAtMs: 1000, expiresAtMs: 2000 } as never);
    await repo.upsertComputeBatch({ id: " cb1 ", contributorId: " c1 ", providerKind: "cloud_gpu", modelName: "m", tokenCount: 10, toplocDigest: "d", verified: true, payoutCents: 5, minorSafetyRoutingProhibited: true, minorExcluded: true, status: "verified", createdAtMs: 1000, verifiedAtMs: null } as never);
    await repo.upsertMission({ id: " mis1 ", title: "T", city: " nyc ", status: "open", tier1PayoutCents: 0, d7VestPayoutCents: 1, d14VestPayoutCents: 1, dailyBoostCapCents: 1, ftcDisclosureRequired: true, minorExcluded: true, createdAtMs: 1000, updatedAtMs: 1000 } as never);
    await repo.upsertVideoSession({ id: " vid1 ", provider: "p", city: " nyc ", appId: "ntwrk", status: "done", durationSeconds: 10, costCents: 5, aiDisclosureShown: true, minorExcluded: true, createdAtMs: 1000, endedAtMs: null } as never);
    await repo.upsertEvolutionProposal({ id: " evo1 ", title: "T", proposerId: " m1 ", proposalKind: "k", status: "open", invariantCheckPassed: true, touchesMinorSafety: false, minorExcluded: true, specRef: null, createdAtMs: 1000, updatedAtMs: 1000 } as never);
    await repo.insertFlywheelExport({ id: " fly1 ", city: " nyc ", appId: "ntwrk", datasetKind: "d", kSize: 25, epsilonScaled: 1, rowCount: 1, piiScrubbed: true, minorExcluded: true, objectKey: " key1 ", createdAtMs: 1000 } as never);
    await repo.upsertCostPerMauDaily({ day: " 2026-12-13 ", appId: "ntwrk", city: " nyc ", costCategory: "llm", activeMau: 10, totalCostMicros: 100, costPerMauMicros: 10, throttleMode: "normal", updatedAtMs: 1000 } as never);
    expect(calls.map(c => c[0])).toEqual(["off1", "cb1", "mis1", "vid1", "evo1", "fly1", "2026-12-13"]);
    for (const call of calls) for (const v of call) if (typeof v === "string") expect(v).toBe(v.trim());
  });
});
