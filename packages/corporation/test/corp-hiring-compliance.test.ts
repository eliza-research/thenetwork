// spec/corpHiringCompliance.md, "Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited"
// spec/corpHiringCompliance.md, "NYC LL 144 and CO SB 24-205 enforce 10-business-day candidate notice, human-review opt-out, and 18+ adult-only admission"

import { describe, expect, it } from "vitest";
import { DAY, SimClock } from "../../core/src/clock.ts";
import {
  assertPaymentBlindDto,
  AutonomousCorporation,
  countUtcBusinessDays,
  handleNtwrkWorkPortalRequest,
  HiringComplianceEngine,
  NTWRK_WORK_BRAND_NAME,
  NTWRK_WORK_DOMAIN,
  rankRolesPaymentBlind,
  SanctionedAtsIntakeAdapter,
  sanitizeRoleForCandidateRanking,
  TreasuryEngine,
  validateSanctionedAtsBoard,
  type EmployerRoleWithBilling,
} from "../src/index.ts";

// Monday 2026-11-02 14:00:00 UTC
const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

describe("Issue #1691: Enterprise B2B Hiring Wedge (ntwrk.work, NY GBL Art. 11, NYC LL 144 / CO SB 24-205)", () => {
  it("enforces Two-Phase NY GBL Art. 11 billing gate: flat SaaS ($299-$999/mo) in Phase 1A, contingent placement hard-blocked until licensed + LL 144 audited", () => {
    const clock = new SimClock(START_MS);
    const treasury = new TreasuryEngine({ clock });
    const engine = new HiringComplianceEngine({ clock, treasury });

    expect(engine.getState().phase).toBe("Phase1AFlatSaas");

    // Phase 1A: contingent placement billing is hard-blocked while nyDcwpLicenseVerified == false
    const blockedBanded = engine.billEmployer({
      employerId: "emp_acme",
      employerName: "Acme Labs",
      kind: "BillingBandedFlatPlacement",
      amountCents: 800_000,
    });
    expect(blockedBanded.ok).toBe(false);
    if (!blockedBanded.ok) expect(blockedBanded.code).toBe("NY_GBL_ART11_UNLICENSED_PLACEMENT");

    const blockedPct = engine.billEmployer({
      employerId: "emp_acme",
      employerName: "Acme Labs",
      kind: "BillingLicensedPctPlacement",
      amountCents: 2_000_000,
      feeBps: 1_000,
    });
    expect(blockedPct.ok).toBe(false);
    if (!blockedPct.ok) expect(blockedPct.code).toBe("NY_GBL_ART11_UNLICENSED_PLACEMENT");

    // Out-of-range SaaS amounts rejected
    const tooLowSaas = engine.billEmployer({
      employerId: "emp_acme",
      employerName: "Acme Labs",
      kind: "BillingFlatSaas",
      amountCents: 19_900,
    });
    expect(tooLowSaas.ok).toBe(false);
    if (!tooLowSaas.ok) expect(tooLowSaas.code).toBe("INVALID_SAAS_TIER_AMOUNT");

    const tooHighSaas = engine.billEmployer({
      employerId: "emp_acme",
      employerName: "Acme Labs",
      kind: "BillingFlatSaas",
      amountCents: 120_000,
    });
    expect(tooHighSaas.ok).toBe(false);
    if (!tooHighSaas.ok) expect(tooHighSaas.code).toBe("INVALID_SAAS_TIER_AMOUNT");

    // Phase 1A flat SaaS ($299/mo and $999/mo) succeeds and books into TreasuryEngine
    const saas299 = engine.billEmployer({
      employerId: "emp_acme",
      employerName: "Acme Labs",
      kind: "BillingFlatSaas",
      amountCents: 29_900,
      activeMau: 100,
    });
    expect(saas299.ok).toBe(true);
    if (saas299.ok) {
      expect(saas299.invoice.treasuryBooked).toBe(true);
      expect(saas299.invoice.phase).toBe("Phase1AFlatSaas");
    }

    const saas999 = engine.billEmployer({
      employerId: "emp_beta",
      employerName: "Beta Systems",
      kind: "BillingFlatSaas",
      amountCents: 99_900,
      activeMau: 100,
    });
    expect(saas999.ok).toBe(true);
    expect(treasury.getState().cashCents).toBe(129_800);

    // Licensing alone WITHOUT current >= 0.80 LL 144 audit still blocks placement fees
    expect(
      engine.verifyNyDcwpLicense({
        licenseNumber: "NY-DCWP-2026-441",
        suretyBondNumber: "BOND-9901",
        verified: true,
      }).ok,
    ).toBe(true);
    expect(engine.getState().phase).toBe("Phase1AFlatSaas");
    expect(
      engine.billEmployer({
        employerId: "emp_acme",
        employerName: "Acme Labs",
        kind: "BillingBandedFlatPlacement",
        amountCents: 500_000,
      }).ok,
    ).toBe(false);

    // Failing LL 144 audit (< 0.80 four-fifths ratio = 7500 bps) still blocks Phase 1B
    const badAudit = engine.recordLl144AuditFromSamples({
      auditorName: "Independent Auditors LLP",
      samples: [
        { groupLabel: "group_a", assessedCount: 100, selectedCount: 40 },
        { groupLabel: "group_b", assessedCount: 100, selectedCount: 30 }, // 0.75 < 0.80
      ],
    });
    expect(badAudit.ok).toBe(true);
    if (badAudit.ok) {
      expect(badAudit.audit.compliantFourFifths).toBe(false);
      expect(badAudit.audit.minImpactRatioBps).toBe(7_500);
    }
    expect(engine.getState().phase).toBe("Phase1AFlatSaas");

    // Passing LL 144 audit (>= 0.80 ratio) unlocks Phase 1B licensed placement
    const goodAudit = engine.recordLl144AuditFromSamples({
      auditorName: "Independent Auditors LLP",
      samples: [
        { groupLabel: "group_a", assessedCount: 100, selectedCount: 40 },
        { groupLabel: "group_b", assessedCount: 100, selectedCount: 36 }, // 0.90 >= 0.80
      ],
    });
    expect(goodAudit.ok).toBe(true);
    expect(engine.getState().phase).toBe("Phase1BLicensedPlacement");

    // > 12% cap (1300 bps) still rejected in Phase 1B
    const overCap = engine.billEmployer({
      employerId: "emp_acme",
      employerName: "Acme Labs",
      kind: "BillingLicensedPctPlacement",
      amountCents: 2_000_000,
      feeBps: 1_300,
    });
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) expect(overCap.code).toBe("PLACEMENT_FEE_CAP_EXCEEDED");

    // Valid 12% cap placement & banded flat placement succeed in Phase 1B
    const validPct = engine.billEmployer({
      employerId: "emp_acme",
      employerName: "Acme Labs",
      kind: "BillingLicensedPctPlacement",
      amountCents: 1_800_000,
      feeBps: 1_200,
    });
    expect(validPct.ok).toBe(true);
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("enforces NYC LL 144 10-business-day candidate notice, one-tap human opt-out, zero candidate fees, minor exclusion, and BrandSlop != BrandPeon isolation", () => {
    const clock = new SimClock(START_MS);
    const corp = new AutonomousCorporation({ clock });
    const engine = corp.hiring;

    // Seed compliant LL 144 audit
    engine.recordLl144AuditFromSamples({
      auditorName: "FairHire Independent Audit Co",
      samples: [
        { groupLabel: "sex_f", assessedCount: 200, selectedCount: 52 },
        { groupLabel: "sex_m", assessedCount: 200, selectedCount: 56 }, // 0.9286 >= 0.80
      ],
    });

    // Minor (< 18) hard-blocked
    const minorNotice = engine.deliverCandidateAedtNotice({
      candidateId: "cand_minor",
      candidateAge: 17,
      senderBrand: "BrandNetworkTalent",
    });
    expect(minorNotice.ok).toBe(false);
    if (!minorNotice.ok) expect(minorNotice.code).toBe("MINOR_HIRING_PROHIBITED");

    // BrandSlop / slop.date sender identity hard-blocked
    const slopNotice = engine.deliverCandidateAedtNotice({
      candidateId: "cand_1",
      candidateAge: 28,
      senderBrand: "BrandSlop",
    });
    expect(slopNotice.ok).toBe(false);
    if (!slopNotice.ok) expect(slopNotice.code).toBe("BRAND_ISOLATION_VIOLATION");

    const slopDomain = engine.deliverCandidateAedtNotice({
      candidateId: "cand_1",
      candidateAge: 28,
      senderBrand: "BrandNetworkTalent",
      senderDomain: "https://slop.date",
    });
    expect(slopDomain.ok).toBe(false);
    if (!slopDomain.ok) expect(slopDomain.code).toBe("BRAND_ISOLATION_VIOLATION");

    // Valid adult notice delivered on Monday 2026-11-02
    const notice1 = engine.deliverCandidateAedtNotice({
      candidateId: "cand_1",
      candidateAge: 29,
      senderBrand: "BrandNetworkTalent",
      jurisdiction: "nyc",
    });
    expect(notice1.ok).toBe(true);

    // 11 calendar days later = 9 business days (Mon Nov 2 -> Fri Nov 13 is 9 business days) -> STILL BLOCKED
    clock.advance(11 * DAY);
    expect(countUtcBusinessDays(START_MS, clock.now())).toBe(9);
    const tooEarly = engine.advanceCandidateNoticeWindow("cand_1");
    expect(tooEarly.ok).toBe(false);
    if (!tooEarly.ok) expect(tooEarly.code).toBe("LL144_NOTICE_WINDOW_PENDING");

    // Advance 3 more calendar days (through weekend to Mon Nov 16) = 10 business days -> ELIGIBLE
    clock.advance(3 * DAY);
    expect(countUtcBusinessDays(START_MS, clock.now())).toBe(10);
    const eligible = engine.advanceCandidateNoticeWindow("cand_1");
    expect(eligible.ok).toBe(true);

    // Charging candidate > $0 is hard-blocked
    const chargedCand = engine.recordCandidateMatch({
      candidateId: "cand_1",
      roleId: "role_1",
      viaAedt: true,
      candidateFeeCents: 100,
    });
    expect(chargedCand.ok).toBe(false);
    if (!chargedCand.ok) expect(chargedCand.code).toBe("CANDIDATE_FEE_PROHIBITED");

    // Free ($0) AEDT match succeeds
    const matched = engine.recordCandidateMatch({
      candidateId: "cand_1",
      roleId: "role_1",
      viaAedt: true,
      candidateFeeCents: 0,
    });
    expect(matched.ok).toBe(true);
    expect(engine.resetCandidateSlot("cand_1").ok).toBe(true);

    // Candidate 2 opts out to human review -> AEDT is permanently blocked; human review match succeeds
    expect(
      engine.deliverCandidateAedtNotice({
        candidateId: "cand_2",
        candidateAge: 33,
        senderBrand: "BrandPeon",
        jurisdiction: "co",
      }).ok,
    ).toBe(true);
    expect(engine.requestHumanAlternative("cand_2").ok).toBe(true);

    const aedtBlocked = engine.recordCandidateMatch({
      candidateId: "cand_2",
      roleId: "role_2",
      viaAedt: true,
      candidateFeeCents: 0,
    });
    expect(aedtBlocked.ok).toBe(false);
    if (!aedtBlocked.ok) expect(aedtBlocked.code).toBe("LL144_HUMAN_REVIEW_OPT_OUT");

    const humanMatched = engine.recordCandidateMatch({
      candidateId: "cand_2",
      roleId: "role_2",
      viaAedt: false,
      candidateFeeCents: 0,
    });
    expect(humanMatched.ok).toBe(true);

    // Anonymized LL 144 annual bias-audit export bundle contains zero PII and reports accurate metrics
    const bundle = engine.exportLl144BiasAuditBundle();
    expect(bundle.brand).toBe(NTWRK_WORK_BRAND_NAME);
    expect(bundle.domain).toBe(NTWRK_WORK_DOMAIN);
    expect(bundle.fourFifthsCompliant).toBe(true);
    expect(bundle.candidateFeeAlwaysZeroCents).toBe(0);
    expect(bundle.minorAdmissionCount).toBe(0);
    expect(bundle.candidateNoticeStats.totalNoticedAdults).toBe(2);
    expect(bundle.candidateNoticeStats.humanOptOutCount).toBe(1);
    expect(bundle.candidateNoticeStats.matchedViaAedtCount).toBe(1);
    expect(bundle.candidateNoticeStats.matchedViaHumanReviewCount).toBe(1);
    expect(JSON.stringify(bundle)).not.toContain("cand_1");
    expect(corp.verifyAllInvariants()).toBe(true);
  });

  it("checks the auditor name for off-platform contacts even when a work domain is expected", () => {
    const engine = new HiringComplianceEngine({ clock: new SimClock(START_MS) });
    const audit = engine.recordLl144AuditFromSamples({
      auditorName: "outside.work",
      samples: [
        { groupLabel: "first", assessedCount: 100, selectedCount: 40 },
        { groupLabel: "second", assessedCount: 100, selectedCount: 40 },
      ],
    });
    expect(audit.ok).toBe(true);
    expect(() => engine.exportLl144BiasAuditBundle()).toThrow("LL144_AUDIT_LEAK_BLOCKED");
  });

  it("strips all billing fields via payment-blind DTO sanitizer, syncs sanctioned ATS boards only, and serves firewalled ntwrk.work portal routes", async () => {
    const clock = new SimClock(START_MS);
    const engine = new HiringComplianceEngine({ clock });

    const baseRole: EmployerRoleWithBilling = {
      roleId: "role_staff_eng",
      employerId: "emp_ramp",
      companyName: "Ramp",
      title: "Staff Backend Engineer",
      city: "nyc",
      workMode: "hybrid",
      compMinCents: 22_000_000,
      compMaxCents: 27_000_000,
      requiredSkills: ["typescript", "postgres"],
      niceSkills: ["distributed_systems"],
      seniority: "staff",
      department: "engineering",
      sourceAts: "ashby",
      canonicalUrl: "https://jobs.ashbyhq.com/ramp/123",
      verifiedEmployer: true,
      billingKind: "BillingOrganicUnpaid",
      monthlySaasCents: 0,
      placementFeeCents: 0,
      placementFeeBps: 0,
      isPaidEmployer: false,
    };

    const unpaidDto = sanitizeRoleForCandidateRanking(baseRole);
    const saas999Dto = sanitizeRoleForCandidateRanking({
      ...baseRole,
      billingKind: "BillingFlatSaas",
      monthlySaasCents: 99_900,
      placementFeeCents: 2_000_000,
      placementFeeBps: 1_200,
      isPaidEmployer: true,
      stripeSubscriptionId: "sub_999",
    });
    expect(unpaidDto).toEqual(saas999Dto);
    expect("monthlySaasCents" in unpaidDto).toBe(false);
    expect("billingKind" in unpaidDto).toBe(false);
    expect(() => assertPaymentBlindDto({ ...unpaidDto, monthlySaasCents: 99_900 })).toThrow(/PAYMENT_BLIND_VIOLATION/);

    const candidate = {
      candidateId: "cand_alice",
      city: "nyc",
      skills: ["typescript", "postgres", "distributed_systems"],
      seniority: "staff" as const,
      minCompCents: 20_000_000,
      acceptsRemote: true,
    };
    const rankUnpaid = rankRolesPaymentBlind(candidate, [baseRole]);
    const rankPaid = rankRolesPaymentBlind(candidate, [
      { ...baseRole, billingKind: "BillingFlatSaas", monthlySaasCents: 99_900, isPaidEmployer: true },
    ]);
    expect(rankUnpaid).toEqual(rankPaid);

    // Sanctioned ATS validation rejects unauthorized scraping targets and traversal slugs
    expect(validateSanctionedAtsBoard("linkedin_scraper", "acme").ok).toBe(false);
    expect(validateSanctionedAtsBoard("greenhouse", "../etc/passwd").ok).toBe(false);

    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.includes("/v1/boards/acme/jobs")) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: "gh_901",
                title: "Senior Backend Postgres Engineer",
                location: { name: "New York, NY" },
                absolute_url: "https://boards.greenhouse.io/acme/jobs/gh_901",
                content: "Build Postgres and TypeScript microservices in NYC. $210k - $250k.",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const atsAdapter = new SanctionedAtsIntakeAdapter({ clock, fetchImpl: mockFetch });

    // ntwrk.work portal routes: slop.date Origin header blocked 403
    const slopReq = await handleNtwrkWorkPortalRequest(
      engine,
      { method: "GET", path: "/ntwrk-work/info", headers: { origin: "https://slop.date" } },
      { atsAdapter },
    );
    expect(slopReq?.status).toBe(403);
    expect(slopReq?.body.code).toBe("BRAND_ISOLATION_VIOLATION");

    // GET /ntwrk-work/info returns Network Talent branding
    const infoRes = await handleNtwrkWorkPortalRequest(
      engine,
      { method: "GET", path: "/ntwrk-work/info", headers: { origin: "https://ntwrk.work" } },
      { atsAdapter },
    );
    expect(infoRes?.status).toBe(200);
    expect(infoRes?.body.brand).toBe("Network Talent");
    expect(infoRes?.body.domain).toBe("ntwrk.work");
    expect(infoRes?.body.candidateFeeCents).toBe(0);

    // POST /ntwrk-work/ats/sync imports sanctioned Greenhouse board as payment-blind roles
    const syncRes = await handleNtwrkWorkPortalRequest(
      engine,
      {
        method: "POST",
        path: "/ntwrk-work/ats/sync",
        body: { system: "greenhouse", slug: "acme", companyName: "Acme Corp", city: "nyc" },
      },
      { atsAdapter },
    );
    expect(syncRes?.status).toBe(200);
    expect(syncRes?.body.importedCount).toBe(1);

    // POST /ntwrk-work/employers/billing blocks contingent placement in Phase 1A (403) and allows $499/mo SaaS (201)
    const blockPlacement = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/employers/billing",
      body: { employerId: "emp_acme", employerName: "Acme", kind: "BillingBandedFlatPlacement", amountCents: 600_000 },
    });
    expect(blockPlacement?.status).toBe(403);
    expect(blockPlacement?.body.code).toBe("NY_GBL_ART11_UNLICENSED_PLACEMENT");

    const okSaas = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST",
      path: "/ntwrk-work/employers/billing",
      body: { employerId: "emp_acme", employerName: "Acme", kind: "BillingFlatSaas", amountCents: 49_900 },
    });
    expect(okSaas?.status).toBe(201);

    // GET /ntwrk-work/compliance/ll144-audit returns anonymized bundle
    const auditRes = await handleNtwrkWorkPortalRequest(engine, {
      method: "GET",
      path: "/ntwrk-work/compliance/ll144-audit",
    });
    expect(auditRes?.status).toBe(200);
    expect((auditRes?.body.bundle as Record<string, unknown>).piiFreeVerified).toBe(true);
  });

  it("counts each distinct role skill once, so repeating a skill cannot inflate the rank score", () => {
    const candidate = {
      candidateId: "cand_go",
      city: "nyc",
      skills: ["go"],
      seniority: "senior" as const,
      minCompCents: 0,
      acceptsRemote: true,
    };
    const role: EmployerRoleWithBilling = {
      roleId: "role_dup_skills",
      employerId: "emp_acme",
      companyName: "Acme Labs",
      title: "Backend Engineer",
      city: "nyc",
      workMode: "remote",
      compMinCents: 0,
      compMaxCents: 0,
      requiredSkills: ["go", "rust"],
      niceSkills: ["go", "python"],
      seniority: "senior",
      department: "engineering",
      sourceAts: "direct_intake",
      canonicalUrl: "https://example.com/roles/role_dup_skills",
      verifiedEmployer: true,
      billingKind: "BillingOrganicUnpaid",
      monthlySaasCents: 0,
      placementFeeCents: 0,
      placementFeeBps: 0,
      isPaidEmployer: false,
    };
    const repeated: EmployerRoleWithBilling = {
      ...role,
      requiredSkills: ["go", "Go", " go ", "rust"],
      niceSkills: ["go", "GO", "go", "python"],
    };
    expect(rankRolesPaymentBlind(candidate, [repeated])).toEqual(rankRolesPaymentBlind(candidate, [role]));
  });
});
