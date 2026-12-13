import { describe, expect, test } from "vitest";
import { MemoryCorpRepository } from "../src/repository.ts";
describe("MemoryCorpRepository upsert trimming (ownership/sponsorship/demand/compute)", () => {
  test("padded re-upserts update the same row", async () => {
    const repo = new MemoryCorpRepository();
    const own = { id: "own1", holderId: "h1", holderKind: "member", units: 10, vestedUnits: 5, minorExcluded: true, reason: "grant", grantedAtMs: 1000, updatedAtMs: 1000 };
    await repo.upsertOwnershipUnit(own as never);
    await repo.upsertOwnershipUnit({ ...own, id: " own1 ", holderId: " h1 ", units: 12 } as never);
    const owns = await repo.listOwnershipUnits();
    expect(owns).toHaveLength(1);
    expect(owns[0]?.units).toBe(12);
    expect(owns[0]?.holderId).toBe("h1");
    const deal = { id: "deal1", sponsorName: "Acme", city: "nyc", appId: "ntwrk", status: "active", budgetCents: 1000, spentCents: 0, disclosureRequired: true, minorExcluded: true, createdAtMs: 1000, updatedAtMs: 1000 };
    await repo.upsertSponsorshipDeal(deal as never);
    await repo.upsertSponsorshipDeal({ ...deal, id: " deal1 ", city: " nyc ", spentCents: 50 } as never);
    expect(await repo.listSponsorshipDeals()).toHaveLength(1);
    const offer = { id: "off1", city: "nyc", appId: "ntwrk", desireLane: "dining", kSize: 25, epsilonScaled: 10, minorExcluded: true, offerCents: 100, status: "open", topTags: [], createdAtMs: 1000, expiresAtMs: 2000 };
    await repo.upsertDemandOffer(offer as never);
    await repo.upsertDemandOffer({ ...offer, id: " off1 ", city: " nyc ", offerCents: 150 } as never);
    expect(await repo.listDemandOffers()).toHaveLength(1);
    const batch = { id: "cb1", contributorId: "c1", providerKind: "cloud_gpu", modelName: "m", tokenCount: 10, toplocDigest: "d", verified: true, payoutCents: 5, minorSafetyRoutingProhibited: true, minorExcluded: true, status: "verified", createdAtMs: 1000 };
    await repo.upsertComputeBatch(batch as never);
    await repo.upsertComputeBatch({ ...batch, id: " cb1 ", contributorId: " c1 ", payoutCents: 9 } as never);
    const batches = await repo.listComputeBatches();
    expect(batches).toHaveLength(1);
    expect(batches[0]?.payoutCents).toBe(9);
  });
});
