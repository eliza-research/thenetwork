import { describe, expect, it } from "vitest";
import { computeUnfulfilledDemandRatio, summarizeIntentDemand } from "../src/analytics/intent-taxonomy.ts";

describe("intent demand signals", () => {
  it("a non-finite count does not poison or pin the ratio", () => {
    expect(computeUnfulfilledDemandRatio(Number.NaN, 2)).toBe(0);
    expect(computeUnfulfilledDemandRatio(Number.POSITIVE_INFINITY, 2)).toBe(0);
    expect(computeUnfulfilledDemandRatio(4, Number.NaN)).toBe(4);
    expect(computeUnfulfilledDemandRatio(4, 2)).toBe(2);
  });

  it("city spellings of one market share a bucket", () => {
    const signals = summarizeIntentDemand([
      { appId: "ntwrk", city: " NYC ", objective: "new friends for board games", fulfilled: false },
      { appId: "ntwrk", city: "nyc", objective: "new friends for board games", fulfilled: false },
      { appId: "ntwrk", city: "Nyc", objective: "new friends for board games", fulfilled: true },
    ]);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ city: "nyc", openRequests7d: 2, fulfilledProposals7d: 1, unfulfilledDemandRatio: 2 });
  });
});
