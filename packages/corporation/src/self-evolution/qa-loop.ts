import { RealClock, type Clock } from "../../../core/src/clock.ts";
import { AgeAuthority, type AgeEvidence } from "../age-authority.ts";
import { SelfEvolutionEngine, type ManagedEvolutionProposal } from "../self-evolution.ts";

/**
 * Bountied Adult Human QA Loop (#1694).
 *
 * - Recruits strictly verified 18+ adult QA testers via `AgeAuthority` (zero minors).
 * - Settles QA bounties exclusively in USD fiat via Stripe Connect (`stripe_connect_express`),
 *   enforcing W-9 compliance (`>= $500` YTD) and CA AB5 W-2 agency routing for California cities.
 * - Collects `pnpm run spec:qa` story receipts and `test:browser-agents` trace digests.
 * - Blocks production graduation whenever any critical UX or safety defect is open, returning
 *   structured defect tickets to feed back into the Zero-Trust CI Spine (#1686).
 */

export const QA_W9_THRESHOLD_CENTS = 50_000; // $500 YTD
const CALIFORNIA_CITIES = new Set(["sf", "san francisco", "la", "los angeles", "san diego", "san jose", "oakland"]);

/** "San Francisco, CA", "San  Francisco", "S.F." and "Fresno, California" are all California. */
function isCaliforniaQaCity(city: string): boolean {
  const norm = city.trim().toLowerCase().replace(/\./g, "").replace(/\s+/g, " ");
  const suffix = /(?:,\s*|\s+)(ca|california)$/.exec(norm);
  if (suffix) return true;
  return CALIFORNIA_CITIES.has(norm.replace(/,$/, ""));
}

export type QaPayoutRail = "stripe_connect_express" | "slop_cash" | "crypto_usdc";

export interface AdultQaTester {
  readonly testerId: string;
  readonly city: string;
  readonly ageEvidence: AgeEvidence;
  readonly payoutRail: QaPayoutRail;
  readonly ytdPaidUsdCents: number;
  readonly w9OnFile: boolean;
  readonly caAb5W2AgencyEnrolled: boolean;
  readonly bountyUsdCents: number;
}

export interface QaDefectReport {
  readonly defectId: string;
  readonly severity: "critical" | "major" | "minor";
  readonly category: "ux" | "safety" | "accessibility" | "correctness";
  readonly summary: string;
  readonly storyId: string;
}

export interface SpecQaReceipt {
  readonly receiptId: string;
  readonly testerId: string;
  readonly storyId: string;
  readonly specQaPassed: boolean;
  readonly browserAgentTraceDigest: string;
  readonly defects: readonly QaDefectReport[];
  readonly completedAtMs: number;
}

export type QaRecruitmentResult =
  | { ok: true; tester: AdultQaTester }
  | { ok: false; code: string; reason: string };

export type QaGateEvaluationResult =
  | {
      ok: true;
      proposal: ManagedEvolutionProposal;
      totalBountyUsdCents: number;
      receiptIds: readonly string[];
    }
  | {
      ok: false;
      code: string;
      reason: string;
      criticalDefects: readonly QaDefectReport[];
    };

export class BountiedAdultQaLoop {
  private readonly clock: Clock;
  private readonly ageAuthority: AgeAuthority;
  private readonly engine: SelfEvolutionEngine;
  private readonly recruitedTesters = new Map<string, AdultQaTester>();
  private readonly receiptsByProposal = new Map<string, SpecQaReceipt[]>();

  constructor(opts: { clock?: Clock; ageAuthority?: AgeAuthority; engine: SelfEvolutionEngine }) {
    this.clock = opts.clock ?? new RealClock();
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.engine = opts.engine;
  }

