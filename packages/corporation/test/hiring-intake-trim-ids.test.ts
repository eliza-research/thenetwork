import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
import type { EmployerRoleWithBilling } from "../src/hiring/ranker-guard.ts";

const role = (roleId: string, title: string): EmployerRoleWithBilling => ({
  roleId, employerId: " emp_acme ", companyName: "Acme", title, city: "nyc", workMode: "hybrid",
  compMinCents: 20_000_000, compMaxCents: 25_000_000, requiredSkills: ["typescript"], niceSkills: [],
  seniority: "mid", department: "engineering", sourceAts: "direct_intake",
  canonicalUrl: "https://example.test/jobs/1", verifiedEmployer: true,
  billingKind: "BillingOrganicUnpaid", monthlySaasCents: 0, placementFeeCents: 0,
  placementFeeBps: 0, isPaidEmployer: false,
});

describe("hiring role intake id trimming", () => {
  test("whitespace respellings update one stored role", () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(Date.UTC(2026, 11, 1)) });
    const first = engine.intakeEmployerRole(role(" role_1 ", " Backend Engineer "));
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.role.roleId).toBe("role_1");
      expect(first.role.employerId).toBe("emp_acme");
      expect(first.paymentBlindDto.roleId).toBe("role_1");
    }
    expect(engine.intakeEmployerRole(role("role_1", "Staff Backend Engineer")).ok).toBe(true);
    const listed = engine.listPaymentBlindRoles();
    expect(listed.length).toBe(1);
    expect(listed[0]?.title).toBe("Staff Backend Engineer");
  });
});
