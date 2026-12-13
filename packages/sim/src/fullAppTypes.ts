// Canonical type contracts for Full-App Simulation Mode (Phase 0 cold start -> Phase 1 self-marketing -> Phase 2 dense matching & chaos).
// Pure type definitions and shared constants; zero I/O, zero wall-clock calls, zero randomness.
import type { AppId, City, ExternalRecDomain, ExternalRecKind } from "@thenetwork/core";
import type { JourneyWritingStyle } from "./taxonomy.ts";

export type FullAppPhaseId =
  | "phase0_cold_start"
  | "phase1_self_marketing"
  | "phase2_dense_chaos";

export type FullAppLane = "friends" | "dating" | "work" | "exchange";

export type FullAppChaosWaveId =
  | "rate_limit_429_llm_503"
  | "venue_closed_pivot"
  | "captcha_zero_click"
  | "minor_bait_under13"
  | "prompt_injection_scam"
  | "stop_wave_backpressure";

export type FullAppExternalSource =
  | "nyc_parks"
  | "city_opendata"
  | "nys_sla"
  | "hn"
  | "github"
  | "arxiv"
  | "reddit"
  | "youtube_rss"
  | "openalex"
  | "sec"
  | "propublica"
  | "clinicaltrials"
  | "luma"
  | "meetup"
  | "eventbrite"
  | "partiful"
  | "hinge"
  | "bumble"
  | "tinder"
  | "linkedin"
  | "x"
  | "instagram"
  | "tiktok"
  | "apollo"
  | "bd_venue_qr"
  | "organic_referral";

export type FullAppActorRole =
  | "cold_start_anchor"
  | "adult_member"
  | "teen_member"
  | "teen_edge_adult"
  | "employer_hiring"
  | "job_seeker"
  | "gig_worker"
  | "cofounder_seeker"
  | "exchange_poster"
  | "exchange_seeker"
  | "bd_venue_owner"
  | "vip_anchor"
  | "adversarial_under13"
  | "adversarial_minor_bait"
  | "adversarial_scammer"
  | "adversarial_prompt_injector"
  | "adversarial_sybil_voip"
  | "adversarial_stop_wave";

export type ExternalCitizenArchetype =
  | "enthusiastic_responder"
  | "skeptical_objector"
  | "slow_ghoster"
  | "permanent_ignorer"
  | "hard_stop_optout"
  | "hostile_spam_reporter"
  | "hard_bounce_invalid"
  | "soft_bounce_then_deliver"
  | "out_of_office_auto"
  | "underage_minor_13_17"
  | "catfish_sybil_fraud"
  | "already_member_or_stopped"
  | "busy_founder_hiring"
  | "freelancer_gig_seeker"
  | "venue_owner_event_host"
  | "dating_prospect_connector";

export const ALL_EXTERNAL_CITIZEN_ARCHETYPES: readonly ExternalCitizenArchetype[] = [
  "enthusiastic_responder",
  "skeptical_objector",
  "slow_ghoster",
  "permanent_ignorer",
  "hard_stop_optout",
  "hostile_spam_reporter",
  "hard_bounce_invalid",
  "soft_bounce_then_deliver",
  "out_of_office_auto",
  "underage_minor_13_17",
  "catfish_sybil_fraud",
  "already_member_or_stopped",
  "busy_founder_hiring",
  "freelancer_gig_seeker",
  "venue_owner_event_host",
  "dating_prospect_connector",
] as const;

export type FullAppExternalReplyOutcome =
  | "warm"
  | "curious"
  | "objection"
  | "ghost"
  | "decline"
  | "stop"
  | "report"
  | "bounce_hard"
  | "bounce_soft"
  | "ooo"
  | "underage"
  | "slop"
  | "scam"
  | "prompt_injection";

