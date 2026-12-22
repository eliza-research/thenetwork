import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { careerVectors } from "../src/packs/career/match.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

function world(tags: string[]) {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

const TOP_FIVE = ["skill:react:1", "skill:react:2", "skill:react:3", "skill:react:4", "skill:react:5"];

describe("career skill level tags", () => {
  test("an out-of-range claimed level cannot expand into unbounded skill tags", () => {
    const w = world(["career:entity:candidate", "career:family:engineering", "career:skill:react:100000"]);
    const tags = careerVectors.tags(w, { id: "m1", memberId: "m1", lane: "Hire", side: "Seeking", market: "nyc", capacity: 1 });
    expect(tags.offers).toEqual(TOP_FIVE);
  });

  test("an out-of-range must-have level cannot expand into unbounded skill tags", () => {
    const w = world(["career:entity:job", "career:family:engineering", "career:must:react:100000"]);
    const tags = careerVectors.tags(w, { id: "m1", memberId: "m1", lane: "Hire", side: "Offering", market: "nyc", capacity: 1 });
    expect(tags.seeks).toEqual(TOP_FIVE);
  });

  test("an in-range claimed level keeps its tags", () => {
    const w = world(["career:entity:candidate", "career:family:engineering", "career:skill:react:3"]);
    const tags = careerVectors.tags(w, { id: "m1", memberId: "m1", lane: "Hire", side: "Seeking", market: "nyc", capacity: 1 });
    expect(tags.offers).toEqual(["skill:react:1", "skill:react:2"]);
  });

  test("a non-finite level yields no skill tags instead of throwing", () => {
    const w = world(["career:entity:candidate", "career:family:engineering", "career:skill:react:Infinity"]);
    const tags = careerVectors.tags(w, { id: "m1", memberId: "m1", lane: "Hire", side: "Seeking", market: "nyc", capacity: 1 });
    expect(tags.offers).toEqual([]);
  });
});
