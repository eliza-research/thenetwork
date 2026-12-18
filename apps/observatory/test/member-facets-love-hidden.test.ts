import { describe, expect, test } from "vitest";
import { memberFacets } from "../src/appProfile.ts";

const facet = (id: string, tags: string[]) =>
  ({ id, kind: "fact", value: id, tags, scope: "shareable" }) as never;

const facets = [
  facet("love-fact", ["romance:is:man"]),
  facet("love-pack", ["love:goal:serious"]),
  facet("career-fact", ["career:family:engineering"]),
];

describe("memberFacets keeps love facts hidden until revealed", () => {
  test("career and friendship consoles do not carry love facets unrevealed", () => {
    for (const app of ["career", "friendship", "love"]) {
      expect(memberFacets(app, facets, false).map(f => f.id)).toEqual(["career-fact"]);
    }
  });

  test("a reveal shows them, and ntwrk keeps its love-pack-only rule", () => {
    expect(memberFacets("career", facets, true).map(f => f.id)).toEqual(["love-fact", "love-pack", "career-fact"]);
    expect(memberFacets("ntwrk", facets, false).map(f => f.id)).toEqual(["love-fact", "career-fact"]);
  });
});
