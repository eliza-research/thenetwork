import { describe, expect, it } from "vitest";

import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { segmentReaches } from "../src/match/pair.ts";
import { chooseVenueForCity, hood, hoodForCity, transitMinutes, transitMinutesInCity } from "../src/packs/friendship/geo.ts";
import { friendshipPack } from "../src/packs/friendship/index.ts";
import type { Venue } from "../src/packs/network/activities.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("hoodForCity NYC borough", () => {
  it("keeps the real borough for core-alias neighborhoods", () => {
    expect(hoodForCity("nyc", "cobble hill")?.borough).toBe("Brooklyn");
    expect(hoodForCity("nyc", "cobble hill")?.name).toBe("Gowanus / Park Slope");
    expect(hoodForCity("nyc", "lic")?.borough).toBe("Queens");
    expect(hoodForCity("nyc", "south bronx")?.borough).toBe("Bronx");
    expect(hoodForCity("nyc", "domino")?.borough).toBe("Brooklyn");
    expect(hoodForCity("nyc", "dyker heights")?.borough).toBe("Brooklyn");
    expect(hoodForCity("nyc", "st george")?.borough).toBe("Staten Island");
  });

  it("leaves table hits and Manhattan aliases unchanged", () => {
    expect(hoodForCity("nyc", "park slope")?.borough).toBe("Brooklyn");
    expect(hoodForCity("nyc", "astoria")?.borough).toBe("Queens");
    expect(hoodForCity("nyc", "greenwich village")?.borough).toBe("Manhattan");
    expect(hoodForCity("nyc", "flatiron")?.borough).toBe("Manhattan");
    expect(hoodForCity("nyc", "nowhereville xyz")).toBeUndefined();
  });

  it("uses the same travel estimate for venue selection and invite limits", () => {
    const venue: Venue = {
      id: "cafe", city: "nyc", area: "cobble hill", name: "Cafe", activities: ["coffee"], priceTier: 1, ageMin: 0,
      hours: { weekday: [7, 20], weekend: [7, 20] }, public: true, source: "curated", allAges: true, adultPlans: true,
    };
    const home = hood("Astoria")!;
    const choice = chooseVenueForCity("nyc", [{ ...venue, city: "sf", id: "other", area: "Astoria" }, venue], new Map([["sam", home]]));
    expect(choice?.venue.id).toBe("cafe");
    expect(choice?.minutes.sam).toBe(50);
    expect(transitMinutesInCity("nyc", home, hoodForCity("nyc", venue.area)!)).toBe(choice?.minutes.sam);
    expect(hoodForCity("nyc", "domino")).toEqual(hood("Williamsburg"));
  });

  it("includes a core-only home in both directions of candidate search", () => {
    const input = emptyInput();
    for (const [id, area] of [["sam", "cobble hill"], ["lee", "Park Slope"]] as const) {
      input.members.push(baseMember(id, { homeCity: "nyc" }));
      input.facets.push(facet(id, 0, "fact", "verified", ["verify:age:pass", "verify:liveness:pass"]));
      input.presence.push({ memberId: id, city: "nyc", type: "home", areas: [area] });
    }
    const world = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);
    const sam = world.match.profileIn("sam", "Friend")!;
    const lee = world.match.profileIn("lee", "Friend")!;
    expect(sam.segment).toBeDefined();
    expect(lee.segment).toBeDefined();
    expect(segmentReaches(sam, lee)).toBe(true);
    expect(segmentReaches(lee, sam)).toBe(true);
  });

  it("prices the borough crossing in transitMinutes", () => {
    const astoria = hood("Astoria")!;
    const parkSlope = hood("Park Slope")!;
    expect(transitMinutes(hoodForCity("nyc", "cobble hill")!, astoria)).toBe(50);
    expect(transitMinutes(hoodForCity("nyc", "st george")!, astoria)).toBe(85);
    expect(transitMinutes(hoodForCity("nyc", "lic")!, parkSlope)).toBe(49);
    expect(transitMinutes(hoodForCity("nyc", "south bronx")!, parkSlope)).toBe(65);
  });
});
