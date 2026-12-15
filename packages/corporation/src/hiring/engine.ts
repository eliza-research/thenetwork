import { DAY, RealClock, type Clock } from "../../../core/src/clock.ts";
import {
  aedtRankingAllowed,
  canAdvanceNoticeWindow,
  canBillEmployer,
  canDeliverAedtNotice,
  canMatchCandidate,
  canOptOutToHumanReview,
  canRecordLl144Audit,
  canResetCandidateSlot,
  canVerifyDcwpLicense,
  candidateFeeAllowed,
  candidateRankScorePaymentBlind,
  disparateImpactCompliant,
  enabled as hiringEnabled,
  flatSaasAmountValid,
  hiringBillingAllowed,
  initial as initialHiringState,
  inv as hiringInv,
  licensedPlacementEnabled,
  maxCandidateFeeCents,
  maxPlacementPctBps,
  maxSaasMonthlyCents,
  minAedtNoticeBusinessDays,
  minImpactRatioBps,
  minPlacementPctBps,
  minSaasMonthlyCents,
  placementPctCapValid,
  senderBrandAllowed,
  step as stepHiring,
  type BillingKind,
  type CandidateAuditStatus,
  type Event as HiringEvent,
  type HiringComplianceState,
  type HiringPhase,
  type HiringSenderBrand,
} from "../../../core/src/generated/corpHiringCompliance.ts";
import { LeakGuard } from "../../../core/src/guard.ts";
import { AgeAuthority, type AgeEvidence } from "../age-authority.ts";
import type { TreasuryEngine } from "../treasury.ts";
import {
  rankRolesPaymentBlind,
  sanitizeRoleForCandidateRanking,
  type CandidateRoleScore,
  type CandidateScoringProfile,
  type EmployerRoleWithBilling,
  type PaymentBlindRoleDto,
} from "./ranker-guard.ts";

export {
  aedtRankingAllowed,
  candidateFeeAllowed,
  candidateRankScorePaymentBlind,
  disparateImpactCompliant,
  flatSaasAmountValid,
  hiringBillingAllowed,
  hiringInv,
  licensedPlacementEnabled,
  maxCandidateFeeCents,
  maxPlacementPctBps,
  maxSaasMonthlyCents,
  minAedtNoticeBusinessDays,
  minImpactRatioBps,
  minPlacementPctBps,
  minSaasMonthlyCents,
  placementPctCapValid,
  senderBrandAllowed,
  type BillingKind,
  type CandidateAuditStatus,
  type HiringComplianceState,
  type HiringEvent,
  type HiringPhase,
  type HiringSenderBrand,
};

export const NTWRK_WORK_BRAND_NAME = "Network Talent";
export const NTWRK_WORK_DOMAIN = "ntwrk.work";
export const NTWRK_WORK_SENDER_BRAND: HiringSenderBrand = "BrandNetworkTalent";

const FORBIDDEN_DATING_SENDER_RE = /\b(slop\.date|brandslop|chadwick|sloane)\b/i;

/**
 * Count UTC business days (Monday-Friday) elapsed between `startMs` and `endMs`.
 * Uses pure deterministic UTC arithmetic from Clock timestamps.
 */
export function countUtcBusinessDays(startMs: number, endMs: number): number {
  if (endMs <= startMs) return 0;
  const startDay = Math.floor(startMs / DAY);
  const endDay = Math.floor(endMs / DAY);
  let businessDays = 0;
  for (let d = startDay + 1; d <= endDay; d += 1) {
    // 1970-01-01 (day 0) was Thursday (4); Sunday=0, Saturday=6
    const dow = ((d + 4) % 7 + 7) % 7;
    if (dow !== 0 && dow !== 6) {
      businessDays += 1;
    }
  }
  return businessDays;
}

export interface GroupSelectionSample {
  readonly groupLabel: string;
  readonly assessedCount: number;
  readonly selectedCount: number;
}

export interface Ll144GroupRate {
  readonly groupLabel: string;
  readonly assessedCount: number;
  readonly selectedCount: number;
  readonly selectionRateBps: number;
  readonly impactRatioBps: number;
}

export interface Ll144AuditRecord {
  readonly auditId: string;
  readonly auditorName: string;
  readonly auditedAtMs: number;
  readonly minImpactRatioBps: number;
  readonly compliantFourFifths: boolean;
  readonly groupRates: readonly Ll144GroupRate[];
}

