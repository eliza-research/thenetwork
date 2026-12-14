import { describe, expect, test } from "vitest";
import { isScoreFacet, memberFacets } from "../src/appProfile.ts";

const facet = (tags: string[], value = "warm", kind = "trait") => ({
  id: "f1", memberId: "m1", kind, value, tags, scope: "shared", provenance: "chat", confidence: 1,
}) as never;

describe("score facet spellings", () => {
  test("hyphen, slash and space separators still name a score", () => {
    for (const tag of ["hotness-score=9", "face/attractiveness=9", "person score", "appearance-face=9", "looks-score"]) {
      expect(isScoreFacet(facet([tag]))).toBe(true);
    }
    expect(isScoreFacet(facet([], "warm", "person-score"))).toBe(true);
    const bad = facet(["hotness-score=9"]);
    const clean = facet(["interest:chess"]);
    expect(memberFacets("ntwrk", [bad, clean], true)).toEqual([clean]);
  });

  test("ordinary tags that merely contain the letters stay visible", () => {
    expect(isScoreFacet(facet(["scorekeeping"]))).toBe(false);
    expect(isScoreFacet(facet(["hotnessy"]))).toBe(false);
    expect(isScoreFacet(facet(["interest:chess"]))).toBe(false);
    expect(isScoreFacet(facet(["appearance:face=9"]))).toBe(true);
  });
});
