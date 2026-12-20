import { describe, expect, test } from "vitest";
import { memberFacets } from "../src/appProfile.ts";

describe("memberFacets app spelling", () => {
  const facets = [{ id: "f1", kind: "interest", value: "x", tags: ["love:goal:long_term"], scope: "matchable", source: "said" }] as unknown as Parameters<typeof memberFacets>[1];

  test("a padded or capitalised app name hides unrevealed love facets like the plain name", () => {
    expect(memberFacets(" Love ", facets, false)).toEqual([]);
    expect(memberFacets("NTWRK", facets, false)).toEqual([]);
    expect(memberFacets(" Love ", facets, true)).toHaveLength(1);
  });
});
