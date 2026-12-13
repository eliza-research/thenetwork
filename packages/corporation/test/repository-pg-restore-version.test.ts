import { describe, expect, test } from "vitest";
import { createPgCorpRepository } from "../src/repository.ts";
describe("PG corp repository restore version", () => {
  test("an unknown snapshot version is refused before any write", async () => {
    let calls = 0;
    const sql = (() => { calls += 1; return Promise.resolve([]); }) as never;
    const repo = createPgCorpRepository(sql);
    const snap = {
      version: 2, treasuryLedger: [], ownershipUnits: [], memberAssemblyVotes: [], sponsorshipDeals: [],
      demandOffers: [], computeBatches: [], missions: [], videoSessions: [], evolutionProposals: [],
      flywheelExports: [], costPerMauDaily: [],
    } as never;
    await expect(repo.restore(snap)).rejects.toThrow(/snapshot version/);
    expect(calls).toBe(0);
  });
});
