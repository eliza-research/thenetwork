import { describe, expect, test } from "vitest";
import { buildCandidateIndex } from "../src/match/index.ts";
import type { MatchProfile } from "../src/match/profile.ts";

const profile = (offers: number[]): MatchProfile => ({
  lane: "friendship", side: "a", market: "nyc", ordinal: 0, standing: 0,
  offers, seeks: [], interests: [],
} as unknown as MatchProfile);

describe("buildCandidateIndex postings", () => {
  test("a tag listed twice on one profile posts its position once", () => {
    const index = buildCandidateIndex([profile([7, 7, 9])]);
    const block = [...index.blocks.values()][0]!;
    expect(block.offers.get(7)).toEqual([0]);
    expect(block.offers.get(9)).toEqual([0]);
  });
});
