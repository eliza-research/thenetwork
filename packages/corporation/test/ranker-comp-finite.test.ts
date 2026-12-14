import { describe, expect, test } from "vitest";
import { sanitizeRoleForCandidateRanking, scoreCandidateForRole } from "../src/hiring/ranker-guard.ts";

const role = { roleId: "r1", employerId: "e1", companyName: "Acme", title: "Eng", city: "nyc", workMode: "remote",
  compMinCents: Number.NaN, compMaxCents: Number.POSITIVE_INFINITY, requiredSkills: ["ts"], niceSkills: [],
  seniority: "senior", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://ntwrk.work/roles/r1",
  verifiedEmployer: true, billingKind: "BillingOrganicUnpaid", monthlySaasCents: 0, placementFeeCents: 0,
  placementFeeBps: 0, isPaidEmployer: false } as never;

describe("ranker comp cents", () => {
  test("non-finite comp sanitises to 0, never NaN/Infinity in the DTO", () => {
    const dto = sanitizeRoleForCandidateRanking(role);
    expect(dto.compMinCents).toBe(0);
    expect(dto.compMaxCents).toBe(0);
    expect(JSON.stringify(dto)).not.toContain("null");
  });
  test("NaN candidate min-comp does not zero the comp score", () => {
    const dto = { ...sanitizeRoleForCandidateRanking(role), compMaxCents: 20_000_000 };
    const cand = { candidateId: "c1", city: "nyc", skills: ["ts"], seniority: "senior",
      minCompCents: Number.NaN, acceptsRemote: true } as never;
    const withNaN = scoreCandidateForRole(cand, dto);
    const withZero = scoreCandidateForRole({ ...(cand as object), minCompCents: 0 } as never, dto);
    expect(withNaN.scoreBps).toBe(withZero.scoreBps);
  });
});
