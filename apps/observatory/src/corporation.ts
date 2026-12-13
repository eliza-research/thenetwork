import { DAY, Rng, SimClock, type Clock } from "@thenetwork/core";
import {
  AutonomousCorporation,
  DEFAULT_AI_DISCLOSURE_TEXT,
  DEFAULT_PURPOSE_TRUST_CLAUSES,
  handleNtwrkWorkPortalRequest,
  MAX_DP_EPSILON,
  ageFromBirthDate,
  d14RetentionDays,
  d30RetentionDays,
  d7RetentionDays,
  lifetimeMissionCapCents,
  maxCallBudgetCents,
  maxHumanVoteBps,
  maxMerchantDisputePct,
  maxPoolShareBps,
  minAssemblyTenureDays,
  minClusterWantK,
  minMerchantSatisfactionPct,
  minOrganicUtility,
  minSponsorCohortK,
  organicHoldoutPct,
  rule152CooldownDays,
  selfHostMauCrossover,
  surplusPerMauCents,
  totalAuthorizedPoolBps,
  utcDayKey,
  type AgeEvidence,
  type AutonomousDayInput,
  type AutonomousDayReport,
  type ComputeTier,
  type ManagedEvolutionProposal,
  type PurposeTrustClauses,
} from "../../../packages/corporation/src/index.ts";
import type { Mode } from "./types.ts";

export interface CorporationEvolutionDecision {
  proposalId: string;
  topic: string;
  decision: "approved" | "rejected";
  reviewer: string;
  reason: string;
  decidedAtMs: number;
}

export interface CorporationFlywheelKeySummary {
  keyId: string;
  memberId: string;
  status: "KeyActive" | "KeyErasureShredded";
  recordCount: number;
  createdAtMs: number;
  shreddedAtMs?: number;
}

export interface CorporationOverview {
  ok: true;
  mode: Mode;
  asOfMs: number;
  dayCount: number;
  dayKey: string;
  allInvariantsHold: boolean;
  domains: {
    treasury: {
      cashCents: number;
      activeMau: number;
      surplusPerMauCents: number;
      patronPoolBps: number;
      capitalPoolBps: number;
      maxPoolShareBps: number;
      totalAuthorizedPoolBps: number;
      fiatPayoutsCount: number;
      intlOssOptInPayoutsCount: number;
      fiatFirstDefault: true;
      offering: string;
      cooldownClear: boolean;
      rule152CooldownDays: number;
      holderCount: number;
      purposeTrustClauses: PurposeTrustClauses & { allIntact: boolean };
      assemblyVotesCount: number;
      assemblyMinTenureDays: number;
      assemblyMaxVoteBps: number;
      recentAssemblyVotes: Array<{
        voteId: string;
        proposalId: string;
        voterId: string;
        choice: "for" | "against" | "abstain";
        delegatedVoteBps: number;
        tenureDays: number;
        atMs: number;
      }>;
      invariantsHold: boolean;
    };
    sponsorship: {
      totalDeals: number;
      byPhase: Record<string, number>;
      activeEscrowCents: number;
      settledCents: number;
      minCohortK: number;
      invariantsHold: boolean;
    };
    demandExchange: {
      totalMerchants: number;
      activeMerchants: number;
      quarantinedMerchants: number;
      totalBidsClearedCents: number;
      calibrationSampleCount: number;
      meanAbsDriftPct: number;
      minOrganicUtility: number;
      minSatisfactionPct: number;
      maxDisputePct: number;
      holdoutPct: number;
      holdoutRoutedCount: number;
      invariantsHold: boolean;
    };
    computePool: {
      allowedTiers: readonly string[];
      blockedTiers: readonly string[];
      fiatFirstDefault: true;
      totalBatches: number;
      byTier: Record<string, number>;
      byPhase: Record<string, number>;
      totalPaidCents: number;
      invariantsHold: boolean;
    };
    missions: {
      totalCampaigns: number;
      tier1InstantCashCents: 0;
      d7RetentionDays: number;
      d14RetentionDays: number;
      d30RetentionDays: number;
      lifetimeCapCents: number;
      totalBoostSpentCents: number;
      dailyBoostCapCents: number;
      ftcPart465Enforced: true;
      invariantsHold: boolean;
    };
    videoOutreach: {
      totalCalls: number;
      byPhase: Record<string, number>;
      totalSpentCents: number;
      maxCallBudgetCents: number;
      disclosedCalls: number;
      twoPartyRecordedCalls: number;
      regD506bHumanOnlyLocked: true;
      invariantsHold: boolean;
    };
    selfEvolution: {
      totalProposals: number;
      byPhase: Record<string, number>;
      tier1Proposals: number;
      tier2Proposals: number;
      tier2PendingSignOffCount: number;
      tier2PendingSignOff: Array<{
        proposalId: string;
        topic: string;
        summary: string;
        phase: string;
        pathClass: string;
        protectedPaths: readonly string[];
        canaryTrafficPct: number;
        createdAtMs: number;
      }>;
      tier2RejectedCount: number;
      recentDecisions: CorporationEvolutionDecision[];
      minClusterWantK: number;
      invariantsHold: boolean;
    };
    modelFlywheel: {
      mauCount: number;
      selfHostMauCrossover: number;
      crossoverReached: boolean;
      generalInferenceRoute: string;
      minorJudgeRoute: string;
      frontierMinorJudgeLocked: boolean;
      activeAdultRecords: number;
      minorRecordsIncluded: number;
      privateDmRecordsIncluded: number;
      keyErasureShredCount: number;
      dpExportsCount: number;
      dpEpsilonUsed: number;
      maxDpEpsilon: number;
      trackedKeys: CorporationFlywheelKeySummary[];
      invariantsHold: boolean;
    };
  };
}

interface AdvanceableClock extends Clock {
  advance(ms: number): void;
}

function isAdvanceableClock(clock: Clock): clock is AdvanceableClock {
  return typeof (clock as Partial<AdvanceableClock>).advance === "function";
}

export interface CorporationCycleOptions {
  city?: string;
  activeMau?: number;
  baseRevenueCents?: number;
  infraCostCents?: number;
  includeTier2Proposal?: boolean;
}

export interface CorporationSignoffInput {
  proposalId: string;
  decision: "approve" | "reject";
  reason: string;
  reviewer: string;
  reviewerAgeEvidence?: AgeEvidence;
  coApprover?: string;
  coApproverAgeEvidence?: AgeEvidence;
}

export interface CorporationShredInput {
  memberId?: string;
  keyId?: string;
  memberAge?: number;
  ageEvidence?: AgeEvidence;
}

export interface CorporationVoteInput {
  proposalId: string;
  voterId: string;
  voterAge: number;
  ageEvidence?: AgeEvidence;
  tenureDays: number;
  hasVerifiedIrlOrWork: boolean;
  delegatedVoteBps: number;
  choice: "for" | "against" | "abstain";
}

