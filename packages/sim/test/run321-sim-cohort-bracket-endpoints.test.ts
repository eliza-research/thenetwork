import { describe, expect, test } from "vitest";
import { generateJourneyCohort } from "../src/journeys/cohort.ts";

describe("sim-cohort-bracket-endpoints", () => {
  test("sim-cohort-bracket-endpoints", () => {
    const ages = (bracket: string) => Array.from({ length: 40 }, (_, seed) => generateJourneyCohort(seed + 1, Date.UTC(2026, 0, 5)).members).flat().filter((m) => m.ageBracket === bracket).map((m) => m.age);
    expect(ages("teen_13_17")).toContain(13);
    expect(ages("senior_55_75")).toContain(75);
    expect(Math.min(...ages("teen_13_17"))).toBeGreaterThanOrEqual(13);
  });
});
