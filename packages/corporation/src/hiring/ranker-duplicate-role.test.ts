import { describe, expect, it } from "vitest";
import { rankRolesPaymentBlind } from "./ranker-guard.ts";

describe("rankRolesPaymentBlind", () => {
  it("the same role listed twice is ranked once", () => {
    const role = {
      roleId: "r1", employerId: "e1", companyName: "C", title: "T", city: "NYC", workMode: "remote",
      compMinCents: 0, compMaxCents: 100, requiredSkills: [], niceSkills: [], seniority: "mid",
      department: "d", sourceAts: "direct_intake", canonicalUrl: "https://x.example", verifiedEmployer: true,
      billingKind: "free", monthlySaasCents: 0, placementFeeCents: 0, placementFeeBps: 0, isPaidEmployer: false,
    };
    const cand = { candidateId: "c1", city: "NYC", skills: [], seniority: "mid", minCompCents: 0, acceptsRemote: true };
    expect(rankRolesPaymentBlind(cand as never, [role, role] as never)).toHaveLength(1);
  });

  it("a later copy of the same role does not replace the first", () => {
    const role = {
      roleId: "r1", employerId: "e1", companyName: "C", title: "T", city: "NYC", workMode: "remote",
      compMinCents: 0, compMaxCents: 100, requiredSkills: [], niceSkills: [], seniority: "mid",
      department: "d", sourceAts: "direct_intake", canonicalUrl: "https://x.example", verifiedEmployer: true,
      billingKind: "free", monthlySaasCents: 0, placementFeeCents: 0, placementFeeBps: 0, isPaidEmployer: false,
    };
    const cand = { candidateId: "c1", city: "NYC", skills: [], seniority: "mid", minCompCents: 0, acceptsRemote: true };
    const ranked = rankRolesPaymentBlind(cand as never, [role, { ...role, employerId: "e2" }] as never);
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.employerId).toBe("e1");
  });
});