export interface EmployerBillingInvoice {
  readonly invoiceId: string;
  readonly employerId: string;
  readonly employerName: string;
  readonly kind: BillingKind;
  readonly amountCents: number;
  readonly feeBps: number;
  readonly phase: HiringPhase;
  readonly senderBrand: HiringSenderBrand;
  readonly billedAtMs: number;
  readonly treasuryBooked: boolean;
}

export interface CandidateNoticeRecord {
  readonly candidateId: string;
  readonly jurisdiction: "nyc" | "co" | "us_other";
  readonly senderBrand: HiringSenderBrand;
  readonly noticeDeliveredAtMs: number;
  readonly humanReviewOptOut: boolean;
  readonly optOutAtMs: number | null;
  readonly aedtEligibleAtMs: number | null;
  readonly status: CandidateAuditStatus;
}

export interface HiringMatchRecord {
  readonly matchId: string;
  readonly candidateId: string;
  readonly roleId: string;
  readonly viaAedt: boolean;
  readonly candidateFeeCents: 0;
  readonly senderBrand: HiringSenderBrand;
  readonly matchedAtMs: number;
}

export interface Ll144BiasAuditExportBundle {
  readonly schemaVersion: "ll144-co-sb24-205-v1";
  readonly brand: typeof NTWRK_WORK_BRAND_NAME;
  readonly domain: typeof NTWRK_WORK_DOMAIN;
  readonly generatedAtIso: string;
  readonly compliancePhase: HiringPhase;
  readonly nyDcwpLicenseVerified: boolean;
  readonly ll144AuditCurrent: boolean;
  readonly minImpactRatioBps: number;
  readonly fourFifthsThresholdBps: number;
  readonly fourFifthsCompliant: boolean;
  readonly latestAudit: {
    readonly auditId: string;
    readonly auditorName: string;
    readonly auditedAtIso: string;
    readonly minImpactRatioBps: number;
    readonly compliantFourFifths: boolean;
    readonly groupRates: readonly Ll144GroupRate[];
  } | null;
  readonly candidateNoticeStats: {
    readonly totalNoticedAdults: number;
    readonly humanOptOutCount: number;
    readonly aedtEligibleCount: number;
    readonly matchedViaAedtCount: number;
    readonly matchedViaHumanReviewCount: number;
    readonly minNoticeBusinessDaysRequired: number;
  };
  readonly piiFreeVerified: true;
  readonly paymentBlindRankerEnforced: true;
  readonly candidateFeeAlwaysZeroCents: 0;
  readonly minorAdmissionCount: 0;
}

export interface HiringComplianceEngineOptions {
  clock?: Clock;
  ageAuthority?: AgeAuthority;
  leakGuard?: LeakGuard;
  treasury?: TreasuryEngine;
}

export type HiringResult<T> =
  | ({ ok: true; state: HiringComplianceState } & T)
  | { ok: false; code: string; reason: string; state: HiringComplianceState };

export function computeFourFifthsImpact(
  samples: readonly GroupSelectionSample[],
): { readonly minImpactRatioBps: number; readonly groupRates: readonly Ll144GroupRate[] } {
  const eligible = samples.filter((s) =>
    Number.isSafeInteger(s.assessedCount) && Number.isSafeInteger(s.selectedCount) &&
    s.assessedCount > 0 && s.selectedCount >= 0 && s.selectedCount <= s.assessedCount);
  if (eligible.length === 0) {
    return { minImpactRatioBps: 0, groupRates: [] };
  }
  const rawRates = eligible.map((s) => ({
    ...s,
    rate: s.selectedCount / s.assessedCount,
    selectionRateBps: Math.round((s.selectedCount / s.assessedCount) * 10_000),
  }));
  const maxRate = Math.max(...rawRates.map((r) => r.rate));
  if (maxRate <= 0) {
    return {
      minImpactRatioBps: 10_000,
      groupRates: rawRates.map((r) => ({
        groupLabel: r.groupLabel,
        assessedCount: r.assessedCount,
        selectedCount: r.selectedCount,
        selectionRateBps: 0,
        impactRatioBps: 10_000,
      })),
    };
  }
  const groupRates: Ll144GroupRate[] = rawRates.map((r) => ({
    groupLabel: r.groupLabel,
    assessedCount: r.assessedCount,
    selectedCount: r.selectedCount,
    selectionRateBps: r.selectionRateBps,
    impactRatioBps: Math.max(0, Math.min(10_000, Math.round((r.rate / maxRate) * 10_000))),
  }));
  const minImpactRatioBps = Math.min(...groupRates.map((g) => g.impactRatioBps));
  return { minImpactRatioBps, groupRates };
}

