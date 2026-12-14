import { describe, expect, test } from "vitest";
import { scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-workmode-case", () => {
  test("corp-ranker-workmode-case", () => {
    const candidate = { candidateId: "c1", city: "sf", skills: ["go"], seniority: "senior", minCompCents: 0, acceptsRemote: false } as never;
    const role = (workMode: string) => ({ roleId: "r1", employerId: "e1", companyName: "Acme", title: "Eng", city: "nyc", workMode, compMinCents: 0, compMaxCents: 0, requiredSkills: ["go"], niceSkills: [], seniority: "senior", department: "eng", sourceAts: "greenhouse", canonicalUrl: "https://example.com/r1", verifiedEmployer: true }) as never;
    expect(scoreCandidateForRole(candidate, role("Remote")).scoreBps).toBe(scoreCandidateForRole(candidate, role("remote")).scoreBps);
    expect(scoreCandidateForRole(candidate, role("Remote")).scoreBps).toBeGreaterThan(scoreCandidateForRole(candidate, role("onsite")).scoreBps);
  });
});
