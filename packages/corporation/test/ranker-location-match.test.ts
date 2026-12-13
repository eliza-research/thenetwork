import { describe, expect, it } from "vitest";
import {
  rankRolesPaymentBlind,
  scoreCandidateForRole,
  sanitizeRoleForCandidateRanking,
  type CandidateScoringProfile,
  type EmployerRoleWithBilling,
} from "../src/hiring/ranker-guard.ts";

function makeRole(over: Partial<EmployerRoleWithBilling>): EmployerRoleWithBilling {
  return {
    roleId: "role_1",
    employerId: "emp_1",
    companyName: "Acme Labs",
    title: "Senior Backend Engineer",
    city: "nyc",
    workMode: "onsite",
    compMinCents: 20_000_000,
    compMaxCents: 25_000_000,
    requiredSkills: ["typescript"],
    niceSkills: [],
    seniority: "senior",
    department: "engineering",
    sourceAts: "direct_intake",
    canonicalUrl: "https://ntwrk.work/roles/role_1",
    verifiedEmployer: true,
    billingKind: "BillingOrganicUnpaid",
    monthlySaasCents: 0,
    placementFeeCents: 0,
    placementFeeBps: 0,
    isPaidEmployer: false,
    ...over,
  };
}

describe("scoreCandidateForRole location matching", () => {
  it("does not award location points for remote roles when the candidate declines remote work", () => {
    const onsiteOnlyCandidate: CandidateScoringProfile = {
      candidateId: "cand_onsite",
      city: "nyc",
      skills: ["typescript"],
      seniority: "senior",
      minCompCents: 20_000_000,
      acceptsRemote: false,
    };

    const onsiteNyc = makeRole({ roleId: "role_onsite_nyc", city: "nyc", workMode: "onsite" });
    const remoteNyc = makeRole({ roleId: "role_remote_nyc", city: "nyc", workMode: "remote" });

    const onsiteScore = scoreCandidateForRole(onsiteOnlyCandidate, sanitizeRoleForCandidateRanking(onsiteNyc));
    const remoteScore = scoreCandidateForRole(onsiteOnlyCandidate, sanitizeRoleForCandidateRanking(remoteNyc));

    expect(onsiteScore.scoreBps - remoteScore.scoreBps).toBe(500);
    expect(rankRolesPaymentBlind(onsiteOnlyCandidate, [remoteNyc, onsiteNyc]).map((r) => r.roleId)).toEqual([
      "role_onsite_nyc",
      "role_remote_nyc",
    ]);
  });

  it("requires the same non-blank city for hybrid and onsite roles even when acceptsRemote is true", () => {
    const sfRemoteCandidate: CandidateScoringProfile = {
      candidateId: "cand_sf",
      city: "sf",
      skills: ["typescript"],
      seniority: "senior",
      minCompCents: 20_000_000,
      acceptsRemote: true,
    };

    const remoteNyc = makeRole({ roleId: "role_remote_nyc", city: "nyc", workMode: "remote" });
    const hybridSf = makeRole({ roleId: "role_hybrid_sf", city: " SF ", workMode: "hybrid" });
    const hybridNyc = makeRole({ roleId: "role_hybrid_nyc", city: "nyc", workMode: "hybrid" });

    const remoteScore = scoreCandidateForRole(sfRemoteCandidate, sanitizeRoleForCandidateRanking(remoteNyc));
    const hybridSfScore = scoreCandidateForRole(sfRemoteCandidate, sanitizeRoleForCandidateRanking(hybridSf));
    const hybridNycScore = scoreCandidateForRole(sfRemoteCandidate, sanitizeRoleForCandidateRanking(hybridNyc));

    expect(remoteScore.scoreBps).toBe(hybridSfScore.scoreBps);
    expect(hybridSfScore.scoreBps - hybridNycScore.scoreBps).toBe(500);

    const blankCityCandidate: CandidateScoringProfile = {
      ...sfRemoteCandidate,
      city: "   ",
    };
    const blankCityRole = makeRole({ roleId: "role_blank_city", city: "", workMode: "onsite" });
    const blankScore = scoreCandidateForRole(blankCityCandidate, sanitizeRoleForCandidateRanking(blankCityRole));
    expect(remoteScore.scoreBps - blankScore.scoreBps).toBe(500);
  });
});
