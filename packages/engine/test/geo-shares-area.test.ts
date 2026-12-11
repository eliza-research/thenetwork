import { describe, expect, test } from "vitest";
import { DAY, fromLocal, type Member, type Presence } from "@thenetwork/core";
import { cityBucketGeo, friendshipPack, localEmbed, resolveConfig, World } from "../src/index.ts";

const NOW = fromLocal(2026, 11, 16, 9, "America/New_York");

function makeMember(id: string): Member {
  return {
    id,
    name: `Member ${id}`,
    homeCity: "nyc",
    state: "normal",
    joinedAt: NOW - 14 * DAY,
    age: 29,
    unansweredProactive: 0,
    prefs: {
      categoriesOptIn: ["social", "hobby", "romance", "professional"],
      quietHours: [22, 8],
      romanceOptIn: true,
      formats: ["one_to_one", "small_group"],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
  };
}

describe("cityBucketGeo.sharesArea without window", () => {
  test("returns false instead of throwing when a member is missing or market/ids are insufficient", () => {
    const presence: Presence[] = [
      { memberId: "m1", city: "nyc", areas: ["soho"], type: "home" },
      { memberId: "m2", city: "nyc", areas: ["soho"], type: "home" },
    ];
    const world = new World(
      {
        now: NOW,
        members: [makeMember("m1"), makeMember("m2")],
        edges: [],
        presence,
        intents: [],
        facets: [],
        recentProposals: [],
        pendingFeedback: [],
        events: [],
        history: [],
      },
      resolveConfig(friendshipPack.config),
      localEmbed,
      friendshipPack,
    );

    expect(cityBucketGeo.sharesArea(world, ["m1", "m2"], "nyc")).toBe(true);
    expect(cityBucketGeo.sharesArea(world, ["m1", "missing"], "nyc")).toBe(false);
    expect(cityBucketGeo.sharesArea(world, ["m1", "m2"], undefined)).toBe(false);
    expect(cityBucketGeo.sharesArea(world, ["m1"], "nyc")).toBe(false);
  });
});
