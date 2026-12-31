import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { makeRadiusGeo } from "../src/packs/love/geo.ts";
import { loveOptions } from "../src/packs/love/options.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";

describe("radius geo sharesArea identity", () => {
  test("a duplicated id is one member, not two sharing an area", () => {
    const input = emptyInput();
    for (const id of ["w1", "m1"]) {
      input.members.push(baseMember(id, {
        homeCity: "nyc",
        state: "normal",
        prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] },
      }));
      input.facets.push(facet(id, 0, "preference", "Dating prefs", [
        `romance:is:${id === "w1" ? "woman" : "man"}`,
        `romance:seeks:${id === "w1" ? "man" : "woman"}`,
        "romance:age:18-65",
        "love:zip:11222",
        "love:max_miles:10",
      ], "agent_private"));
    }
    const geo = makeRadiusGeo(loveOptions());
    const world = { input } as never;
    const w1 = "w1" as MemberId;
    const m1 = "m1" as MemberId;
    expect(geo.sharesArea(world, [w1, w1], "nyc")).toBe(false);
    expect(geo.sharesArea(world, [w1, m1], "nyc")).toBe(true);
  });
});
