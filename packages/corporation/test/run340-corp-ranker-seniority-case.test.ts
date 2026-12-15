import { describe, expect, test } from "vitest";
import { scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-seniority-case", () => {
  test("corp-ranker-seniority-case", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "nyc", workMode: "onsite", compMinCents: 0, compMaxCents: 0, requiredSkills: ["go"], niceSkills: [], seniority: "Senior", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com/r1", verifiedEmployer: true };
    const candidate = { candidateId: "c1", city: "nyc", skills: ["go"], seniority: "senior", minCompCents: 0, acceptsRemote: false };
    const exact = scoreCandidateForRole(candidate as never, { ...role, seniority: "senior" } as never);
    expect(scoreCandidateForRole(candidate as never, role as never).scoreBps).toBe(exact.scoreBps);
  });
});
