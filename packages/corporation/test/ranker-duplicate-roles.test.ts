import { describe, expect, test } from "vitest";
import { rankRolesPaymentBlind } from "../src/hiring/ranker-guard.ts";
const role = (roleId: string) => ({
  roleId, employerId: "emp1", companyName: "Acme", title: "Engineer", city: "nyc", workMode: "remote",
  compMinCents: 100, compMaxCents: 200, requiredSkills: ["ts"], niceSkills: [], seniority: "mid",
  department: "eng", sourceAts: "direct_intake", canonicalUrl: "https://example.com/jobs/1",
  verifiedEmployer: true, billingKind: "subscription", monthlySaasCents: 0, placementFeeCents: 0,
  placementFeeBps: 0, isPaidEmployer: false,
}) as never;
describe("payment-blind ranking deduplication", () => {
  test("each role id ranks once across padding", () => {
    const candidate = { candidateId: "c1", city: "nyc", skills: ["ts"], seniority: "mid", minCompCents: 0, acceptsRemote: true } as never;
    const ranked = rankRolesPaymentBlind(candidate, [role("r1"), role(" r1 "), role("r2")]);
    expect(ranked.map(r => r.roleId.trim()).sort()).toEqual(["r1", "r2"]);
  });
});
