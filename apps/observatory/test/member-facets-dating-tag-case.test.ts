import { describe, expect, test } from "vitest";
import type { Facet } from "@thenetwork/core";
import { hasDatingData, memberFacets } from "../src/appProfile.ts";

const facet = (id: string, tags: string[]): Facet => ({
  id, memberId: "m1", kind: "preference", value: "v", tags,
  scope: "agent_private", provenance: "chat", confidence: 1,
});

describe("memberFacets dating tags", () => {
  test("dating tags in another case stay hidden until revealed", () => {
    const facets = [
      facet("a", ["Romance:seeks:women"]),
      facet("b", ["SLOP:goal:serious"]),
      facet("c", ["Verify:age:pass"]),
      facet("d", ["SAFETY:flag"]),
      facet("e", ["interest:chess"]),
    ];
    expect(memberFacets("slop", facets, false).map(f => f.id)).toEqual(["e"]);
    expect(memberFacets("ntwrk", facets, false).map(f => f.id)).toEqual(["a", "c", "d", "e"]);
    expect(memberFacets("slop", facets, true).map(f => f.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("hasDatingData reads a cased dating tag", () => {
    const detail = {
      member: { id: "m1" }, facets: [facet("a", ["Romance:is:woman"])], intents: [], opportunities: [],
    } as never;
    expect(hasDatingData(detail)).toBe(true);
  });
});
