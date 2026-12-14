import { describe, expect, test } from "vitest";
import { sanitizeRoleForCandidateRanking } from "../src/hiring/ranker-guard.ts";

describe("corp-ranker-sanitize-skills", () => {
  test("corp-ranker-sanitize-skills", () => {
    const role = { roleId: "r1", employerId: "e1", companyName: "Co", title: "Eng", city: "nyc", workMode: "remote", compMinCents: 0, compMaxCents: 0, requiredSkills: [" Go ", "Go", ""], niceSkills: [" SQL", "SQL"], seniority: "mid", department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com", verifiedEmployer: true, billingKind: "BillingOrganicUnpaid", monthlySaasCents: 0, placementFeeCents: 0, placementFeeBps: 0, isPaidEmployer: false } as never;
    expect(sanitizeRoleForCandidateRanking(role).requiredSkills).toEqual(["Go"]);
  });
});
