import { describe, expect, test } from "vitest";
import { makeRadiusGeo } from "../src/packs/dating/geo.ts";
import { slopOptions } from "../src/packs/dating/options.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";

describe("eng-shares-area-duplicate-member", () => {
  test("eng-shares-area-duplicate-member", () => {
    const input = emptyInput(1000);
    for (const id of ["a", "b"]) { input.members.push(baseMember(id, { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } })); input.facets.push(facet(id, 0, "preference", "prefs", ["slop:zip:11222"], "agent_private")); }
    const geo = makeRadiusGeo(slopOptions()); const w = { input } as never;
    expect(geo.sharesArea(w, ["a", "a"], "nyc")).toBe(false);
    expect(geo.sharesArea(w, ["a", "b"], "nyc")).toBe(true);
  });
});
