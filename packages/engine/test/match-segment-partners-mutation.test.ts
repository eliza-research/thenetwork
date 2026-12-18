import { describe, expect, test } from "vitest";
import { buildCandidateIndex } from "../src/match/index.ts";

describe("reachableSegments partner-set cache", () => {
  test("reusing one partner set after adding or removing a partner gives the new answer", () => {
    const profile = (id: string, segment: string, ordinal: number) => ({
      id, lane: "Friend", side: "Peer", market: "nyc",
      segment: { own: segment, partners: new Set([segment]) },
      standing: ordinal, ordinal, offers: [], seeks: [], interests: [],
    }) as never;
    const block = [...buildCandidateIndex([profile("a", "x", 0), profile("b", "y", 1)]).blocks.values()][0]!;

    const partners = new Set(["x"]);
    expect(block.reachableSegments(partners).map(span => span.segment)).toEqual(["x"]);

    partners.add("y");
    expect(block.reachableSegments(partners).map(span => span.segment)).toEqual(["x", "y"]);

    partners.delete("x");
    expect(block.reachableSegments(partners).map(span => span.segment)).toEqual(["y"]);
  });
});
