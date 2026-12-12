import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { HiringComplianceEngine, type EmployerRoleWithBilling } from "../src/hiring/engine.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

describe("hiring result copies", () => {
  test("mutating intake/audit/invoice results does not rewrite stored records", () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(START_MS) });

    const role: EmployerRoleWithBilling = {
      roleId: "role_copy",
      employerId: "emp_copy",
      companyName: "Acme Labs",
      title: "Engineer",
      city: "nyc",
      workMode: "hybrid",
      compMinCents: 10_000_000,
      compMaxCents: 15_000_000,
      requiredSkills: ["typescript"],
      niceSkills: [],
      seniority: "senior",
      department: "engineering",
      sourceAts: "direct_intake",
      canonicalUrl: "https://example.test/role_copy",
      verifiedEmployer: true,
      billingKind: "BillingFlatSaas",
      monthlySaasCents: 29_900,
      placementFeeCents: 0,
      placementFeeBps: 0,
      isPaidEmployer: true,
    };
    const intake = engine.intakeEmployerRole(role);
    expect(intake.ok).toBe(true);
    if (!intake.ok) return;
    (role.requiredSkills as string[]).push("rust");
    (intake.role.requiredSkills as string[]).push("go");
    expect(engine.listPaymentBlindRoles()[0]!.requiredSkills).toEqual(["typescript"]);

    const audit = engine.recordLl144AuditDirect({
      auditorName: "FairHire Independent Audit Co",
      auditCurrent: true,
      impactRatioBps: 9000,
      groupRates: [
        { groupLabel: "sex_f", assessedCount: 200, selectedCount: 52, selectionRateBps: 2600, impactRatioBps: 9000 },
      ],
    });
    expect(audit.ok).toBe(true);
    if (!audit.ok) return;
    (audit.audit as { minImpactRatioBps: number }).minImpactRatioBps = 100;
    (audit.audit.groupRates[0] as { impactRatioBps: number }).impactRatioBps = 100;
    const bundle = engine.exportLl144BiasAuditBundle();
    expect(bundle.latestAudit!.minImpactRatioBps).toBe(9000);
    expect(bundle.latestAudit!.groupRates[0]!.impactRatioBps).toBe(9000);

    const billed = engine.billEmployer({
      employerId: "emp_copy",
      employerName: "Acme Labs",
      kind: "BillingFlatSaas",
      amountCents: 29_900,
    });
    expect(billed.ok).toBe(true);
    if (!billed.ok) return;
    (billed.invoice as { amountCents: number }).amountCents = 1;
    expect(engine.listInvoices()[0]!.amountCents).toBe(29_900);
  });
});
