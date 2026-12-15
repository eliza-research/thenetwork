import { RealClock, type Clock } from "../../core/src/clock.ts";
import {
  absPercentDiff,
  canAdmitStage1,
  canDeliverOffer,
  canRecordOutcome,
  canRouteHoldoutOrganicOnly,
  enabled as demandExchangeEnabled,
  holdoutBucketValid,
  inHoldoutCohort,
  initial as initialDemandExchangeState,
  inv as demandExchangeInv,
  maxAffiliateRateBps,
  maxBookingCoverCents,
  maxEscrowRateBps,
  maxMerchantDisputePct,
  maxReliabilityCalibrationErrorPct,
  merchantBreachesQuality,
  minAffiliateRateBps,
  minBookingCoverCents,
  minEscrowRateBps,
  minMerchantSatisfactionPct,
  minOrganicUtility,
  minReliabilityHoldoutSamples,
  organicHoldoutPct,
  passiveSettlementAllowed,
  passiveSettlementFeeCents,
  passiveSettlementRateValid,
  rolloutExpansionAllowed,
  stage1DecisionWithBid,
  stage1OrganicAdmits,
  stage2PrefersFirst,
  stage2PrefersFirstWithCommission,
  step as stepDemandExchange,
  type DemandExchangeState,
  type Event as DemandExchangeEvent,
  type MerchantStatus,
  type OfferStage,
  type PassiveSettlementRail,
} from "../../core/src/generated/corpDemandExchange.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import { Rng } from "../../core/src/rng.ts";
import { AgeAuthority, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpPaginationParams,
  type CorpRequestOptions,
} from "./http.ts";
import type { TreasuryEngine } from "./treasury.ts";

export {
  absPercentDiff,
  demandExchangeInv,
  holdoutBucketValid,
  inHoldoutCohort,
  maxAffiliateRateBps,
  maxBookingCoverCents,
  maxEscrowRateBps,
  maxMerchantDisputePct,
  maxReliabilityCalibrationErrorPct,
  merchantBreachesQuality,
  minAffiliateRateBps,
  minBookingCoverCents,
  minEscrowRateBps,
  minMerchantSatisfactionPct,
  minOrganicUtility,
  minReliabilityHoldoutSamples,
  organicHoldoutPct,
  passiveSettlementAllowed,
  passiveSettlementFeeCents,
  passiveSettlementRateValid,
  rolloutExpansionAllowed,
  stage1DecisionWithBid,
  stage1OrganicAdmits,
  stage2PrefersFirst,
  stage2PrefersFirstWithCommission,
  type DemandExchangeEvent,
  type DemandExchangeState,
  type MerchantStatus,
  type OfferStage,
  type PassiveSettlementRail,
};

export const DEFAULT_REFERRAL_DISCLOSURE_LABEL =
  "Disclosed opt-in outcome-priced referral (ranked strictly on organic utility).";

export type OrganicSourceKind = "public_venue" | "member_vouched_pro" | "municipal_open_catalog";

export interface OrganicLocalIndexEntry {
  candidateId: string;
  city: string;
  category: string;
  name: string;
  sourceKind: OrganicSourceKind;
  summary: string;
  /** Optional merchant link used only by passive post-selection settlement, never by Stage 1 or Stage 2. */
  merchantId?: string;
  organicQualityScore: number;
  tags: readonly string[];
  createdAtMs: number;
}

/** Payment-blind Stage 1/2 candidate DTO carrying zero bid, commission, or settlement terms. */
export interface Stage1CandidateDto {
  candidateId: string;
  city: string;
  category: string;
  name: string;
  sourceKind: OrganicSourceKind;
  summary: string;
  expectedUtility: number;
  /** Used strictly so exact utility ties prefer unpaid organic (`false`) over monetized (`true`). */
  isMonetized: boolean;
}

export interface CommercialSettlementContract {
  candidateId: string;
  merchantId: string;
  rail: PassiveSettlementRail;
  rateBps: number;
  fixedCents: number;
  antiBriberyTosAccepted: true;
  updatedAtMs: number;
}

export interface RankedSelectionRecord {
  selectionId: string;
  city: string;
  category?: string;
  memberId?: string;
  memberAge: number;
  explicitAdultOptIn: boolean;
  holdoutBucket: number;
  holdoutCohort: boolean;
  rankingCompleted: true;
  stage1CandidateIds: readonly string[];
  rankedCandidateIds: readonly string[];
  selectedCandidate?: Stage1CandidateDto;
  settled: boolean;
  createdAtMs: number;
}

export interface PassiveSettlementRecord {
  settlementId: string;
  selectionId: string;
  candidateId: string;
  merchantId: string;
  rail: PassiveSettlementRail;
  rateBps: number;
  fixedCents: number;
  transactionAmountCents: number;
  netRevenueCents: number;
  disclosureLabel: string;
  bookedToTreasury: boolean;
  treasuryCashAfterCents?: number;
  settledAtMs: number;
}

export interface ReliabilityObservationInput {
  arm: "holdout" | "monetized";
  predictedUtilityPct: number;
  privateRatingPct: number;
  repeatVisit?: boolean;
  disputed?: boolean;
  mutedOrBlocked?: boolean;
  merchantId?: string;
}

export interface ReliabilityObservation {
  arm: "holdout" | "monetized";
  predictedUtilityPct: number;
  privateRatingPct: number;
  behavioralUtilityPct: number;
  repeatVisit: boolean;
  disputed: boolean;
  mutedOrBlocked: boolean;
  merchantId?: string;
  atMs: number;
}

export interface ReliabilityDiagramBin {
  label: string;
  minUtilityPct: number;
  maxUtilityPct: number;
  holdoutCount: number;
  holdoutMeanPredictedPct: number;
  holdoutMeanActualPct: number;
  holdoutCalibrationErrorPct: number;
  monetizedCount: number;
  monetizedMeanPredictedPct: number;
  monetizedMeanActualPct: number;
  monetizedCalibrationErrorPct: number;
}

export interface ReliabilityRolloutEvaluation {
  rolloutExpansionAllowed: boolean;
  blockReasons: readonly string[];
  holdoutSamples: number;
  monetizedSamples: number;
  holdoutMeanUtilityPct: number;
  monetizedMeanUtilityPct: number;
  utilityDeltaPct: number;
  maxBinCalibrationErrorPct: number;
  bins: readonly ReliabilityDiagramBin[];
  evaluatedAtMs: number;
}

export interface CalibrationSample {
  merchantId: string;
  offerId?: string;
  simExpectedPct: number;
  actualResponsePct: number;
  driftPct: number;
  satisfied: boolean;
  disputed: boolean;
  atMs: number;
}

export interface ManagedDemandOffer {
  offerId: string;
  merchantId: string;
  memberId?: string;
  memberAge: number;
  expectedUtility: number;
  holdoutBucket: number;
  holdoutCohort: boolean;
  status: "stage1_admitted" | "holdout_organic_only" | "delivered" | "outcome_recorded";
  clearedBidCents: number;
  state: DemandExchangeState;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MerchantExchangeRecord {
  merchantId: string;
  name: string;
  state: DemandExchangeState;
  totalBidsClearedCents: number;
  holdoutRoutedCount: number;
  activeOfferIds: string[];
  calibrationSamples: CalibrationSample[];
  createdAtMs: number;
  updatedAtMs: number;
}

interface PendingMerchantSettlement {
  memberAge: number;
  expectedUtility: number;
  holdoutBucket: number;
  bidCents: number;
  satisfied: boolean;
  disputed: boolean;
  simPct: number;
  actualPct: number;
}

export interface DemandExchangeEngineOptions {
  clock?: Clock;
  rng?: Rng;
  ageAuthority?: AgeAuthority;
  leakGuard?: LeakGuard;
  treasury?: TreasuryEngine;
}

export type DemandExchangeResult<T> =
  | ({ ok: true; state: DemandExchangeState } & T)
  | { ok: false; code: string; reason: string; state?: DemandExchangeState; leakReasons?: readonly string[] };

export type DemandExchangeActionResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string; reason: string; leakReasons?: readonly string[] };

