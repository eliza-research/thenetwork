import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { gigOf, gigWorkerOf } from "../src/packs/business/gig.ts";

function world(tags: string[], details?: string, objective = "Hire: role") {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  if (details) input.intents.push({ id: "i1", memberId: "m1", objective, category: "professional", details, horizonDays: 90, status: "active", createdAt: input.now });
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

describe("gig rate/window spec tags", () => {
  test("blank rate bound and reversed window are ignored", () => {
    const g = gigOf(world(["peon:entity:gig", "peon:gig_rate:hourly:-500", "peon:gig_window:200-100"], "peon:gig", "Gig: move a couch"), "m1");
    expect(g?.rateMinCents).toBeUndefined();
    expect(g?.windowStart).toBeUndefined();
  });
  test("valid rate and window still parse", () => {
    const g = gigOf(world(["peon:entity:gig", "peon:gig_rate:hourly:2000-3000", "peon:gig_window:100-200"], "peon:gig", "Gig: move a couch"), "m1");
    expect(g?.rateMinCents).toBe(2000);
    expect(g?.rateMaxCents).toBe(3000);
    expect(g?.windowStart).toBe(100);
    expect(g?.windowEnd).toBe(200);
    const wk = gigWorkerOf(world(["peon:entity:gig_worker", "peon:gig_floor:hourly:"], "peon:gig_search", "Gig search"), "m1");
    expect(wk?.floors).toEqual({});
  });
});
