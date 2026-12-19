import { expect, test } from "vitest";
import { isScoreFacet, memberFacets } from "../src/appProfile.ts";
import type { Facet } from "@thenetwork/core";

const facet = (value: string) => ({ id: "m1:note", kind: "note", tags: ["profile:note"], value, scope: "shared" }) as unknown as Facet;

test("a numeric rating stated only in the facet value is still a person score", () => {
  for (const value of ["rating: 9/10", "elo 1800", "9/10 rating", "score: 3"]) {
    expect(isScoreFacet(facet(value))).toBe(true);
    expect(memberFacets("ntwrk", [facet(value)], true)).toEqual([]);
  }
  expect(isScoreFacet(facet("likes rating restaurants"))).toBe(false);
  expect(isScoreFacet(facet("enjoys board games"))).toBe(false);
});
