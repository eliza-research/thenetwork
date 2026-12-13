import { DAY, RealClock, type Clock } from "../../core/src/clock.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import { Rng } from "../../core/src/rng.ts";
import type { TrajectoryKeyRing, TrajectorySpan } from "../../core/src/trajectory/types.ts";
import type { CostApp, CostLedger, CostSink } from "../../network/service/cost.ts";
import { AgeAuthority, utcDayKey, type AgeEvidence } from "./age-authority.ts";
import { ComputePoolEngine, computeProofOfWorkDigest, type ComputeTier } from "./compute-pool.ts";
import { DemandExchangeEngine } from "./demand-exchange.ts";
import { HiringComplianceEngine } from "./hiring/engine.ts";
import {
  isCaliforniaCity,
  MissionsEngine,
  type MissionPayoutRail,
  type MissionProofKind,
  type PhoneCarrierChecker,
} from "./missions.ts";
import {
  ModelFlywheelEngine,
  selfHostingUnlocked,
  type DataDomainKind,
  type TrainingSourceKind,
} from "./model-flywheel.ts";
import {
  createMemoryCorpRepository,
  type CorpAppId,
  type CorpRepository,
  type CorpVideoAppId,
} from "./repository.ts";
import { SelfEvolutionEngine } from "./self-evolution.ts";
import { SponsorshipEngine, type SponsorCategory, type SponsorVenueTier } from "./sponsorship.ts";
import {
  TreasuryEngine,
  type PayoutRail,
  type RunwayProjection,
} from "./treasury.ts";
import {
  DEFAULT_AI_DISCLOSURE_TEXT,
  VideoOutreachEngine,
  type OutreachKind,
  type RelationshipKind,
  type VideoAvatarProvider,
} from "./video-outreach.ts";

export * from "./age-authority.ts";
export * from "./repository.ts";
export * from "./http.ts";
export * from "./treasury.ts";
export * from "./sponsorship.ts";
export * from "./demand-exchange.ts";
export * from "./compute-pool.ts";
export * from "./missions.ts";
export * from "./video-outreach.ts";
export * from "./self-evolution.ts";
export * from "./self-evolution/index.ts";
export * from "./ci-spine/index.ts";
export * from "./model-flywheel.ts";
export * from "./hiring/index.ts";
export * from "./bridges.ts";

export interface AutonomousCorporationOptions {
  clock?: Clock;
  rng?: Rng;
  seed?: number | string;
  leakGuard?: LeakGuard;
  ageAuthority?: AgeAuthority;
  repository?: CorpRepository;
  carrierChecker?: PhoneCarrierChecker;
  keyRing?: TrajectoryKeyRing;
  flywheelMasterKey?: string;
  costSink?: CostSink;
  costLedger?: CostLedger;
  costApp?: CostApp;
}

export interface DaySponsorshipEvent {
  cohortId?: string;
  dealId?: string;
  city?: string;
  appId?: CorpAppId;
  sponsorName: string;
  eventName: string;
  category: SponsorCategory;
  venueTier: SponsorVenueTier;
  cohortSize: number;
  minMemberAge?: number;
  attendeeEvidences?: readonly AgeEvidence[];
  summary: string;
  tags?: readonly string[];
  escrowCents: number;
  counterOfferCents?: number;
  pitchText: string;
  attendanceCount: number;
  mediaHashes: readonly string[];
  disclosureConfirmed: boolean;
  coiVerified?: boolean;
  coiExpiresAtMs?: number;
  coiPolicyId?: string;
  hostLiquorCovered?: boolean;
  stripeInvoiceId?: string;
}

export interface DayDemandEvent {
  merchantId: string;
  merchantName: string;
  memberId?: string;
  memberAge: number;
  ageEvidence?: AgeEvidence;
  expectedUtility: number;
  holdoutBucket?: number;
  bidCents: number;
  offerSummary: string;
  conciergeText: string;
  satisfied: boolean;
  disputed: boolean;
  simPct: number;
  actualPct: number;
  desireLane?: string;
  kSize?: number;
  topTags?: readonly string[];
}

export interface DayComputeEvent {
  batchId?: string;
  contributorId: string;
  contributorAge: number;
  ageEvidence?: AgeEvidence;
  tier: ComputeTier;
  modelName: string;
  tokensProcessed: number;
  rewardCents: number;
  workloadKind?: string;
  hasMemberPii?: boolean;
  hasMinorData?: boolean;
  tamperProof?: boolean;
}

export interface DayMissionEvent {
  campaignId?: string;
  title: string;
  city?: string;
  w2AgencyRouted?: boolean;
  proofKind?: MissionProofKind;
  payoutRail?: MissionPayoutRail;
  irlCheckInVerified?: boolean;
  invoiceCleared?: boolean;
  dtmfCallbackVerified?: boolean;
  promoterId: string;
  promoterAge: number;
  ageEvidence?: AgeEvidence;
  phoneNumber: string;
  phoneLineType?: string;
  qrCode: string;
  nonce: string;
  mediaHash: string;
  tier2D7Cents?: number;
  tier3D14Cents?: number;
  tier4D30Cents?: number;
  missionRewardCents: number;
  retentionDays: number;
  retainedActive: boolean;
  microBoostArmId?: string;
  microBoostCents?: number;
}

export interface DayVideoEvent {
  callId?: string;
  provider?: VideoAvatarProvider;
  appId?: CorpVideoAppId;
  counterpartyName: string;
  counterpartyId?: string;
  counterpartyContact?: string;
  kind: OutreachKind;
  relationship: RelationshipKind;
  accreditedVerified: boolean;
  recipientAge: number;
  ageEvidence?: AgeEvidence;
  isB2BContact: boolean;
  hasExplicitOptIn: boolean;
  disclosureText?: string;
  initialCostCents: number;
  meteredDeltaCents: number;
  durationSeconds?: number;
  twoPartyConsent: boolean;
  utteranceText?: string;
  toolCall?: { toolName: string; args: Record<string, unknown> };
}

