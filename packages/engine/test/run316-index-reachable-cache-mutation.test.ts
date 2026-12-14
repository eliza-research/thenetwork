import { describe, expect, test } from "vitest";
import { buildCandidateIndex } from "../src/match/index.ts";

describe("index-reachable-cache-mutation", () => {
  test("index-reachable-cache-mutation", () => {
    const p = (id: string, segment: string, ordinal: number) => ({ id, lane: "Friend", side: "Peer", market: "nyc", segment: { own: segment, partners: new Set([segment]) }, standing: ordinal, ordinal, offers: [], seeks: [], interests: [] }) as never;
    const block = [...buildCandidateIndex([p("a", "x", 0), p("b", "y", 1)]).blocks.values()][0]!;
    const partners = new Set(["x"]); const first = block.reachableSegments(partners) as unknown[]; first.length = 0;
    expect(block.reachableSegments(partners)).toHaveLength(1);
  });
});
