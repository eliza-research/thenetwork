import { describe, expect, it } from "vitest";
import {
  scoreCandidateForRole,
  type CandidateScoringProfile,
  type PaymentBlindRoleDto,
} from "../src/hiring/ranker-guard.ts";

const candidate: CandidateScoringProfile = {
  candidateId: "cand_go",
  city: "nyc",
  skills: ["go"],
  seniority: "senior",
  minCompCents: 0,
  acceptsRemote: true,
};

const role = (niceSkills: string[]): PaymentBlindRoleDto => ({
  roleId: "role_overlap",
  employerId: "emp_acme",
  companyName: "Acme Labs",
  title: "Backend Engineer",
  city: "nyc",
  workMode: "remote",
  compMinCents: 0,
  compMaxCents: 0,
  requiredSkills: ["go"],
  niceSkills,
  seniority: "senior",
  department: "engineering",
  sourceAts: "direct_intake",
  canonicalUrl: "https://example.com/roles/role_overlap",
  verifiedEmployer: true,
});

describe("scoreCandidateForRole nice/required overlap", () => {
  it("counts a skill listed as both required and nice-to-have once", () => {
    // "go" already earns the full required share; listing it again as
    // nice-to-have must score the same as listing no nice-to-have skill,
    // not the full nice-to-have share on top.
    const overlap = scoreCandidateForRole(candidate, role(["go"]));
    const noNice = scoreCandidateForRole(candidate, role([]));
    expect(overlap.scoreBps).toBe(noNice.scoreBps);
    expect(overlap.scoreBps).toBe(9_250);
  });

  it("still rewards a distinct nice-to-have skill the candidate has", () => {
    const withRust = scoreCandidateForRole(
      { ...candidate, skills: ["go", "rust"] },
      role(["go", "rust"]),
    );
    expect(withRust.scoreBps).toBe(10_000);
  });
});
