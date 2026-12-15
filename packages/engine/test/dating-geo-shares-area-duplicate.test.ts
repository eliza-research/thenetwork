import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { localEmbed } from "../src/embed.ts";
import { makeRadiusGeo } from "../src/packs/dating/geo.ts";
import { SLOP_ENGINE_DEFAULTS, slopPack } from "../src/packs/dating/index.ts";
import { slopOptions } from "../src/packs/dating/options.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const a = "a" as MemberId;
const b = "b" as MemberId;

function worldWithPair(): World {
  const input = emptyInput();
  for (const id of [a, b]) {
    input.members.push(baseMember(id, {
      homeCity: "nyc",
      state: "normal",
      prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] },
    }));
    input.facets.push(facet(id, 0, "preference", "Dating prefs", [
      "romance:is:woman",
      "romance:seeks:man",
      "romance:age:18-65",
      "slop:zip:11222",
      "slop:max_miles:10",
    ], "agent_private"));
  }
  return new World(input, SLOP_ENGINE_DEFAULTS, localEmbed, slopPack);
}

describe("dating geo sharesArea identity", () => {
  test("one member listed twice does not share an area with themselves", () => {
    const geo = makeRadiusGeo(slopOptions());
    const w = worldWithPair();
    expect(geo.sharesArea(w, [a, a], "nyc")).toBe(false);
    expect(geo.sharesArea(w, [a], "nyc")).toBe(false);
  });

  test("two distinct members in the same cell still share an area", () => {
    const geo = makeRadiusGeo(slopOptions());
    expect(geo.sharesArea(worldWithPair(), [a, b], "nyc")).toBe(true);
  });
});