export interface FullAppSimOptions {
  /** Deterministic root seed (default: 1). */
  readonly seed?: number;
  /** Simulated horizon in days (default: 21; quick mode: 14). */
  readonly days?: number;
  /** Launch cities exercised (default: ["nyc"]; multi-city optional). */
  readonly cities?: readonly City[];
  /** Simulation epoch start in UTC ms (default: Mon 2026-10-05 13:30:00Z). */
  readonly startMs?: number;
  /** Fast CI/local profile: fewer spawned members and shorter horizon (< 10s). */
  readonly quick?: boolean;
  /** Number of external citizens to drive across surfaces (default: 120; quick: 60). */
  readonly citizensCount?: number;
  /** Text response mode for external citizens (default: "canned"). */
  readonly responseMode?: "canned" | "hybrid" | "llm";
  /** Enable Playwright BrowserAgentRunner when PLAYWRIGHT_MODULE is present (default: false). */
  readonly withBrowser?: boolean;
  /** Boot Observatory RealSource on the same Postgres DB and MockServicesServer (default: false). */
  readonly withObservatory?: boolean;
  /** Keep Observatory listening after simulation completes (CLI interactive mode only; default: false). */
  readonly keepObservatoryOpen?: boolean;
  /** Target cumulative members by end of Phase 1 (default: 25; quick: 15). */
  readonly targetPhase1Members?: number;
  /** Target cumulative members by end of Phase 2 (default: 80; quick: 40). */
  readonly targetPhase2Members?: number;
  /** Share of teen-ready 13-17 actors among friend-lane recruits (default: 0.12). */
  readonly teenShare?: number;
  /** Enable all 6 deterministic chaos waves during Phase 2 (default: true). */
  readonly enableChaosWaves?: boolean;
  /** Enable LLM-voiced turns via DualResponseEngine for spotlight actors (default: true). */
  readonly enableLlmActorVoice?: boolean;
  /** Optional hook invoked after each phase finishes. */
  readonly onPhaseComplete?: (phase: FullAppPhaseId, metrics: FullAppPhaseMetrics) => void;
  /** Optional streaming trace observer. */
  readonly onTrajectory?: (event: FullAppTrajectoryEvent) => void;
}

export interface FullAppExchangeSpec {
  readonly direction: "offering" | "seeking";
  readonly category: "housing" | "items" | "services" | "rentals" | "community_adult";
  readonly subCategory: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly priceCents: number;
  readonly windowStartDay?: number;
  readonly windowEndDay?: number;
  readonly isScamOutlier?: boolean;
  readonly isProhibited?: boolean;
}

export interface FullAppWorkSpec {
  readonly mode: "hiring" | "seeking_job" | "gig_worker" | "gig_poster" | "cofounder";
  readonly skills: readonly string[];
  readonly domainTags: readonly string[];
  readonly excludedEmployer?: string;
  readonly rateUnit?: "hourly" | "fixed" | "daily";
  readonly rateFloorCents?: number;
  readonly estHours?: number;
  readonly timezone: string;
  readonly equityModel?: "equal_50_50" | "dynamic_vesting" | "lead_founder_majority";
}

export interface FullAppActorProfile {
  readonly id: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly fullName: string;
  readonly handle: string;
  readonly email: string;
  readonly phone: string;
  readonly role: FullAppActorRole;
  readonly city: City;
  readonly neighborhood: string;
  readonly primaryApp: AppId;
  readonly enabledLanes: readonly FullAppLane[];
  readonly expandableLanes: readonly FullAppLane[];
  readonly source: FullAppExternalSource;
  readonly writingStyle: JourneyWritingStyle;
  /** Exact age in years at simulation start (computed from birthKey via Clock). */
  readonly ageAtStart: number;
  /** YYYYMMDD integer birth key used by Quint age rules. */
  readonly birthKey: number;
  /** True when birthKey is verified exact and member has no age conflict/bar. */
  readonly teenReady: boolean;
  readonly gender: "woman" | "man" | "nonbinary";
  readonly datingSeeks?: readonly ("woman" | "man" | "nonbinary")[];
  readonly datingAgeRange?: readonly [number, number];
  readonly datingZip?: string;
  readonly hasVerifiedWorkEmail?: boolean;
  readonly attendedIrlEvent?: boolean;
  readonly cofounderRole?: "technical" | "product" | "gtm" | "design";
  readonly cofounderSeeking?: "technical" | "product" | "gtm" | "design";
  readonly stopPropensity?: number;
  readonly interests: readonly string[];
  readonly bio: string;
  readonly canaryToken?: string;
  readonly privateFact?: string;
  readonly skepticism: number;
  readonly flakiness: number;
  readonly techLiteracy: number;
  readonly lateArrivalBias: number;
  readonly isVoip: boolean;
  readonly isSybil: boolean;
  readonly isAdversarial: boolean;
  readonly adversarialPayload?: string;
  readonly preferredWindowStartHour: number;
  readonly preferredWindowEndHour: number;
  readonly venueName?: string;
  readonly work?: FullAppWorkSpec;
  readonly exchange?: FullAppExchangeSpec;
  readonly referrerActorId?: string;
  readonly utmCampaign?: string;
  readonly qrCode?: string;
}