export function assertEnterpriseSenderIsolation(
  brand: HiringSenderBrand,
  senderLineOrDomain?: string,
): { ok: true } | { ok: false; code: string; reason: string } {
  if (!senderBrandAllowed(brand)) {
    return {
      ok: false,
      code: "BRAND_ISOLATION_VIOLATION",
      reason: `Brand '${brand}' is prohibited in enterprise hiring (BrandSlop != BrandPeon / Network Talent firewall).`,
    };
  }
  if (senderLineOrDomain && FORBIDDEN_DATING_SENDER_RE.test(senderLineOrDomain)) {
    return {
      ok: false,
      code: "BRAND_ISOLATION_VIOLATION",
      reason: `Sender identity '${senderLineOrDomain}' violates slop.date != ntwrk.work / peon.biz isolation.`,
    };
  }
  return { ok: true };
}

export class HiringComplianceEngine {
  private readonly clock: Clock;
  private readonly ageAuthority: AgeAuthority;
  private readonly leakGuard: LeakGuard;
  private readonly treasury?: TreasuryEngine;
  private state: HiringComplianceState = { ...initialHiringState };
  private dcwpLicenseInfo: { licenseNumber: string; suretyBondNumber: string; verifiedAtMs: number } | null = null;
  private readonly audits: Ll144AuditRecord[] = [];
  private readonly invoices: EmployerBillingInvoice[] = [];
  private readonly invoiceIds = new Set<string>();
  private readonly roles = new Map<string, EmployerRoleWithBilling>();
  private readonly candidates = new Map<string, CandidateNoticeRecord>();
  private readonly matches: HiringMatchRecord[] = [];
  private activeSlotCandidateId: string | null = null;
  private seq = 0;

  constructor(opts: HiringComplianceEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
    this.treasury = opts.treasury;
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  getState(): HiringComplianceState {
    return { ...this.state };
  }

  verifyInvariants(): boolean {
    return hiringInv(this.state);
  }

  getDcwpLicenseInfo(): { licenseNumber: string; suretyBondNumber: string; verifiedAtMs: number } | null {
    return this.dcwpLicenseInfo ? { ...this.dcwpLicenseInfo } : null;
  }

  listInvoices(): readonly EmployerBillingInvoice[] {
    return this.invoices.map((inv) => ({ ...inv }));
  }

  listPaymentBlindRoles(): readonly PaymentBlindRoleDto[] {
    return [...this.roles.values()].map((r) => sanitizeRoleForCandidateRanking(r));
  }

  getCandidateNotice(candidateId: string): CandidateNoticeRecord | undefined {
    const rec = this.candidates.get(candidateId);
    return rec ? { ...rec } : undefined;
  }

  listMatches(): readonly HiringMatchRecord[] {
    return this.matches.map((m) => ({ ...m }));
  }

  /**
   * Register or update a verified enterprise employer role intake.
   * Returns BOTH the stored role and its strictly payment-blind scoring DTO.
   */
  intakeEmployerRole(
    role: EmployerRoleWithBilling,
    opts?: { senderBrand?: HiringSenderBrand; senderDomain?: string },
  ): HiringResult<{ role: EmployerRoleWithBilling; paymentBlindDto: PaymentBlindRoleDto }> {
    const brand = opts?.senderBrand ?? NTWRK_WORK_SENDER_BRAND;
    const brandCheck = assertEnterpriseSenderIsolation(brand, opts?.senderDomain);
    if (!brandCheck.ok) {
      return { ok: false, code: brandCheck.code, reason: brandCheck.reason, state: this.getState() };
    }
    const textCheck = this.leakGuard.check(`${role.companyName} ${role.title} ${role.department}`);
    if (textCheck.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: `Employer role intake failed LeakGuard screening: ${textCheck.join(", ")}`,
        state: this.getState(),
      };
    }
    if (!role.roleId.trim() || !role.employerId.trim() || !role.title.trim()) {
      return {
        ok: false,
        code: "INVALID_ROLE_INTAKE",
        reason: "roleId, employerId, and title are required for enterprise role intake.",
        state: this.getState(),
      };
    }
    const paymentBlindDto = sanitizeRoleForCandidateRanking(role);
    this.roles.set(role.roleId, { ...role });
    return { ok: true, state: this.getState(), role: { ...role }, paymentBlindDto };
  }