export class DemandExchangeEngine {
  private readonly clock: Clock;
  private readonly rng: Rng;
  private readonly ageAuthority: AgeAuthority;
  private readonly leakGuard: LeakGuard;
  private readonly treasury?: TreasuryEngine;
  private readonly merchants = new Map<string, MerchantExchangeRecord>();
  private readonly offers = new Map<string, ManagedDemandOffer>();
  private readonly primaryOfferByMerchant = new Map<string, string>();
  private readonly pendingSettlements = new Map<string, PendingMerchantSettlement[]>();
  private readonly merchantCounts = new Map<string, { delivered: number; rated: number; satisfied: number; disputed: number }>();
  private readonly organicIndex = new Map<string, OrganicLocalIndexEntry>();
  private readonly settlementContracts = new Map<string, CommercialSettlementContract>();
  private readonly selections = new Map<string, RankedSelectionRecord>();
  private readonly passiveSettlements: PassiveSettlementRecord[] = [];
  private readonly reliabilityObservations: ReliabilityObservation[] = [];
  private seq = 0;

  constructor(opts: DemandExchangeEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.rng = opts.rng ?? new Rng("corp-demand-exchange");
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
    this.treasury = opts.treasury;
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  /**
   * Generated ids share a namespace with caller-supplied ids, so a generated candidate can land on
   * a key a caller already took (for example an explicit `PREFIX_1`). Advance until the key is free
   * so a generated id never replaces a stored record.
   */
  private nextFreeId(prefix: string, isOccupied: (id: string) => boolean): string {
    let id = this.nextId(prefix);
    while (isOccupied(id)) id = this.nextId(prefix);
    return id;
  }

  registerMerchant(merchantId: string, name: string): MerchantExchangeRecord {
    const existing = this.merchants.get(merchantId);
    if (existing) return this.cloneMerchant(existing);
    const nowMs = this.clock.now();
    const record: MerchantExchangeRecord = {
      merchantId,
      name,
      state: { ...initialDemandExchangeState },
      totalBidsClearedCents: 0,
      holdoutRoutedCount: 0,
      activeOfferIds: [],
      calibrationSamples: [],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.merchants.set(merchantId, record);
    return this.cloneMerchant(record);
  }

  private cloneMerchant(r: MerchantExchangeRecord): MerchantExchangeRecord {
    return {
      ...r,
      state: { ...r.state },
      activeOfferIds: [...r.activeOfferIds],
      calibrationSamples: r.calibrationSamples.map((s) => ({ ...s })),
    };
  }

  private cloneOffer(o: ManagedDemandOffer): ManagedDemandOffer {
    return {
      ...o,
      state: { ...o.state },
    };
  }

  getMerchant(merchantId: string): MerchantExchangeRecord | undefined {
    const r = this.merchants.get(merchantId);
    return r ? this.cloneMerchant(r) : undefined;
  }

  listMerchants(): MerchantExchangeRecord[] {
    return [...this.merchants.values()].map((r) => this.cloneMerchant(r));
  }

  getOffer(offerId: string): ManagedDemandOffer | undefined {
    const o = this.offers.get(offerId);
    return o ? this.cloneOffer(o) : undefined;
  }

  listOffers(merchantId?: string): ManagedDemandOffer[] {
    const all = [...this.offers.values()];
    return (merchantId ? all.filter((o) => o.merchantId === merchantId) : all).map((o) => this.cloneOffer(o));
  }

  verifyInvariants(): boolean {
    for (const merchant of this.merchants.values()) {
      if (!demandExchangeInv(merchant.state)) return false;
    }
    for (const offer of this.offers.values()) {
      if (!demandExchangeInv(offer.state)) return false;
    }
    return true;
  }

  /** Proves Stage 1 admission is strictly bid-blind: the decision depends solely on E[U] >= 78. */
  isStage1BidBlind(expectedUtility: number, bidACents: number, bidBCents: number): boolean {
    const u = Math.trunc(expectedUtility);
    return stage1DecisionWithBid(u, Math.trunc(bidACents)) === stage1DecisionWithBid(u, Math.trunc(bidBCents));
  }

  /** Draw a deterministic holdout bucket in [0, 99] via seeded Rng. */
  drawHoldoutBucket(): number {
    return this.rng.int(0, 99);
  }

  admitStage1(input: {
    offerId?: string;
    merchantId: string;
    memberId?: string;
    memberAge: number;
    ageEvidence?: AgeEvidence;
    expectedUtility: number;
    /** Optional explicit bucket in [0, 99]; defaults to seeded Rng draw (10% permanent organic holdout for < 10). */
    holdoutBucket?: number;
    /** If true, automatically transitions holdout-cohort admissions via `routeHoldoutOrganicOnly`. */
    autoRouteHoldout?: boolean;
    offerSummary?: string;
  }): DemandExchangeResult<{ merchant: MerchantExchangeRecord; offer: ManagedDemandOffer; routedHoldoutOrganic: boolean }> {
    const merchant = this.merchants.get(input.merchantId);
    if (!merchant) {
      return { ok: false, code: "MERCHANT_NOT_FOUND", reason: `Unknown merchant '${input.merchantId}'.` };
    }

    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: input.memberId, statedAge: input.memberAge },
      input.ageEvidence,
      "Demand Exchange Stage 1",
    );
    if (!ageCheck.ok) {
      return {
        ok: false,
        code: ageCheck.code,
        reason: ageCheck.reason,
        state: { ...merchant.state },
      };
    }

    if (merchant.state.merchantStatus === "MerchantQuarantined") {
      return {
        ok: false,
        code: "MERCHANT_QUARANTINED",
        reason: `Merchant '${input.merchantId}' is auto-quarantined due to quality or dispute breach.`,
        state: { ...merchant.state },
      };
    }

    if (input.offerSummary) {
      const leakReasons = this.leakGuard.check(input.offerSummary);
      if (leakReasons.length > 0) {
        return {
          ok: false,
          code: "LEAK_BLOCKED",
          reason: "Offer summary failed LeakGuard screening.",
          state: { ...merchant.state },
          leakReasons,
        };
      }
    }

    const u = Math.trunc(input.expectedUtility);
    const holdoutBucket = input.holdoutBucket !== undefined ? Math.trunc(input.holdoutBucket) : this.drawHoldoutBucket();
    if (!holdoutBucketValid(holdoutBucket)) {
      return {
        ok: false,
        code: "INVALID_HOLDOUT_BUCKET",
        reason: `Holdout bucket (${holdoutBucket}) must be in [0, 99].`,
        state: { ...merchant.state },
      };
    }

    if (!stage1OrganicAdmits(u)) {
      return {
        ok: false,
        code: "BELOW_ORGANIC_UTILITY_FLOOR",
        reason: `Expected organic utility E[U]=${u} is below the bid-blind Stage 1 floor of ${minOrganicUtility}.`,
        state: { ...merchant.state },
      };
    }

    // Each offer owns an independent single-slot formal DemandExchangeState starting from initial
    // (preserving merchantStatus) so concurrent offers per merchant never break single-slot invariants.
    const baseOfferState: DemandExchangeState = {
      ...initialDemandExchangeState,
      merchantStatus: merchant.state.merchantStatus,
    };

    const ev: DemandExchangeEvent = {
      type: "admitStage1",
      memberAge: ageCheck.age,
      expectedUtility: u,
      holdoutBucket,
    };
    if (!canAdmitStage1(baseOfferState, ageCheck.age, u, holdoutBucket) || !demandExchangeEnabled(baseOfferState, ev)) {
      return {
        ok: false,
        code: "STAGE1_NOT_ENABLED",
        reason: `Stage 1 admission not allowed for merchant '${input.merchantId}'.`,
        state: { ...merchant.state },
      };
    }

    // Re-admitting an existing offer id would replace a cleared or settled offer's formal state.
    if (input.offerId !== undefined && this.offers.has(input.offerId)) {
      return {
        ok: false,
        code: "DUPLICATE_OFFER_ID",
        reason: `Demand offer '${input.offerId}' already exists.`,
        state: { ...merchant.state },
      };
    }

    const nowMs = this.clock.now();
    const offerId = input.offerId ?? this.nextFreeId("dex_off", (id) => this.offers.has(id));
    let offerState = stepDemandExchange(baseOfferState, ev);
    const isPrimary = !this.primaryOfferByMerchant.has(merchant.merchantId) && canAdmitStage1(merchant.state, ageCheck.age, u, holdoutBucket);
    if (isPrimary) {
      merchant.state = stepDemandExchange(merchant.state, ev);
      this.primaryOfferByMerchant.set(merchant.merchantId, offerId);
    }

    let routedHoldoutOrganic = false;
    const isHoldout = inHoldoutCohort(holdoutBucket);
    if (isHoldout && input.autoRouteHoldout === true) {
      if (canRouteHoldoutOrganicOnly(offerState)) {
        offerState = stepDemandExchange(offerState, { type: "routeHoldoutOrganicOnly" });
      }
      if (isPrimary && canRouteHoldoutOrganicOnly(merchant.state)) {
        merchant.state = stepDemandExchange(merchant.state, { type: "routeHoldoutOrganicOnly" });
        this.primaryOfferByMerchant.delete(merchant.merchantId);
        this.drainPendingSettlements(merchant);
      } else if (!isPrimary) {
        merchant.state = { ...merchant.state, holdoutSkippedCount: merchant.state.holdoutSkippedCount + 1 };
      }
      merchant.holdoutRoutedCount += 1;
      routedHoldoutOrganic = true;
    }

    const offer: ManagedDemandOffer = {
      offerId,
      merchantId: merchant.merchantId,
      // The identity the age gate actually resolved (the action's subject, or the evidence's own
      // person when the action named none). Stage 2 binds its adult check to this recipient.
      ...(ageCheck.resolution.personId ? { memberId: ageCheck.resolution.personId } : {}),
      memberAge: ageCheck.age,
      expectedUtility: u,
      holdoutBucket,
      holdoutCohort: isHoldout,
      status: routedHoldoutOrganic ? "holdout_organic_only" : "stage1_admitted",
      clearedBidCents: 0,
      state: offerState,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.offers.set(offerId, offer);
    if (!routedHoldoutOrganic) {
      merchant.activeOfferIds.push(offerId);
    }
    merchant.updatedAtMs = nowMs;

    return {
      ok: true,
      state: { ...offerState },
      merchant: this.cloneMerchant(merchant),
      offer: this.cloneOffer(offer),
      routedHoldoutOrganic,
    };
  }

  private drainPendingSettlements(merchant: MerchantExchangeRecord): void {
    const queue = this.pendingSettlements.get(merchant.merchantId);
    if (!queue || queue.length === 0) return;
    while (queue.length > 0 && merchant.state.stage === "OfferIdle") {
      const next = queue.shift()!;
      if (!canAdmitStage1(merchant.state, next.memberAge, next.expectedUtility, next.holdoutBucket)) break;
      let s = stepDemandExchange(merchant.state, {
        type: "admitStage1",
        memberAge: next.memberAge,
        expectedUtility: next.expectedUtility,
        holdoutBucket: next.holdoutBucket,
      });
      if (!canDeliverOffer(s, next.memberAge, next.bidCents)) break;
      s = stepDemandExchange(s, { type: "deliverOffer", memberAge: next.memberAge, bidCents: next.bidCents });
      if (!canRecordOutcome(s, next.satisfied, next.disputed, next.simPct, next.actualPct)) break;
      s = stepDemandExchange(s, {
        type: "recordOutcome",
        satisfied: next.satisfied,
        disputed: next.disputed,
        simPct: next.simPct,
        actualPct: next.actualPct,
      });
      merchant.state = s;
    }
  }

  /** Explicitly route a Stage-1-admitted holdout offer organic-only (zero commercial fill). */
  routeHoldoutOrganicOnly(
    merchantIdOrOfferId: string,
    offerId?: string,
  ): DemandExchangeResult<{ merchant: MerchantExchangeRecord; offer?: ManagedDemandOffer }> {
    let merchant: MerchantExchangeRecord | undefined;
    let targetOffer: ManagedDemandOffer | undefined;

    if (offerId !== undefined) {
      merchant = this.merchants.get(merchantIdOrOfferId);
      if (!merchant) {
        return { ok: false, code: "MERCHANT_NOT_FOUND", reason: `Unknown merchant '${merchantIdOrOfferId}'.` };
      }
      targetOffer = this.offers.get(offerId);
      if (!targetOffer) {
        return {
          ok: false,
          code: "OFFER_NOT_FOUND",
          reason: `Unknown demand offer '${offerId}'.`,
          state: { ...merchant.state },
        };
      }
      if (targetOffer.merchantId !== merchant.merchantId) {
        return {
          ok: false,
          code: "OFFER_MERCHANT_MISMATCH",
          reason: `Demand offer '${targetOffer.offerId}' does not belong to merchant '${merchant.merchantId}'.`,
          state: { ...merchant.state },
        };
      }
    } else {
      const resolvedOffer = this.offers.get(merchantIdOrOfferId);
      merchant = resolvedOffer
        ? this.merchants.get(resolvedOffer.merchantId)
        : this.merchants.get(merchantIdOrOfferId);
      if (!merchant) {
        return { ok: false, code: "MERCHANT_NOT_FOUND", reason: `Unknown merchant/offer '${merchantIdOrOfferId}'.` };
      }
      targetOffer = resolvedOffer ?? this.findLatestMerchantOffer(merchant.merchantId, "stage1_admitted");
    }

    const targetState = targetOffer ? targetOffer.state : merchant.state;
    const ev: DemandExchangeEvent = { type: "routeHoldoutOrganicOnly" };

    if (!canRouteHoldoutOrganicOnly(targetState) || !demandExchangeEnabled(targetState, ev)) {
      return {
        ok: false,
        code: "NOT_IN_HOLDOUT_COHORT",
        reason: "Organic-only holdout routing applies only to Stage 1 offers in the 10% holdout cohort.",
        state: { ...targetState },
      };
    }

    const nextOfferState = stepDemandExchange(targetState, ev);
    const isPrimary = targetOffer && this.primaryOfferByMerchant.get(merchant.merchantId) === targetOffer.offerId;
    if (isPrimary && canRouteHoldoutOrganicOnly(merchant.state)) {
      merchant.state = stepDemandExchange(merchant.state, ev);
      this.primaryOfferByMerchant.delete(merchant.merchantId);
      this.drainPendingSettlements(merchant);
    } else {
      merchant.state = { ...merchant.state, holdoutSkippedCount: merchant.state.holdoutSkippedCount + 1 };
    }
    merchant.holdoutRoutedCount += 1;

    const nowMs = this.clock.now();
    if (targetOffer) {
      targetOffer.state = nextOfferState;
      targetOffer.status = "holdout_organic_only";
      targetOffer.updatedAtMs = nowMs;
      merchant.activeOfferIds = merchant.activeOfferIds.filter((id) => id !== targetOffer.offerId);
    }
    merchant.updatedAtMs = nowMs;

    return {
      ok: true,
      state: { ...nextOfferState },
      merchant: this.cloneMerchant(merchant),
      ...(targetOffer ? { offer: this.cloneOffer(targetOffer) } : {}),
    };
  }

  private findLatestMerchantOffer(
    merchantId: string,
    status: ManagedDemandOffer["status"],
  ): ManagedDemandOffer | undefined {
    const matches = [...this.offers.values()].filter((o) => o.merchantId === merchantId && o.status === status);
    return matches.at(-1);
  }

  deliverOffer(input: {
    offerId?: string;
    merchantId: string;
    memberId?: string;
    memberAge: number;
    ageEvidence?: AgeEvidence;
    bidCents: number;
    conciergeText: string;
  }): DemandExchangeResult<{ merchant: MerchantExchangeRecord; offer?: ManagedDemandOffer; clearedBidCents: number }> {
    const merchant = this.merchants.get(input.merchantId);
    if (!merchant) {
      return { ok: false, code: "MERCHANT_NOT_FOUND", reason: `Unknown merchant '${input.merchantId}'.` };
    }

    // Resolve the offer before the age gate: the adult check belongs to the recipient recorded on
    // the offer at Stage 1, not to whoever the Stage 2 caller names (or omits).
    const offer = input.offerId !== undefined
      ? this.offers.get(input.offerId)
      : this.findLatestMerchantOffer(merchant.merchantId, "stage1_admitted");
    if (!offer) {
      return {
        ok: false,
        code: "OFFER_NOT_FOUND",
        reason: input.offerId !== undefined
          ? `Unknown demand offer '${input.offerId}'.`
          : `No Stage 1 admitted demand offer found for merchant '${input.merchantId}'.`,
        state: { ...merchant.state },
      };
    }
    if (offer.merchantId !== merchant.merchantId) {
      return {
        ok: false,
        code: "OFFER_MERCHANT_MISMATCH",
        reason: `Demand offer '${offer.offerId}' does not belong to merchant '${input.merchantId}'.`,
        state: { ...merchant.state },
      };
    }
    const callerMemberId = input.memberId?.trim() || undefined;
    if (offer?.memberId && callerMemberId && callerMemberId !== offer.memberId) {
      return {
        ok: false,
        code: "OFFER_RECIPIENT_MISMATCH",
        reason: `Demand offer '${offer.offerId}' was admitted for a different recipient.`,
        state: { ...offer.state },
      };
    }

    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: offer?.memberId ?? callerMemberId, statedAge: input.memberAge },
      input.ageEvidence,
      "Demand Exchange Stage 2",
    );
    if (!ageCheck.ok) {
      return {
        ok: false,
        code: ageCheck.code,
        reason: ageCheck.reason,
        state: { ...merchant.state },
      };
    }