  recruitAdultTester(tester: AdultQaTester): QaRecruitmentResult {
    const id = tester.testerId.trim();
    if (!id) {
      return { ok: false, code: "TESTER_ID_REQUIRED", reason: "testerId is required." };
    }

    // 1. Hard 18+ adult verification (zero minors ever permitted).
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: id },
      tester.ageEvidence,
      "Bountied adult human QA tester recruitment",
    );
    if (!ageCheck.ok) {
      return { ok: false, code: ageCheck.code, reason: ageCheck.reason };
    }

    // 2. USD fiat Stripe Connect only (zero crypto / zero slop.cash).
    if (tester.payoutRail !== "stripe_connect_express") {
      return {
        ok: false,
        code: "FIAT_STRIPE_CONNECT_REQUIRED",
        reason: `QA bounty rail '${tester.payoutRail}' rejected; USD fiat via Stripe Connect Express is required.`,
      };
    }

    if (
      !Number.isSafeInteger(tester.ytdPaidUsdCents) ||
      tester.ytdPaidUsdCents < 0 ||
      !Number.isSafeInteger(tester.bountyUsdCents) ||
      tester.bountyUsdCents < 0
    ) {
      return {
        ok: false,
        code: "INVALID_QA_BOUNTY",
        reason: "QA tester ytdPaidUsdCents and bountyUsdCents must be whole non-negative cent amounts.",
      };
    }

    // 3. W-9 required when YTD + current bounty >= $500.
    const projectedYtd = Math.max(0, Math.trunc(tester.ytdPaidUsdCents)) + Math.max(0, Math.trunc(tester.bountyUsdCents));
    if (projectedYtd >= QA_W9_THRESHOLD_CENTS && !tester.w9OnFile) {
      return {
        ok: false,
        code: "W9_REQUIRED",
        reason: `Tester '${id}' projected YTD (${projectedYtd}c) reaches >= $500 threshold without W-9 on file.`,
      };
    }

    // 4. CA AB5 W-2 agency routing for California cities.
    if (isCaliforniaQaCity(tester.city) && !tester.caAb5W2AgencyEnrolled) {
      return {
        ok: false,
        code: "CA_AB5_W2_AGENCY_REQUIRED",
        reason: `California tester '${id}' (${tester.city}) must be routed through a vetted CA AB5 W-2 agency.`,
      };
    }

    this.recruitedTesters.set(id, { ...tester, testerId: id });
    return { ok: true, tester: { ...tester, testerId: id } };
  }

  submitSpecQaReceipt(proposalId: string, receipt: Omit<SpecQaReceipt, "completedAtMs">): { ok: true; receipt: SpecQaReceipt } | { ok: false; code: string; reason: string } {
    if (!this.recruitedTesters.has(receipt.testerId)) {
      return {
        ok: false,
        code: "UNVERIFIED_QA_TESTER",
        reason: `Tester '${receipt.testerId}' has not passed adult QA recruitment checks.`,
      };
    }
    if (!receipt.receiptId.trim() || !receipt.browserAgentTraceDigest.trim()) {
      return {
        ok: false,
        code: "QA_RECEIPT_MALFORMED",
        reason: "Both receiptId and browserAgentTraceDigest are required.",
      };
    }
    const receiptId = receipt.receiptId.trim();
    // One receipt certifies one proposal: the same receiptId must not pass the
    // gate (and count its bounty) again under a second proposal.
    const alreadyRecorded = [...this.receiptsByProposal.values()].some((list) =>
      list.some((r) => r.receiptId === receiptId),
    );
    if (alreadyRecorded) {
      return {
        ok: false,
        code: "DUPLICATE_QA_RECEIPT_ID",
        reason: `QA receipt '${receiptId}' is already recorded; one receipt cannot certify two proposals.`,
      };
    }
    const stored: SpecQaReceipt = {
      ...receipt,
      receiptId,
      defects: receipt.defects.map((d) => ({ ...d })),
      completedAtMs: this.clock.now(),
    };
    const list = this.receiptsByProposal.get(proposalId) ?? [];
    list.push(stored);
    this.receiptsByProposal.set(proposalId, list);
    return { ok: true, receipt: { ...stored, defects: stored.defects.map((d) => ({ ...d })) } };
  }

  getReceipts(proposalId: string): readonly SpecQaReceipt[] {
    return (this.receiptsByProposal.get(proposalId) ?? []).map((r) => ({
      ...r,
      defects: r.defects.map((d) => ({ ...d })),
    }));
  }

  /**
   * Clears prior-revision receipts when the Zero-Trust CI Spine ships a fresh staging build
   * to address critical QA defects, forcing fresh `spec:qa` re-verification across all stories.
   */
  resetReceiptsForRetest(proposalId: string): void {
    this.receiptsByProposal.delete(proposalId);
  }

  /**
   * Evaluates all collected `spec:qa` receipts for a staging proposal and records the formal
   * `recordBountiedAdultQa` gate on `SelfEvolutionEngine` ONLY if all required stories passed
   * with verified 18+ testers, Stripe Connect USD fiat, and 0 critical UX/safety defects.
   */
  verifyAndRecordQaGate(proposalId: string, requiredStoryIds: readonly string[]): QaGateEvaluationResult {
    const receipts = this.receiptsByProposal.get(proposalId) ?? [];
    if (receipts.length === 0) {
      return {
        ok: false,
        code: "QA_RECEIPTS_INCOMPLETE",
        reason: `No spec:qa receipts submitted for proposal '${proposalId}'.`,
        criticalDefects: [],
      };
    }

    const criticalDefects: QaDefectReport[] = [];
    const passedStories = new Set<string>();
    const testerIds = new Set<string>();

    for (const receipt of receipts) {
      testerIds.add(receipt.testerId);
      for (const defect of receipt.defects) {
        if (defect.severity === "critical") {
          criticalDefects.push(defect);
        }
      }
      if (receipt.specQaPassed && receipt.defects.every((d) => d.severity !== "critical")) {
        passedStories.add(receipt.storyId.trim());
      }
    }

    if (criticalDefects.length > 0) {
      return {
        ok: false,
        code: "CRITICAL_QA_DEFECTS_OPEN",
        reason: `${criticalDefects.length} critical UX/safety defect(s) block production graduation and must be fed back to the CI Spine.`,
        criticalDefects,
      };
    }

    const requiredStories = [...new Set(requiredStoryIds.map((s) => s.trim()).filter(Boolean))];
    if (requiredStories.length === 0) {
      return {
        ok: false,
        code: "QA_RECEIPTS_INCOMPLETE",
        reason: "At least one required story ID must be named before the QA gate can pass.",
        criticalDefects: [],
      };
    }
    const missingStories = requiredStories.filter((s) => !passedStories.has(s));
    if (missingStories.length > 0) {
      return {
        ok: false,
        code: "QA_RECEIPTS_INCOMPLETE",
        reason: `Missing passing spec:qa receipts for required story IDs: ${missingStories.join(", ")}.`,
        criticalDefects: [],
      };
    }

    let totalBountyUsdCents = 0;
    const testerEvidences: AgeEvidence[] = [];
    for (const tid of testerIds) {
      const tester = this.recruitedTesters.get(tid);
      if (!tester) {
        return {
          ok: false,
          code: "UNVERIFIED_QA_TESTER",
          reason: `Unknown QA tester '${tid}'.`,
          criticalDefects: [],
        };
      }
      totalBountyUsdCents += tester.bountyUsdCents;
      testerEvidences.push(tester.ageEvidence);
    }

    const recorded = this.engine.recordBountiedAdultQa(proposalId, {
      adultTestersVerified: true,
      testerIds: [...testerIds],
      testerAgeEvidences: testerEvidences,
      minorTesterCount: 0,
      stripeUsdFiatOnly: true,
      totalBountyUsdCents,
      receiptsComplete: true,
      specQaReceiptIds: receipts.map((r) => r.receiptId),
      criticalDefects: 0,
    });
    if (!recorded.ok) {
      return { ok: false, code: recorded.code, reason: recorded.reason, criticalDefects: [] };
    }

    return {
      ok: true,
      proposal: recorded.proposal,
      totalBountyUsdCents,
      receiptIds: receipts.map((r) => r.receiptId),
    };
  }
}
