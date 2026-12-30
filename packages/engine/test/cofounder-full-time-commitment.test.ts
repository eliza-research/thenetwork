// The cofounder intake (packages/network/src/classify.ts extractCofounderDetails)
// records a full-time commitment as `cofounder:commitment:full_time`, and the
// career pack reader maps that spelling to FullTimeNow. The network pack reader
// must read the same stated fact: spec/cofounderIntent.md lists "full time now"
// as a stated commitment value the shell reads from the member's own facets.
import { describe, expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { cofounderFactsOf, cofounderFactTags } from "../src/packs/network/cofounderFacts.ts";
import type { World } from "../src/world.ts";

const worldWithTags = (tags: string[]): World => {
  const facet: Facet = {
    id: "f1", memberId: "m1", kind: "preference", value: tags.join(" "),
    tags, scope: "matchable", provenance: "said", confidence: 0.9,
    confirmedByMember: true,
  };
  return {
    get: (id: string) => (id === "m1" ? { match: [facet] } : undefined),
    input: {},
  } as unknown as World;
};

describe("cofounderFactsOf commitment spelling", () => {
  test("the intake's full_time tag reads as FullTimeNow", () => {
    const facts = cofounderFactsOf(worldWithTags(["cofounder:commitment:full_time"]), "m1", "ntwrk");
    expect(facts.commitment).toBe("FullTimeNow");
  });

  test("a rated full_time commitment offers and seeks full_time_now", () => {
    const facts = cofounderFactsOf(
      worldWithTags(["cofounder:commitment:full_time", "cofounder:prefer:commitment"]),
      "m1",
      "ntwrk",
    );
    const tags = cofounderFactTags(facts);
    expect(tags.offers).toContain("cofounder_commitment:full_time_now");
    expect(tags.seeks).toContain("cofounder_commitment:full_time_now");
  });
});