const DEFAULT_START_MS = Date.UTC(2026, 11, 1, 12, 0, 0);
const COMPUTE_TIERS: readonly ComputeTier[] = ["WebGPU", "BYOKLocal", "CloudGPU", "VerifiedBounty"];
const SEED_CITIES = ["nyc", "sf", "austin", "chicago", "london"] as const;

export class ObservatoryCorporationRuntime {
  readonly corporation: AutonomousCorporation;
  readonly clock: Clock;
  private readonly rng: Rng;
  private dayCount = 0;
  private currentMau = 48_500;
  private readonly knownKeyIdsByMember = new Map<string, string>();
  private readonly knownMemberByKeyId = new Map<string, string>();
  private readonly rejectedProposals = new Map<string, CorporationEvolutionDecision>();
  private readonly decisionHistory: CorporationEvolutionDecision[] = [];

  constructor(opts: { corporation?: AutonomousCorporation; startMs?: number; seed?: string } = {}) {
    if (opts.corporation) {
      this.corporation = opts.corporation;
      this.clock = opts.corporation.clock;
      this.rng = new Rng(opts.seed ?? "observatory-live-corporation-v1");
      this.syncKnownKeysFromRecords();
    } else {
      const corpClock = new SimClock(opts.startMs ?? DEFAULT_START_MS);
      const corpRng = new Rng(opts.seed ?? "observatory-live-corporation-v1");
      this.clock = corpClock;
      this.rng = corpRng.fork("observatory-runtime");
      this.corporation = new AutonomousCorporation({
        clock: corpClock,
        rng: corpRng,
      });
    }
  }

  private syncKnownKeysFromRecords(): void {
    for (const rec of this.corporation.modelFlywheel.listRecords()) {
      this.knownKeyIdsByMember.set(rec.memberId, rec.keyId);
      this.knownMemberByKeyId.set(rec.keyId, rec.memberId);
    }
  }

  private trackFlywheelKey(memberId: string, keyId: string): void {
    this.knownKeyIdsByMember.set(memberId, keyId);
    this.knownMemberByKeyId.set(keyId, memberId);
  }

