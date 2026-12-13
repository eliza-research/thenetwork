import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { gigOf } from "../src/packs/business/gig.ts";

function world(tags: string[], details?: string, objective = "Hire: role") {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  if (details) input.intents.push({ id: "i1", memberId: "m1", objective, category: "professional", details, horizonDays: 90, status: "active", createdAt: input.now });
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

describe("gig openings tag", () => {
  test("infinite or fractional openings do not open the gig", () => {
    const g = gigOf(world(["peon:entity:gig", "peon:openings:Infinity", "peon:seat_cap:abc"], "peon:gig", "Gig: move a couch"), "m1");
    expect(g?.slots).toBe(0);
    expect(g?.open).toBe(false);
    expect(g?.seatCap).toBeUndefined();
  });
  test("valid openings still open the gig", () => {
    const g = gigOf(world(["peon:entity:gig", "peon:openings:2", "peon:seat_cap:1"], "peon:gig", "Gig: move a couch"), "m1");
    expect(g?.slots).toBe(2);
    expect(g?.open).toBe(true);
    expect(g?.seatCap).toBe(1);
  });
});