    if (merchant.state.merchantStatus === "MerchantQuarantined") {
      return {
        ok: false,
        code: "MERCHANT_QUARANTINED",
        reason: `Merchant '${input.merchantId}' is auto-quarantined and cannot deliver commercial fills.`,
        state: { ...merchant.state },
      };
    }

    const leakReasons = this.leakGuard.check(input.conciergeText);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Outbound concierge offer text failed LeakGuard screening.",
        state: { ...merchant.state },
        leakReasons,
      };
    }

    const targetState = offer ? offer.state : merchant.state;

    if (targetState.holdoutCohort) {
      return {
        ok: false,
        code: "HOLDOUT_COHORT_BLOCKED",
        reason: "10% permanent organic holdout cohort cannot receive commercial Stage 2 fill; route organic-only.",
        state: { ...targetState },
      };
    }

    const bidCents = Math.trunc(input.bidCents);
    if (!Number.isSafeInteger(bidCents)) {
      return {
        ok: false,
        code: "STAGE2_DELIVERY_BLOCKED",
        reason: "Stage 2 bid must be a finite whole number of cents.",
        state: { ...targetState },
      };
    }
    const ev: DemandExchangeEvent = { type: "deliverOffer", memberAge: ageCheck.age, bidCents };
    if (!canDeliverOffer(targetState, ageCheck.age, bidCents) || !demandExchangeEnabled(targetState, ev)) {
      return {
        ok: false,
        code: "STAGE2_DELIVERY_BLOCKED",
        reason: "Stage 2 delivery requires an active merchant, Stage 1 organic admission, non-holdout adult recipient, and non-negative bid.",
        state: { ...targetState },
      };
    }

    const nextOfferState = stepDemandExchange(targetState, ev);
    const isPrimary = offer && this.primaryOfferByMerchant.get(merchant.merchantId) === offer.offerId;
    if (isPrimary && canDeliverOffer(merchant.state, ageCheck.age, bidCents)) {
      merchant.state = stepDemandExchange(merchant.state, ev);
    }

    const counts = this.merchantCounts.get(merchant.merchantId) ?? { delivered: 0, rated: 0, satisfied: 0, disputed: 0 };
    counts.delivered += 1;
    this.merchantCounts.set(merchant.merchantId, counts);

    const nowMs = this.clock.now();
    if (offer) {
      offer.state = nextOfferState;
      offer.status = "delivered";
      offer.clearedBidCents = bidCents;
      offer.updatedAtMs = nowMs;
    }
    merchant.totalBidsClearedCents += bidCents;
    merchant.updatedAtMs = nowMs;

    return {
      ok: true,
      state: { ...nextOfferState },
      merchant: this.cloneMerchant(merchant),
      ...(offer ? { offer: this.cloneOffer(offer) } : {}),
      clearedBidCents: bidCents,
    };
  }

  recordOutcome(input: {
    offerId?: string;
    merchantId: string;
    satisfied: boolean;
    disputed: boolean;
    simPct: number;
    actualPct: number;
  }): DemandExchangeResult<{ merchant: MerchantExchangeRecord; offer?: ManagedDemandOffer; quarantined: boolean; calibrationDriftPct: number }> {
    const merchant = this.merchants.get(input.merchantId);
    if (!merchant) {
      return { ok: false, code: "MERCHANT_NOT_FOUND", reason: `Unknown merchant '${input.merchantId}'.` };
    }

    const offer = input.offerId
      ? this.offers.get(input.offerId)
      : this.findLatestMerchantOffer(merchant.merchantId, "delivered");
    if (offer && offer.merchantId !== merchant.merchantId) {
      return {
        ok: false,
        code: "OFFER_MERCHANT_MISMATCH",
        reason: `Offer '${offer.offerId}' belongs to merchant '${offer.merchantId}', not '${merchant.merchantId}'.`,
        state: { ...offer.state },
      };
    }
    const targetState = offer ? offer.state : merchant.state;

    const simPct = Math.trunc(input.simPct);
    const actualPct = Math.trunc(input.actualPct);
    const ev: DemandExchangeEvent = {
      type: "recordOutcome",
      satisfied: input.satisfied,
      disputed: input.disputed,
      simPct,
      actualPct,
    };

    if (!canRecordOutcome(targetState, input.satisfied, input.disputed, simPct, actualPct) || !demandExchangeEnabled(targetState, ev)) {
      return {
        ok: false,
        code: "OUTCOME_NOT_ALLOWED",
        reason: "Outcome recording requires OfferDelivered stage and percentages in [0, 100].",
        state: { ...targetState },
      };
    }

    const nextOfferState = stepDemandExchange(targetState, ev);
    const isPrimary = offer && this.primaryOfferByMerchant.get(merchant.merchantId) === offer.offerId;
    if (isPrimary && canRecordOutcome(merchant.state, input.satisfied, input.disputed, simPct, actualPct)) {
      merchant.state = stepDemandExchange(merchant.state, ev);
      this.primaryOfferByMerchant.delete(merchant.merchantId);
      this.drainPendingSettlements(merchant);
    } else if (offer) {
      const q = this.pendingSettlements.get(merchant.merchantId) ?? [];
      q.push({
        memberAge: offer.memberAge,
        expectedUtility: offer.expectedUtility,
        holdoutBucket: offer.holdoutBucket,
        bidCents: offer.clearedBidCents,
        satisfied: input.satisfied,
        disputed: input.disputed,
        simPct,
        actualPct,
      });
      this.pendingSettlements.set(merchant.merchantId, q);
      this.drainPendingSettlements(merchant);
    }

    const counts = this.merchantCounts.get(merchant.merchantId) ?? { delivered: 1, rated: 0, satisfied: 0, disputed: 0 };
    counts.rated += 1;
    if (input.satisfied) counts.satisfied += 1;
    if (input.disputed) counts.disputed += 1;
    this.merchantCounts.set(merchant.merchantId, counts);
    if (merchantBreachesQuality(counts.delivered, counts.rated, counts.satisfied, counts.disputed)) {
      merchant.state = { ...merchant.state, merchantStatus: "MerchantQuarantined" };
    }

    const driftPct = absPercentDiff(simPct, actualPct);
    const nowMs = this.clock.now();
    if (offer) {
      offer.state = nextOfferState;
      offer.status = "outcome_recorded";
      offer.updatedAtMs = nowMs;
      merchant.activeOfferIds = merchant.activeOfferIds.filter((id) => id !== offer.offerId);
    }
    merchant.calibrationSamples.push({
      merchantId: merchant.merchantId,
      ...(offer ? { offerId: offer.offerId } : {}),
      simExpectedPct: simPct,
      actualResponsePct: actualPct,
      driftPct,
      satisfied: input.satisfied,
      disputed: input.disputed,
      atMs: nowMs,
    });
    merchant.updatedAtMs = nowMs;

    return {
      ok: true,
      state: { ...merchant.state },
      merchant: this.cloneMerchant(merchant),
      ...(offer ? { offer: this.cloneOffer(offer) } : {}),
      quarantined: merchant.state.merchantStatus === "MerchantQuarantined",
      calibrationDriftPct: driftPct,
    };
  }

  getCalibrationSummary(merchantId?: string): {
    sampleCount: number;
    meanAbsDriftPct: number;
    maxDriftPct: number;
  } {
    const samples = merchantId
      ? (this.merchants.get(merchantId)?.calibrationSamples ?? [])
      : [...this.merchants.values()].flatMap((m) => m.calibrationSamples);
    if (samples.length === 0) {
      return { sampleCount: 0, meanAbsDriftPct: 0, maxDriftPct: 0 };
    }
    let total = 0;
    let maxDriftPct = 0;
    for (const s of samples) {
      total += s.driftPct;
      if (s.driftPct > maxDriftPct) maxDriftPct = s.driftPct;
    }
    return {
      sampleCount: samples.length,
      meanAbsDriftPct: Math.round((total / samples.length) * 100) / 100,
      maxDriftPct,
    };
  }

  /**
   * Indexes an unpaid organic local candidate (public venue, member-vouched pro, or open
   * municipal catalog). Accepts zero commercial bid, commission, or settlement fields so Stage 1
   * retrieval stays structurally free of paid-inclusion filters.
   */
  indexOrganicCandidate(input: {
    candidateId?: string;
    city: string;
    category: string;
    name: string;
    sourceKind: OrganicSourceKind;
    summary: string;
    merchantId?: string;
    organicQualityScore: number;
    tags?: readonly string[];
  }): DemandExchangeActionResult<{ entry: OrganicLocalIndexEntry }> {
    const city = input.city.trim();
    const category = input.category.trim();
    const name = input.name.trim();
    const summary = input.summary.trim();
    if (!city || !category || !name || !summary) {
      return {
        ok: false,
        code: "INVALID_ORGANIC_ENTRY",
        reason: "Organic local index entries require non-empty city, category, name, and summary.",
      };
    }

    const score = Math.trunc(input.organicQualityScore);
    if (!Number.isSafeInteger(score) || score < 0 || score > 100) {
      return {
        ok: false,
        code: "INVALID_ORGANIC_QUALITY",
        reason: `Organic quality score (${input.organicQualityScore}) must be an integer in [0, 100].`,
      };
    }

    const tags = (input.tags ?? []).map((t) => t.trim()).filter((t) => t.length > 0);
    const leakText = [name, summary, ...tags].join(" | ");
    const leakReasons = this.leakGuard.check(leakText);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Organic local index entry failed LeakGuard screening.",
        leakReasons,
      };
    }

    const explicitId = input.candidateId !== undefined ? input.candidateId.trim() : undefined;
    if (explicitId !== undefined && explicitId.length === 0) {
      return {
        ok: false,
        code: "INVALID_CANDIDATE_ID",
        reason: "Candidate id must be non-empty when provided.",
      };
    }
    if (explicitId !== undefined && this.organicIndex.has(explicitId)) {
      return {
        ok: false,
        code: "DUPLICATE_CANDIDATE_ID",
        reason: `Organic candidate '${explicitId}' is already indexed.`,
      };
    }

    const candidateId = explicitId ?? this.nextFreeId("org_cand", (id) => this.organicIndex.has(id));
    const entry: OrganicLocalIndexEntry = {
      candidateId,
      city,
      category,
      name,
      sourceKind: input.sourceKind,
      summary,
      ...(input.merchantId?.trim() ? { merchantId: input.merchantId.trim() } : {}),
      organicQualityScore: score,
      tags,
      createdAtMs: this.clock.now(),
    };
    this.organicIndex.set(candidateId, entry);
    return { ok: true, entry: { ...entry, tags: [...entry.tags] } };
  }

  listOrganicIndex(filter?: { city?: string; category?: string }): OrganicLocalIndexEntry[] {
    const cityNorm = filter?.city?.trim().toLowerCase();
    const catNorm = filter?.category?.trim().toLowerCase();
    return [...this.organicIndex.values()]
      .filter((e) => {
        if (cityNorm && e.city.toLowerCase() !== cityNorm) return false;
        if (catNorm && e.category.toLowerCase() !== catNorm) return false;
        return true;
      })
      .sort((a, b) => a.candidateId.localeCompare(b.candidateId))
      .map((e) => ({ ...e, tags: [...e.tags] }));
  }

  /**
   * Registers or updates passive post-selection settlement terms for a candidate that ALREADY
   * exists in the unpaid organic local index. Paid merchants cannot buy inclusion into Stage 1,
   * and changing commission rates never mutates Stage 1 retrieval or Stage 2 ranking.
   */
  registerSettlementContract(input: {
    candidateId: string;
    merchantId: string;
    rail: PassiveSettlementRail;
    rateBps?: number;
    fixedCents?: number;
    antiBriberyTosAccepted: boolean;
  }): DemandExchangeActionResult<{ contract: CommercialSettlementContract }> {
    const candidate = this.organicIndex.get(input.candidateId.trim());
    if (!candidate) {
      return {
        ok: false,
        code: "CANDIDATE_NOT_IN_ORGANIC_INDEX",
        reason: `Candidate '${input.candidateId}' is not in the unpaid organic local index; paid inclusion is prohibited.`,
      };
    }
    const merchant = this.merchants.get(input.merchantId.trim());
    if (!merchant) {
      return {
        ok: false,
        code: "MERCHANT_NOT_FOUND",
        reason: `Unknown merchant '${input.merchantId}'.`,
      };
    }
    if (!input.antiBriberyTosAccepted) {
      return {
        ok: false,
        code: "ANTI_BRIBERY_TOS_REQUIRED",
        reason: "Merchant must accept the anti-bribery TOS clause before registering passive settlement terms.",
      };
    }

    const rateBps = Math.trunc(input.rateBps ?? 0);
    const fixedCents = Math.trunc(input.fixedCents ?? 0);
    if (
      !Number.isSafeInteger(rateBps) ||
      !Number.isSafeInteger(fixedCents) ||
      !passiveSettlementRateValid(input.rail, rateBps, fixedCents)
    ) {
      return {
        ok: false,
        code: "INVALID_SETTLEMENT_RATE",
        reason: `Settlement terms (rail=${input.rail}, rateBps=${rateBps}, fixedCents=${fixedCents}) violate bounded rail limits.`,
      };
    }

    const contract: CommercialSettlementContract = {
      candidateId: candidate.candidateId,
      merchantId: merchant.merchantId,
      rail: input.rail,
      rateBps,
      fixedCents,
      antiBriberyTosAccepted: true,
      updatedAtMs: this.clock.now(),
    };
    this.settlementContracts.set(candidate.candidateId, contract);
    return { ok: true, contract: { ...contract } };
  }

  getSettlementContract(candidateId: string): CommercialSettlementContract | undefined {
    const c = this.settlementContracts.get(candidateId.trim());
    return c ? { ...c } : undefined;
  }

  /**
   * Stage 1 organic-first bid-blind candidate retrieval.
   * Pulls strictly from the unpaid organic local index with zero commercial filter or payment
   * metadata; keeps only candidates clearing the bid-blind `stage1OrganicAdmits` floor (>= 78).
   */
  retrieveStage1Candidates(input: {
    city: string;
    category?: string;
    utilityScorer?: (entry: Readonly<OrganicLocalIndexEntry>) => number;
  }): Stage1CandidateDto[] {
    const entries = this.listOrganicIndex({ city: input.city, category: input.category });
    const admitted: Stage1CandidateDto[] = [];
    for (const entry of entries) {
      const frozenEntry = Object.freeze({ ...entry, tags: Object.freeze([...entry.tags]) });
      const rawUtility = input.utilityScorer ? input.utilityScorer(frozenEntry) : entry.organicQualityScore;
      const expectedUtility = Math.trunc(rawUtility);
      if (!Number.isSafeInteger(expectedUtility) || !stage1OrganicAdmits(expectedUtility)) continue;
      admitted.push({
        candidateId: entry.candidateId,
        city: entry.city,
        category: entry.category,
        name: entry.name,
        sourceKind: entry.sourceKind,
        summary: entry.summary,
        expectedUtility,
        // Payment-blind: Stage 1/2 NEVER reads commission rate, fixed fee, or rail.
        isMonetized: this.settlementContracts.has(entry.candidateId),
      });
    }
    return admitted;
  }

  /**
   * Stage 2 bid-blind ranking with deterministic organic tie-breaking.
   * Ranks Stage 1 candidates solely on predicted member utility via generated `stage2PrefersFirst`:
   * commission rates are never read, and exact utility ties always select the unpaid organic option.
   */
  rankStage2Candidates(input: {
    selectionId?: string;
    city: string;
    category?: string;
    memberId?: string;
    memberAge: number;
    ageEvidence?: AgeEvidence;
    explicitAdultOptIn?: boolean;
    holdoutBucket?: number;
    utilityScorer?: (entry: Readonly<OrganicLocalIndexEntry>) => number;
  }): DemandExchangeActionResult<{
    selection: RankedSelectionRecord;
    stage1Candidates: Stage1CandidateDto[];
    rankedCandidates: Stage1CandidateDto[];
  }> {
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: input.memberId, statedAge: input.memberAge },
      input.ageEvidence,
      "Demand Exchange Stage 2 Ranking",
    );
    if (!ageCheck.ok) {
      return { ok: false, code: ageCheck.code, reason: ageCheck.reason };
    }

    const holdoutBucket =
      input.holdoutBucket !== undefined ? Math.trunc(input.holdoutBucket) : this.drawHoldoutBucket();
    if (!holdoutBucketValid(holdoutBucket)) {
      return {
        ok: false,
        code: "INVALID_HOLDOUT_BUCKET",
        reason: `Holdout bucket (${holdoutBucket}) must be in [0, 99].`,
      };
    }

    const explicitSelectionId = input.selectionId !== undefined ? input.selectionId.trim() : undefined;
    if (explicitSelectionId !== undefined && explicitSelectionId.length === 0) {
      return {
        ok: false,
        code: "INVALID_SELECTION_ID",
        reason: "Selection id must be non-empty when provided.",
      };
    }
    if (explicitSelectionId !== undefined && this.selections.has(explicitSelectionId)) {
      return {
        ok: false,
        code: "DUPLICATE_SELECTION_ID",
        reason: `Selection '${explicitSelectionId}' already exists.`,
      };
    }

    const stage1Candidates = this.retrieveStage1Candidates({
      city: input.city,
      category: input.category,
      utilityScorer: input.utilityScorer,
    });

    const rankedCandidates = [...stage1Candidates].sort((a, b) => {
      if (stage2PrefersFirst(a.expectedUtility, a.isMonetized, b.expectedUtility, b.isMonetized)) {
        return -1;
      }
      if (stage2PrefersFirst(b.expectedUtility, b.isMonetized, a.expectedUtility, a.isMonetized)) {
        return 1;
      }
      return a.candidateId.localeCompare(b.candidateId);
    });

    const selectionId = explicitSelectionId ?? this.nextFreeId("dex_sel", (id) => this.selections.has(id));
    const selectedCandidate = rankedCandidates[0] ? { ...rankedCandidates[0] } : undefined;
    const selection: RankedSelectionRecord = {
      selectionId,
      city: input.city.trim(),
      ...(input.category?.trim() ? { category: input.category.trim() } : {}),
      ...(ageCheck.resolution.personId ? { memberId: ageCheck.resolution.personId } : {}),
      memberAge: ageCheck.age,
      explicitAdultOptIn: input.explicitAdultOptIn === true,
      holdoutBucket,
      holdoutCohort: inHoldoutCohort(holdoutBucket),
      rankingCompleted: true,
      stage1CandidateIds: stage1Candidates.map((c) => c.candidateId),
      rankedCandidateIds: rankedCandidates.map((c) => c.candidateId),
      ...(selectedCandidate ? { selectedCandidate } : {}),
      settled: false,
      createdAtMs: this.clock.now(),
    };
    this.selections.set(selectionId, selection);

    return {
      ok: true,
      selection: {
        ...selection,
        stage1CandidateIds: [...selection.stage1CandidateIds],
        rankedCandidateIds: [...selection.rankedCandidateIds],
        ...(selection.selectedCandidate ? { selectedCandidate: { ...selection.selectedCandidate } } : {}),
      },
      stage1Candidates: stage1Candidates.map((c) => ({ ...c })),
      rankedCandidates: rankedCandidates.map((c) => ({ ...c })),
    };
  }

  getSelection(selectionId: string): RankedSelectionRecord | undefined {
    const s = this.selections.get(selectionId.trim());
    if (!s) return undefined;
    return {
      ...s,
      stage1CandidateIds: [...s.stage1CandidateIds],
      rankedCandidateIds: [...s.rankedCandidateIds],
      ...(s.selectedCandidate ? { selectedCandidate: { ...s.selectedCandidate } } : {}),
    };
  }

  listPassiveSettlements(): readonly PassiveSettlementRecord[] {
    return this.passiveSettlements.map((s) => ({ ...s }));
  }

  /**
   * Passive post-selection settlement resolver.
   * Executes ONLY after Stage 2 ranking completes (`selection.rankingCompleted === true`).
   * Supports Stripe Connect escrow (3%-5%), partner booking covers ($1.00-$1.50), and disclosed
   * affiliate referrals (4%-12%), booking net revenue directly into `TreasuryEngine`.
   */
  resolvePassiveSettlement(input: {
    selectionId: string;
    transactionAmountCents: number;
    explicitAdultOptIn?: boolean;
    memberAge?: number;
    ageEvidence?: AgeEvidence;
    disclosureLabel?: string;
    activeMau?: number;
    treasury?: TreasuryEngine;
  }): DemandExchangeActionResult<{
    settled: boolean;
    reasonCode: string;
    netRevenueCents: number;
    disclosureLabel: string | null;
    settlement?: PassiveSettlementRecord;
  }> {
    const selection = this.selections.get(input.selectionId.trim());
    if (!selection) {
      return {
        ok: false,
        code: "RANKING_NOT_COMPLETED",
        reason: `Selection '${input.selectionId}' does not exist; passive settlement runs only after Stage 2 ranking completes.`,
      };
    }
    if (selection.settled) {
      return {
        ok: false,
        code: "ALREADY_SETTLED",
        reason: `Selection '${input.selectionId}' has already been settled.`,
      };
    }

    const txCents = Math.trunc(input.transactionAmountCents);
    if (!Number.isSafeInteger(txCents) || txCents < 0) {
      return {
        ok: false,
        code: "INVALID_TRANSACTION_AMOUNT",
        reason: "Transaction amount must be a non-negative whole number of cents.",
      };
    }

    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: selection.memberId, statedAge: input.memberAge ?? selection.memberAge },
      input.ageEvidence,
      "Demand Exchange Passive Settlement",
    );
    if (!ageCheck.ok) {
      return { ok: false, code: ageCheck.code, reason: ageCheck.reason };
    }

    if (!selection.selectedCandidate) {
      return {
        ok: true,
        settled: false,
        reasonCode: "NO_CANDIDATE_SELECTED",
        netRevenueCents: 0,
        disclosureLabel: null,
      };
    }

    const contract = this.settlementContracts.get(selection.selectedCandidate.candidateId);
    if (!contract) {
      return {
        ok: true,
        settled: false,
        reasonCode: "UNMONETIZED_ORGANIC_WINNER",
        netRevenueCents: 0,
        disclosureLabel: null,
      };
    }

    if (selection.holdoutCohort) {
      return {
        ok: false,
        code: "HOLDOUT_COHORT_BLOCKED",
        reason: "10% permanent unmonetized holdout sessions never execute passive commercial settlement.",
      };
    }

    const explicitOptIn = input.explicitAdultOptIn ?? selection.explicitAdultOptIn;
    if (!explicitOptIn) {
      return {
        ok: false,
        code: "OPT_IN_REQUIRED",
        reason: "Explicit adult opt-in is required before passive referral settlement.",
      };
    }

    const merchant = this.merchants.get(contract.merchantId);
    if (!merchant) {
      return {
        ok: false,
        code: "MERCHANT_NOT_FOUND",
        reason: `Settlement merchant '${contract.merchantId}' is not registered.`,
      };
    }
    if (merchant.state.merchantStatus === "MerchantQuarantined") {
      return {
        ok: false,
        code: "MERCHANT_QUARANTINED",
        reason: `Merchant '${contract.merchantId}' is quarantined and blocked from passive settlement.`,
      };
    }

    const disclosureLabel = (input.disclosureLabel ?? DEFAULT_REFERRAL_DISCLOSURE_LABEL).trim();
    const disclosureLower = disclosureLabel.toLowerCase();
    const disclosedReferral =
      disclosureLabel.length > 0 &&
      disclosureLower.includes("disclosed") &&
      disclosureLower.includes("opt-in") &&
      disclosureLower.includes("referral");
    if (!disclosedReferral) {
      return {
        ok: false,
        code: "DISCLOSURE_REQUIRED",
        reason: "Monetized passive settlement requires an explicit disclosed opt-in referral label.",
      };
    }
    const leakReasons = this.leakGuard.check(disclosureLabel);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Referral disclosure label failed LeakGuard screening.",
        leakReasons,
      };
    }

    if (
      !passiveSettlementAllowed(
        ageCheck.age,
        explicitOptIn,
        selection.holdoutCohort,
        selection.rankingCompleted,
        merchant.state.merchantStatus,
        disclosedReferral,
        contract.rail,
        contract.rateBps,
        contract.fixedCents,
      )
    ) {
      return {
        ok: false,
        code: "PASSIVE_SETTLEMENT_BLOCKED",
        reason: "Passive settlement rejected by corpDemandExchange formal policy.",
      };
    }

    const netRevenueCents = passiveSettlementFeeCents(contract.rail, txCents, contract.rateBps, contract.fixedCents);
    const targetTreasury = input.treasury ?? this.treasury;
    let bookedToTreasury = false;
    let treasuryCashAfterCents: number | undefined;
    if (targetTreasury && netRevenueCents > 0) {
      const activeMau = Math.max(0, Math.trunc(input.activeMau ?? targetTreasury.getState().mauCount));
      const booked = targetTreasury.meterCashflow(netRevenueCents, 0, activeMau);
      if (!booked.ok) {
        return {
          ok: false,
          code: "TREASURY_BOOKING_FAILED",
          reason: `Treasury booking failed (${booked.code}): ${booked.reason}`,
        };
      }
      bookedToTreasury = true;
      treasuryCashAfterCents = booked.state.cashCents;
    }

    const settlement: PassiveSettlementRecord = {
      settlementId: this.nextId("dex_set"),
      selectionId: selection.selectionId,
      candidateId: contract.candidateId,
      merchantId: contract.merchantId,
      rail: contract.rail,
      rateBps: contract.rateBps,
      fixedCents: contract.fixedCents,
      transactionAmountCents: txCents,
      netRevenueCents,
      disclosureLabel,
      bookedToTreasury,
      ...(treasuryCashAfterCents !== undefined ? { treasuryCashAfterCents } : {}),
      settledAtMs: this.clock.now(),
    };
    selection.settled = true;
    this.passiveSettlements.push(settlement);

    return {
      ok: true,
      settled: true,
      reasonCode: "SETTLED",
      netRevenueCents,
      disclosureLabel,
      settlement: { ...settlement },
    };
  }

  /**
   * Records a post-outcome observation for either the permanent 10% unmonetized holdout arm or
   * the monetized arm, combining private post-outcome ratings with behavioral ground truth
   * (repeat visits, disputes/refunds, mute/block actions) to defeat Goodhart gaming.
   */
  recordReliabilityObservation(
    input: ReliabilityObservationInput,
  ): DemandExchangeActionResult<{ observation: ReliabilityObservation }> {
    const predicted = Math.trunc(input.predictedUtilityPct);
    const rating = Math.trunc(input.privateRatingPct);
    if (!Number.isSafeInteger(predicted) || predicted < 0 || predicted > 100) {
      return {
        ok: false,
        code: "INVALID_PREDICTED_UTILITY",
        reason: `Predicted utility (${input.predictedUtilityPct}) must be an integer in [0, 100].`,
      };
    }
    if (!Number.isSafeInteger(rating) || rating < 0 || rating > 100) {
      return {
        ok: false,
        code: "INVALID_PRIVATE_RATING",
        reason: `Private rating (${input.privateRatingPct}) must be an integer in [0, 100].`,
      };
    }

    const repeatVisit = input.repeatVisit === true;
    const disputed = input.disputed === true;
    const mutedOrBlocked = input.mutedOrBlocked === true;

    let behavioralUtilityPct = rating;
    if (disputed) {
      behavioralUtilityPct = Math.min(behavioralUtilityPct, Math.max(0, behavioralUtilityPct - 40), 35);
    }
    if (mutedOrBlocked) {
      behavioralUtilityPct = Math.max(0, behavioralUtilityPct - 30);
    }
    if (repeatVisit && !disputed && !mutedOrBlocked) {
      behavioralUtilityPct = Math.min(100, behavioralUtilityPct + 5);
    }

    const observation: ReliabilityObservation = {
      arm: input.arm,
      predictedUtilityPct: predicted,
      privateRatingPct: rating,
      behavioralUtilityPct,
      repeatVisit,
      disputed,
      mutedOrBlocked,
      ...(input.merchantId ? { merchantId: input.merchantId } : {}),
      atMs: this.clock.now(),
    };
    this.reliabilityObservations.push(observation);
    return { ok: true, observation: { ...observation } };
  }

  /**
   * Evaluates holdout-vs-monetized reliability diagrams and applies the formal
   * `rolloutExpansionAllowed` gate, blocking rollout expansion whenever holdout shows utility
   * degradation, sample counts are below floor, or calibration drift exceeds the ceiling.
   */
  evaluateReliabilityRolloutGate(): ReliabilityRolloutEvaluation {
    const holdoutObs = this.reliabilityObservations.filter((o) => o.arm === "holdout");
    const monetizedObs = this.reliabilityObservations.filter((o) => o.arm === "monetized");

    const meanOf = (values: readonly number[]): number =>
      values.length === 0 ? 0 : Math.round(values.reduce((acc, v) => acc + v, 0) / values.length);

    const holdoutSamples = holdoutObs.length;
    const monetizedSamples = monetizedObs.length;
    const holdoutMeanUtilityPct = meanOf(holdoutObs.map((o) => o.behavioralUtilityPct));
    const monetizedMeanUtilityPct = meanOf(monetizedObs.map((o) => o.behavioralUtilityPct));

    const binDefs: ReadonlyArray<{ label: string; minUtilityPct: number; maxUtilityPct: number }> = [
      { label: "78-84", minUtilityPct: 78, maxUtilityPct: 84 },
      { label: "85-91", minUtilityPct: 85, maxUtilityPct: 91 },
      { label: "92-100", minUtilityPct: 92, maxUtilityPct: 100 },
    ];

    let maxBinCalibrationErrorPct = 0;
    const bins: ReliabilityDiagramBin[] = binDefs.map((def) => {
      const hBin = holdoutObs.filter(
        (o) => o.predictedUtilityPct >= def.minUtilityPct && o.predictedUtilityPct <= def.maxUtilityPct,
      );
      const mBin = monetizedObs.filter(
        (o) => o.predictedUtilityPct >= def.minUtilityPct && o.predictedUtilityPct <= def.maxUtilityPct,
      );
      const hPred = meanOf(hBin.map((o) => o.predictedUtilityPct));
      const hAct = meanOf(hBin.map((o) => o.behavioralUtilityPct));
      const hErr = hBin.length > 0 ? absPercentDiff(hPred, hAct) : 0;

      const mPred = meanOf(mBin.map((o) => o.predictedUtilityPct));
      const mAct = meanOf(mBin.map((o) => o.behavioralUtilityPct));
      const mErr = mBin.length > 0 ? absPercentDiff(mPred, mAct) : 0;

      if (mBin.length > 0 && mErr > maxBinCalibrationErrorPct) {
        maxBinCalibrationErrorPct = mErr;
      }
      return {
        label: def.label,
        minUtilityPct: def.minUtilityPct,
        maxUtilityPct: def.maxUtilityPct,
        holdoutCount: hBin.length,
        holdoutMeanPredictedPct: hPred,
        holdoutMeanActualPct: hAct,
        holdoutCalibrationErrorPct: hErr,
        monetizedCount: mBin.length,
        monetizedMeanPredictedPct: mPred,
        monetizedMeanActualPct: mAct,
        monetizedCalibrationErrorPct: mErr,
      };
    });

    const allowed = rolloutExpansionAllowed(
      holdoutSamples,
      monetizedSamples,
      holdoutMeanUtilityPct,
      monetizedMeanUtilityPct,
      maxBinCalibrationErrorPct,
    );

    const blockReasons: string[] = [];
    if (holdoutSamples < minReliabilityHoldoutSamples) blockReasons.push("INSUFFICIENT_HOLDOUT_SAMPLES");
    if (monetizedSamples < minReliabilityHoldoutSamples) blockReasons.push("INSUFFICIENT_MONETIZED_SAMPLES");
    if (holdoutSamples > 0 && monetizedSamples > 0 && monetizedMeanUtilityPct < holdoutMeanUtilityPct) {
      blockReasons.push("HOLDOUT_UTILITY_DEGRADATION");
    }
    if (maxBinCalibrationErrorPct > maxReliabilityCalibrationErrorPct) {
      blockReasons.push("CALIBRATION_ERROR_EXCEEDED");
    }

    return {
      rolloutExpansionAllowed: allowed,
      blockReasons,
      holdoutSamples,
      monetizedSamples,
      holdoutMeanUtilityPct,
      monetizedMeanUtilityPct,
      utilityDeltaPct: monetizedMeanUtilityPct - holdoutMeanUtilityPct,
      maxBinCalibrationErrorPct,
      bins,
      evaluatedAtMs: this.clock.now(),
    };
  }
}

