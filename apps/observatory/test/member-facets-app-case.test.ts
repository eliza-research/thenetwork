import { describe, expect, test } from "vitest";
import { memberFacets } from "../src/appProfile.ts";

const facet = (id: string, tags: string[]) =>
  ({ id, memberId: "m1", kind: "preference", value: id, tags, scope: "member_private", provenance: "stated", confidence: 1 }) as never;
const facets = [facet("dating", ["romance:seeking"]), facet("pack", ["slop:lane"]), facet("plain", ["city:nyc"]), facet("score", ["score:desirability"])];
const ids = (app: string, revealed: boolean) => memberFacets(app, facets as never, revealed).map(f => f.id);

describe("memberFacets app casing", () => {
  test("a capitalised app name hides the same facets", () => {
    expect(ids("SLOP", false)).toEqual(["plain"]);
    expect(ids("Ntwrk", false)).toEqual(["dating", "plain"]);
    expect(ids(" slop ", false)).toEqual(["plain"]);
  });

  test("revealed and unknown apps keep their existing reading", () => {
    expect(ids("SLOP", true)).toEqual(["dating", "pack", "plain"]);
    expect(ids("other", false)).toEqual(["dating", "pack", "plain"]);
    expect(ids("slop", false)).toEqual(["plain"]);
  });
});
