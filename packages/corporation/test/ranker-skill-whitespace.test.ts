import { describe, expect, it } from "vitest";
import { scoreCandidateForRole, type CandidateScoringProfile, type PaymentBlindRoleDto } from "../src/hiring/ranker-guard.ts";

const candidate = (skills: string[]): CandidateScoringProfile => ({
  candidateId: "cand-1", city: "New York", skills, seniority: "mid", minCompCents: 0, acceptsRemote: true,
});
const role: PaymentBlindRoleDto = {
  roleId: "role-1", employerId: "emp-1", companyName: "Acme", title: "Engineer", city: "New York",
  workMode: "remote", compMinCents: 0, compMaxCents: 0,
  requiredSkills: ["machine learning"], niceSkills: ["data analysis"], seniority: "mid",
  department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com/role-1", verifiedEmployer: true,
};

describe("scoreCandidateForRole skill whitespace", () => {
  it("matches a skill written with repeated or tab internal whitespace", () => {
    const canonical = scoreCandidateForRole(candidate(["machine learning", "data analysis"]), role).scoreBps;
    expect(scoreCandidateForRole(candidate(["machine  learning", "data\tanalysis"]), role).scoreBps).toBe(canonical);
    expect(scoreCandidateForRole(candidate(["  Machine   Learning "]), role).scoreBps)
      .toBe(scoreCandidateForRole(candidate(["machine learning"]), role).scoreBps);
  });
  it("still scores a different skill below a match", () => {
    expect(scoreCandidateForRole(candidate(["cooking"]), role).scoreBps)
      .toBeLessThan(scoreCandidateForRole(candidate(["machine learning"]), role).scoreBps);
  });
});
