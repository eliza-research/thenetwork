import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { gigWorkerOf } from "../src/packs/business/gig.ts";

function world(tags: string[], details?: string, objective = "Hire: role") {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  if (details) input.intents.push({ id: "i1", memberId: "m1", objective, category: "professional", details, horizonDays: 90, status: "active", createdAt: input.now });
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

describe("gig worker skill tags", () => {
  test("malformed levels do not poison or inflate the skill", () => {
    const wk = gigWorkerOf(world(["peon:entity:gig_worker", "peon:skill:React:3", "peon:skill:react:abc", "peon:skill:sql:Infinity"], "peon:gig_search", "Gig search"), "m1");
    expect([...(wk?.skills.entries() ?? [])]).toEqual([["react", 3]]);
  });
  test("a missing level still defaults to 2", () => {
    const wk = gigWorkerOf(world(["peon:entity:gig_worker", "peon:skill:react"], "peon:gig_search", "Gig search"), "m1");
    expect(wk?.skills.get("react")).toBe(2);
  });
});