/** Env-bound client for `/mock/corp/demand-exchange/*` (`CORP_DEMAND_EXCHANGE_BASE_URL`). */
export class DemandExchangeHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  admitStage1(
    payload: { slotKey?: string; expectedUtility: number; bidCents?: number },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("demand_exchange", this.opts, "POST", "/admissions", payload, reqOpts);
  }

  listAdmissions(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("demand_exchange", this.opts, "GET", "/admissions", undefined, pagination);
  }

  createFill(
    payload: {
      admissionId: string;
      sponsorId: string;
      memberId?: string;
      memberAge?: number;
      holdoutBucket?: number;
      bidCents: number;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("demand_exchange", this.opts, "POST", "/fills", payload, reqOpts);
  }

  listFills(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("demand_exchange", this.opts, "GET", "/fills", undefined, pagination);
  }

  recordOutcome(
    payload: { fillId: string; actualUtility: number; satisfactionRate: number; disputed: boolean },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("demand_exchange", this.opts, "POST", "/outcomes", payload, reqOpts);
  }

  getCalibration(): Promise<CorpHttpResponse> {
    return corpServiceRequest("demand_exchange", this.opts, "GET", "/calibration");
  }

  getSponsorHealth(sponsorId: string): Promise<CorpHttpResponse> {
    return corpServiceRequest("demand_exchange", this.opts, "GET", `/sponsors/${encodeURIComponent(sponsorId)}`);
  }
}
