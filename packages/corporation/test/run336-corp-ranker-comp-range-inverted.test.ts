import { describe, expect, test } from "vitest";
import { sanitizeRoleForCandidateRanking } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-comp-range-inverted", () => {
  test("corp-ranker-comp-range-inverted", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Engineer", city: "NYC", workMode: "remote", compMinCents: 200000, compMaxCents: 100000, requiredSkills: ["go"], niceSkills: [], seniority: "senior", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com/jobs/1", verifiedEmployer: true, billingKind: "free", monthlySaasCents: 0, placementFeeCents: 0, placementFeeBps: 0, isPaidEmployer: false } as never;
    const dto = sanitizeRoleForCandidateRanking(role); expect(dto.compMinCents).toBe(100000); expect(dto.compMaxCents).toBe(200000);
  });
});
