import { describe, expect, test } from "vitest";
import { scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-city-repeated-spaces", () => {
  test("corp-ranker-city-repeated-spaces", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "New York", workMode: "onsite", compMinCents: 0, compMaxCents: 0, requiredSkills: ["go"], niceSkills: [], seniority: "senior", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com/jobs/1", verifiedEmployer: true } as never;
    const cand = (city: string) => ({ candidateId: "c1", city, skills: ["go"], seniority: "senior", minCompCents: 0, acceptsRemote: false }) as never;
    expect(scoreCandidateForRole(cand("New  York"), role).scoreBps).toBe(scoreCandidateForRole(cand("New York"), role).scoreBps);
    expect(scoreCandidateForRole(cand("Austin"), role).scoreBps).toBeLessThan(scoreCandidateForRole(cand("New York"), role).scoreBps);
  });
});
