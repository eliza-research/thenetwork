import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { candidateOf, jobOf } from "../src/packs/business/profile.ts";

function world(tags: string[], details?: string, objective = "Hire: role") {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  if (details) input.intents.push({ id: "i1", memberId: "m1", objective, category: "professional", details, horizonDays: 90, status: "active", createdAt: input.now });
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

describe("business profile skill canonicalization", () => {
  test("case and padding variants are one skill", () => {
    const p = candidateOf(world(["peon:entity:candidate", "peon:skill:React:3", "peon:demonstrated: react :4", "peon:family:Software_Engineering", "peon:family:software_engineering"]), "m1");
    expect([...(p?.skills.keys() ?? [])]).toEqual(["react"]);
    expect(p?.skills.get("react")?.level).toBe(4);
    expect(p?.families).toEqual(["software_engineering"]);
  });
  test("job must/nice dedupe across spellings", () => {
    const p = jobOf(world(["peon:entity:job", "peon:must:React:3", "peon:must:react:2", "peon:nice: SQL ", "peon:nice:sql"], "peon:job"), "m1");
    expect(p?.must).toEqual([{ skill: "react", min: 3 }]);
    expect(p?.nice).toEqual(["sql"]);
  });
});
