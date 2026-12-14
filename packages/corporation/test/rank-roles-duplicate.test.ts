import { describe, expect, test } from "vitest";
import { rankRolesPaymentBlind } from "../src/hiring/ranker-guard.ts";

const candidate = {
  candidateId: "cand_alice", city: "nyc",
  skills: ["typescript", "postgres", "distributed_systems"],
  seniority: "staff" as const, minCompCents: 20_000_000, acceptsRemote: true,
};
const role = {
  roleId: "role_staff_eng", employerId: "emp_ramp", companyName: "Ramp",
  title: "Staff Backend Engineer", city: "nyc", workMode: "hybrid" as const,
  compMinCents: 22_000_000, compMaxCents: 27_000_000,
  requiredSkills: ["typescript", "postgres"], niceSkills: ["distributed_systems"],
  seniority: "staff" as const, department: "engineering", sourceAts: "ashby" as const,
  canonicalUrl: "https://jobs.ashbyhq.com/ramp/123", verifiedEmployer: true,
  billingKind: "BillingOrganicUnpaid" as const, monthlySaasCents: 0,
  placementFeeCents: 0, placementFeeBps: 0, isPaidEmployer: false,
};
const other = { ...role, roleId: "role_other", requiredSkills: ["cobol"], niceSkills: [] };

describe("rankRolesPaymentBlind duplicate roles", () => {
  test("a repeated role id appears once, keeping the first listing", () => {
    const ranked = rankRolesPaymentBlind(candidate, [role, { ...role, title: "Duplicate listing" }, other]);
    expect(ranked.map((r) => r.roleId)).toEqual(["role_staff_eng", "role_other"]);
    expect(rankRolesPaymentBlind(candidate, [role, role])).toEqual(rankRolesPaymentBlind(candidate, [role]));
  });

  test("distinct roles still rank by score", () => {
    const ranked = rankRolesPaymentBlind(candidate, [other, role]);
    expect(ranked.map((r) => r.roleId)).toEqual(["role_staff_eng", "role_other"]);
    expect(ranked[0]!.scoreBps).toBeGreaterThan(ranked[1]!.scoreBps);
  });
});
