import { describe, expect, test } from "vitest";
import { sanitizeRoleForCandidateRanking, scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

const roleWith = (requiredSkills: string[], niceSkills: string[] = []) => sanitizeRoleForCandidateRanking({
  roleId: "r1", employerId: "e1", companyName: "Acme", title: "Eng", city: "nyc", workMode: "remote",
  compMinCents: 0, compMaxCents: 0, requiredSkills, niceSkills,
  seniority: "senior", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://ntwrk.work/roles/r1",
  verifiedEmployer: true, billingKind: "BillingOrganicUnpaid", monthlySaasCents: 0, placementFeeCents: 0,
  placementFeeBps: 0, isPaidEmployer: false,
} as never);

const candidateWith = (skills: string[]) => ({
  candidateId: "c1", city: "nyc", skills, seniority: "senior", minCompCents: 0, acceptsRemote: true,
} as never);

describe("ranker skill separators", () => {
  test("hyphen, underscore and space spellings of a skill match", () => {
    const canonical = scoreCandidateForRole(candidateWith(["machine learning"]), roleWith(["machine learning"]));
    expect(scoreCandidateForRole(candidateWith(["machine learning"]), roleWith(["machine-learning"])).scoreBps).toBe(canonical.scoreBps);
    expect(scoreCandidateForRole(candidateWith(["machine_learning"]), roleWith(["machine learning"])).scoreBps).toBe(canonical.scoreBps);
    expect(scoreCandidateForRole(candidateWith(["Machine  Learning"]), roleWith(["machine-learning"], ["data-pipelines"])).scoreBps)
      .toBe(scoreCandidateForRole(candidateWith(["machine learning"]), roleWith(["machine learning"], ["data pipelines"])).scoreBps);
  });

  test("a different skill still misses and duplicates count once", () => {
    const hit = scoreCandidateForRole(candidateWith(["machine learning"]), roleWith(["machine learning"]));
    const miss = scoreCandidateForRole(candidateWith(["machine vision"]), roleWith(["machine learning"]));
    expect(miss.scoreBps).toBeLessThan(hit.scoreBps);
    const dup = scoreCandidateForRole(candidateWith(["machine learning"]), roleWith(["machine-learning", "machine_learning", "machine learning"]));
    expect(dup.scoreBps).toBe(hit.scoreBps);
  });
});
