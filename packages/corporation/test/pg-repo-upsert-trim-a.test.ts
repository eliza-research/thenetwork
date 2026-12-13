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
describe("PG repository write trimming A", () => {
  test("padded ids reach SQL trimmed", async () => {
    const { sql, calls } = stubSql();
    const repo = createPgCorpRepository(sql as never);
    await repo.insertTreasuryLedger({ id: " led1 ", city: " nyc ", appId: "ntwrk", entryType: "revenue", amountCents: 100, balanceAfterCents: 100, currency: "USD", idempotencyKey: " k1 ", referenceId: " r1 ", metadata: {}, createdAtMs: 1000 } as never);
    await repo.upsertOwnershipUnit({ id: " own1 ", holderId: " h1 ", holderKind: "member", units: 10, vestedUnits: 5, minorExcluded: true, reason: "grant", grantedAtMs: 1000, updatedAtMs: 1000 } as never);
    await repo.insertAssemblyVote({ id: " v1 ", proposalId: " p1 ", voterId: " m1 ", choice: "for", weightUnits: 1, minorExcluded: true, castAtMs: 1000 } as never);
    await repo.upsertSponsorshipDeal({ id: " deal1 ", sponsorName: "S", city: " nyc ", appId: "ntwrk", status: "active", budgetCents: 100, spentCents: 0, disclosureRequired: true, minorExcluded: true, startsAtMs: null, endsAtMs: null, createdAtMs: 1000, updatedAtMs: 1000 } as never);
    expect(calls[0]?.slice(0, 2)).toEqual(["led1", "nyc"]);
    expect(calls[0]).toContain("k1");
    expect(calls[0]).toContain("r1");
    expect(calls[1]?.slice(0, 2)).toEqual(["own1", "h1"]);
    expect(calls[2]?.slice(0, 3)).toEqual(["v1", "p1", "m1"]);
    expect(calls[3]?.[0]).toBe("deal1");
    expect(calls[3]).toContain("nyc");
  });
});
