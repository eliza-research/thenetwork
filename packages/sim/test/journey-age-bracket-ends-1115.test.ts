import { describe, expect, test } from "vitest";
import { generateJourneyCohort } from "../src/journeys/cohort.ts";

describe("journey cohort age brackets", () => {
  test("the teen and senior brackets reach both named ends", () => {
    const teen = new Set<number>(), senior = new Set<number>();
    for (let seed = 1; seed <= 300; seed++) {
      for (const m of generateJourneyCohort(seed, Date.UTC(2026, 0, 15)).members) {
        if (m.ageBracket === "teen_13_17") teen.add(m.age);
        if (m.ageBracket === "senior_55_75") senior.add(m.age);
      }
    }
    expect(teen.has(13)).toBe(true);
    expect(teen.has(17)).toBe(true);
    expect(senior.has(55)).toBe(true);
    expect(senior.has(75)).toBe(true);
  });
});
