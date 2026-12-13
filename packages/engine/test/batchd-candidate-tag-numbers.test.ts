import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { candidateOf } from "../src/packs/business/profile.ts";

function world(tags: string[], details?: string, objective = "Hire: role") {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  if (details) input.intents.push({ id: "i1", memberId: "m1", objective, category: "professional", details, horizonDays: 90, status: "active", createdAt: input.now });
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

describe("candidate numeric tags", () => {
  test("blank, infinite and out-of-range values stay unset", () => {
    const p = candidateOf(world(["peon:entity:candidate", "peon:seniority:", "peon:skill:react:Infinity", "peon:pay_floor:abc", "peon:start_weeks:-2"]), "m1");
    expect(p?.seniority).toBeUndefined();
    expect(p?.skills.has("react")).toBe(false);
    expect(p?.floor).toBeUndefined();
    expect(p?.startWeeks).toBeUndefined();
  });
  test("valid values still parse", () => {
    const p = candidateOf(world(["peon:entity:candidate", "peon:seniority:3", "peon:skill:react:4", "peon:pay_floor:120", "peon:start_weeks:2"]), "m1");
    expect(p?.seniority).toBe(3);
    expect(p?.skills.get("react")?.level).toBe(4);
    expect(p?.floor).toBe(120);
    expect(p?.startWeeks).toBe(2);
  });
});
