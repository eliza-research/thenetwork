import { describe, expect, test } from "vitest";
import { scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-candidate-seniority-case", () => {
  test("corp-ranker-candidate-seniority-case", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "NYC", workMode: "remote", compMinCents: 0, compMaxCents: 0, requiredSkills: [], niceSkills: [], seniority: "senior", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com", verifiedEmployer: true } as never;
    const cand = (seniority: string) => ({ candidateId: "c1", city: "NYC", skills: [], seniority, minCompCents: 0, acceptsRemote: true }) as never;
    expect(scoreCandidateForRole(cand("Senior"), role).scoreBps).toBe(scoreCandidateForRole(cand("senior"), role).scoreBps);
    expect(scoreCandidateForRole(cand("principal"), role).scoreBps).toBeLessThan(scoreCandidateForRole(cand("senior"), role).scoreBps);
  });
});