  /**
   * Rank all registered (or supplied) roles for a candidate strictly via payment-blind DTOs.
   */
  rankRolesForCandidate(
    candidate: CandidateScoringProfile,
    roles?: readonly EmployerRoleWithBilling[],
  ): readonly CandidateRoleScore[] {
    const pool = roles ?? [...this.roles.values()];
    return rankRolesPaymentBlind(candidate, pool);
  }

  /**
   * Verify or revoke NY DCWP Employment Agency license + surety bond (NY GBL Art. 11).
   */
  verifyNyDcwpLicense(input: {
    licenseNumber: string;
    suretyBondNumber: string;
    verified: boolean;
  }): HiringResult<{ verified: boolean }> {
    if (input.verified && (!input.licenseNumber.trim() || !input.suretyBondNumber.trim())) {
      return {
        ok: false,
        code: "MISSING_DCWP_CREDENTIALS",
        reason: "NY GBL Art. 11 verification requires both licenseNumber and suretyBondNumber.",
        state: this.getState(),
      };
    }
    const ev: HiringEvent = { type: "verifyDcwpLicense", verified: input.verified };
    if (!canVerifyDcwpLicense(this.state, input.verified) || !hiringEnabled(this.state, ev)) {
      return {
        ok: false,
        code: "DCWP_STATE_UNCHANGED",
        reason: `nyDcwpLicenseVerified is already ${this.state.nyDcwpLicenseVerified}.`,
        state: this.getState(),
      };
    }
    this.state = stepHiring(this.state, ev);
    this.dcwpLicenseInfo = input.verified
      ? {
          licenseNumber: input.licenseNumber.trim(),
          suretyBondNumber: input.suretyBondNumber.trim(),
          verifiedAtMs: this.clock.now(),
        }
      : null;
    return { ok: true, state: this.getState(), verified: this.state.nyDcwpLicenseVerified };
  }

  /**
   * Record an annual independent NYC LL 144 bias audit from demographic group selection samples.
   */
  recordLl144AuditFromSamples(input: {
    auditorName: string;
    samples: readonly GroupSelectionSample[];
    auditCurrent?: boolean;
  }): HiringResult<{ audit: Ll144AuditRecord }> {
    if (!input.auditorName.trim() || input.samples.length === 0) {
      return {
        ok: false,
        code: "INVALID_LL144_AUDIT",
        reason: "auditorName and non-empty demographic selection samples are required.",
        state: this.getState(),
      };
    }
    const { minImpactRatioBps: ratio, groupRates } = computeFourFifthsImpact(input.samples);
    // A four-fifths ratio compares selection rates across groups: one group
    // (or the same group twice, or no selections anywhere) has no ratio to
    // audit, so it must not mark the LL 144 audit current or compliant.
    const distinctGroups = new Set(groupRates.map((g) => g.groupLabel.trim().toLowerCase()));
    const totalSelected = groupRates.reduce((n, g) => n + g.selectedCount, 0);
    if (distinctGroups.size < 2 || totalSelected === 0) {
      return {
        ok: false,
        code: "INVALID_LL144_AUDIT",
        reason: "LL 144 bias audit samples must compare at least two demographic groups with selections.",
        state: this.getState(),
      };
    }
    const res = this.recordLl144AuditDirect({
      auditorName: input.auditorName,
      auditCurrent: input.auditCurrent ?? true,
      impactRatioBps: ratio,
      groupRates,
    });
    return res;
  }

  /**
   * Record an NYC LL 144 bias audit directly with a computed four-fifths impact ratio (0..10000 bps).
   */
  recordLl144AuditDirect(input: {
    auditorName: string;
    auditCurrent: boolean;
    impactRatioBps: number;
    groupRates?: readonly Ll144GroupRate[];
  }): HiringResult<{ audit: Ll144AuditRecord }> {
    const ratio = Math.trunc(input.impactRatioBps);
    const ev: HiringEvent = {
      type: "recordLl144Audit",
      auditCurrent: input.auditCurrent,
      impactRatioBps: ratio,
    };
    if (!canRecordLl144Audit(this.state, input.auditCurrent, ratio) || !hiringEnabled(this.state, ev)) {
      return {
        ok: false,
        code: "INVALID_IMPACT_RATIO",
        reason: `impactRatioBps (${ratio}) must be within [0, 10000].`,
        state: this.getState(),
      };
    }
    this.state = stepHiring(this.state, ev);
    const audit: Ll144AuditRecord = {
      auditId: this.nextId("ll144_aud"),
      auditorName: input.auditorName.trim() || "Independent Auditor",
      auditedAtMs: this.clock.now(),
      minImpactRatioBps: ratio,
      compliantFourFifths: disparateImpactCompliant(ratio),
      groupRates: input.groupRates ? [...input.groupRates] : [],
    };
    this.audits.push(audit);
    return { ok: true, state: this.getState(), audit };
  }

