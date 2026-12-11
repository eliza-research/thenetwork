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
  maxMerchantDisputePct,
  merchantBreachesQuality,
  minMerchantSatisfactionPct,
  minOrganicUtility,
  organicHoldoutPct,
  stage1DecisionWithBid,
  stage1OrganicAdmits,
  step as stepDemandExchange,
  type DemandExchangeState,
  type Event as DemandExchangeEvent,
  type MerchantStatus,
  type OfferStage,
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

export {
  absPercentDiff,
  demandExchangeInv,
  holdoutBucketValid,
  inHoldoutCohort,
  maxMerchantDisputePct,
  merchantBreachesQuality,
  minMerchantSatisfactionPct,
  minOrganicUtility,
  organicHoldoutPct,
  stage1DecisionWithBid,
  stage1OrganicAdmits,
  type DemandExchangeEvent,
  type DemandExchangeState,
  type MerchantStatus,
  type OfferStage,
};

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
}

export type DemandExchangeResult<T> =
  | ({ ok: true; state: DemandExchangeState } & T)
  | { ok: false; code: string; reason: string; state?: DemandExchangeState; leakReasons?: readonly string[] };

export class DemandExchangeEngine {
  private readonly clock: Clock;
  private readonly rng: Rng;
  private readonly ageAuthority: AgeAuthority;
  private readonly leakGuard: LeakGuard;
  private readonly merchants = new Map<string, MerchantExchangeRecord>();
  private readonly offers = new Map<string, ManagedDemandOffer>();
  private readonly primaryOfferByMerchant = new Map<string, string>();
  private readonly pendingSettlements = new Map<string, PendingMerchantSettlement[]>();
  private readonly merchantCounts = new Map<string, { delivered: number; rated: number; satisfied: number; disputed: number }>();
  private seq = 0;

  constructor(opts: DemandExchangeEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.rng = opts.rng ?? new Rng("corp-demand-exchange");
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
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
      calibrationSamples: [...r.calibrationSamples],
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
    const resolvedOffer = offerId ? this.offers.get(offerId) : this.offers.get(merchantIdOrOfferId);
    const merchant = resolvedOffer
      ? this.merchants.get(resolvedOffer.merchantId)
      : this.merchants.get(merchantIdOrOfferId);
    if (!merchant) {
      return { ok: false, code: "MERCHANT_NOT_FOUND", reason: `Unknown merchant/offer '${merchantIdOrOfferId}'.` };
    }

    const targetOffer = resolvedOffer ?? this.findLatestMerchantOffer(merchant.merchantId, "stage1_admitted");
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