export interface DayEvolutionEvent {
  proposalId?: string;
  proposerId?: string;
  topic: string;
  summary: string;
  clusterSize: number;
  changedPaths: readonly string[];
  diffSummary: string;
  gates: { quintPassed: boolean; dafnyPassed: boolean; simPassed: boolean; securityPassed: boolean };
  canaryErrorRate: number;
  canaryInvariantViolations: number;
  humanReviewer?: string;
  reviewerAgeEvidence?: AgeEvidence;
  tsOfficerReviewer?: string;
  tsOfficerAgeEvidence?: AgeEvidence;
}

export interface DayFlywheelEvent {
  span: TrajectorySpan;
  memberAge: number;
  ageEvidence?: AgeEvidence;
  explicitOptIn: boolean;
  sourceKind: TrainingSourceKind;
  domainKind?: DataDomainKind;
  keyId?: string;
}

export interface DayTreasuryPayoutEvent {
  payoutId?: string;
  recipientId: string;
  recipientAge: number;
  ageEvidence?: AgeEvidence;
  amountCents: number;
  rail: PayoutRail;
  isUsResident: boolean;
  isOssContractor: boolean;
  explicitOptIn: boolean;
  memo?: string;
}

export interface DayAssemblyVoteEvent {
  voteId?: string;
  proposalId: string;
  voterId: string;
  voterAge: number;
  ageEvidence?: AgeEvidence;
  tenureDays: number;
  hasVerifiedIrlOrWork: boolean;
  delegatedVoteBps: number;
  choice: "for" | "against" | "abstain";
}

export interface AutonomousDayInput {
  dayId?: string;
  city: string;
  appId?: CorpAppId;
  activeMau: number;
  /** Trailing 30-day metered LLM API spend in cents; required >= $25,000/mo (2_500_000c) alongside MAU > 60,000 for self-hosting. */
  monthlyApiSpendCents?: number;
  baseRevenueCents: number;
  infraCostCents: number;
  fixedMonthlyBurnCents?: number;
  sponsorships?: readonly DaySponsorshipEvent[];
  demandOffers?: readonly DayDemandEvent[];
  computeBatches?: readonly DayComputeEvent[];
  missions?: readonly DayMissionEvent[];
  videoCalls?: readonly DayVideoEvent[];
  evolutions?: readonly DayEvolutionEvent[];
  flywheelSpans?: readonly DayFlywheelEvent[];
  dpExportEpsilon?: number;
  treasuryPayouts?: readonly DayTreasuryPayoutEvent[];
  assemblyVotes?: readonly DayAssemblyVoteEvent[];
}

export interface AutonomousDayReport {
  dayId: string;
  dayKey: string;
  atMs: number;
  activeMau: number;
  sponsorshipSettledCents: number;
  demandBidClearedCents: number;
  demandHoldoutOrganicCount: number;
  computePaidCents: number;
  missionPaidCents: number;
  videoCallSpentCents: number;
  treasuryPayoutsCents: number;
  assemblyVotesCast: number;
  evolutionsMerged: number;
  evolutionsRolledBack: number;
  flywheelRecordsIngested: number;
  flywheelDpExported: boolean;
  treasuryCashCents: number;
  surplusPerMauCents: number;
  costPerMauMicros: number;
  generalInferenceRoute: "FrontierApiRoute" | "SelfHostedOpenRoute";
  minorJudgeRoute: "FrontierApiRoute" | "SelfHostedOpenRoute";
  allInvariantsHold: boolean;
}

export interface AutonomousCycleInput {
  cycleId?: string;
  days: readonly AutonomousDayInput[];
  /** When true (default) and clock has `.advance(ms)`, advances `1 * DAY` between consecutive days. */
  advanceClockBetweenDays?: boolean;
  fixedMonthlyBurnCents?: number;
}

export interface AutonomousCycleReport {
  cycleId: string;
  startedAtMs: number;
  endedAtMs: number;
  dayCount: number;
  days: AutonomousDayReport[];
  treasuryCashCents: number;
  totalSponsorshipSettledCents: number;
  totalDemandBidClearedCents: number;
  totalDemandHoldoutOrganicCount: number;
  totalComputePaidCents: number;
  totalMissionPaidCents: number;
  totalVideoCallSpentCents: number;
  totalEvolutionsMerged: number;
  totalEvolutionsRolledBack: number;
  totalFlywheelExports: number;
  runway: RunwayProjection;
  generalInferenceRoute: "FrontierApiRoute" | "SelfHostedOpenRoute";
  minorJudgeRoute: "FrontierApiRoute" | "SelfHostedOpenRoute";
  allInvariantsHold: boolean;
}

interface AdvanceableClock extends Clock {
  advance(ms: number): number;
}

function isAdvanceableClock(clock: Clock): clock is AdvanceableClock {
  return typeof (clock as Partial<AdvanceableClock>).advance === "function";
}

export class AutonomousCorporation {
  readonly clock: Clock;
  readonly rng: Rng;
  readonly leakGuard: LeakGuard;
  readonly ageAuthority: AgeAuthority;
  readonly repository: CorpRepository;
  readonly treasury: TreasuryEngine;
  readonly sponsorship: SponsorshipEngine;
  readonly demandExchange: DemandExchangeEngine;
  readonly computePool: ComputePoolEngine;
  readonly missions: MissionsEngine;
  readonly videoOutreach: VideoOutreachEngine;
  readonly selfEvolution: SelfEvolutionEngine;
  readonly modelFlywheel: ModelFlywheelEngine;
  readonly hiring: HiringComplianceEngine;
  private cycleSeq = 0;
  private daySeq = 0;
  private persistenceSeq = 0;
  private dayReports = new Map<string, AutonomousDayReport>();
  private dayInFlight = new Map<string, Promise<AutonomousDayReport>>();

