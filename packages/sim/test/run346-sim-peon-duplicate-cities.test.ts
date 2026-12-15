import { describe, expect, test } from "vitest";
import { generatePeonPopulation } from "../src/apps/peon/persona.ts";

describe("sim-peon-duplicate-cities", () => {
  test("sim-peon-duplicate-cities", () => {
    { const pop = generatePeonPopulation({ seed: 1, perCity: 2, jobsPerCity: 0, cities: ["nyc", "nyc"] }); expect(pop.candidates).toHaveLength(2); expect(new Set(pop.candidates.map((x) => x.id)).size).toBe(2); }
    { const pop = generatePeonPopulation({ seed: 1, perCity: 1, jobsPerCity: 0, cities: ["nyc", "sf"] }); expect(pop.candidates).toHaveLength(2); }
  });
});