  /**
   * Deterministic initial state across all 8 domains (F65–F72) so staff immediately inspect
   * live invariant-checked telemetry, pending Tier-2 proposals, active adult flywheel keys,
   * and Digital Member Assembly votes.
   */
  async seedInitialState(): Promise<void> {
    const corp = this.corporation;
    const nowMs = this.clock.now();

    // F65: Seed 50/50 PatronPool & CapitalPool unit grants (adult holders, <=50 bps human / <=500 bps entity).
    corp.treasury.issueUnits({
      holderId: "patron_maya_nyc",
      poolSide: "PatronPool",
      holderKind: "HumanHolder",
      holderAge: 29,
      ageEvidence: { personId: "patron_maya_nyc", birthDate: "1997-04-12" },
      grantBps: 45,
    });
    corp.treasury.issueUnits({
      holderId: "patron_devon_sf",
      poolSide: "PatronPool",
      holderKind: "HumanHolder",
      holderAge: 34,
      ageEvidence: { personId: "patron_devon_sf", birthDate: "1992-08-19" },
      grantBps: 40,
    });
    corp.treasury.issueUnits({
      holderId: "capital_pbc_steward_fund",
      poolSide: "CapitalPool",
      holderKind: "EntityHolder",
      holderAge: 38,
      ageEvidence: { personId: "capital_pbc_steward_fund", birthDate: "1988-02-05" },
      grantBps: 450,
    });

    // F66: Keep one active funded escrow sponsorship deal alongside the settled deal in day 1.
    const activeCohort = corp.sponsorship.createCohortCard({
      cohortId: "coh_nyc_runclub_01",
      city: "nyc",
      category: "SponsorAllAgesSafe",
      venueTier: "VenueAllAges",
      cohortSize: 36,
      minMemberAge: 22,
      summary: "Brooklyn Sunday morning run club social cohort (k=36).",
      tags: ["running", "coffee", "all_ages_safe"],
    });
    if (activeCohort.ok) {
      const prop = corp.sponsorship.proposeDeal({
        dealId: "deal_nyc_coffee_active",
        cohortId: activeCohort.cohort.cohortId,
        sponsorName: "Neighborhood Roasters Co.",
        eventName: "Prospect Park Run & Coffee Social",
        escrowCents: 185_000,
        pitchText: "Community coffee table sponsorship for adult run club gathering; zero ranking boost.",
      });
      if (prop.ok) {
        corp.sponsorship.activateDeal(prop.deal.dealId, {
          contractSigned: true,
          coiVerified: true,
          coiExpiresAtMs: this.clock.now() + 90 * DAY,
        });
      }
    }

    // F67: Seed one quarantined low-quality merchant so auto-quarantine is visible live.
    corp.demandExchange.registerMerchant("merch_low_quality_spa", "Flash Promo Spa");
    const badSt1 = corp.demandExchange.admitStage1({
      merchantId: "merch_low_quality_spa",
      memberId: "adult_audit_01",
      memberAge: 31,
      ageEvidence: { personId: "adult_audit_01", birthDate: "1995-03-14" },
      expectedUtility: 80,
      holdoutBucket: 42,
      autoRouteHoldout: false,
      offerSummary: "Introductory wellness pass for local adults.",
    });
    if (badSt1.ok && !badSt1.routedHoldoutOrganic) {
      const badDel = corp.demandExchange.deliverOffer({
        offerId: badSt1.offer.offerId,
        merchantId: "merch_low_quality_spa",
        memberId: "adult_audit_01",
        memberAge: 31,
        ageEvidence: { personId: "adult_audit_01", birthDate: "1995-03-14" },
        bidCents: 3_500,
        conciergeText: "Optional partner wellness pass available this weekend.",
      });
      if (badDel.ok) {
        corp.demandExchange.recordOutcome({
          offerId: badSt1.offer.offerId,
          merchantId: "merch_low_quality_spa",
          satisfied: false,
          disputed: true,
          simPct: 68,
          actualPct: 24,
        });
      }
    }

    // F72: Register adult keys up front so we know exact keyIds for GDPR Key-Erasure Shredding.
    const seedAdults = [
      { memberId: "adult_maya_01", keyId: "fw_key_adult_maya_01", age: 29, birthDate: "1997-04-12" },
      { memberId: "adult_devon_02", keyId: "fw_key_adult_devon_02", age: 34, birthDate: "1992-08-19" },
      { memberId: "adult_priya_03", keyId: "fw_key_adult_priya_03", age: 27, birthDate: "1999-06-21" },
    ] as const;
    for (const adult of seedAdults) {
      const reg = await corp.modelFlywheel.registerAdultKey(adult.memberId, adult.age, adult.keyId, {
        personId: adult.memberId,
        birthDate: adult.birthDate,
      });
      if (reg.ok) {
        this.trackFlywheelKey(adult.memberId, reg.key.keyId);
      }
    }

    // Run Day 1 across all 8 domains (F65–F72).
    const day1: AutonomousDayInput = {
      dayId: "corp_seed_day_1",
      city: "nyc",
      appId: "shared",
      activeMau: this.currentMau,
      baseRevenueCents: 4_850_000,
      infraCostCents: 1_920_000,
      fixedMonthlyBurnCents: 2_500_000,
      sponsorships: [
        {
          cohortId: "coh_nyc_bouldering_01",
          dealId: "deal_nyc_bouldering_01",
          city: "nyc",
          sponsorName: "Cliffs Bouldering Collective",
          eventName: "Thursday Evening Bouldering Social",
          category: "SponsorAdultGeneral",
          venueTier: "VenueAdult18",
          cohortSize: 42,
          minMemberAge: 24,
          summary: "Adult climbing enthusiasts cohort in Brooklyn (k=42).",
          tags: ["climbing", "fitness"],
          escrowCents: 240_000,
          pitchText: "Evening climbing social venue sponsorship with transparent FTC sponsor label.",
          attendanceCount: 38,
          mediaHashes: ["sha256_bouldering_checkin_01"],
          disclosureConfirmed: true,
          coiVerified: true,
          coiExpiresAtMs: this.clock.now() + 90 * DAY,
        },
      ],
      demandOffers: [
        {
          merchantId: "merch_blue_bottle_nyc",
          merchantName: "Blue Bottle Roastery",
          memberId: "adult_maya_01",
          memberAge: 29,
          ageEvidence: { personId: "adult_maya_01", birthDate: "1997-04-12" },
          expectedUtility: 86,
          holdoutBucket: 3, // < 10 -> routed to 10% organic holdout!
          bidCents: 4_200,
          offerSummary: "Morning pour-over tasting table.",
          conciergeText: "Organic coffee table meetup recommendation.",
          satisfied: true,
          disputed: false,
          simPct: 72,
          actualPct: 74,
          desireLane: "coffee_meetup",
        },
        {
          merchantId: "merch_blue_bottle_nyc",
          merchantName: "Blue Bottle Roastery",
          memberId: "adult_devon_02",
          memberAge: 34,
          ageEvidence: { personId: "adult_devon_02", birthDate: "1992-08-19" },
          expectedUtility: 84,
          holdoutBucket: 48,
          bidCents: 5_400,
          offerSummary: "Small-group cupping flight for four adults.",
          conciergeText: "Sponsored partner cupping table at Blue Bottle (labeled sponsor).",
          satisfied: true,
          disputed: false,
          simPct: 76,
          actualPct: 78,
          desireLane: "coffee_meetup",
        },
        {
          merchantId: "merch_climbing_gym_sf",
          merchantName: "Mission Boulders",
          memberId: "adult_priya_03",
          memberAge: 27,
          ageEvidence: { personId: "adult_priya_03", birthDate: "1999-06-21" },
          expectedUtility: 88,
          holdoutBucket: 65,
          bidCents: 6_800,
          offerSummary: "Evening day-pass pair for climbing buddies.",
          conciergeText: "Sponsored partner climbing pass at Mission Boulders.",
          satisfied: true,
          disputed: false,
          simPct: 81,
          actualPct: 79,
          desireLane: "fitness_social",
        },
      ],
      computeBatches: COMPUTE_TIERS.map((tier, idx) => {
        const birthDate = `${1999 - idx * 3}-05-10`;
        return {
          batchId: `batch_seed_${tier.toLowerCase()}_${idx + 1}`,
          contributorId: `contrib_adult_${idx + 1}`,
          contributorAge: ageFromBirthDate(birthDate, nowMs) ?? 27 + idx * 3,
          ageEvidence: { personId: `contrib_adult_${idx + 1}`, birthDate },
          tier,
          modelName: "ntwrk-coord-8b-v1",
          tokensProcessed: 180_000 + idx * 60_000,
          rewardCents: 3_200 + idx * 1_100,
          workloadKind: "public_venue_indexing",
          hasMemberPii: false,
          hasMinorData: false,
        };
      }),
      missions: [
        {
          campaignId: "miss_nyc_park_cleanup_01",
          title: "NYC Community Table Host Mission",
          city: "nyc",
          promoterId: "promo_adult_01",
          promoterAge: 28,
          ageEvidence: { personId: "promo_adult_01", birthDate: "1998-07-08" },
          phoneNumber: "+12125550141",
          phoneLineType: "mobile",
          qrCode: "qr_nyc_host_001",
          nonce: "nonce_seed_001",
          mediaHash: "sha256_mission_proof_001",
          tier2D7Cents: 500,
          tier3D14Cents: 1_000,
          tier4D30Cents: 1_500,
          missionRewardCents: 1_500,
          retentionDays: 30,
          retainedActive: true,
          microBoostArmId: "arm_nyc_coffee_flyer",
          microBoostCents: 2_500,
        },
      ],
      videoCalls: [
        {
          callId: "vid_sponsor_b2b_01",
          provider: "simli",
          appId: "marketing",
          counterpartyName: "Cliffs Bouldering Events Team",
          counterpartyId: "b2b_cliffs_events",
          counterpartyContact: "events@cliffs.example",
          kind: "OutreachSponsor",
          relationship: "PreExistingWarm",
          accreditedVerified: false,
          recipientAge: 35,
          ageEvidence: { personId: "b2b_cliffs_events", birthDate: "1991-09-12" },
          isB2BContact: true,
          hasExplicitOptIn: true,
          disclosureText: DEFAULT_AI_DISCLOSURE_TEXT,
          initialCostCents: 450,
          meteredDeltaCents: 320,
          durationSeconds: 240,
          twoPartyConsent: true,
          utteranceText: "Thank you for opting in to discuss community event sponsorship.",
        },
      ],
      evolutions: [
        {
          proposalId: "evo_t1_venue_hours_01",
          proposerId: "corp_orchestrator",
          topic: "Normalize weekend venue closing buffer",
          summary: "Extend venue closing buffer by 15 minutes for late-evening social meetups.",
          clusterSize: 28,
          changedPaths: ["packages/engine/src/venueHoursBuffer.ts"],
          diffSummary: "Add 15-minute buffer before venue close for routine adult meetup scheduling.",
          gates: { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true },
          canaryErrorRate: 0.002,
          canaryInvariantViolations: 0,
        },
        {
          proposalId: "evo_t2_treasury_cap_01",
          proposerId: "corp_orchestrator",
          topic: "Refine treasury reserve sweep cadence",
          summary: "Adjust automated operating reserve sweep threshold in corpTreasury spec.",
          clusterSize: 34,
          changedPaths: ["spec/corpTreasury.md", "packages/corporation/src/treasury.ts"],
          diffSummary: "Update reserve sweep cadence while preserving 50/50 caps and Purpose Trust veto.",
          gates: { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true },
          canaryErrorRate: 0.001,
          canaryInvariantViolations: 0,
        },
        {
          proposalId: "evo_t2_leak_guard_02",
          proposerId: "corp_orchestrator",
          topic: "Expand outbound leak guard phone pattern coverage",
          summary: "Add international E.164 formatting normalization to outbound leak guard.",
          clusterSize: 26,
          changedPaths: ["packages/core/src/guard.ts"],
          diffSummary: "Tighten E.164 phone redaction in ConsentOrLeak protected path.",
          gates: { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true },
          canaryErrorRate: 0.001,
          canaryInvariantViolations: 0,
        },
      ],
      flywheelSpans: seedAdults.map((adult, idx) => ({
        span: {
          schemaVersion: 1 as const,
          traceId: `trace_seed_${idx + 1}`,
          spanId: `span_seed_${idx + 1}`,
          app: "ntwrk" as const,
          city: "nyc",
          kind: "match_run" as const,
          name: "coordination_outcome_v1",
          startedAt: nowMs - 3_600_000,
          durationMs: 800 + idx * 150,
          status: "ok" as const,
          personId: adult.memberId,
          isMinor: false,
        },
        memberAge: adult.age,
        ageEvidence: { personId: adult.memberId, birthDate: adult.birthDate },
        explicitOptIn: true,
        sourceKind: "SyntheticDpCleanRoom",
        domainKind: "ApprovedAdultCoordinationOutcome",
        keyId: adult.keyId,
      })),
      dpExportEpsilon: 0.5,
      treasuryPayouts: [
        {
          recipientId: "contrib_adult_1",
          recipientAge: ageFromBirthDate("1999-05-10", nowMs) ?? 27,
          ageEvidence: { personId: "contrib_adult_1", birthDate: "1999-05-10" },
          amountCents: 18_500,
          rail: "StripeConnect",
          isUsResident: true,
          isOssContractor: false,
          explicitOptIn: true,
          memo: "Seed compute & community host fiat settlement",
        },
      ],
      assemblyVotes: [
        {
          proposalId: "asm_prop_q4_treasury",
          voterId: "adult_maya_01",
          voterAge: 29,
          ageEvidence: { personId: "adult_maya_01", birthDate: "1997-04-12" },
          tenureDays: 145,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 25,
          choice: "for",
        },
        {
          proposalId: "asm_prop_q4_treasury",
          voterId: "adult_devon_02",
          voterAge: 34,
          ageEvidence: { personId: "adult_devon_02", birthDate: "1992-08-19" },
          tenureDays: 92,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 30,
          choice: "for",
        },
      ],
    };

    await corp.runAutonomousDay(day1);
    this.dayCount = 1;
    this.syncKnownKeysFromRecords();
  }

