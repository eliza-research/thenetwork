import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { jobOf } from "../src/packs/business/profile.ts";

function world(tags: string[], details?: string, objective = "Hire: role") {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  if (details) input.intents.push({ id: "i1", memberId: "m1", objective, category: "professional", details, horizonDays: 90, status: "active", createdAt: input.now });
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

describe("job numeric tags", () => {
  test("infinite openings do not open the job and blank fill-by is not the epoch", () => {
    const p = jobOf(world(["peon:entity:job", "peon:openings:Infinity", "peon:seat_cap:abc", "peon:urgency:Infinity", "peon:fill_by:", "peon:must:react:Infinity"], "peon:job"), "m1");
    expect(p?.openings).toBe(0);
    expect(p?.open).toBe(false);
    expect(p?.seatCap).toBeUndefined();
    expect(p?.urgency).toBe(1);
    expect(p?.fillBy).toBeUndefined();
    expect(p?.must).toEqual([]);
  });
  test("valid values still parse", () => {
    const p = jobOf(world(["peon:entity:job", "peon:openings:2", "peon:urgency:3", "peon:must:react:3"], "peon:job"), "m1");
    expect(p?.openings).toBe(2);
    expect(p?.open).toBe(true);
    expect(p?.urgency).toBe(3);
    expect(p?.must).toEqual([{ skill: "react", min: 3 }]);
  });
});
