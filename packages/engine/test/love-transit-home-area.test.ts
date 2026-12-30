import { expect, test } from "vitest";
import { DAY, type Member, type MemberId } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { LOVE_ENGINE_CONFIG, makeLovePack } from "../src/packs/love/index.ts";
import { loveTransitFrictionMultiplier } from "../src/packs/love/score.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 21, 14, 0, 0);

function member(id: MemberId): Member {
  return {
    id,
    name: id,
    age: 29,
    joinedAt: NOW - 14 * DAY,
    state: "normal",
    homeCity: "nyc",
    unansweredProactive: 0,
    apps: ["love"],
    prefs: {
      categoriesOptIn: ["romance"],
      romanceOptIn: true,
      formats: ["one_to_one"],
      quietHours: [22, 8],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
  };
}

function worldWith(presence: EngineInput["presence"]): World {
  const input: EngineInput = {
    now: NOW,
    members: [member("a"), member("b")],
    facets: [],
    intents: [],
    presence,
    edges: [],
    recentProposals: [],
    events: [],
  };
  return new World(input, resolveConfig(LOVE_ENGINE_CONFIG), localEmbed, makeLovePack());
}

// The transit friction is a home-borough signal: it must read each member's
// home presence row in their home city. A temporary stay in the same city
// (the snapshot keeps current/future trips, in unspecified row order) must
// not replace the home area, in either direction.
test("love transit friction reads the home area, not a temporary stay in the home city", () => {
  const sameHome = worldWith([
    { memberId: "a", city: "nyc", type: "temporary", areas: ["bay_ridge"], from: NOW + DAY, to: NOW + 3 * DAY },
    { memberId: "a", city: "nyc", type: "home", areas: ["astoria"] },
    { memberId: "b", city: "nyc", type: "home", areas: ["astoria"] },
  ]);
  expect(loveTransitFrictionMultiplier(sameHome, "a", "b")).toBe(1);

  const farHome = worldWith([
    { memberId: "a", city: "nyc", type: "temporary", areas: ["astoria"], from: NOW + DAY, to: NOW + 3 * DAY },
    { memberId: "a", city: "nyc", type: "home", areas: ["bay_ridge"] },
    { memberId: "b", city: "nyc", type: "home", areas: ["astoria"] },
  ]);
  expect(loveTransitFrictionMultiplier(farHome, "a", "b")).toBeLessThan(1);
});