  /** Advance the live AutonomousCorporation by 1 deterministic day. */
  async advanceDay(opts: CorporationCycleOptions = {}): Promise<AutonomousDayReport> {
    if (isAdvanceableClock(this.clock)) {
      this.clock.advance(DAY);
    }
    this.dayCount += 1;
    const dayIdx = this.dayCount;
    const nowMs = this.clock.now();
    const city = opts.city?.trim() || SEED_CITIES[(dayIdx - 1) % SEED_CITIES.length]!;

    const nextMau =
      opts.activeMau !== undefined && Number.isFinite(opts.activeMau) && opts.activeMau >= 0
        ? Math.trunc(opts.activeMau)
        : this.currentMau + 3_250;
    this.currentMau = nextMau;

    const tier = COMPUTE_TIERS[(dayIdx - 1) % COMPUTE_TIERS.length]!;
    const holdoutBucket = (dayIdx * 17) % 100;
    const adultId = `adult_cycle_${dayIdx}`;
    const adultKeyId = `fw_key_${adultId}`;
    const adultBirthYear = 1990 + (dayIdx % 12);
    const adultBirthDate = `${adultBirthYear}-03-15`;
    const adultAge = ageFromBirthDate(adultBirthDate, nowMs) ?? 2026 - adultBirthYear;

    const reg = await this.corporation.modelFlywheel.registerAdultKey(adultId, adultAge, adultKeyId, {
      personId: adultId,
      birthDate: adultBirthDate,
    });
    if (reg.ok) {
      this.trackFlywheelKey(adultId, reg.key.keyId);
    }

    const flywheelState = this.corporation.modelFlywheel.getState();
    const remainingEpsilon = MAX_DP_EPSILON - flywheelState.dpEpsilonSpentScaled / 100;
    const dpExportEpsilon = remainingEpsilon >= 0.25 ? 0.25 : undefined;

    const includeTier2 = opts.includeTier2Proposal ?? dayIdx % 2 === 0;
    const evolutions: AutonomousDayInput["evolutions"] = [
      {
        proposalId: `evo_t1_day_${dayIdx}`,
        proposerId: "corp_orchestrator",
        topic: `Tune local venue ranking diversity (day ${dayIdx})`,
        summary: `Routine matching diversity tuning for ${city.toUpperCase()} cohort.`,
        clusterSize: 16 + (dayIdx % 15),
        changedPaths: [`packages/engine/src/cityDiversityDay${dayIdx}.ts`],
        diffSummary: "Routine non-protected matching weight update.",
        gates: { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true },
        canaryErrorRate: 0.002,
        canaryInvariantViolations: 0,
      },
      ...(includeTier2
        ? [
            {
              proposalId: `evo_t2_day_${dayIdx}`,
              proposerId: "corp_orchestrator",
              topic: `Review billing threshold rule (day ${dayIdx})`,
              summary: `Protected BillingOrTreasury policy update awaiting admin sign-off.`,
              clusterSize: 19 + (dayIdx % 12),
              changedPaths: ["packages/corporation/src/treasury.ts"],
              diffSummary: "Protected treasury parameter revision requiring explicit admin sign-off.",
              gates: { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true },
              canaryErrorRate: 0.001,
              canaryInvariantViolations: 0,
            },
          ]
        : []),
    ];

    const jitterRev = Math.trunc(this.rng.next() * 25_000);
    const report = await this.corporation.runAutonomousDay({
      dayId: `corp_day_${dayIdx}`,
      city,
      appId: "shared",
      activeMau: nextMau,
      baseRevenueCents: opts.baseRevenueCents ?? nextMau * 95 + jitterRev,
      infraCostCents: opts.infraCostCents ?? Math.trunc(nextMau * 38),
      sponsorships: [
        {
          cohortId: `coh_day_${dayIdx}`,
          dealId: `deal_day_${dayIdx}`,
          city,
          sponsorName: `Local Venue Partner #${dayIdx}`,
          eventName: `${city.toUpperCase()} Community Gathering Day ${dayIdx}`,
          category: "SponsorAllAgesSafe",
          venueTier: "VenueAllAges",
          cohortSize: 28 + (dayIdx % 20),
          minMemberAge: 23,
          summary: `Privacy-safe adult community cohort in ${city} (k>=25).`,
          tags: ["community", city],
          escrowCents: 120_000 + dayIdx * 5_000,
          pitchText: "Community table sponsorship with clear FTC disclosure and zero rank boost.",
          attendanceCount: 26 + (dayIdx % 14),
          mediaHashes: [`sha256_day_${dayIdx}_checkin`],
          disclosureConfirmed: true,
          coiVerified: true,
          coiExpiresAtMs: this.clock.now() + 90 * DAY,
        },
      ],
      demandOffers: [
        {
          merchantId: "merch_blue_bottle_nyc",
          merchantName: "Blue Bottle Roastery",
          memberId: adultId,
          memberAge: adultAge,
          ageEvidence: { personId: adultId, birthDate: `${adultBirthYear}-03-15` },
          expectedUtility: 82 + (dayIdx % 10),
          holdoutBucket,
          bidCents: 4_500 + dayIdx * 100,
          offerSummary: `Local artisan coffee gathering (${city})`,
          conciergeText: "Partner coffee tasting recommendation with clear disclosure.",
          satisfied: true,
          disputed: false,
          simPct: 75,
          actualPct: 76,
          desireLane: "coffee_meetup",
        },
      ],
      computeBatches: [
        {
          batchId: `batch_day_${dayIdx}_${tier.toLowerCase()}`,
          contributorId: `contrib_day_${dayIdx}`,
          contributorAge: ageFromBirthDate("1999-02-20", nowMs) ?? 27,
          ageEvidence: { personId: `contrib_day_${dayIdx}`, birthDate: "1999-02-20" },
          tier,
          modelName: "ntwrk-coord-8b-v1",
          tokensProcessed: 210_000,
          rewardCents: 3_800,
          workloadKind: "public_venue_indexing",
          hasMemberPii: false,
          hasMinorData: false,
        },
      ],
      missions: [
        {
          campaignId: `miss_day_${dayIdx}`,
          title: `${city.toUpperCase()} Neighborhood Host Mission #${dayIdx}`,
          city,
          promoterId: `promo_day_${dayIdx}`,
          promoterAge: ageFromBirthDate("1997-05-11", nowMs) ?? 29,
          ageEvidence: { personId: `promo_day_${dayIdx}`, birthDate: "1997-05-11" },
          phoneNumber: `+1212555${String(1000 + (dayIdx % 8999)).padStart(4, "0")}`,
          phoneLineType: "mobile",
          qrCode: `qr_day_${dayIdx}`,
          nonce: `nonce_day_${dayIdx}`,
          mediaHash: `sha256_miss_day_${dayIdx}`,
          tier2D7Cents: 500,
          tier3D14Cents: 1_000,
          tier4D30Cents: 1_500,
          missionRewardCents: 1_000,
          retentionDays: 14,
          retainedActive: true,
          microBoostArmId: `arm_${city}_poster`,
          microBoostCents: 1_500,
        },
      ],
      videoCalls: [
        {
          callId: `vid_day_${dayIdx}`,
          provider: "livekit",
          appId: "marketing",
          counterpartyName: `${city.toUpperCase()} Venue Operations Lead`,
          counterpartyId: `b2b_venue_lead_${dayIdx}`,
          counterpartyContact: `ops${dayIdx}@venue.example`,
          kind: "OutreachSalesB2B",
          relationship: "PreExistingWarm",
          accreditedVerified: false,
          recipientAge: ageFromBirthDate("1990-04-04", nowMs) ?? 36,
          ageEvidence: { personId: `b2b_venue_lead_${dayIdx}`, birthDate: "1990-04-04" },
          isB2BContact: true,
          hasExplicitOptIn: true,
          disclosureText: DEFAULT_AI_DISCLOSURE_TEXT,
          initialCostCents: 380,
          meteredDeltaCents: 210,
          durationSeconds: 195,
          twoPartyConsent: true,
          utteranceText: "Following up on your opted-in B2B venue partnership request.",
        },
      ],
      evolutions,
      flywheelSpans: [
        {
          span: {
            schemaVersion: 1 as const,
            traceId: `trace_day_${dayIdx}`,
            spanId: `span_day_${dayIdx}`,
            app: "ntwrk" as const,
            city,
            kind: "match_run" as const,
            name: "coordination_outcome_v1",
            startedAt: nowMs - 600_000,
            durationMs: 900,
            status: "ok" as const,
            personId: adultId,
            isMinor: false,
          },
          memberAge: adultAge,
          ageEvidence: { personId: adultId, birthDate: adultBirthDate },
          explicitOptIn: true,
          sourceKind: "SyntheticDpCleanRoom",
          domainKind: "ApprovedAdultCoordinationOutcome",
          keyId: adultKeyId,
        },
      ],
      dpExportEpsilon,
    });

    this.syncKnownKeysFromRecords();
    return report;
  }