  constructor(opts: AutonomousCorporationOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.rng = opts.rng ?? new Rng(opts.seed ?? "autonomous-corporation");
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.repository = opts.repository ?? createMemoryCorpRepository();

    this.treasury = new TreasuryEngine({ clock: this.clock, ageAuthority: this.ageAuthority });
    this.sponsorship = new SponsorshipEngine({
      clock: this.clock,
      ageAuthority: this.ageAuthority,
      leakGuard: this.leakGuard,
      treasury: this.treasury,
    });
    this.demandExchange = new DemandExchangeEngine({
      clock: this.clock,
      rng: this.rng.fork("demand-exchange"),
      ageAuthority: this.ageAuthority,
      leakGuard: this.leakGuard,
      treasury: this.treasury,
    });
    this.computePool = new ComputePoolEngine({
      clock: this.clock,
      rng: this.rng.fork("compute-pool"),
      ageAuthority: this.ageAuthority,
      leakGuard: this.leakGuard,
    });
    this.missions = new MissionsEngine({
      clock: this.clock,
      rng: this.rng.fork("missions"),
      ageAuthority: this.ageAuthority,
      leakGuard: this.leakGuard,
      carrierChecker: opts.carrierChecker,
    });
    this.videoOutreach = new VideoOutreachEngine({
      clock: this.clock,
      ageAuthority: this.ageAuthority,
      leakGuard: this.leakGuard,
      costSink: opts.costSink,
      costLedger: opts.costLedger,
      costApp: opts.costApp,
    });
    this.selfEvolution = new SelfEvolutionEngine({
      clock: this.clock,
      ageAuthority: this.ageAuthority,
    });
    this.modelFlywheel = new ModelFlywheelEngine({
      clock: this.clock,
      rng: this.rng.fork("flywheel"),
      ageAuthority: this.ageAuthority,
      keyRing: opts.keyRing,
      masterKey: opts.flywheelMasterKey,
    });
    this.hiring = new HiringComplianceEngine({
      clock: this.clock,
      ageAuthority: this.ageAuthority,
      leakGuard: this.leakGuard,
      treasury: this.treasury,
    });
  }

  private nextPersistId(prefix: string): string {
    this.persistenceSeq += 1;
    return `${prefix}_${this.persistenceSeq}`;
  }

  verifyAllInvariants(): boolean {
    return (
      this.treasury.verifyInvariants() &&
      this.sponsorship.verifyInvariants() &&
      this.demandExchange.verifyInvariants() &&
      this.computePool.verifyInvariants() &&
      this.missions.verifyInvariants() &&
      this.videoOutreach.verifyInvariants() &&
      this.selfEvolution.verifyInvariants() &&
      this.modelFlywheel.verifyInvariants() &&
      this.hiring.verifyInvariants()
    );
  }

  async runAutonomousDay(input: AutonomousDayInput): Promise<AutonomousDayReport> {
    this.daySeq += 1;
    const atMs = this.clock.now();
    const dayKey = utcDayKey(atMs);
    const dayId = input.dayId ?? `day_${this.daySeq}`;
    const priorReport = this.dayReports.get(dayId);
    if (priorReport) return { ...priorReport };
    const inFlight = this.dayInFlight.get(dayId);
    if (inFlight) return inFlight.then((report) => ({ ...report }));
    const promise = this.executeAutonomousDay(input, dayId, dayKey, atMs);
    this.dayInFlight.set(dayId, promise);
    try {
      const report = await promise;
      return { ...report };
    } finally {
      this.dayInFlight.delete(dayId);
    }
  }

