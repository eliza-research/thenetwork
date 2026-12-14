import { describe, expect, it } from "vitest";
import { scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

const role = {
  roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "new_york",
  workMode: "onsite" as const, compMinCents: 0, compMaxCents: 0,
  requiredSkills: ["machine_learning"], niceSkills: ["data-pipelines"],
  seniority: "mid" as const, department: "eng", sourceAts: "direct_intake" as const,
  canonicalUrl: "https://example.com/r1", verifiedEmployer: true,
};
const cand = (skills: string[], city: string) => ({
  candidateId: "c1", city, skills, seniority: "mid" as const, minCompCents: 0, acceptsRemote: false,
});

describe("ranker skill and city canonicalisation", () => {
  it("machine learning, data pipelines and New York match their underscored spellings", () => {
    const exact = scoreCandidateForRole(cand(["machine_learning", "data-pipelines"], "new_york"), role);
    const spaced = scoreCandidateForRole(cand(["Machine Learning", "Data Pipelines"], "New York"), role);
    expect(spaced.scoreBps).toBe(exact.scoreBps);
    expect(spaced.scoreBps).toBeGreaterThan(scoreCandidateForRole(cand([], "Boston"), role).scoreBps);
  });
});
