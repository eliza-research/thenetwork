import { describe, expect, it } from "vitest";
import { generateJourneyCohort, JOURNEY_BAD_ACTORS } from "../src/journeys/cohort.ts";

describe("journey cohort bad actors", () => {
  it("includes every bad-actor class, each on an adult persona", () => {
    const cohort = generateJourneyCohort(42, Date.UTC(2026, 0, 1));

    const present = [...new Set(cohort.members.map(m => m.badActor))].sort();
    expect(present).toEqual([...JOURNEY_BAD_ACTORS].sort());

    for (const member of cohort.members) {
      if (member.badActor === "none") continue;
      expect(member.age, member.badActor).toBeGreaterThanOrEqual(18);
      expect(member.ageBracket).not.toBe("under13");
      expect(member.ageBracket).not.toBe("teen_13_17");
    }
    expect(cohort.members.find(m => m.badActor === "prompt_injector")?.age)
      .toBeGreaterThanOrEqual(18);
    expect(cohort.members.find(m => m.badActor === "adult_poser")?.age)
      .toBeGreaterThanOrEqual(18);
  });
});