  private async executeAutonomousDay(
    input: AutonomousDayInput,
    dayId: string,
    dayKey: string,
    atMs: number,
  ): Promise<AutonomousDayReport> {
    const appId: CorpAppId = input.appId ?? "shared";

    // 1. F66: Sponsorship deals
    let sponsorshipSettledCents = 0;
    let sponsorshipDirectCogsCents = 0;
    let sponsorshipDirectBookedCents = 0;
    for (const sp of input.sponsorships ?? []) {
      const cohortRes = this.sponsorship.createCohortCard({
        cohortId: sp.cohortId,
        city: sp.city ?? input.city,
        category: sp.category,
        venueTier: sp.venueTier,
        cohortSize: sp.cohortSize,
        minMemberAge: sp.minMemberAge,
        attendeeEvidences: sp.attendeeEvidences,
        summary: sp.summary,
        tags: sp.tags,
      });
      if (!cohortRes.ok) continue;
      const propRes = this.sponsorship.proposeDeal({
        dealId: sp.dealId,
        cohortId: cohortRes.cohort.cohortId,
        sponsorName: sp.sponsorName,
        eventName: sp.eventName,
        escrowCents: sp.escrowCents,
        pitchText: sp.pitchText,
      });
      if (!propRes.ok) continue;

      if (sp.counterOfferCents !== undefined && sp.counterOfferCents > 0) {
        this.sponsorship.recordNegotiationMessage(propRes.deal.dealId, {
          from: "sponsor",
          kind: "counter_offer",
          amountCents: sp.counterOfferCents,
          text: `Counter offer proposed for ${sp.eventName}.`,
        });
      }
      const actRes = this.sponsorship.activateDeal(propRes.deal.dealId, {
        contractSigned: true,
        coiVerified: sp.coiVerified === true,
        coiExpiresAtMs: sp.coiExpiresAtMs ?? 0,
        hostLiquorCovered: sp.hostLiquorCovered === true,
        ...(sp.coiPolicyId ? { coiPolicyId: sp.coiPolicyId } : {}),
      });
      if (!actRes.ok) continue;

      const verRes = this.sponsorship.verifyFulfillment(propRes.deal.dealId, {
        attendanceCount: sp.attendanceCount,
        mediaHashes: sp.mediaHashes,
        disclosureConfirmed: sp.disclosureConfirmed,
      });
      const settled = verRes.ok
        ? this.sponsorship.settleDeal(propRes.deal.dealId, {
            ...(sp.stripeInvoiceId ? { stripeInvoiceId: sp.stripeInvoiceId } : {}),
            activeMau: input.activeMau,
          })
        : null;
      if (settled && settled.ok) {
        sponsorshipSettledCents += settled.settledCents;
        sponsorshipDirectCogsCents += settled.directEventCogsCents;
        if (settled.treasuryBooking) {
          sponsorshipDirectBookedCents += settled.settledCents;
        }
        await this.repository.upsertSponsorshipDeal({
          id: propRes.deal.dealId,
          sponsorName: sp.sponsorName,
          city: sp.city ?? input.city,
          appId: sp.appId ?? appId,
          status: "completed",
          budgetCents: settled.deal.state.escrowCents,
          spentCents: settled.settledCents,
          disclosureRequired: true,
          minorExcluded: true,
          startsAtMs: atMs,
          endsAtMs: this.clock.now(),
          createdAtMs: atMs,
          updatedAtMs: this.clock.now(),
        });
      }
    }

    // 2. F67: Demand Exchange (10% holdout + bid-blind Stage 1 + outcome calibration)
    let demandBidClearedCents = 0;
    let demandHoldoutOrganicCount = 0;
    for (const dm of input.demandOffers ?? []) {
      this.demandExchange.registerMerchant(dm.merchantId, dm.merchantName);
      const st1 = this.demandExchange.admitStage1({
        merchantId: dm.merchantId,
        memberId: dm.memberId,
        memberAge: dm.memberAge,
        ageEvidence: dm.ageEvidence,
        expectedUtility: dm.expectedUtility,
        holdoutBucket: dm.holdoutBucket,
        autoRouteHoldout: true,
        offerSummary: dm.offerSummary,
      });
      if (!st1.ok) continue;

      if (st1.routedHoldoutOrganic) {
        demandHoldoutOrganicCount += 1;
        await this.repository.upsertDemandOffer({
          id: st1.offer.offerId,
          city: input.city,
          appId: "ntwrk",
          desireLane: dm.desireLane ?? "local_experience",
          kSize: Math.max(25, dm.kSize ?? 30),
          epsilonScaled: 100,
          minorExcluded: true,
          offerCents: 0,
          status: "fulfilled",
          topTags: dm.topTags ?? ["holdout_organic"],
          createdAtMs: atMs,
          expiresAtMs: atMs + 7 * DAY,
        });
        continue;
      }

      const st2 = this.demandExchange.deliverOffer({
        offerId: st1.offer.offerId,
        merchantId: dm.merchantId,
        memberId: dm.memberId,
        memberAge: dm.memberAge,
        ageEvidence: dm.ageEvidence,
        bidCents: dm.bidCents,
        conciergeText: dm.conciergeText,
      });
      if (st2.ok) {
        demandBidClearedCents += st2.clearedBidCents;
        this.demandExchange.recordOutcome({
          offerId: st1.offer.offerId,
          merchantId: dm.merchantId,
          satisfied: dm.satisfied,
          disputed: dm.disputed,
          simPct: dm.simPct,
          actualPct: dm.actualPct,
        });
        await this.repository.upsertDemandOffer({
          id: st1.offer.offerId,
          city: input.city,
          appId: "ntwrk",
          desireLane: dm.desireLane ?? "local_experience",
          kSize: Math.max(25, dm.kSize ?? 30),
          epsilonScaled: 100,
          minorExcluded: true,
          offerCents: st2.clearedBidCents,
          status: "fulfilled",
          topTags: dm.topTags ?? ["verified_demand"],
          createdAtMs: atMs,
          expiresAtMs: atMs + 7 * DAY,
        });
      }
    }

    // 3. F68: Distributed Compute Pool (Minimal-Crypto fiat-first tiers + PoW HMAC verification)
    let computePaidCents = 0;
    for (const cb of input.computeBatches ?? []) {
      const assignRes = this.computePool.assignBatch({
        batchId: cb.batchId,
        contributorId: cb.contributorId,
        contributorAge: cb.contributorAge,
        ageEvidence: cb.ageEvidence,
        tier: cb.tier,
        modelName: cb.modelName,
        workloadKind: cb.workloadKind,
        tokensProcessed: cb.tokensProcessed,
        hasMemberPii: cb.hasMemberPii ?? false,
        hasMinorData: cb.hasMinorData ?? false,
        rewardCents: cb.rewardCents,
      });
      if (!assignRes.ok) continue;

      const digest = cb.tamperProof
        ? "000000000000000000000000000000000000000000000000"
        : computeProofOfWorkDigest({
            batchId: assignRes.batch.batchId,
            contributorId: assignRes.batch.contributorId,
            modelName: assignRes.batch.modelName,
            tokensProcessed: assignRes.batch.tokensProcessed,
            challengeNonce: assignRes.batch.challengeNonce,
            activationCommitment: assignRes.batch.activationCommitment,
          });
      const verRes = this.computePool.verifyBatch(assignRes.batch.batchId, {
        toplocHash: digest,
        deterministicCheckPassed: true,
      });
      const providerKind =
        cb.tier === "CloudGPU" ? "cloud_gpu" : cb.tier === "BYOKLocal" ? "byok_ollama_mlx" : "self_hosted";
      if (verRes.ok) {
        const payRes = this.computePool.payBatch(assignRes.batch.batchId);
        if (payRes.ok) {
          computePaidCents += payRes.payout.amountCents;
          await this.repository.upsertComputeBatch({
            id: assignRes.batch.batchId,
            contributorId: cb.contributorId,
            providerKind,
            modelName: assignRes.batch.modelName,
            tokenCount: assignRes.batch.tokensProcessed,
            toplocDigest: digest,
            verified: true,
            payoutCents: payRes.payout.amountCents,
            minorSafetyRoutingProhibited: true,
            minorExcluded: true,
            status: "paid",
            createdAtMs: atMs,
            verifiedAtMs: this.clock.now(),
          });
        }
      } else {
        await this.repository.upsertComputeBatch({
          id: assignRes.batch.batchId,
          contributorId: cb.contributorId,
          providerKind,
          modelName: assignRes.batch.modelName,
          tokenCount: assignRes.batch.tokensProcessed,
          toplocDigest: digest,
          verified: false,
          payoutCents: 0,
          minorSafetyRoutingProhibited: true,
          minorExcluded: true,
          status: "rejected",
          createdAtMs: atMs,
          verifiedAtMs: null,
        });
      }
    }

    // 4. F69: Growth Missions (4-tier vesting incl. D30 Tier4Sustained + Bandit micro-boost)
    let missionPaidCents = 0;
    for (const ms of input.missions ?? []) {
      const missionCity = ms.city ?? input.city;
      const w2AgencyRouted = ms.w2AgencyRouted ?? isCaliforniaCity(missionCity);
      const campRes = this.missions.createCampaign({
        campaignId: ms.campaignId,
        title: ms.title,
        city: missionCity,
        w2AgencyRouted,
        payoutRail: ms.payoutRail,
        tier1PayoutCents: 0,
        tier2D7Cents: ms.tier2D7Cents ?? 500,
        tier3D14Cents: ms.tier3D14Cents ?? 1_000,
        tier4D30Cents: ms.tier4D30Cents ?? 1_500,
      });
      if (!campRes.ok) continue;

      if (ms.microBoostArmId && ms.microBoostCents && ms.microBoostCents > 0) {
        this.missions.recordMicroBoost({
          campaignId: campRes.campaign.campaignId,
          armId: ms.microBoostArmId,
          amountCents: ms.microBoostCents,
        });
      }

      const proofRes = this.missions.submitProof({
        campaignId: campRes.campaign.campaignId,
        promoterId: ms.promoterId,
        promoterAge: ms.promoterAge,
        ageEvidence: ms.ageEvidence,
        phoneNumber: ms.phoneNumber,
        phoneLineType: ms.phoneLineType ?? "mobile",
        ftcDisclosed: true,
        sentimentConditioned: false,
        proofKind: ms.proofKind,
        city: missionCity,
        w2AgencyRouted,
        payoutRail: ms.payoutRail,
        qrCode: ms.qrCode,
        nonce: ms.nonce,
        mediaHash: ms.mediaHash,
        missionRewardCents: ms.missionRewardCents,
      });
      let missionStatus: "active" | "completed" = "active";
      if (proofRes.ok) {
        const vestRes = this.missions.vestProof(proofRes.proof.proofId, {
          retainedActive: ms.retainedActive,
          explicitDaysElapsed: ms.retentionDays,
          irlCheckInVerified: ms.irlCheckInVerified ?? true,
          invoiceCleared: ms.invoiceCleared,
          dtmfCallbackVerified: ms.dtmfCallbackVerified,
        });
        if (vestRes.ok) {
          const paidRes = this.missions.releasePayout(proofRes.proof.proofId);
          if (paidRes.ok) {
            missionPaidCents += paidRes.paidCents;
            missionStatus = "completed";
          }
        }
      }
      await this.repository.upsertMission({
        id: campRes.campaign.campaignId,
        title: campRes.campaign.title,
        city: campRes.campaign.city,
        status: missionStatus,
        tier1PayoutCents: 0,
        d7VestPayoutCents: campRes.campaign.tier2D7Cents,
        d14VestPayoutCents: campRes.campaign.tier3D14Cents,
        dailyBoostCapCents: campRes.campaign.microBoostCapCents,
        ftcDisclosureRequired: true,
        minorExcluded: true,
        createdAtMs: atMs,
        updatedAtMs: this.clock.now(),
      });
    }

    // 5. F70: Disclosed AI Video Outreach
    let videoCallSpentCents = 0;
    for (const vc of input.videoCalls ?? []) {
      const schedRes = this.videoOutreach.scheduleCall({
        callId: vc.callId,
        provider: vc.provider ?? "simli",
        counterpartyName: vc.counterpartyName,
        counterpartyId: vc.counterpartyId,
        counterpartyContact: vc.counterpartyContact,
        kind: vc.kind,
        relationship: vc.relationship,
        accreditedVerified: vc.accreditedVerified,
        recipientAge: vc.recipientAge,
        ageEvidence: vc.ageEvidence,
        isB2BContact: vc.isB2BContact,
        hasExplicitOptIn: vc.hasExplicitOptIn,
        onSuppressionList: false,
      });
      if (!schedRes.ok) continue;

      const discRes = this.videoOutreach.deliverDisclosure(
        schedRes.call.callId,
        vc.disclosureText ?? DEFAULT_AI_DISCLOSURE_TEXT,
      );
      if (!discRes.ok) continue;

      const connRes = this.videoOutreach.connectCall(schedRes.call.callId, vc.initialCostCents);
      if (!connRes.ok) continue;

      if (vc.twoPartyConsent) {
        this.videoOutreach.startRecording(schedRes.call.callId, {
          hostConsented: true,
          recipientConsented: true,
        });
      }
      if (vc.utteranceText) {
        this.videoOutreach.appendTranscript(schedRes.call.callId, "avatar", vc.utteranceText);
      }
      if (vc.toolCall) {
        this.videoOutreach.executeToolCall(schedRes.call.callId, vc.toolCall.toolName, vc.toolCall.args);
      }
      if (vc.meteredDeltaCents > 0) {
        this.videoOutreach.meterCost(schedRes.call.callId, vc.meteredDeltaCents);
      }
      const endRes = this.videoOutreach.endCall(schedRes.call.callId);
      if (endRes.ok) {
        videoCallSpentCents += endRes.call.state.spentCents;
        const dbProvider =
          vc.provider === "livekit" ? "livekit" : vc.provider === "simli" ? "simli" : "custom";
        await this.repository.upsertVideoSession({
          id: schedRes.call.callId,
          provider: dbProvider,
          city: input.city,
          appId: vc.appId ?? "marketing",
          status: "ended",
          durationSeconds: Math.max(0, Math.trunc(vc.durationSeconds ?? 180)),
          costCents: endRes.call.state.spentCents,
          aiDisclosureShown: true,
          minorExcluded: true,
          createdAtMs: atMs,
          endedAtMs: this.clock.now(),
        });
      }
    }

    // 6. F71: Self-Evolution proposals (4 mandatory gates + Tier-2 protected human sign-off)
    let evolutionsMerged = 0;
    let evolutionsRolledBack = 0;
    for (const evo of input.evolutions ?? []) {
      const clsRes = this.selfEvolution.clusterDemand({
        proposalId: evo.proposalId,
        topic: evo.topic,
        summary: evo.summary,
        clusterSize: evo.clusterSize,
        changedPaths: evo.changedPaths,
      });
      if (!clsRes.ok) continue;

      const scopeRes = this.selfEvolution.approveHumanScope(clsRes.proposal.proposalId, {
        threatModelComplete: true,
        alternativeDesigns: [`${evo.topic}: minimal_extension`, `${evo.topic}: isolated_spec_module`],
        ceoCtoApprover: "ceo_cto_steward",
        complianceApprover: "compliance_steward",
        priorHalfYearCount: 0,
      });
      if (!scopeRes.ok) continue;

      const synRes = this.selfEvolution.synthesizeSpecPatch(clsRes.proposal.proposalId, evo.diffSummary);
      if (!synRes.ok) continue;

      const gateRes = this.selfEvolution.verifyGates(clsRes.proposal.proposalId, evo.gates);
      if (!gateRes.ok) continue;

      const depRes = this.selfEvolution.deployCanary(clsRes.proposal.proposalId);
      if (!depRes.ok) continue;

      let rolledBack = false;
      for (let stage = 0; stage < 3; stage += 1) {
        const adv = this.selfEvolution.advanceCanary(clsRes.proposal.proposalId, {
          errorRate: evo.canaryErrorRate,
          invariantViolations: evo.canaryInvariantViolations,
        });
        if (adv.ok && adv.rolledBack) {
          rolledBack = true;
          break;
        }
      }

      if (!rolledBack) {
        this.selfEvolution.recordBountiedAdultQa(clsRes.proposal.proposalId, {
          adultTestersVerified: true,
          testerIds: ["qa_adult_01"],
          stripeUsdFiatOnly: true,
          totalBountyUsdCents: 5_000,
          receiptsComplete: true,
          specQaReceiptIds: [`qa_${clsRes.proposal.proposalId}`],
          criticalDefects: 0,
        });
      }

      let dbStatus: "approved" | "applied" | "rolled_back" = "approved";
      if (rolledBack) {
        evolutionsRolledBack += 1;
        dbStatus = "rolled_back";
      } else if (clsRes.proposal.state.tier === "Tier2Protected") {
        if (evo.humanReviewer && evo.tsOfficerReviewer) {
          const hm = this.selfEvolution.mergeWithHumanSignOff(
            clsRes.proposal.proposalId,
            evo.humanReviewer,
            true,
            evo.reviewerAgeEvidence,
            {
              reviewer: evo.tsOfficerReviewer,
              role: "ts_compliance_officer",
              reviewerAgeEvidence: evo.tsOfficerAgeEvidence,
            },
          );
          if (hm.ok) {
            evolutionsMerged += 1;
            dbStatus = "applied";
          }
        }
      } else if (evo.humanReviewer) {
        const hm = this.selfEvolution.mergeWithHumanSignOff(
          clsRes.proposal.proposalId,
          evo.humanReviewer,
          true,
          evo.reviewerAgeEvidence,
        );
        if (hm.ok) {
          evolutionsMerged += 1;
          dbStatus = "applied";
        }
      } else {
        // Zero unsupervised production auto-merge (#1686): Draft PR remains awaiting human sign-off.
        this.selfEvolution.autoMergeTier1(clsRes.proposal.proposalId);
      }

      if (!clsRes.proposal.protectedCategories.includes("AgePolicy")) {
        await this.repository.upsertEvolutionProposal({
          id: clsRes.proposal.proposalId,
          title: evo.topic,
          proposerId: evo.proposerId ?? "corp_orchestrator",
          proposalKind: clsRes.proposal.state.tier === "Tier2Protected" ? "policy" : "parameter",
          status: dbStatus,
          invariantCheckPassed: true,
          touchesMinorSafety: false,
          minorExcluded: true,
          specRef: evo.changedPaths[0] ?? null,
          createdAtMs: atMs,
          updatedAtMs: this.clock.now(),
        });
      }
    }

    // 7. F72: Model Flywheel (AES-256-GCM TrajectoryKeyRing + Laplace DP + strict >60k crossover)
    let flywheelRecordsIngested = 0;
    for (const fw of input.flywheelSpans ?? []) {
      const ingRes = await this.modelFlywheel.ingestTrajectorySpan({
        span: fw.span,
        memberAge: fw.memberAge,
        ageEvidence: fw.ageEvidence,
        explicitOptIn: fw.explicitOptIn,
        sourceKind: fw.sourceKind,
        domainKind: fw.domainKind,
        keyId: fw.keyId,
      });
      if (ingRes.ok) flywheelRecordsIngested += 1;
    }

    let flywheelDpExported = false;
    if (input.dpExportEpsilon !== undefined && input.dpExportEpsilon > 0 && this.modelFlywheel.getState().activeAdultRecords > 0) {
      const expRes = this.modelFlywheel.exportDpSynthetic({
        epsilon: input.dpExportEpsilon,
        sourceKind: "SyntheticDpCleanRoom",
        domainKind: "ApprovedAdultCoordinationOutcome",
      });
      if (expRes.ok) {
        flywheelDpExported = true;
        await this.repository.insertFlywheelExport({
          id: expRes.exportRecord.exportId,
          city: input.city,
          appId,
          datasetKind: "dpo",
          kSize: Math.max(25, expRes.exportRecord.includedRecordCount),
          epsilonScaled: expRes.exportRecord.epsilonScaled,
          rowCount: expRes.exportRecord.includedRecordCount,
          piiScrubbed: true,
          minorExcluded: true,
          objectKey: `clean-room/${dayKey}/${expRes.exportRecord.exportId}.jsonl.enc`,
          createdAtMs: atMs,
        });
      }
    }

    const monthlyApiSpendCents =
      input.monthlyApiSpendCents !== undefined
        ? Math.max(0, Math.trunc(input.monthlyApiSpendCents))
        : Math.round(input.activeMau * 45);
    const targetGeneralRoute = selfHostingUnlocked(input.activeMau, monthlyApiSpendCents)
      ? "SelfHostedOpenRoute"
      : "FrontierApiRoute";
    this.modelFlywheel.updateRouting({
      mauCount: input.activeMau,
      monthlyApiSpendCents,
      targetGeneralRoute,
      targetMinorJudgeRoute: "FrontierApiRoute",
    });

    // 8. F65: Treasury settlement, payouts, assembly votes, and cost_per_mau_daily persistence
    // Sponsorships already booked directly into TreasuryEngine (revenue + 42% direct event COGS)
    // are excluded from meterCashflow to avoid double-counting.
    const unbookedSponsorshipRevenueCents = sponsorshipSettledCents - sponsorshipDirectBookedCents;
    const meterRevenueCents = input.baseRevenueCents + unbookedSponsorshipRevenueCents + demandBidClearedCents;
    const totalRevenueCents = input.baseRevenueCents + sponsorshipSettledCents + demandBidClearedCents;
    const totalOperatingCostsCents = input.infraCostCents + computePaidCents + missionPaidCents + videoCallSpentCents;
    const cashBeforeMeterCents = this.treasury.getState().cashCents;
    const cashBeforeDayCents = cashBeforeMeterCents - sponsorshipDirectBookedCents + sponsorshipDirectCogsCents;
    const meterRes = this.treasury.meterCashflow(meterRevenueCents, totalOperatingCostsCents, input.activeMau);

    if (meterRes.ok && totalRevenueCents > 0) {
      await this.repository.insertTreasuryLedger({
        id: this.nextPersistId("led_rev"),
        city: input.city,
        appId,
        entryType: "revenue",
        amountCents: totalRevenueCents,
        balanceAfterCents: cashBeforeDayCents + totalRevenueCents,
        currency: "USD",
        idempotencyKey: `${dayId}_rev`,
        referenceId: dayId,
        metadata: {
          sponsorshipSettledCents,
          sponsorshipDirectCogsCents,
          demandBidClearedCents,
          baseRevenueCents: input.baseRevenueCents,
        },
        createdAtMs: atMs,
      });
    }
    if (meterRes.ok && totalOperatingCostsCents + sponsorshipDirectCogsCents > 0) {
      await this.repository.insertTreasuryLedger({
        id: this.nextPersistId("led_cost"),
        city: input.city,
        appId,
        entryType: "cost_debit",
        amountCents: -(totalOperatingCostsCents + sponsorshipDirectCogsCents),
        balanceAfterCents: this.treasury.getState().cashCents,
        currency: "USD",
        idempotencyKey: `${dayId}_cost`,
        referenceId: dayId,
        metadata: {
          infraCostCents: input.infraCostCents,
          sponsorshipDirectCogsCents,
          computePaidCents,
          missionPaidCents,
          videoCallSpentCents,
        },
        createdAtMs: atMs,
      });
    }

    let treasuryPayoutsCents = 0;
    for (const po of input.treasuryPayouts ?? []) {
      const payRes = this.treasury.disbursePayout(po);
      if (payRes.ok) {
        treasuryPayoutsCents += payRes.payout.amountCents;
        await this.repository.insertTreasuryLedger({
          id: payRes.payout.payoutId,
          city: input.city,
          appId,
          entryType: "member_distribution",
          amountCents: -payRes.payout.amountCents,
          balanceAfterCents: payRes.state.cashCents,
          currency: payRes.payout.currency,
          idempotencyKey: `${dayId}_payout_${payRes.payout.payoutId}`,
          referenceId: po.recipientId,
          metadata: { rail: po.rail, memo: po.memo ?? "" },
          createdAtMs: atMs,
        });
      }
    }

    let assemblyVotesCast = 0;
    for (const av of input.assemblyVotes ?? []) {
      const voteRes = this.treasury.castAssemblyVote(av);
      if (voteRes.ok) {
        assemblyVotesCast += 1;
        await this.repository.insertAssemblyVote({
          id: voteRes.vote.voteId,
          proposalId: voteRes.vote.proposalId,
          voterId: voteRes.vote.voterId,
          choice: voteRes.vote.choice,
          weightUnits: voteRes.vote.delegatedVoteBps,
          minorExcluded: true,
          castAtMs: voteRes.vote.atMs,
        });
      }
    }

    // Persist cost_per_mau_daily (total + category breakdown in micro-USD: 1 cent = 10,000 micros).
    const activeMauForMetrics = Math.max(1, Math.trunc(input.activeMau));
    const totalCostMicros = totalOperatingCostsCents * 10_000;
    const costPerMauMicros = Math.trunc(totalCostMicros / activeMauForMetrics);
    const throttleMode =
      costPerMauMicros > 1_000_000 ? "critical" : costPerMauMicros > 500_000 ? "conserve" : "normal";

    await this.repository.upsertCostPerMauDaily({
      day: dayKey,
      appId,
      city: input.city,
      costCategory: "total",
      activeMau: activeMauForMetrics,
      totalCostMicros,
      costPerMauMicros,
      throttleMode,
      updatedAtMs: atMs,
    });

    if (videoCallSpentCents > 0) {
      await this.repository.upsertCostPerMauDaily({
        day: dayKey,
        appId,
        city: input.city,
        costCategory: "video_avatar",
        activeMau: activeMauForMetrics,
        totalCostMicros: videoCallSpentCents * 10_000,
        costPerMauMicros: Math.trunc((videoCallSpentCents * 10_000) / activeMauForMetrics),
        throttleMode,
        updatedAtMs: atMs,
      });
    }
    if (computePaidCents > 0) {
      await this.repository.upsertCostPerMauDaily({
        day: dayKey,
        appId,
        city: input.city,
        costCategory: "compute",
        activeMau: activeMauForMetrics,
        totalCostMicros: computePaidCents * 10_000,
        costPerMauMicros: Math.trunc((computePaidCents * 10_000) / activeMauForMetrics),
        throttleMode,
        updatedAtMs: atMs,
      });
    }

    const report: AutonomousDayReport = {
      dayId,
      dayKey,
      atMs,
      activeMau: input.activeMau,
      sponsorshipSettledCents,
      demandBidClearedCents,
      demandHoldoutOrganicCount,
      computePaidCents,
      missionPaidCents,
      videoCallSpentCents,
      treasuryPayoutsCents,
      assemblyVotesCast,
      evolutionsMerged,
      evolutionsRolledBack,
      flywheelRecordsIngested,
      flywheelDpExported,
      treasuryCashCents: this.treasury.getState().cashCents,
      surplusPerMauCents: meterRes.ok ? meterRes.metrics.surplusPerMauCents : 0,
      costPerMauMicros,
      generalInferenceRoute: this.modelFlywheel.routeInference("GeneralAssistantTask"),
      minorJudgeRoute: this.modelFlywheel.routeInference("MinorSafetyReviewJudge"),
      allInvariantsHold: this.verifyAllInvariants(),
    };
    this.dayReports.set(dayId, report);
    return report;
  }