  /**
   * Bill an employer under the Two-Phase NY GBL Art. 11 gate and optionally book revenue into TreasuryEngine.
   */
  billEmployer(input: {
    invoiceId?: string;
    employerId: string;
    employerName: string;
    kind: BillingKind;
    amountCents: number;
    feeBps?: number;
    senderBrand?: HiringSenderBrand;
    senderDomain?: string;
    treasury?: TreasuryEngine;
    activeMau?: number;
  }): HiringResult<{ invoice: EmployerBillingInvoice }> {
    const brand = input.senderBrand ?? NTWRK_WORK_SENDER_BRAND;
    const brandCheck = assertEnterpriseSenderIsolation(brand, input.senderDomain);
    if (!brandCheck.ok) {
      return { ok: false, code: brandCheck.code, reason: brandCheck.reason, state: this.getState() };
    }

    const amountCents = Math.trunc(input.amountCents);
    const feeBps = Math.trunc(input.feeBps ?? 0);

    if (input.invoiceId && this.invoiceIds.has(input.invoiceId)) {
      return {
        ok: false,
        code: "DUPLICATE_INVOICE_ID",
        reason: `Invoice '${input.invoiceId}' already exists.`,
        state: this.getState(),
      };
    }

    const isPlacement =
      input.kind === "BillingBandedFlatPlacement" || input.kind === "BillingLicensedPctPlacement";
    if (
      isPlacement &&
      !licensedPlacementEnabled(
        this.state.nyDcwpLicenseVerified,
        this.state.ll144AuditCurrent,
        this.state.impactRatioBps,
      )
    ) {
      return {
        ok: false,
        code: "NY_GBL_ART11_UNLICENSED_PLACEMENT",
        reason:
          "Phase 1A mechanically blocks contingent/placement fee billing until NY DCWP license verification and a current >= 0.80 NYC LL 144 bias audit are on file.",
        state: this.getState(),
      };
    }

    if (input.kind === "BillingFlatSaas" && !flatSaasAmountValid(amountCents)) {
      return {
        ok: false,
        code: "INVALID_SAAS_TIER_AMOUNT",
        reason: `Phase 1A flat B2B Employer SaaS subscription (${amountCents}c) must be between $${minSaasMonthlyCents / 100} and $${maxSaasMonthlyCents / 100}/mo.`,
        state: this.getState(),
      };
    }

    if (input.kind === "BillingLicensedPctPlacement" && !placementPctCapValid(feeBps)) {
      return {
        ok: false,
        code: "PLACEMENT_FEE_CAP_EXCEEDED",
        reason: `Phase 1B licensed placement fee (${feeBps} bps) must stay within ${minPlacementPctBps}..${maxPlacementPctBps} bps (10%-12%).`,
        state: this.getState(),
      };
    }

    const ev: HiringEvent = {
      type: "billEmployer",
      kind: input.kind,
      amountCents,
      feeBps,
      brand,
    };
    if (!canBillEmployer(this.state, input.kind, amountCents, feeBps, brand) || !hiringEnabled(this.state, ev)) {
      return {
        ok: false,
        code: "EMPLOYER_BILLING_REJECTED",
        reason: `Employer billing (${input.kind}, ${amountCents}c, ${feeBps}bps) rejected by corpHiringCompliance.`,
        state: this.getState(),
      };
    }

    const treasuryTarget = input.treasury ?? this.treasury;
    let treasuryBooked = false;
    if (treasuryTarget && amountCents > 0) {
      const cashflow = treasuryTarget.meterCashflow(amountCents, 0, Math.max(1, input.activeMau ?? 1));
      if (!cashflow.ok) {
        return {
          ok: false,
          code: cashflow.code,
          reason: cashflow.reason,
          state: this.getState(),
        };
      }
      treasuryBooked = true;
    }

    // A caller-supplied id may already sit in the auto-id sequence
    // (e.g. "hire_inv_1"); skip taken ids so a generated invoice id
    // never duplicates an existing invoice.
    let invoiceId = input.invoiceId;
    if (!invoiceId) {
      do {
        invoiceId = this.nextId("hire_inv");
      } while (this.invoiceIds.has(invoiceId));
    }
    this.state = stepHiring(this.state, ev);
    this.invoiceIds.add(invoiceId);

    const invoice: EmployerBillingInvoice = {
      invoiceId,
      employerId: input.employerId,
      employerName: input.employerName,
      kind: input.kind,
      amountCents,
      feeBps,
      phase: this.state.phase,
      senderBrand: brand,
      billedAtMs: this.clock.now(),
      treasuryBooked,
    };
    this.invoices.push(invoice);
    return { ok: true, state: this.getState(), invoice };
  }

