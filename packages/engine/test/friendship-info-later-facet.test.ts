import { describe, expect, test } from "vitest";
import { FT, friendshipInfo } from "../src/packs/friendship/info.ts";
import type { World } from "../src/world.ts";

const facet = (tags: string[]) => ({ memberId: "m1", tags, scope: "matchable", observedAt: 0 });

function infoFor(facets: unknown[]) {
  const world = {
    ids: ["m1"],
    now: 1000,
    canonical: (id: string) => id,
    get: () => ({ m: { homeCity: "nyc", joinedAt: 0 }, presence: [] }),
    input: { facets },
  } as unknown as World;
  return friendshipInfo(world).get("m1")!;
}

describe("friendshipInfo restated tags", () => {
  test("the later facet's answer is the current one", () => {
    const info = infoFor([
      facet([`${FT.energy}low`, `${FT.groupPref}pairs`, `${FT.maxTravel}10`, `${FT.gender}woman`, `${FT.openGender}men`, `${FT.lifeStage}student`]),
      facet([`${FT.energy}high`, `${FT.groupPref}groups`, `${FT.maxTravel}25`, `${FT.gender}man`, `${FT.openGender}anyone`, `${FT.lifeStage}parent`]),
    ]);
    expect(info.energy).toBe("high");
    expect(info.groupPref).toBe("groups");
    expect(info.tolerance).toBe(25);
    expect(info.lifeStage).toBe("parent");
    expect(info.friend).toEqual({ friendGender: "GenderMan", friendOpenness: "FriendshipWithAnyone" });
  });

  test("a single statement reads as before", () => {
    const info = infoFor([facet([`${FT.energy}low`, `${FT.maxTravel}10`])]);
    expect(info.energy).toBe("low");
    expect(info.tolerance).toBe(10);
  });
});