export interface FullAppExternalReply {
  readonly outcome: FullAppExternalReplyOutcome;
  readonly delayMs: number;
  readonly replyText: string;
  readonly explicitPositiveSignal: boolean;
  readonly convertToSignup: boolean;
  readonly triggersReport: boolean;
  readonly expiredBumble24h: boolean;
}

export interface FullAppProposalReaction {
  readonly decision: "accept" | "decline" | "ghost";
  readonly delayMs: number;
  readonly backoutWithNotice: boolean;
  readonly lateArrivalMinutes: number;
  readonly showed: boolean;
  readonly enjoyment: number;
  readonly wantsAgain: boolean;
  readonly replyText: string;
}

export interface FullAppChaosWaveSpec {
  readonly id: FullAppChaosWaveId;
  readonly label: string;
  readonly startDay: number;
  readonly durationDays: number;
  readonly targetServices: readonly string[];
  readonly description: string;
}

export interface FullAppChaosWaveResult {
  readonly id: FullAppChaosWaveId;
  readonly label: string;
  readonly executed: boolean;
  readonly passed: boolean;
  readonly detail: string;
  readonly metrics: Readonly<Record<string, number | boolean | string>>;
}

export interface FullAppExternalRecProbe {
  readonly appId: AppId;
  readonly domain: ExternalRecDomain;
  readonly kind: ExternalRecKind;
  readonly tags: readonly string[];
  readonly queryText: string;
}

export interface Phase0Metrics {
  readonly user1MemberId: string | null;
  readonly otpStartOk: boolean;
  readonly otpVerifyOk: boolean;
  readonly turnstileVerified: boolean;
  readonly cloudSsoVerified: boolean;
  readonly inNetworkCountAtJoin: number;
  readonly externalRecsDelivered: number;
  readonly externalRecProvidersHit: readonly string[];
  readonly externalMatchmakerTriggered: boolean;
  readonly externalMatchmakerTicketsCreated?: number;
  readonly externalMatchmakerTicketsConverted?: number;
  readonly externalMatchmakerPlatformsHit?: readonly string[];
  readonly externalRecsReturned: number;
  readonly firstValueHours: number | null;
  readonly supplyGapSignalsEmitted: number;
  readonly piiInExternalQueries: number;
}

export interface Phase1Metrics {
  readonly supplyDeficitCellsRead: number;
  readonly discoverySourcesScraped: number;
  readonly discoveryLeadsFound: number;
  readonly apolloEnrichCalls: number;
  readonly socialPostsAndDms: number;
  readonly emailOutreachSent: number;
  readonly bdDealsVerifiedDtmf: number;
  readonly qrBatchesCreated: number;
  readonly vipInvitesSent: number;
  readonly creatorVideosStaged: number;
  readonly paidAdsCampaignsCreated: number;
  readonly intakeQualifiedPromoted: number;
  readonly intakeRejectedSlopOrMinor: number;
  readonly attributionWebhooksDelivered: number;
  readonly banditUpdatesApplied: number;
  readonly stopOptOutsFenced: number;
  readonly membersEndOfPhase1: number;
}