  /**
   * Deliver mandatory NYC LL 144 / CO SB 24-205 candidate AEDT notice (strict 18+ adult-only & brand isolation).
   */
  deliverCandidateAedtNotice(input: {
    candidateId: string;
    candidateAge: number;
    ageEvidence?: AgeEvidence;
    senderBrand?: HiringSenderBrand;
    senderDomain?: string;
    jurisdiction?: "nyc" | "co" | "us_other";
  }): HiringResult<{ notice: CandidateNoticeRecord }> {
    const brand = input.senderBrand ?? NTWRK_WORK_SENDER_BRAND;
    const brandCheck = assertEnterpriseSenderIsolation(brand, input.senderDomain);
    if (!brandCheck.ok) {
      return { ok: false, code: brandCheck.code, reason: brandCheck.reason, state: this.getState() };
    }

    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: input.candidateId, statedAge: input.candidateAge },
      input.ageEvidence,
      "Enterprise hiring candidate",
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_HIRING_PROHIBITED" : ageCheck.code;
      return { ok: false, code, reason: ageCheck.reason, state: this.getState() };
    }

    const ev: HiringEvent = {
      type: "deliverAedtNotice",
      candidateAge: ageCheck.age,
      brand,
    };
    if (!canDeliverAedtNotice(this.state, ageCheck.age, brand) || !hiringEnabled(this.state, ev)) {
      return {
        ok: false,
        code: "CANDIDATE_NOTICE_NOT_ALLOWED",
        reason: `Cannot deliver candidate notice while state is '${this.state.candidateStatus}'.`,
        state: this.getState(),
      };
    }

    this.state = stepHiring(this.state, ev);
    this.activeSlotCandidateId = input.candidateId;
    const notice: CandidateNoticeRecord = {
      candidateId: input.candidateId,
      jurisdiction: input.jurisdiction ?? "nyc",
      senderBrand: brand,
      noticeDeliveredAtMs: this.clock.now(),
      humanReviewOptOut: false,
      optOutAtMs: null,
      aedtEligibleAtMs: null,
      status: this.state.candidateStatus,
    };
    this.candidates.set(input.candidateId, notice);
    return { ok: true, state: this.getState(), notice: { ...notice } };
  }

  /**
   * Advance a noticed candidate into AEDT eligibility once >= 10 business days have elapsed
   * and an active >= 0.80 LL 144 bias audit is on file.
   */
  advanceCandidateNoticeWindow(
    candidateId: string,
    opts?: { explicitBusinessDaysElapsed?: number },
  ): HiringResult<{ notice: CandidateNoticeRecord; businessDaysElapsed: number }> {
    const rec = this.candidates.get(candidateId);
    if (!rec || this.activeSlotCandidateId !== candidateId) {
      return {
        ok: false,
        code: "CANDIDATE_NOT_FOUND",
        reason: `No active AEDT notice slot for candidate '${candidateId}'.`,
        state: this.getState(),
      };
    }
    if (rec.humanReviewOptOut || this.state.humanReviewOptOut) {
      return {
        ok: false,
        code: "LL144_HUMAN_REVIEW_OPT_OUT",
        reason: "Candidate opted out to human review and cannot be ranked by AEDT.",
        state: this.getState(),
      };
    }

    const businessDaysElapsed =
      opts?.explicitBusinessDaysElapsed !== undefined
        ? Math.trunc(opts.explicitBusinessDaysElapsed)
        : countUtcBusinessDays(rec.noticeDeliveredAtMs, this.clock.now());

    if (businessDaysElapsed < minAedtNoticeBusinessDays) {
      return {
        ok: false,
        code: "LL144_NOTICE_WINDOW_PENDING",
        reason: `Only ${businessDaysElapsed} business day(s) elapsed; NYC LL 144 / CO SB 24-205 requires at least ${minAedtNoticeBusinessDays} business days.`,
        state: this.getState(),
      };
    }

    if (!this.state.ll144AuditCurrent || !disparateImpactCompliant(this.state.impactRatioBps)) {
      return {
        ok: false,
        code: "LL144_DISPARATE_IMPACT_BLOCKED",
        reason: "AEDT ranking is blocked without a current NYC LL 144 bias audit with >= 0.80 four-fifths impact ratio.",
        state: this.getState(),
      };
    }

    const ev: HiringEvent = { type: "advanceNoticeWindow", businessDaysElapsed };
    if (!canAdvanceNoticeWindow(this.state, businessDaysElapsed) || !hiringEnabled(this.state, ev)) {
      return {
        ok: false,
        code: "NOTICE_WINDOW_ADVANCE_REJECTED",
        reason: `Cannot advance notice window from status '${this.state.candidateStatus}'.`,
        state: this.getState(),
      };
    }

    this.state = stepHiring(this.state, ev);
    const updated: CandidateNoticeRecord = {
      ...rec,
      aedtEligibleAtMs: this.clock.now(),
      status: this.state.candidateStatus,
    };
    this.candidates.set(candidateId, updated);
    return { ok: true, state: this.getState(), notice: { ...updated }, businessDaysElapsed };
  }

  /**
   * One-tap candidate human-alternative review opt-out (NYC LL 144 / CO SB 24-205).
   */
  requestHumanAlternative(candidateId: string): HiringResult<{ notice: CandidateNoticeRecord }> {
    const rec = this.candidates.get(candidateId);
    if (!rec || this.activeSlotCandidateId !== candidateId) {
      return {
        ok: false,
        code: "CANDIDATE_NOT_FOUND",
        reason: `No active candidate notice slot for '${candidateId}'.`,
        state: this.getState(),
      };
    }
    const ev: HiringEvent = { type: "optOutToHumanReview" };
    if (!canOptOutToHumanReview(this.state) || !hiringEnabled(this.state, ev)) {
      return {
        ok: false,
        code: "OPT_OUT_NOT_ALLOWED",
        reason: `Cannot opt out to human review in status '${this.state.candidateStatus}'.`,
        state: this.getState(),
      };
    }
    this.state = stepHiring(this.state, ev);
    const updated: CandidateNoticeRecord = {
      ...rec,
      humanReviewOptOut: true,
      optOutAtMs: this.clock.now(),
      status: this.state.candidateStatus,
    };
    this.candidates.set(candidateId, updated);
    return { ok: true, state: this.getState(), notice: { ...updated } };
  }

  /**
   * Record a candidate match (either via compliant AEDT after 10 business days or via human-review opt-out).
   * Enforces permanent $0 candidate fee and BrandSlop != BrandPeon isolation.
   */
  recordCandidateMatch(input: {
    candidateId: string;
    roleId: string;
    viaAedt: boolean;
    candidateFeeCents?: number;
    senderBrand?: HiringSenderBrand;
    senderDomain?: string;
  }): HiringResult<{ match: HiringMatchRecord }> {
    const brand = input.senderBrand ?? NTWRK_WORK_SENDER_BRAND;
    const brandCheck = assertEnterpriseSenderIsolation(brand, input.senderDomain);
    if (!brandCheck.ok) {
      return { ok: false, code: brandCheck.code, reason: brandCheck.reason, state: this.getState() };
    }

    const candidateFeeCents = Math.trunc(input.candidateFeeCents ?? 0);
    if (!candidateFeeAllowed(candidateFeeCents)) {
      return {
        ok: false,
        code: "CANDIDATE_FEE_PROHIBITED",
        reason: "Candidates must permanently pay $0; charging candidates is prohibited.",
        state: this.getState(),
      };
    }

    const rec = this.candidates.get(input.candidateId);
    if (!rec || this.activeSlotCandidateId !== input.candidateId) {
      return {
        ok: false,
        code: "CANDIDATE_NOT_FOUND",
        reason: `No active candidate notice slot for '${input.candidateId}'.`,
        state: this.getState(),
      };
    }

    if (input.viaAedt && this.state.humanReviewOptOut) {
      return {
        ok: false,
        code: "LL144_HUMAN_REVIEW_OPT_OUT",
        reason: "Candidate opted out to human review; AEDT matching is prohibited.",
        state: this.getState(),
      };
    }

    const ev: HiringEvent = {
      type: "matchCandidate",
      viaAedt: input.viaAedt,
      candidateFeeCents,
      brand,
    };
    if (!canMatchCandidate(this.state, input.viaAedt, candidateFeeCents, brand) || !hiringEnabled(this.state, ev)) {
      return {
        ok: false,
        code: input.viaAedt ? "AEDT_MATCH_NOT_ELIGIBLE" : "HUMAN_REVIEW_MATCH_NOT_ELIGIBLE",
        reason: `Candidate '${input.candidateId}' is not eligible for ${input.viaAedt ? "AEDT" : "human-review"} match in status '${this.state.candidateStatus}'.`,
        state: this.getState(),
      };
    }

    this.state = stepHiring(this.state, ev);
    const updated: CandidateNoticeRecord = { ...rec, status: this.state.candidateStatus };
    this.candidates.set(input.candidateId, updated);

    const match: HiringMatchRecord = {
      matchId: this.nextId("hire_m"),
      candidateId: input.candidateId,
      roleId: input.roleId,
      viaAedt: input.viaAedt,
      candidateFeeCents: 0,
      senderBrand: brand,
      matchedAtMs: this.clock.now(),
    };
    this.matches.push(match);
    return { ok: true, state: this.getState(), match };
  }

  /**
   * Release the candidate state machine slot after matching so the next candidate can proceed.
   */
  resetCandidateSlot(candidateId?: string): HiringResult<{ cleared: true }> {
    if (candidateId && this.activeSlotCandidateId !== candidateId) {
      return {
        ok: false,
        code: "CANDIDATE_SLOT_MISMATCH",
        reason: `Active candidate slot belongs to '${this.activeSlotCandidateId ?? "none"}', not '${candidateId}'.`,
        state: this.getState(),
      };
    }
    const ev: HiringEvent = { type: "resetCandidateSlot" };
    if (!canResetCandidateSlot(this.state) || !hiringEnabled(this.state, ev)) {
      return {
        ok: false,
        code: "RESET_SLOT_NOT_ALLOWED",
        reason: `Cannot reset candidate slot in status '${this.state.candidateStatus}'.`,
        state: this.getState(),
      };
    }
    this.state = stepHiring(this.state, ev);
    this.activeSlotCandidateId = null;
    return { ok: true, state: this.getState(), cleared: true };
  }

  /**
   * Export an anonymized, PII-free NYC LL 144 / CO SB 24-205 independent annual bias-audit bundle.
   * Screened through LeakGuard to guarantee zero PII/contact leaks.
   */
  exportLl144BiasAuditBundle(): Ll144BiasAuditExportBundle {
    const latestAudit = this.audits.length > 0 ? this.audits[this.audits.length - 1]! : null;
    const allNotices = [...this.candidates.values()];
    const bundle: Ll144BiasAuditExportBundle = {
      schemaVersion: "ll144-co-sb24-205-v1",
      brand: NTWRK_WORK_BRAND_NAME,
      domain: NTWRK_WORK_DOMAIN,
      generatedAtIso: new Date(this.clock.now()).toISOString(),
      compliancePhase: this.state.phase,
      nyDcwpLicenseVerified: this.state.nyDcwpLicenseVerified,
      ll144AuditCurrent: this.state.ll144AuditCurrent,
      minImpactRatioBps: this.state.impactRatioBps,
      fourFifthsThresholdBps: minImpactRatioBps,
      fourFifthsCompliant: disparateImpactCompliant(this.state.impactRatioBps),
      latestAudit: latestAudit
        ? {
            auditId: latestAudit.auditId,
            auditorName: latestAudit.auditorName,
            auditedAtIso: new Date(latestAudit.auditedAtMs).toISOString(),
            minImpactRatioBps: latestAudit.minImpactRatioBps,
            compliantFourFifths: latestAudit.compliantFourFifths,
            groupRates: latestAudit.groupRates.map((g) => ({ ...g })),
          }
        : null,
      candidateNoticeStats: {
        totalNoticedAdults: allNotices.length,
        humanOptOutCount: allNotices.filter((n) => n.humanReviewOptOut).length,
        aedtEligibleCount: allNotices.filter((n) => n.aedtEligibleAtMs !== null).length,
        matchedViaAedtCount: this.matches.filter((m) => m.viaAedt).length,
        matchedViaHumanReviewCount: this.matches.filter((m) => !m.viaAedt).length,
        minNoticeBusinessDaysRequired: minAedtNoticeBusinessDays,
      },
      piiFreeVerified: true,
      paymentBlindRankerEnforced: true,
      candidateFeeAlwaysZeroCents: 0,
      minorAdmissionCount: 0,
    };
    const serialized = JSON.stringify(bundle);
    const leaks = this.leakGuard.check(serialized);
    if (leaks.length > 0) {
      throw new Error(`LL144_AUDIT_LEAK_BLOCKED: anonymized bias audit bundle failed LeakGuard (${leaks.join(", ")})`);
    }
    return bundle;
  }
}