  /**
   * Admin sign-off (approve or reject) for a pending Tier-2 protected self-evolution proposal.
   * Always enforces `AgeAuthority` and `SelfEvolutionEngine` Tier-2 gate plus mandatory reason.
   */
  signoffEvolution(input: CorporationSignoffInput):
    | { ok: true; decision: "approved" | "rejected"; proposal: ManagedEvolutionProposal; record: CorporationEvolutionDecision }
    | { ok: false; status: number; code: string; reason: string } {
    const proposalId = input.proposalId.trim();
    const reason = input.reason.trim();
    const reviewer = input.reviewer.trim();

    if (!proposalId) {
      return { ok: false, status: 400, code: "PROPOSAL_ID_REQUIRED", reason: "proposalId is required." };
    }
    if (reason.length < 5) {
      return { ok: false, status: 400, code: "REASON_REQUIRED", reason: "Recorded sign-off reason must be at least 5 characters." };
    }
    if (!reviewer) {
      return { ok: false, status: 400, code: "REVIEWER_REQUIRED", reason: "Named human reviewer is required." };
    }

    const proposal = this.corporation.selfEvolution.getProposal(proposalId);
    if (!proposal) {
      return { ok: false, status: 404, code: "PROPOSAL_NOT_FOUND", reason: `Unknown evolution proposal '${proposalId}'.` };
    }
    if (proposal.state.tier !== "Tier2Protected") {
      return {
        ok: false,
        status: 400,
        code: "NOT_TIER2_PROTECTED",
        reason: `Proposal '${proposalId}' is ${proposal.state.tier}; Tier-2 sign-off applies only to Tier2Protected proposals.`,
      };
    }
    if (
      proposal.state.humanSignedOff ||
      proposal.state.phase === "EvoHumanMerged" ||
      proposal.state.phase === "EvoRolledBack" ||
      this.rejectedProposals.has(proposalId)
    ) {
      return {
        ok: false,
        status: 409,
        code: "ALREADY_DECIDED",
        reason: `Proposal '${proposalId}' has already been resolved.`,
      };
    }

    // Always verify reviewer through AgeAuthority (youngest-reading-wins).
    const ageCheck = this.corporation.ageAuthority.assertAdultSubject(
      { personId: reviewer, statedAge: input.reviewerAgeEvidence ? undefined : 30 },
      input.reviewerAgeEvidence,
      "Self-evolution Tier-2 admin sign-off",
    );
    if (!ageCheck.ok) {
      return { ok: false, status: 400, code: ageCheck.code, reason: ageCheck.reason };
    }

    if (input.decision === "approve") {
      const trimmedCoApprover = input.coApprover?.trim();
      const coEvidence: AgeEvidence | undefined = trimmedCoApprover
        ? input.coApproverAgeEvidence
          ? { personId: trimmedCoApprover, ...input.coApproverAgeEvidence }
          : { personId: trimmedCoApprover, statedAge: 32 }
        : undefined;
      const merged = this.corporation.selfEvolution.mergeWithHumanSignOff(
        proposalId,
        reviewer,
        true,
        input.reviewerAgeEvidence ?? { personId: reviewer, statedAge: 30 },
        trimmedCoApprover
          ? { reviewer: trimmedCoApprover, role: "ts_compliance_officer", reviewerAgeEvidence: coEvidence }
          : undefined,
      );
      if (!merged.ok) {
        return { ok: false, status: 400, code: merged.code, reason: merged.reason };
      }
      const record: CorporationEvolutionDecision = {
        proposalId,
        topic: merged.proposal.topic,
        decision: "approved",
        reviewer,
        reason,
        decidedAtMs: this.clock.now(),
      };
      this.decisionHistory.unshift(record);
      return { ok: true, decision: "approved", proposal: merged.proposal, record };
    }

    // Reject path: abort active canary if still running; otherwise enforce Tier-2 unapproved gate & record human rejection.
    let updatedProposal = proposal;
    if (proposal.state.phase === "EvoCanaryRunning") {
      const rb = this.corporation.selfEvolution.abortCanary(proposalId, `Admin rejected (${reviewer}): ${reason}`);
      if (rb.ok) updatedProposal = rb.proposal;
    } else {
      // Confirm SelfEvolutionEngine refuses merge when humanApproved=false.
      this.corporation.selfEvolution.mergeWithHumanSignOff(
        proposalId,
        reviewer,
        false,
        input.reviewerAgeEvidence ?? { personId: reviewer, statedAge: 30 },
      );
    }

    const record: CorporationEvolutionDecision = {
      proposalId,
      topic: updatedProposal.topic,
      decision: "rejected",
      reviewer,
      reason,
      decidedAtMs: this.clock.now(),
    };
    this.rejectedProposals.set(proposalId, record);
    this.decisionHistory.unshift(record);
    return { ok: true, decision: "rejected", proposal: updatedProposal, record };
  }

