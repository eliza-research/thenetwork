import { describe, expect, test } from "vitest";
import { candidateOf } from "../src/packs/business/profile.ts";

describe("eng-facet-validity-nan", () => {
  test("eng-facet-validity-nan", () => {
    const facet = (id: string, tags: string[], extra: object = {}) => ({ id, memberId: "m1", kind: "fact", value: "", tags, scope: "matchable", provenance: "said", confidence: 1, ...extra });
    const world = (facets: unknown[]) => ({ now: 1000, ids: ["m1"], input: { facets }, interactions: [], canonical: (id: string) => id, get: () => ({ m: { homeCity: "nyc" }, intents: [] }) }) as never;
    const stale = world([facet("f1", ["peon:entity:candidate"]), facet("f2", ["peon:family:tech"], { validTo: NaN })]);
    expect(candidateOf(stale, "m1" as never)?.families).toEqual([]);
    const future = world([facet("f1", ["peon:entity:candidate"]), facet("f2", ["peon:family:tech"], { validFrom: NaN })]);
    expect(candidateOf(future, "m1" as never)?.families).toEqual([]);
    const live = world([facet("f1", ["peon:entity:candidate"]), facet("f2", ["peon:family:tech"], { validFrom: 0, validTo: 2000 })]);
    expect(candidateOf(live, "m1" as never)?.families).toEqual(["tech"]);
  });
});
