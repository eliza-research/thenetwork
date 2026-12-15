import { describe, expect, test } from "vitest";
import { buildCandidateIndex } from "../src/match/index.ts";

describe("eng-postings-duplicate-tag", () => {
  test("eng-postings-duplicate-tag", () => {
    const profile = { id: "e1", memberId: "a", ordinal: 0, lane: "Friend", side: "Peer", market: "nyc", standing: 0, uncertainty: 0, capacity: 1, offers: [7, 7, 9], seeks: [], interests: [], traits: [] } as never;
    const block = [...buildCandidateIndex([profile]).blocks.values()][0]!;
    expect(block.offers.get(7)).toEqual([0]);
    expect(block.offers.get(9)).toEqual([0]);
  });
});