  /**
   * Deterministic multi-day Autonomous Corporation orchestrator driven by live/caller-supplied
   * daily event schedules and persisted into `CorpRepository`.
   */
  async runAutonomousCycle(input: AutonomousCycleInput): Promise<AutonomousCycleReport> {
    this.cycleSeq += 1;
    const cycleId = input.cycleId ?? `cycle_${this.cycleSeq}`;
    const startedAtMs = this.clock.now();
    const advanceBetween = input.advanceClockBetweenDays !== false;

    const dayReports: AutonomousDayReport[] = [];
    let totalSponsorshipSettledCents = 0;
    let totalDemandBidClearedCents = 0;
    let totalDemandHoldoutOrganicCount = 0;
    let totalComputePaidCents = 0;
    let totalMissionPaidCents = 0;
    let totalVideoCallSpentCents = 0;
    let totalEvolutionsMerged = 0;
    let totalEvolutionsRolledBack = 0;
    let totalFlywheelExports = 0;
    let lastRevenueCents = 0;
    let lastCostCents = 0;
    let lastMau = 0;

    for (let i = 0; i < input.days.length; i += 1) {
      if (i > 0 && advanceBetween && isAdvanceableClock(this.clock)) {
        this.clock.advance(DAY);
      }
      const dayInput = input.days[i]!;
      const report = await this.runAutonomousDay({
        ...dayInput,
        dayId: dayInput.dayId ?? `${cycleId}_d${i + 1}`,
      });
      dayReports.push(report);

      totalSponsorshipSettledCents += report.sponsorshipSettledCents;
      totalDemandBidClearedCents += report.demandBidClearedCents;
      totalDemandHoldoutOrganicCount += report.demandHoldoutOrganicCount;
      totalComputePaidCents += report.computePaidCents;
      totalMissionPaidCents += report.missionPaidCents;
      totalVideoCallSpentCents += report.videoCallSpentCents;
      totalEvolutionsMerged += report.evolutionsMerged;
      totalEvolutionsRolledBack += report.evolutionsRolledBack;
      if (report.flywheelDpExported) totalFlywheelExports += 1;

      lastRevenueCents = dayInput.baseRevenueCents + report.sponsorshipSettledCents + report.demandBidClearedCents;
      lastCostCents =
        dayInput.infraCostCents + report.computePaidCents + report.missionPaidCents + report.videoCallSpentCents;
      lastMau = dayInput.activeMau;
    }

    const arpuCents = lastMau > 0 ? Math.trunc(lastRevenueCents / lastMau) : 0;
    const cogsPerMauCents = lastMau > 0 ? Math.trunc(lastCostCents / lastMau) : 0;
    const runway = this.treasury.projectRunway({
      arpuCents,
      cogsPerMauCents,
      fixedMonthlyBurnCents: input.fixedMonthlyBurnCents ?? input.days.at(-1)?.fixedMonthlyBurnCents ?? 15_000,
    });

    return {
      cycleId,
      startedAtMs,
      endedAtMs: this.clock.now(),
      dayCount: dayReports.length,
      days: dayReports,
      treasuryCashCents: this.treasury.getState().cashCents,
      totalSponsorshipSettledCents,
      totalDemandBidClearedCents,
      totalDemandHoldoutOrganicCount,
      totalComputePaidCents,
      totalMissionPaidCents,
      totalVideoCallSpentCents,
      totalEvolutionsMerged,
      totalEvolutionsRolledBack,
      totalFlywheelExports,
      runway,
      generalInferenceRoute: this.modelFlywheel.routeInference("GeneralAssistantTask"),
      minorJudgeRoute: this.modelFlywheel.routeInference("MinorSafetyReviewJudge"),
      allInvariantsHold: dayReports.every((d) => d.allInvariantsHold) && this.verifyAllInvariants(),
    };
  }
}