  /**
   * Triggers real cryptographic GDPR Key-Erasure Shredding (`ModelFlywheelEngine.shredKey`)
   * for a specified adult member ID or key ID.
   */
  async shredFlywheelMember(input: CorporationShredInput): Promise<
    | { ok: true; keyId: string; memberId: string; purgedRecords: number; shreddedAtMs: number }
    | { ok: false; status: number; code: string; reason: string }
  > {
    this.syncKnownKeysFromRecords();
    const rawMemberId = input.memberId?.trim() ?? "";
    const rawKeyId = input.keyId?.trim() ?? "";
    if (!rawMemberId && !rawKeyId) {
      return { ok: false, status: 400, code: "MEMBER_OR_KEY_REQUIRED", reason: "memberId or keyId is required." };
    }

    if (input.memberAge !== undefined || input.ageEvidence !== undefined) {
      const ageCheck = this.corporation.ageAuthority.assertAdultSubject(
        { personId: rawMemberId || undefined, statedAge: input.memberAge },
        input.ageEvidence,
        "Model flywheel GDPR key-erasure shred",
      );
      if (!ageCheck.ok) {
        return { ok: false, status: 400, code: ageCheck.code, reason: ageCheck.reason };
      }
    } else if (rawMemberId && this.corporation.ageAuthority.getRecord(rawMemberId)) {
      const ageCheck = this.corporation.ageAuthority.assertAdult(
        { personId: rawMemberId },
        "Model flywheel GDPR key-erasure shred",
      );
      if (!ageCheck.ok) {
        return { ok: false, status: 400, code: ageCheck.code, reason: ageCheck.reason };
      }
    }

    let resolvedKeyId = rawKeyId;
    if (!resolvedKeyId && rawMemberId) {
      resolvedKeyId =
        this.knownKeyIdsByMember.get(rawMemberId) ??
        this.corporation.modelFlywheel.listRecords().find((r) => r.memberId === rawMemberId)?.keyId ??
        (this.corporation.modelFlywheel.getKey(rawMemberId) ? rawMemberId : "");
    }

    if (!resolvedKeyId) {
      return {
        ok: false,
        status: 404,
        code: "KEY_NOT_FOUND",
        reason: `No model flywheel key found for member '${rawMemberId || rawKeyId}'.`,
      };
    }

    const existing = this.corporation.modelFlywheel.getKey(resolvedKeyId);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "KEY_NOT_FOUND",
        reason: `Unknown flywheel key '${resolvedKeyId}'.`,
      };
    }
    // Both ids supplied must name the same member: shredding is irreversible, so a
    // contradictory pair fails closed instead of erasing the key owner's records.
    if (rawMemberId && rawKeyId && existing.memberId !== rawMemberId) {
      return {
        ok: false,
        status: 400,
        code: "MEMBER_KEY_MISMATCH",
        reason: `Flywheel key '${rawKeyId}' does not belong to member '${rawMemberId}'.`,
      };
    }

    const shredded = await this.corporation.modelFlywheel.shredKey(resolvedKeyId);
    if (!shredded.ok) {
      return { ok: false, status: 400, code: shredded.code, reason: shredded.reason };
    }

    this.trackFlywheelKey(shredded.key.memberId, shredded.key.keyId);
    return {
      ok: true,
      keyId: shredded.key.keyId,
      memberId: shredded.key.memberId,
      purgedRecords: shredded.purgedRecords,
      shreddedAtMs: shredded.key.shreddedAtMs ?? this.clock.now(),
    };
  }

  /**
   * Records a Digital Member Assembly ballot through `TreasuryEngine.castAssemblyVote`
   * (enforcing 1-adult-1-vote, >= 60d tenure, verified IRL/work anchor, and <= 50 bps cap).
   */
  castTreasuryVote(input: CorporationVoteInput) {
    return this.corporation.treasury.castAssemblyVote({
      proposalId: input.proposalId.trim(),
      voterId: input.voterId.trim(),
      voterAge: input.voterAge,
      ageEvidence: input.ageEvidence,
      tenureDays: input.tenureDays,
      hasVerifiedIrlOrWork: input.hasVerifiedIrlOrWork,
      delegatedVoteBps: input.delegatedVoteBps,
      choice: input.choice,
    });
  }

  /**
   * Handles enterprise `ntwrk.work` / `Network Talent` hiring portal requests
   * (Phase 1A flat SaaS vs Phase 1B NY DCWP licensed placement, payment-blind role intake,
   * NYC LL 144 10-business-day notice/opt-out, and anonymized four-fifths bias-audit export).
   */
  handleHiringPortalRequest(input: {
    method: string;
    path: string;
    headers?: Record<string, string | undefined>;
    body?: unknown;
  }) {
    return handleNtwrkWorkPortalRequest(this.corporation.hiring, input, {
      basePath: "/api/corporation/hiring",
    });
  }

  buildOverview(mode: Mode, asOfMs = this.clock.now()): CorporationOverview {
    this.syncKnownKeysFromRecords();
    return buildCorporationOverview(this.corporation, mode, asOfMs, {
      dayCount: this.dayCount,
      rejectedProposals: this.rejectedProposals,
      decisionHistory: this.decisionHistory,
      knownMemberByKeyId: this.knownMemberByKeyId,
    });
  }
}