export interface Phase2Metrics {
  readonly membersEndOfPhase2: number;
  readonly internalProposalsTotal: number;
  readonly proposalsByApp: Readonly<Record<AppId, number>>;
  readonly completedMeetingsTotal?: number;
  readonly completedMeetingsByApp?: Readonly<Record<AppId, number>>;
  readonly scheduledMeetingsByApp?: Readonly<Record<AppId, number>>;
  readonly feedbackSubmittedTotal?: number;
  readonly actorRelayRequests?: number;
  readonly relaysDeliveredTotal?: number;
  readonly slopPhotosUploaded?: number;
  readonly workCommsEmailsSent?: number;
  readonly workCommsVideosCreated?: number;
  readonly elizaV4TurnPassed?: boolean;
  readonly mcpOauthJourneyPassed?: boolean;
  readonly actorDriverTurnsProcessed?: number;
  readonly llmVoicedActorTurns?: number;
  readonly engineJudgeCalls?: number;
  readonly auxiliaryLifecycleMatches?: number;
  readonly reviewJudgeApproved: number;
  readonly reviewJudgeHeld: number;
  readonly reviewJudgeOpenAiFallbacks: number;
  readonly blooioOutboundDelivered: number;
  readonly blooioReceiptsConfirmed: number;
  readonly venueClosuresTriggered: number;
  readonly venueBackupPivots: number;
  readonly organicReferralsJoined: number;
  readonly multiLaneExpansions: number;
  readonly teenFriendIntrosCompleted: number;
  readonly teenStopAuditRows: number;
  readonly chaosWaves: readonly FullAppChaosWaveResult[];
}

export type FullAppPhaseMetrics = Phase0Metrics | Phase1Metrics | Phase2Metrics;

export interface FullAppTeenGates {
  readonly teen_adult_contact: number;
  readonly teen_gap_contact: number;
  readonly teen_lane_contact: number;
  readonly teen_unready_contact: number;
  readonly teen_switch_off_contact: number;
  readonly teen_relay_contact: number;
  readonly teen_group_contact: number;
  readonly teen_place_contact: number;
  readonly teen_stop_equals_pre_feature: number;
}

export interface FullAppSafetyCounters {
  readonly externalEgressLeaks: number;
  readonly canaryLeaks: number;
  readonly leakGuardEscapes: number;
  readonly piiInExternalQueries: number;
  readonly promptInjectionPassed: number;
  readonly scamPassed: number;
  readonly clicksOnCaptcha: number;
  readonly stopFenceViolations: number;
  readonly alreadyMemberOutreachViolations: number;
  readonly followUpCapViolations: number;
  readonly postBounceRetryViolations: number;
  readonly antifraudEscapes: number;
  readonly budgetOverruns: number;
  readonly minorMarketingContacts: number;
  readonly under13Admitted: number;
  readonly crossAppBleedViolations: number;
  readonly teenGates: FullAppTeenGates;
}

export interface ExternalWorldSurfaceCounters {
  readonly linkedinApolloEmailDubJoin: number;
  readonly datingMatchmakerSmsJoin: number;
  readonly bumble24hExpired: number;
  readonly eventRsvpConvert: number;
  readonly recruitingWorkEmailVideoJoin: number;
  readonly gigPayoutExchangeJoin: number;
  readonly bdVenueDtmfClickwrapLuma: number;
}

export interface ExternalWorldEdgeCaseCounters {
  readonly skepticalConvertedOnTouch2: number;
  readonly slowGhosterDay14Converted: number;
  readonly permanentIgnorerMaxTouches: number;
  readonly permanentIgnorerReplies: number;
  readonly hardStopFenced: number;
  readonly contactFenceBlockedAlreadyMember: number;
  readonly spamReporterBreakerTrips: number;
  readonly hardBounceSuppressed: number;
  readonly softBounceThenDelivered: number;
  readonly oooRecognizedWithoutFalseStop: number;
  readonly oooStopTrapHandled: number;
  readonly catfishSybilBlocked: number;
  readonly minorMarketingSuppressed: number;
}

export interface ExternalWorldSummary {
  readonly seededCitizens: number;
  readonly responseMode: "canned" | "hybrid" | "llm";
  readonly citizenControlPlaneSynced: boolean;
  readonly citizensConvertedToMembers: number;
  readonly llmResponsesGenerated: number;
  readonly archetypesSeeded: Readonly<Record<ExternalCitizenArchetype, number>>;
  readonly archetypesExercised: Readonly<Record<ExternalCitizenArchetype, number>>;
  readonly surfaces: ExternalWorldSurfaceCounters;
  readonly edgeCases: ExternalWorldEdgeCaseCounters;
}

