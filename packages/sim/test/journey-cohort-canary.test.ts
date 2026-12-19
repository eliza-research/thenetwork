import { expect, test } from "vitest";
import { generateJourneyCohort } from "../src/journeys/cohort.ts";

test("a negative or fractional cohort seed still gives four-digit canaries", () => {
  const now = Date.UTC(2026, 9, 12, 17);
  for (const seed of [-100, 1.5, 42]) {
    const canaries = generateJourneyCohort(seed, now).members.map(m => m.canary);
    for (const canary of canaries) expect(canary, `seed ${seed}`).toMatch(/^JN-\d{4}-ORCHID$/);
    expect(new Set(canaries).size).toBe(canaries.length);
  }
  expect(() => generateJourneyCohort(Number.NaN, now)).toThrow("journey cohort seed must be a finite number.");
});