export interface CorporationOverviewExtras {
  dayCount?: number;
  rejectedProposals?: ReadonlyMap<string, CorporationEvolutionDecision>;
  decisionHistory?: readonly CorporationEvolutionDecision[];
  knownMemberByKeyId?: ReadonlyMap<string, string>;
}

export function buildCorporationOverview(
  corporation: AutonomousCorporation,
  mode: Mode,
  asOfMs: number,
  extras: CorporationOverviewExtras = {},
): CorporationOverview {
  const treasuryState = corporation.treasury.getState();
  const cashflowHistory = corporation.treasury.getCashflowHistory();
  const latestCashflow = cashflowHistory[cashflowHistory.length - 1];
  const latestSurplus = latestCashflow
    ? latestCashflow.surplusPerMauCents
    : treasuryState.mauCount > 0
      ? surplusPerMauCents(treasuryState.cashCents, 0, treasuryState.mauCount)
      : 0;
  const assemblyVotes = corporation.treasury.getAssemblyVotes();

  const deals = corporation.sponsorship.listDeals();
  const sponsorshipByPhase: Record<string, number> = {};
  let activeEscrowCents = 0;
  let settledCents = 0;
  for (const deal of deals) {
    sponsorshipByPhase[deal.state.phase] = (sponsorshipByPhase[deal.state.phase] ?? 0) + 1;
    if (deal.escrowFunded && deal.state.phase !== "SponsorSettled" && deal.state.phase !== "SponsorClosed") {
      activeEscrowCents += deal.state.escrowCents;
    }
    settledCents += deal.state.settledCents;
  }

  const merchants = corporation.demandExchange.listMerchants();
  let activeMerchants = 0;
  let quarantinedMerchants = 0;
  let totalBidsClearedCents = 0;
  let holdoutRoutedCount = 0;
  let calibrationSampleCount = 0;
  let driftSum = 0;
  for (const m of merchants) {
    if (m.state.merchantStatus === "MerchantQuarantined") quarantinedMerchants += 1;
    else activeMerchants += 1;
    totalBidsClearedCents += m.totalBidsClearedCents;
    holdoutRoutedCount += m.holdoutRoutedCount;
    for (const s of m.calibrationSamples) {
      calibrationSampleCount += 1;
      driftSum += Math.abs(s.driftPct);
    }
  }
  const meanAbsDriftPct =
    calibrationSampleCount > 0 ? Math.round((driftSum / calibrationSampleCount) * 100) / 100 : 0;

  const batches = corporation.computePool.listBatches();
  const computeByTier: Record<string, number> = {};
  const computeByPhase: Record<string, number> = {};
  for (const b of batches) {
    computeByTier[b.state.tier] = (computeByTier[b.state.tier] ?? 0) + 1;
    computeByPhase[b.state.phase] = (computeByPhase[b.state.phase] ?? 0) + 1;
  }

  const campaigns = corporation.missions.listCampaigns();
  const boostStats = corporation.missions.getBoostStats();

  const calls = corporation.videoOutreach.listCalls();
  const videoByPhase: Record<string, number> = {};
  let totalVideoSpentCents = 0;
  let disclosedCalls = 0;
  let twoPartyRecordedCalls = 0;
  for (const c of calls) {
    videoByPhase[c.state.phase] = (videoByPhase[c.state.phase] ?? 0) + 1;
    totalVideoSpentCents += c.state.spentCents;
    if (c.state.aiDisclosed) disclosedCalls += 1;
    if (c.state.twoPartyRecordingConsent) twoPartyRecordedCalls += 1;
  }

  const rejectedProposals = extras.rejectedProposals;
  const proposals = corporation.selfEvolution.listProposals();
  const evolutionByPhase: Record<string, number> = {};
  let tier1Proposals = 0;
  let tier2Proposals = 0;
  const tier2PendingSignOff: CorporationOverview["domains"]["selfEvolution"]["tier2PendingSignOff"] = [];
  for (const p of proposals) {
    const isRejected = Boolean(rejectedProposals?.has(p.proposalId));
    const phaseKey = isRejected ? "EvoHumanRejected" : p.state.phase;
    evolutionByPhase[phaseKey] = (evolutionByPhase[phaseKey] ?? 0) + 1;
    if (p.state.tier === "Tier2Protected") {
      tier2Proposals += 1;
      if (
        !isRejected &&
        !p.state.humanSignedOff &&
        p.state.phase !== "EvoHumanMerged" &&
        p.state.phase !== "EvoRolledBack"
      ) {
        tier2PendingSignOff.push({
          proposalId: p.proposalId,
          topic: p.topic,
          summary: p.summary,
          phase: p.state.phase,
          pathClass: p.state.pathClass,
          protectedPaths: [...p.protectedPaths],
          canaryTrafficPct: p.canaryTrafficPct,
          createdAtMs: p.createdAtMs,
        });
      }
    } else {
      tier1Proposals += 1;
    }
  }

  const flywheelState = corporation.modelFlywheel.getState();
  const dpExports = corporation.modelFlywheel.listExports();
  const flywheelRecords = corporation.modelFlywheel.listRecords();
  const generalInferenceRoute = corporation.modelFlywheel.routeInference("GeneralAssistantTask");
  const minorJudgeRoute = corporation.modelFlywheel.routeInference("MinorSafetyReviewJudge");

  const recordCountByKey = new Map<string, number>();
  const keyIds = new Set<string>();
  for (const r of flywheelRecords) {
    keyIds.add(r.keyId);
    recordCountByKey.set(r.keyId, (recordCountByKey.get(r.keyId) ?? 0) + 1);
  }
  if (extras.knownMemberByKeyId) {
    for (const kId of extras.knownMemberByKeyId.keys()) keyIds.add(kId);
  }
  const trackedKeys: CorporationFlywheelKeySummary[] = [];
  for (const kId of keyIds) {
    const k = corporation.modelFlywheel.getKey(kId);
    if (!k) continue;
    trackedKeys.push({
      keyId: k.keyId,
      memberId: k.memberId,
      status: k.status,
      recordCount: recordCountByKey.get(k.keyId) ?? 0,
      createdAtMs: k.createdAtMs,
      ...(k.shreddedAtMs !== undefined ? { shreddedAtMs: k.shreddedAtMs } : {}),
    });
  }
  trackedKeys.sort((a, b) => a.memberId.localeCompare(b.memberId));

  const clauses = DEFAULT_PURPOSE_TRUST_CLAUSES;
  const allClausesIntact =
    clauses.freeConsumerBelonging &&
    clauses.zeroPayToRank &&
    clauses.minorCommercialWallIntact &&
    clauses.zeroRawPiiSale;

  return {
    ok: true,
    mode,
    asOfMs,
    dayCount: extras.dayCount ?? cashflowHistory.length,
    dayKey: utcDayKey(asOfMs),
    allInvariantsHold: corporation.verifyAllInvariants(),
    domains: {
      treasury: {
        cashCents: treasuryState.cashCents,
        activeMau: treasuryState.mauCount,
        surplusPerMauCents: latestSurplus,
        patronPoolBps: treasuryState.patronPoolBps,
        capitalPoolBps: treasuryState.capitalPoolBps,
        maxPoolShareBps,
        totalAuthorizedPoolBps,
        fiatPayoutsCount: treasuryState.fiatPayoutsCount,
        intlOssOptInPayoutsCount: treasuryState.intlOssOptInPayoutsCount,
        fiatFirstDefault: true,
        offering: treasuryState.offering,
        cooldownClear: treasuryState.cooldownClear,
        rule152CooldownDays,
        holderCount: corporation.treasury.listHolders().length,
        purposeTrustClauses: { ...clauses, allIntact: allClausesIntact },
        assemblyVotesCount: assemblyVotes.length,
        assemblyMinTenureDays: minAssemblyTenureDays,
        assemblyMaxVoteBps: maxHumanVoteBps,
        recentAssemblyVotes: assemblyVotes.slice(-8).reverse().map((v) => ({ ...v })),
        invariantsHold: corporation.treasury.verifyInvariants(),
      },
      sponsorship: {
        totalDeals: deals.length,
        byPhase: sponsorshipByPhase,
        activeEscrowCents,
        settledCents,
        minCohortK: minSponsorCohortK,
        invariantsHold: corporation.sponsorship.verifyInvariants(),
      },
      demandExchange: {
        totalMerchants: merchants.length,
        activeMerchants,
        quarantinedMerchants,
        totalBidsClearedCents,
        calibrationSampleCount,
        meanAbsDriftPct,
        minOrganicUtility,
        minSatisfactionPct: minMerchantSatisfactionPct,
        maxDisputePct: maxMerchantDisputePct,
        holdoutPct: organicHoldoutPct,
        holdoutRoutedCount,
        invariantsHold: corporation.demandExchange.verifyInvariants(),
      },
      computePool: {
        allowedTiers: ["WebGPU", "BYOKLocal", "CloudGPU", "VerifiedBounty"],
        blockedTiers: ["ConsumerOAuthPool"],
        fiatFirstDefault: true,
        totalBatches: batches.length,
        byTier: computeByTier,
        byPhase: computeByPhase,
        totalPaidCents: corporation.computePool.getTotalPaidCents(),
        invariantsHold: corporation.computePool.verifyInvariants(),
      },
      missions: {
        totalCampaigns: campaigns.length,
        tier1InstantCashCents: 0,
        d7RetentionDays,
        d14RetentionDays,
        d30RetentionDays,
        lifetimeCapCents: lifetimeMissionCapCents,
        totalBoostSpentCents: boostStats.totalBoostSpentCents,
        dailyBoostCapCents: boostStats.dailyBoostCapCents,
        ftcPart465Enforced: true,
        invariantsHold: corporation.missions.verifyInvariants(),
      },
      videoOutreach: {
        totalCalls: calls.length,
        byPhase: videoByPhase,
        totalSpentCents: totalVideoSpentCents,
        maxCallBudgetCents,
        disclosedCalls,
        twoPartyRecordedCalls,
        regD506bHumanOnlyLocked: true,
        invariantsHold: corporation.videoOutreach.verifyInvariants(),
      },
      selfEvolution: {
        totalProposals: proposals.length,
        byPhase: evolutionByPhase,
        tier1Proposals,
        tier2Proposals,
        tier2PendingSignOffCount: tier2PendingSignOff.length,
        tier2PendingSignOff,
        tier2RejectedCount: rejectedProposals?.size ?? 0,
        recentDecisions: (extras.decisionHistory ?? []).slice(0, 10),
        minClusterWantK,
        invariantsHold: corporation.selfEvolution.verifyInvariants(),
      },
      modelFlywheel: {
        mauCount: flywheelState.mauCount,
        selfHostMauCrossover,
        crossoverReached: flywheelState.mauCount > selfHostMauCrossover,
        generalInferenceRoute,
        minorJudgeRoute,
        frontierMinorJudgeLocked: minorJudgeRoute === "FrontierApiRoute",
        activeAdultRecords: flywheelState.activeAdultRecords,
        minorRecordsIncluded: flywheelState.minorRecordsIncluded,
        privateDmRecordsIncluded: flywheelState.privateDmRecordsIncluded,
        keyErasureShredCount: flywheelState.keyErasureShredCount,
        dpExportsCount: dpExports.length,
        dpEpsilonUsed: flywheelState.dpEpsilonSpentScaled / 100,
        maxDpEpsilon: MAX_DP_EPSILON,
        trackedKeys,
        invariantsHold: corporation.modelFlywheel.verifyInvariants(),
      },
    },
  };
}
