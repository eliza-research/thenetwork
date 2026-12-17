import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { businessVectors } from "../src/packs/business/match.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

function world(tags: string[]) {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

describe("business skill level tags", () => {
  test("an out-of-range claimed level cannot expand into unbounded skill tags", () => {
    const w = world(["peon:entity:candidate", "peon:skill:react:100000"]);
    const tags = businessVectors.tags(w, { id: "m1", memberId: "m1", lane: "Hire", side: "Seeking", market: "nyc", capacity: 1 });
    expect(tags.offers).toEqual([
      "skill:react:1",
      "skill:react:2",
      "skill:react:3",
      "skill:react:4",
      "skill:react:5",
    ]);
  });

  test("an out-of-range must-have level cannot expand into unbounded skill tags", () => {
    const w = world(["peon:entity:job", "peon:family:software_engineering", "peon:must:react:100000"]);
    const tags = businessVectors.tags(w, { id: "m1", memberId: "m1", lane: "Hire", side: "Offering", market: "nyc", capacity: 1 });
    expect(tags.seeks).toEqual([
      "skill:react:1",
      "skill:react:2",
      "skill:react:3",
      "skill:react:4",
      "skill:react:5",
    ]);
  });
});
