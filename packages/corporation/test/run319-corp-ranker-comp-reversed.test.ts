import { describe, expect, test } from "vitest";
import { sanitizeRoleForCandidateRanking } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-comp-reversed", () => {
  test("corp-ranker-comp-reversed", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "nyc", workMode: "remote", compMinCents: 200_000, compMaxCents: 100_000, requiredSkills: [], niceSkills: [], seniority: "mid", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.test", verifiedEmployer: true, billingKind: "BillingOrganicUnpaid", monthlySaasCents: 0, placementFeeCents: 0, placementFeeBps: 0, isPaidEmployer: false } as never;
    const dto = sanitizeRoleForCandidateRanking(role);
    expect(dto.compMinCents).toBe(200_000); expect(dto.compMaxCents).toBe(200_000);
  });
});
