import { describe, expect, test } from "vitest";
import { plantedCareerGig } from "../src/planted-career.ts";

const member = (side: string) => ({
  id: "m1", ordinal: 0, market: "nyc", adult: true, circle: -1, topics: [],
  offers: [{ skill: "cleaning", level: 2 }, { skill: "cleaning", level: 4 }],
  seeks: [{ skill: "cleaning", level: 2 }, { skill: "cleaning", level: 2 }],
  lanes: { Gig: { side, standing: 50, observed: 50, reviewed: 1 } },
});

describe("plantedCareerGig duplicate skills", () => {
  test("a worker skill listed twice projects one facet at the higher level", () => {
    const { facets } = plantedCareerGig(member("Seeking") as never, {} as never, "manhattan", 0);
    const skills = facets.filter(f => f.kind === "skill");
    expect(skills).toHaveLength(1);
    expect(skills[0]!.tags).toContain("career:skill:cleaning:4");
  });

  test("a gig requirement listed twice projects one must facet", () => {
    const { facets } = plantedCareerGig(member("Offering") as never, {} as never, "manhattan", 0);
    const skills = facets.filter(f => f.kind === "skill");
    expect(skills).toHaveLength(1);
    expect(skills[0]!.tags).toContain("career:must:cleaning:2");
  });
});
