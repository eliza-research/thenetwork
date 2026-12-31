import { describe, expect, test } from "vitest";
import { friendshipInfo } from "../src/packs/friendship/info.ts";

const worldWithFacets = (facets: unknown[]) => ({
  ids: ["m1"],
  now: 1_000,
  canonical: (id: string) => id,
  input: { facets },
  get: () => ({ m: { homeCity: "nyc", joinedAt: 0 }, presence: [] }),
});

describe("friendshipInfo standing availability", () => {
  test("the same free slot stated twice is one standing window, not two", () => {
    const info = friendshipInfo(worldWithFacets([
      { memberId: "m1", tags: ["friendship:free:mon_eve", "friendship:free:mon_eve"], scope: "matchable", observedAt: 1 },
      { memberId: "m1", tags: ["friendship:free:mon_eve", "friendship:free:tue_eve"], scope: "matchable", observedAt: 2 },
    ]) as never);
    expect(info.get("m1" as never)?.standing).toHaveLength(2);
  });
});
