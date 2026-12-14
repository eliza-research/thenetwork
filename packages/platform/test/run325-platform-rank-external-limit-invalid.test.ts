import { describe, expect, test } from "vitest";
import { rankExternalRecommendations } from "../src/external-recs/composite.ts";

describe("platform-rank-external-limit-invalid", () => {
  test("platform-rank-external-limit-invalid", () => {
    const opts = { appId: "ntwrk", city: "nyc", domain: "friendship", kind: "ExtPublicEvent", memberAge: 30, candidateTags: [] } as never; const items = [{ id: "r1" }] as never; expect(rankExternalRecommendations(items, opts, 1000, NaN)).toEqual([]); expect(rankExternalRecommendations(items, opts, 1000, 0.5)).toEqual([]);
    expect(rankExternalRecommendations([], opts, 1000, 5)).toEqual([]);
  });
});
