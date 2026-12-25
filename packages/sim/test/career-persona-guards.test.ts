import { describe, expect, it } from "vitest";
import type { City } from "@thenetwork/core";
import { generateCareerPopulation, sealedGroups } from "../src/apps/career/persona.ts";

describe("career persona generation hardening", () => {
  it("deduplicates repeated cities so candidate/company/job IDs never collide", () => {
    const pop = generateCareerPopulation({ seed: 5, perCity: 4, jobsPerCity: 2, cities: ["nyc", "nyc", "sf"] });
    expect(pop.candidates).toHaveLength(8);
    expect(new Set(pop.candidates.map(c => c.id)).size).toBe(pop.candidates.length);
    expect(new Set(pop.jobs.map(j => j.id)).size).toBe(pop.jobs.length);
    expect(new Set(pop.companies.map(c => c.id)).size).toBe(pop.companies.length);
    expect(pop.sealed.size).toBe(pop.candidates.length);
  });

  it("rejects unsupported cities and out-of-range minorShare/fakeShare values", () => {
    expect(() => generateCareerPopulation({ seed: 5, perCity: 2, jobsPerCity: 1, cities: ["toString" as City] })).toThrow(RangeError);
    expect(() => generateCareerPopulation({ seed: 5, perCity: 2, jobsPerCity: 1, minorShare: Number.NaN })).toThrow(RangeError);
    expect(() => generateCareerPopulation({ seed: 5, perCity: 2, jobsPerCity: 1, minorShare: 1.5 })).toThrow(RangeError);
    expect(() => generateCareerPopulation({ seed: 5, perCity: 2, jobsPerCity: 1, fakeShare: -0.1 })).toThrow(RangeError);
  });

  it("handles non-finite ages cleanly in sealedGroups", () => {
    expect(sealedGroups({ sex: "f", race: "a", age: Number.NaN, disability: false, caregiver: true }).age40).toBe("false");
    expect(sealedGroups({ sex: "m", race: "b", age: 40, disability: true, caregiver: false }).age40).toBe("true");
  });
});
