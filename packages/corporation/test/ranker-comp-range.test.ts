import { describe, expect, it } from "vitest";
import { sanitizeRoleForCandidateRanking, type EmployerRoleWithBilling } from "../src/hiring/ranker-guard.ts";
describe("sanitizeRoleForCandidateRanking comp band", () => {
  it("orders an inverted comp band", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "nyc", workMode: "remote",
      compMinCents: 90000, compMaxCents: 50000, requiredSkills: [], niceSkills: [], seniority: "mid",
      department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com", verifiedEmployer: true,
      billingKind: "BillingOrganicUnpaid", monthlySaasCents: 0, placementFeeCents: 0, placementFeeBps: 0,
      isPaidEmployer: false } as unknown as EmployerRoleWithBilling;
    const dto = sanitizeRoleForCandidateRanking(role);
    expect(dto.compMinCents).toBe(50000);
    expect(dto.compMaxCents).toBe(90000);
  });
});
