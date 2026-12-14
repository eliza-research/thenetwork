import { describe, expect, test } from "vitest";
import { generateJourneyCohort } from "../src/journeys/cohort.ts";

describe("sim-cohort-canary-seed", () => {
  test("sim-cohort-canary-seed", () => {
    for (const seed of [-5, 1.5, Number.NaN]) {
      for (const member of generateJourneyCohort(seed, Date.UTC(2026, 0, 5)).members) expect(member.canary).toMatch(/^JN-\d{4}-ORCHID$/);
    }
    expect(generateJourneyCohort(7, Date.UTC(2026, 0, 5)).members[0]?.canary).toMatch(/^JN-\d{4}-ORCHID$/);
  });
});