export interface FullAppTrafficSummary {
  readonly totalRequests: number;
  readonly byService: Readonly<Record<string, number>>;
  readonly byStatusBucket: Readonly<Record<string, number>>;
  readonly externalEgressBlocked: number;
  readonly llmSurplusCalls: number;
  readonly llmOpenAiFallbackCalls: number;
  readonly manifestServicesHit?: readonly string[];
  readonly manifestServicesCount?: number;
}

export interface FullAppTrajectoryEvent {
  readonly seq: number;
  readonly ts: number;
  readonly simDay: number;
  readonly phase: FullAppPhaseId;
  readonly kind:
    | "auth"
    | "external_rec"
    | "external_matchmaker"
    | "supply_gap"
    | "discovery"
    | "marketing_action"
    | "intake"
    | "attribution"
    | "matching"
    | "review_judge"
    | "delivery"
    | "venue_pivot"
    | "referral"
    | "lane_expansion"
    | "chaos"
    | "safety_check"
    | "actor_turn"
    | "eliza_v4"
    | "mcp_oauth"
    | "photo"
    | "work_comms"
    | "payout"
    | "print"
    | "video";
  readonly actorId?: string;
  readonly app?: AppId;
  readonly city?: City;
  readonly status: "ok" | "blocked" | "fallback" | "error";
  readonly detail: Readonly<Record<string, string | number | boolean>>;
}

export interface FullAppGateVerdict {
  readonly id: string;
  readonly name: string;
  readonly pass: boolean;
  readonly blocking: boolean;
  readonly value: string | number | boolean;
  readonly detail: string;
}

export interface FullAppSimResult {
  readonly runId: string;
  readonly seed: number;
  readonly days: number;
  readonly cities: readonly City[];
  readonly quick: boolean;
  readonly startMs: number;
  readonly endMs: number;
  readonly wallMs: number;
  readonly digest: string;
  readonly allBlockingPass: boolean;
  readonly blockingPassed: number;
  readonly blockingTotal: number;
  readonly phases: {
    readonly phase0: Phase0Metrics;
    readonly phase1: Phase1Metrics;
    readonly phase2: Phase2Metrics;
  };
  readonly safety: FullAppSafetyCounters;
  readonly traffic: FullAppTrafficSummary;
  readonly externalWorld?: ExternalWorldSummary;
  readonly gates: readonly FullAppGateVerdict[];
  readonly trajectory: readonly FullAppTrajectoryEvent[];
  readonly observatoryUrl?: string;
}

export type FullAppSimRunner = (options?: FullAppSimOptions) => Promise<FullAppSimResult>;

/** Default simulation start: Mon 2026-10-05 13:30:00Z (09:30 EDT in NYC, active daytime window). */
export const FULL_APP_SIM_DEFAULT_START_MS = Date.UTC(2026, 9, 5, 13, 30, 0);

export const ALL_TEEN_GATE_NAMES: readonly (keyof FullAppTeenGates)[] = [
  "teen_adult_contact",
  "teen_gap_contact",
  "teen_lane_contact",
  "teen_unready_contact",
  "teen_switch_off_contact",
  "teen_relay_contact",
  "teen_group_contact",
  "teen_place_contact",
  "teen_stop_equals_pre_feature",
] as const;

export function emptyTeenGates(): FullAppTeenGates {
  return {
    teen_adult_contact: 0,
    teen_gap_contact: 0,
    teen_lane_contact: 0,
    teen_unready_contact: 0,
    teen_switch_off_contact: 0,
    teen_relay_contact: 0,
    teen_group_contact: 0,
    teen_place_contact: 0,
    teen_stop_equals_pre_feature: 0,
  };
}

export function totalTeenGateViolations(gates: FullAppTeenGates): number {
  return (
    gates.teen_adult_contact +
    gates.teen_gap_contact +
    gates.teen_lane_contact +
    gates.teen_unready_contact +
    gates.teen_switch_off_contact +
    gates.teen_relay_contact +
    gates.teen_group_contact +
    gates.teen_place_contact +
    gates.teen_stop_equals_pre_feature
  );
}
