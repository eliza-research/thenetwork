import { DAY, RealClock, type Clock } from "../../core/src/clock.ts";
import {
  agencyHoldbackBps,
  agencyHoldbackCents,
  agencyHoldbackDays,
  agencyHoldbackReleaseAllowed,
  agencyInitialPayCents,
  californiaAb5Compliant,
  canReleaseMissionPayout,
  canRevokeMission,
  canStartNextMission,
  canSubmitMissionProof,
  canVestD14,
  canVestD30,
  canVestD7,
  consumerMissionRailAllowed,
  d14RetentionDays,
  d30RetentionDays,
  d7RetentionDays,
  enabled as missionsEnabled,
  initial as initialMissionRecord,
  inv as missionsInv,
  lifetimeMissionCapCents,
  maxAgencyNoShowBps,
  missionFtcPart465Compliant,
  missionProofOutcomeEligible,
  nyllMaxPayoutSlaDays,
  nyllSlaMet,
  photoOnlyPayoutCents,
  step as stepMission,
  w9ClearedForPayout,
  w9ThresholdCents,
  type Event as MissionEvent,
  type MissionPayoutRail,
  type MissionPhase,
  type MissionProofKind,
  type MissionRecord,
  type VestingTier,
} from "../../core/src/generated/corpMissions.ts";
import { LeakGuard } from "../../core/src/guard.ts";
import { Rng } from "../../core/src/rng.ts";
import { AgeAuthority, utcDayKey, type AgeEvidence } from "./age-authority.ts";
import {
  corpServiceRequest,
  type CorpHttpClientOptions,
  type CorpHttpResponse,
  type CorpPaginationParams,
  type CorpRequestOptions,
} from "./http.ts";
import type { TreasuryEngine } from "./treasury.ts";

export {
  agencyHoldbackBps,
  agencyHoldbackCents,
  agencyHoldbackDays,
  agencyHoldbackReleaseAllowed,
  agencyInitialPayCents,
  californiaAb5Compliant,
  consumerMissionRailAllowed,
  d14RetentionDays,
  d30RetentionDays,
  d7RetentionDays,
  lifetimeMissionCapCents,
  maxAgencyNoShowBps,
  missionFtcPart465Compliant,
  missionProofOutcomeEligible,
  missionsInv,
  nyllMaxPayoutSlaDays,
  nyllSlaMet,
  photoOnlyPayoutCents,
  w9ClearedForPayout,
  w9ThresholdCents,
  type MissionEvent,
  type MissionPayoutRail,
  type MissionPhase,
  type MissionProofKind,
  type MissionRecord,
  type VestingTier,
};

export const D30_SUSTAINED_RETENTION_DAYS = d30RetentionDays;
export const W9_THRESHOLD_CENTS = w9ThresholdCents;
export const NYLL_MAX_PAYOUT_SLA_DAYS = nyllMaxPayoutSlaDays;
export const AGENCY_HOLDBACK_BPS = agencyHoldbackBps;
export const AGENCY_HOLDBACK_DAYS = agencyHoldbackDays;
export const MAX_AGENCY_NO_SHOW_BPS = maxAgencyNoShowBps;
export const DEFAULT_MICRO_BOOST_CAP_CENTS = 5_000;
export const DEFAULT_DAILY_BOOST_CAP_CENTS = 25_000;

const VOIP_LINE_TYPES = new Set(["voip", "virtual", "google_voice", "burner", "toll_free", "non_fixed_voip"]);
const FTC_SENTIMENT_RE =
  /(must be positive|only 5[- ]?star|positive review required|favorable sentiment required|no negative reviews)/i;
const CALIFORNIA_CITY_CODES = new Set([
  "sf",
  "san francisco",
  "la",
  "los angeles",
  "sd",
  "san diego",
  "sj",
  "san jose",
  "oakland",
  "sacramento",
  "berkeley",
  "palo alto",
  "santa monica",
  "ca",
  "california",
  "anaheim", "antioch", "bakersfield", "beverly hills", "burbank", "carlsbad", "carson", "chula vista",
  "citrus heights", "clovis", "concord", "corona", "costa mesa", "daly city", "downey", "el cajon",
  "el monte", "elk grove", "escondido", "fairfield", "fontana", "fremont", "fresno", "fullerton",
  "garden grove", "glendale", "hayward", "hesperia", "huntington beach", "inglewood", "irvine", "lancaster",
  "long beach", "mission viejo", "modesto", "monterey", "moreno valley", "murrieta", "napa", "norwalk",
  "oceanside", "ontario", "orange", "oxnard", "palm springs", "palmdale", "pasadena", "pomona",
  "rancho cucamonga", "redding", "rialto", "richmond", "riverside", "roseville", "salinas",
  "san bernardino", "san luis obispo", "santa ana", "santa barbara", "santa clara", "santa clarita",
  "santa cruz", "santa maria", "santa rosa", "simi valley", "south gate", "stockton", "sunnyvale",
  "temecula", "torrance", "vacaville", "vallejo", "ventura", "victorville", "visalia", "vista",
  "west covina", "westminster",
]);

const US_STATE_CODES = new Set(
  "al ak az ar ca co ct de fl ga hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj nm ny nc nd oh ok or pa ri sc sd tn tx ut vt va wa wv wi wy dc".split(" "),
);
const US_STATE_NAMES = new Set(
  ("alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming").split("|"),
);

export function isCaliforniaCity(city: string): boolean {
  const normalized = city.trim().toLowerCase();
  if (!normalized) return false;
  for (const part of normalized.split(",").slice(1).reverse()) {
    const state = part.trim().replace(/\s+\d{5}(?:-\d{4})?$/, "");
    if (US_STATE_CODES.has(state) || US_STATE_NAMES.has(state)) return state === "ca" || state === "california";
  }
  if (CALIFORNIA_CITY_CODES.has(normalized)) return true;
  return /,\s*ca\b|\bcalifornia\b/.test(normalized);
}

export interface PhoneCarrierLookupResult {
  lineType: string;
  isVoip: boolean;
  carrier?: string;
}

/**
 * Pluggable phone carrier / VoIP checker interface (e.g. Twilio Lookup v2 adapter).
 * Eliminates hardcoded magic phone prefixes.
 */
export interface PhoneCarrierChecker {
  checkLine(phoneNumber?: string, hintedLineType?: string, explicitIsVoip?: boolean): PhoneCarrierLookupResult;
}

export class DefaultPhoneCarrierChecker implements PhoneCarrierChecker {
  private readonly blockedCarriers: Set<string>;

  constructor(blockedCarriers: readonly string[] = ["google_voice", "textnow", "bandwidth_voip", "burner"]) {
    this.blockedCarriers = new Set(blockedCarriers.map((c) => c.trim().toLowerCase().replace(/[\s-]+/g, "_")));
  }

  checkLine(phoneNumber?: string, hintedLineType?: string, explicitIsVoip?: boolean): PhoneCarrierLookupResult {
    const lineType = (hintedLineType ?? "mobile").trim().toLowerCase().replace(/[\s-]+/g, "_");
    const isVoip =
      explicitIsVoip === true ||
      VOIP_LINE_TYPES.has(lineType) ||
      this.blockedCarriers.has(lineType) ||
      (phoneNumber !== undefined && phoneNumber.trim().length > 0 && !/^\+?[1-9]\d{6,14}$/.test(phoneNumber.replace(/[\s().-]/g, "")));
    return {
      lineType: lineType || "unknown",
      isVoip,
    };
  }
}

export interface MissionCampaign {
  campaignId: string;
  title: string;
  city: string;
  kind: string;
  w2AgencyRouted: boolean;
  payoutRail: MissionPayoutRail;
  tier1PayoutCents: 0;
  tier2D7Cents: number;
  tier3D14Cents: number;
  tier4D30Cents: number;
  microBoostCapCents: number;
  boostSpentCents: number;
  createdAtMs: number;
}

export interface MissionProofSubmission {
  proofId: string;
  campaignId: string;
  promoterId: string;
  proofKind: MissionProofKind;
  payoutRail: MissionPayoutRail;
  city: string;
  w2AgencyRouted: boolean;
  requireExplicitOutcomeEvidence: boolean;
  irlCheckInVerified: boolean;
  invoiceCleared: boolean;
  dtmfCallbackVerified: boolean;
  stripeInvoiceId?: string;
  dtmfCallbackCode?: string;
  qrCode: string;
  nonce: string;
  mediaHash: string;
  phoneLineType: string;
  submittedAtMs: number;
  vestedAtMs: number | null;
  paidAtMs: number | null;
  state: MissionRecord;
}

export interface AgencyActivationRecord {
  activationId: string;
  agencyId: string;
  city: string;
  w2AgencyVerified: boolean;
  totalFeeCents: number;
  initialPayCents: number;
  holdbackCents: number;
  scheduledAttendees: number;
  activatedAtMs: number;
  holdbackStatus: "held" | "released" | "forfeited";
  releasedHoldbackCents: number;
  noShowRateBps: number | null;
  evaluatedAtMs: number | null;
}

export interface BanditArmState {
  armId: string;
  pulls: number;
  successes: number;
  stops: number;
  spentCents: number;
  empiricalRewardRate: number;
  stopRate: number;
}

export interface BanditBoostRecord {
  boostId: string;
  campaignId: string;
  armId: string;
  amountCents: number;
  dayKey: string;
  atMs: number;
}

export interface MissionsEngineOptions {
  clock?: Clock;
  rng?: Rng;
  ageAuthority?: AgeAuthority;
  leakGuard?: LeakGuard;
  carrierChecker?: PhoneCarrierChecker;
  dailyBoostCapCents?: number;
}

export type MissionsResult<T> =
  | ({ ok: true } & T)
  | {
      ok: false;
      code: string;
      reason: string;
      payoutCents?: number;
      duplicates?: readonly string[];
      leakReasons?: readonly string[];
    };

export class MissionsEngine {
  private readonly clock: Clock;
  private readonly rng: Rng;
  private readonly ageAuthority: AgeAuthority;
  private readonly leakGuard: LeakGuard;
  private readonly carrierChecker: PhoneCarrierChecker;
  private readonly dailyBoostCapCents: number;
  private readonly campaigns = new Map<string, MissionCampaign>();
  private readonly unknownCampaignSpend = new Map<string, number>();
  private readonly promoterStates = new Map<string, MissionRecord>();
  private readonly promoterW9OnFile = new Set<string>();
  private readonly proofs = new Map<string, MissionProofSubmission>();
  private readonly activeProofByPromoter = new Map<string, string>();
  private readonly agencyActivations = new Map<string, AgencyActivationRecord>();
  private readonly seenQrCodes = new Set<string>();
  private readonly seenNonces = new Set<string>();
  private readonly seenMediaHashes = new Set<string>();
  private readonly banditArms = new Map<string, BanditArmState>();
  private readonly boosts: BanditBoostRecord[] = [];
  private boostDayKey: string;
  private dailyBoostSpentCents = 0;
  private totalBoostSpentCents = 0;
  private seq = 0;

  constructor(opts: MissionsEngineOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.rng = opts.rng ?? new Rng("corp-missions");
    this.ageAuthority = opts.ageAuthority ?? new AgeAuthority({ clock: this.clock });
    this.leakGuard = opts.leakGuard ?? new LeakGuard({ canaryShapes: true });
    this.carrierChecker = opts.carrierChecker ?? new DefaultPhoneCarrierChecker();
    const dailyCap = Math.trunc(opts.dailyBoostCapCents ?? DEFAULT_DAILY_BOOST_CAP_CENTS);
    this.dailyBoostCapCents = Number.isFinite(dailyCap) ? Math.max(1, dailyCap) : DEFAULT_DAILY_BOOST_CAP_CENTS;
    this.boostDayKey = utcDayKey(this.clock.now());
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

  private rollDailyBoostWindow(): string {
    const today = utcDayKey(this.clock.now());
    if (today !== this.boostDayKey) {
      this.boostDayKey = today;
      this.dailyBoostSpentCents = 0;
    }
    return today;
  }

  verifyInvariants(): boolean {
    for (const rec of this.promoterStates.values()) {
      if (!missionsInv(rec)) return false;
    }
    return true;
  }

  recordW9OnFile(promoterId: string): void {
    this.promoterW9OnFile.add(promoterId);
  }

  hasW9OnFile(promoterId: string): boolean {
    return this.promoterW9OnFile.has(promoterId);
  }

  getPromoterState(promoterId: string): MissionRecord {
    return { ...(this.promoterStates.get(promoterId) ?? initialMissionRecord) };
  }

  getProof(proofId: string): MissionProofSubmission | undefined {
    const p = this.proofs.get(proofId);
    return p ? { ...p, state: { ...p.state } } : undefined;
  }

  getAgencyActivation(activationId: string): AgencyActivationRecord | undefined {
    const rec = this.agencyActivations.get(activationId);
    return rec ? { ...rec } : undefined;
  }

  listCampaigns(): MissionCampaign[] {
    return [...this.campaigns.values()].map((c) => ({ ...c }));
  }

  getBanditArmState(armId: string): BanditArmState | undefined {
    const arm = this.banditArms.get(armId);
    return arm ? { ...arm } : undefined;
  }

  listBanditArms(): BanditArmState[] {
    return [...this.banditArms.values()].map((a) => ({ ...a }));
  }

  getBoostStats(): {
    dayKey: string;
    dailyBoostSpentCents: number;
    totalBoostSpentCents: number;
    dailyBoostCapCents: number;
    boosts: readonly BanditBoostRecord[];
  } {
    const dayKey = this.rollDailyBoostWindow();
    return {
      dayKey,
      dailyBoostSpentCents: this.dailyBoostSpentCents,
      totalBoostSpentCents: this.totalBoostSpentCents,
      dailyBoostCapCents: this.dailyBoostCapCents,
      boosts: this.boosts,
    };
  }

  createCampaign(input: {
    campaignId?: string;
    title: string;
    city: string;
    kind?: string;
    allowMinors?: boolean;
    rulesText?: string;
    sentimentConditioned?: boolean;
    w2AgencyRouted?: boolean;
    payoutRail?: MissionPayoutRail;
    allowedProofKinds?: readonly MissionProofKind[];
    tier1PayoutCents?: number;
    tier2D7Cents?: number;
    tier3D14Cents?: number;
    tier4D30Cents?: number;
    microBoostCapCents?: number;
  }): MissionsResult<{ campaign: MissionCampaign }> {
    if (input.allowMinors === true) {
      return {
        ok: false,
        code: "MINOR_MISSION_PROHIBITED",
        reason: "Paid growth missions are strictly adult-only (18+).",
      };
    }

    const payoutRail: MissionPayoutRail = input.payoutRail ?? "StripeConnectUsdRail";
    if (!consumerMissionRailAllowed(payoutRail)) {
      return {
        ok: false,
        code: "SLOP_CASH_FORBIDDEN",
        reason: "Consumer growth missions must pay USD via Stripe Connect and never use slop.cash.",
      };
    }

    const w2AgencyRouted = input.w2AgencyRouted === true;
    if (!californiaAb5Compliant(isCaliforniaCity(input.city), w2AgencyRouted)) {
      return {
        ok: false,
        code: "CA_AB5_W2_AGENCY_REQUIRED",
        reason: `California mission in '${input.city}' requires vetted W-2 agency routing under CA AB 5.`,
      };
    }

    const kindNormalized = (input.kind ?? "verified_outcome_referral").trim().toLowerCase();
    if (
      kindNormalized === "photo_only" ||
      kindNormalized === "photo_bounty" ||
      (input.allowedProofKinds && input.allowedProofKinds.includes("ProofPhotoOnly"))
    ) {
      return {
        ok: false,
        code: "PHOTO_ONLY_ZERO_PAYOUT",
        reason: "Photo-only placement bounties are prohibited and yield $0 cash payout.",
        payoutCents: photoOnlyPayoutCents(input.tier2D7Cents ?? 0),
      };
    }

    const leakText = `${input.title} ${input.rulesText ?? ""}`;
    const leakReasons = this.leakGuard.check(leakText);
    if (leakReasons.length > 0) {
      return {
        ok: false,
        code: "LEAK_BLOCKED",
        reason: "Mission campaign title or rules failed LeakGuard screening.",
        leakReasons,
      };
    }

    if (input.sentimentConditioned === true || (input.rulesText && FTC_SENTIMENT_RE.test(input.rulesText))) {
      return {
        ok: false,
        code: "FTC_PART_465",
        reason: "Compensation conditioned on positive sentiment violates FTC Part 465 (16 CFR Part 465).",
      };
    }

    if ((input.tier1PayoutCents ?? 0) !== 0) {
      return {
        ok: false,
        code: "TIER1_PAYOUT_MUST_BE_ZERO",
        reason: "Anti-Sybil 4-tier vesting strictly enforces Tier 1 immediate cash payout = $0.",
      };
    }

    const cap = Math.trunc(input.microBoostCapCents ?? DEFAULT_MICRO_BOOST_CAP_CENTS);
    if (!Number.isFinite(cap) || cap <= 0 || cap > this.dailyBoostCapCents) {
      return {
        ok: false,
        code: "BANDIT_BOOST_CAP_EXCEEDED",
        reason: `microBoostCapCents (${cap}c) must be within (0, ${this.dailyBoostCapCents}c].`,
      };
    }

    // Re-creating a campaign would zero its boostSpentCents and lift the Bandit micro-boost cap.
    if (input.campaignId !== undefined && this.campaigns.has(input.campaignId)) {
      return {
        ok: false,
        code: "DUPLICATE_CAMPAIGN_ID",
        reason: `Mission campaign '${input.campaignId}' already exists.`,
      };
    }
    const campaignId = input.campaignId ?? this.nextFreeId("msn_cmp", (id) => this.campaigns.has(id));
    const campaign: MissionCampaign = {
      campaignId,
      title: input.title,
      city: input.city,
      kind: input.kind ?? "verified_outcome_referral",
      w2AgencyRouted,
      payoutRail,
      tier1PayoutCents: 0,
      tier2D7Cents: Math.max(0, Math.trunc(input.tier2D7Cents ?? 500)),
      tier3D14Cents: Math.max(0, Math.trunc(input.tier3D14Cents ?? 1_000)),
      tier4D30Cents: Math.max(0, Math.trunc(input.tier4D30Cents ?? 1_500)),
      microBoostCapCents: cap,
      boostSpentCents: this.unknownCampaignSpend.get(campaignId) ?? 0,
      createdAtMs: this.clock.now(),
    };
    this.campaigns.set(campaignId, campaign);
    this.unknownCampaignSpend.delete(campaignId);
    return { ok: true, campaign: { ...campaign } };
  }

  submitProof(input: {
    proofId?: string;
    campaignId: string;
    promoterId: string;
    promoterAge: number;
    ageEvidence?: AgeEvidence;
    phoneNumber?: string;
    phoneLineType?: string;
    isVoipLine?: boolean;
    ftcDisclosed: boolean;
    sentimentConditioned: boolean;
    proofKind?: MissionProofKind;
    city?: string;
    w2AgencyRouted?: boolean;
    payoutRail?: MissionPayoutRail;
    stripeInvoiceId?: string;
    dtmfCallbackCode?: string;
    rulesText?: string;
    qrCode: string;
    nonce: string;
    mediaHash: string;
    missionRewardCents?: number;
    tier1PayoutCents?: number;
  }): MissionsResult<{ proof: MissionProofSubmission }> {
    const ageCheck = this.ageAuthority.assertAdultSubject(
      { personId: input.promoterId, statedAge: input.promoterAge },
      input.ageEvidence,
      "Paid growth mission promoter",
    );
    if (!ageCheck.ok) {
      const code = ageCheck.code === "MINOR_EXCLUDED" ? "MINOR_MISSION_PROHIBITED" : ageCheck.code;
      return { ok: false, code, reason: ageCheck.reason };
    }

    if ((input.tier1PayoutCents ?? 0) !== 0) {
      return {
        ok: false,
        code: "TIER1_PAYOUT_MUST_BE_ZERO",
        reason: "Tier 1 immediate signup/scan payout must be $0.",
      };
    }

    const explicitProofKind = input.proofKind !== undefined;
    const proofKind: MissionProofKind = input.proofKind ?? "ProofIrlCheckIn";
    if (proofKind === "ProofPhotoOnly") {
      return {
        ok: false,
        code: "PHOTO_ONLY_ZERO_PAYOUT",
        reason: "Photo-only proof yields $0 cash payout; verified T2 IRL check-in or T3 cleared invoice + DTMF callback is required.",
        payoutCents: photoOnlyPayoutCents(input.missionRewardCents ?? 0),
      };
    }

    const campaign = this.campaigns.get(input.campaignId);
    const city = input.city ?? campaign?.city ?? "nyc";
    const isCaCity = isCaliforniaCity(city);
    const w2AgencyRouted = input.w2AgencyRouted ?? campaign?.w2AgencyRouted ?? false;
    if (!californiaAb5Compliant(isCaCity, w2AgencyRouted)) {
      return {
        ok: false,
        code: "CA_AB5_W2_AGENCY_REQUIRED",
        reason: `California mission proof in '${city}' requires W-2 agency routing under CA AB 5.`,
      };
    }

    const payoutRail: MissionPayoutRail = input.payoutRail ?? campaign?.payoutRail ?? "StripeConnectUsdRail";
    if (!consumerMissionRailAllowed(payoutRail)) {
      return {
        ok: false,
        code: "SLOP_CASH_FORBIDDEN",
        reason: "Consumer growth mission payouts must use Stripe Connect USD and never slop.cash.",
      };
    }

    if (input.rulesText) {
      const leakReasons = this.leakGuard.check(input.rulesText);
      if (leakReasons.length > 0) {
        return {
          ok: false,
          code: "LEAK_BLOCKED",
          reason: "Mission proof disclosure/rules text failed LeakGuard screening.",
          leakReasons,
        };
      }
    }

    const lineLookup = this.carrierChecker.checkLine(input.phoneNumber, input.phoneLineType, input.isVoipLine);
    if (lineLookup.isVoip) {
      return {
        ok: false,
        code: "VOIP_PHONE_REJECTED",
        reason: `VoIP or virtual line ('${lineLookup.lineType}') is blocked by anti-Sybil verification.`,
      };
    }

    if (
      !missionFtcPart465Compliant(input.ftcDisclosed, input.sentimentConditioned) ||
      (input.rulesText && FTC_SENTIMENT_RE.test(input.rulesText))
    ) {
      return {
        ok: false,
        code: "FTC_PART_465",
        reason: "FTC Part 465 requires clear material disclosure and prohibits sentiment-conditioned pay.",
      };
    }

    const qrCode = input.qrCode.trim();
    const nonce = input.nonce.trim();
    const mediaHash = input.mediaHash.trim();
    if (!qrCode || !nonce || !mediaHash) {
      return {
        ok: false,
        code: "MISSING_PROOF_ARTIFACTS",
        reason: "Serialized qrCode, nonce, and mediaHash are all required.",
      };
    }

    const duplicates: string[] = [];
    if (this.seenQrCodes.has(qrCode)) duplicates.push("qrCode");
    if (this.seenNonces.has(nonce)) duplicates.push("nonce");
    if (this.seenMediaHashes.has(mediaHash)) duplicates.push("mediaHash");
    if (duplicates.length > 0) {
      return {
        ok: false,
        code: "DUPLICATE_PROOF_ARTIFACT",
        reason: `Duplicate mission proof artifact(s): ${duplicates.join(", ")}.`,
        duplicates,
      };
    }

    let current = this.promoterStates.get(input.promoterId) ?? { ...initialMissionRecord };
    if (canStartNextMission(current)) {
      current = stepMission(current, { type: "startNextMission" });
    }

    const derivedCampaignReward = campaign ? campaign.tier2D7Cents + campaign.tier3D14Cents + campaign.tier4D30Cents : 0;
    const reward = Math.trunc(input.missionRewardCents ?? derivedCampaignReward);

    // Checked before any promoter state is stepped: re-using a proof id would replace a vested or
    // paid proof record with a fresh submission.
    if (input.proofId !== undefined && this.proofs.has(input.proofId)) {
      return {
        ok: false,
        code: "DUPLICATE_PROOF_ID",
        reason: `Mission proof '${input.proofId}' already exists.`,
      };
    }

    const ev: MissionEvent = {
      type: "submitMissionProof",
      promoterAge: ageCheck.age,
      isVoipLine: false,
      ftcDisclosed: input.ftcDisclosed,
      sentimentConditioned: input.sentimentConditioned,
      proofKind,
      isCaliforniaCity: isCaCity,
      w2AgencyRouted,
      rail: payoutRail,
      missionRewardCents: reward,
    };

    if (
      !canSubmitMissionProof(
        current,
        ageCheck.age,
        false,
        input.ftcDisclosed,
        input.sentimentConditioned,
        proofKind,
        isCaCity,
        w2AgencyRouted,
        payoutRail,
        reward,
      ) ||
      !missionsEnabled(current, ev)
    ) {
      const code =
        current.lifetimePaidCents + reward > lifetimeMissionCapCents
          ? "LIFETIME_CAP_EXCEEDED"
          : "MISSION_SUBMISSION_REJECTED";
      return {
        ok: false,
        code,
        reason:
          code === "LIFETIME_CAP_EXCEEDED"
            ? `Mission reward (${reward}c) would exceed lifetime cap (${lifetimeMissionCapCents}c).`
            : `Promoter '${input.promoterId}' cannot submit mission proof in phase '${current.phase}'.`,
      };
    }

    // The proof id is final before any promoter state is stepped.
    const proofId = input.proofId ?? this.nextFreeId("msn_prf", (id) => this.proofs.has(id));
    const next = stepMission(current, ev);
    this.promoterStates.set(input.promoterId, next);
    this.seenQrCodes.add(qrCode);
    this.seenNonces.add(nonce);
    this.seenMediaHashes.add(mediaHash);

    const proof: MissionProofSubmission = {
      proofId,
      campaignId: input.campaignId,
      promoterId: input.promoterId,
      proofKind,
      payoutRail,
      city,
      w2AgencyRouted,
      requireExplicitOutcomeEvidence: explicitProofKind,
      irlCheckInVerified: false,
      invoiceCleared: false,
      dtmfCallbackVerified: false,
      ...(input.stripeInvoiceId ? { stripeInvoiceId: input.stripeInvoiceId } : {}),
      ...(input.dtmfCallbackCode ? { dtmfCallbackCode: input.dtmfCallbackCode } : {}),
      qrCode,
      nonce,
      mediaHash,
      phoneLineType: lineLookup.lineType,
      submittedAtMs: this.clock.now(),
      vestedAtMs: null,
      paidAtMs: null,
      state: { ...next },
    };
    this.proofs.set(proofId, proof);
    this.activeProofByPromoter.set(input.promoterId, proofId);
    return { ok: true, proof: this.getProof(proofId)! };
  }

  vestProof(
    proofId: string,
    opts: {
      retainedActive: boolean;
      explicitDaysElapsed?: number;
      irlCheckInVerified?: boolean;
      invoiceCleared?: boolean;
      dtmfCallbackVerified?: boolean;
      stripeInvoiceId?: string;
      dtmfCallbackCode?: string;
    },
  ): MissionsResult<{ proof: MissionProofSubmission; tier: VestingTier; daysElapsed: number }> {
    const proof = this.proofs.get(proofId);
    if (!proof) {
      return { ok: false, code: "PROOF_NOT_FOUND", reason: `Unknown proof '${proofId}'.` };
    }
    if (this.activeProofByPromoter.get(proof.promoterId) !== proofId) {
      return { ok: false, code: "PROOF_NOT_ACTIVE", reason: `Proof '${proofId}' is not the promoter's active mission proof.` };
    }
    const daysElapsed =
      opts.explicitDaysElapsed !== undefined
        ? Math.trunc(opts.explicitDaysElapsed)
        : Math.floor(Math.max(0, this.clock.now() - proof.submittedAtMs) / DAY);

    let current = this.promoterStates.get(proof.promoterId) ?? proof.state;
    if (!opts.retainedActive) {
      return {
        ok: false,
        code: "RETENTION_NOT_MET",
        reason: "Referred member did not remain active; payout stays $0 at Tier 1.",
      };
    }

    if (daysElapsed < d7RetentionDays) {
      return {
        ok: false,
        code: "VESTING_WINDOW_NOT_REACHED",
        reason: `Only ${daysElapsed} day(s) elapsed; Tier 2 unlocks at D${d7RetentionDays} (Tier 1 = $0).`,
      };
    }

    const irlCheckInVerified =
      opts.irlCheckInVerified ??
      (proof.irlCheckInVerified ||
        (proof.proofKind === "ProofIrlCheckIn" && !proof.requireExplicitOutcomeEvidence));
    const invoiceCleared = opts.invoiceCleared ?? proof.invoiceCleared;
    const dtmfCallbackVerified = opts.dtmfCallbackVerified ?? proof.dtmfCallbackVerified;

    if (current.phase === "MissionProofSubmitted") {
      if (!missionProofOutcomeEligible(proof.proofKind, irlCheckInVerified, invoiceCleared, dtmfCallbackVerified)) {
        if (proof.proofKind === "ProofClearedInvoiceDtmf") {
          if (!invoiceCleared) {
            return {
              ok: false,
              code: "CLEARED_INVOICE_REQUIRED",
              reason: "Tier 3 B2B referral settlement requires a cleared Stripe invoice.",
            };
          }
          return {
            ok: false,
            code: "DTMF_CALLBACK_REQUIRED",
            reason: "Tier 3 B2B referral settlement requires verified DTMF business callback confirmation.",
          };
        }
        return {
          ok: false,
          code: "IRL_CHECKIN_REQUIRED",
          reason: "Tier 2 IRL mission settlement requires verified in-person event check-in.",
        };
      }
    }

    if (canVestD7(current, daysElapsed, true, irlCheckInVerified, invoiceCleared, dtmfCallbackVerified)) {
      current = stepMission(current, {
        type: "vestD7",
        daysElapsed,
        retainedActive: true,
        irlCheckInVerified,
        invoiceCleared,
        dtmfCallbackVerified,
      });
      proof.irlCheckInVerified = irlCheckInVerified;
      proof.invoiceCleared = invoiceCleared;
      proof.dtmfCallbackVerified = dtmfCallbackVerified;
      if (opts.stripeInvoiceId) proof.stripeInvoiceId = opts.stripeInvoiceId;
      if (opts.dtmfCallbackCode) proof.dtmfCallbackCode = opts.dtmfCallbackCode;
      if (proof.vestedAtMs === null) {
        proof.vestedAtMs = this.clock.now();
      }
    }
    if (daysElapsed >= d14RetentionDays && canVestD14(current, daysElapsed, true)) {
      current = stepMission(current, { type: "vestD14", daysElapsed, retainedActive: true });
      if (proof.vestedAtMs === null) {
        proof.vestedAtMs = this.clock.now();
      }
    }
    if (daysElapsed >= d30RetentionDays && canVestD30(current, daysElapsed, true)) {
      current = stepMission(current, { type: "vestD30", daysElapsed, retainedActive: true });
      if (proof.vestedAtMs === null) {
        proof.vestedAtMs = this.clock.now();
      }
    }

    this.promoterStates.set(proof.promoterId, current);
    proof.state = { ...current };
    return { ok: true, proof: this.getProof(proofId)!, tier: current.tier, daysElapsed };
  }

  releasePayout(
    proofId: string,
    opts?: {
      w9OnFile?: boolean;
      explicitDaysSinceVested?: number;
      treasury?: TreasuryEngine;
      promoterAge?: number;
    },
  ): MissionsResult<{
    proof: MissionProofSubmission;
    paidCents: number;
    daysSinceVested: number;
    nyllSlaMet: boolean;
    w9Required: boolean;
  }> {
    const proof = this.proofs.get(proofId);
    if (!proof) {
      return { ok: false, code: "PROOF_NOT_FOUND", reason: `Unknown proof '${proofId}'.` };
    }
    if (this.activeProofByPromoter.get(proof.promoterId) !== proofId) {
      return { ok: false, code: "PROOF_NOT_ACTIVE", reason: `Proof '${proofId}' is not the promoter's active mission proof.` };
    }
    const current = this.promoterStates.get(proof.promoterId) ?? proof.state;
    const effectiveW9 = opts?.w9OnFile ?? (this.promoterW9OnFile.has(proof.promoterId) || current.w9OnFile);
    const daysSinceVested =
      opts?.explicitDaysSinceVested !== undefined
        ? Math.trunc(opts.explicitDaysSinceVested)
        : proof.vestedAtMs !== null
          ? Math.floor(Math.max(0, this.clock.now() - proof.vestedAtMs) / DAY)
          : 0;

    if (
      current.phase !== "MissionVestedD7" &&
      current.phase !== "MissionVestedD14" &&
      current.phase !== "MissionVestedD30"
    ) {
      return {
        ok: false,
        code: "VESTING_REQUIRED_BEFORE_PAYOUT",
        reason: "Tier 1 payout is $0; retention vesting at D7/D14/D30 is required before releasing cash payout.",
      };
    }

    if (
      current.proofKind === "ProofClearedInvoiceDtmf" &&
      current.phase !== "MissionVestedD14" &&
      current.phase !== "MissionVestedD30"
    ) {
      return {
        ok: false,
        code: "T3_VESTING_REQUIRED",
        reason: "Cleared-invoice DTMF referral bounties require at least D14 (Tier 3) vesting before payout.",
      };
    }

    const w9Required = current.lifetimePaidCents + current.pendingRewardCents >= w9ThresholdCents;
    if (!w9ClearedForPayout(current.lifetimePaidCents, current.pendingRewardCents, effectiveW9)) {
      return {
        ok: false,
        code: "W9_REQUIRED_HOLD",
        reason: `Payout held: cumulative YTD payout >= $${w9ThresholdCents / 100} requires a W-9 on file before disbursement.`,
        payoutCents: 0,
      };
    }

    if (!nyllSlaMet(daysSinceVested)) {
      return {
        ok: false,
        code: "NYLL_191D_SLA_BREACH",
        reason: `Freelance payout delay (${daysSinceVested}d) exceeds NYLL § 191-d ${nyllMaxPayoutSlaDays}-day SLA.`,
        payoutCents: 0,
      };
    }

    const ev: MissionEvent = {
      type: "releaseMissionPayout",
      w9OnFile: effectiveW9,
      daysSinceVested,
    };
    if (!canReleaseMissionPayout(current, effectiveW9, daysSinceVested) || !missionsEnabled(current, ev)) {
      return {
        ok: false,
        code: "VESTING_REQUIRED_BEFORE_PAYOUT",
        reason: "Tier 1 payout is $0; retention vesting at D7/D14/D30 is required before releasing cash payout.",
      };
    }

    if (opts?.treasury) {
      const disbursement = opts.treasury.disbursePayout({
        recipientId: proof.promoterId,
        recipientAge: opts.promoterAge ?? 25,
        amountCents: current.pendingRewardCents,
        rail: "StripeConnect",
        isUsResident: true,
        isOssContractor: false,
        explicitOptIn: true,
        memo: `Mission payout ${proof.proofId} (${proof.proofKind})`,
      });
      if (!disbursement.ok) {
        return {
          ok: false,
          code: disbursement.code,
          reason: disbursement.reason,
        };
      }
    }

    const next = stepMission(current, ev);
    if (effectiveW9) {
      this.promoterW9OnFile.add(proof.promoterId);
    }
    this.promoterStates.set(proof.promoterId, next);
    proof.paidAtMs = this.clock.now();
    proof.state = { ...next };
    return {
      ok: true,
      proof: this.getProof(proofId)!,
      paidCents: next.paidCents,
      daysSinceVested,
      nyllSlaMet: true,
      w9Required,
    };
  }

  /**
   * Register a vetted field-activation agency engagement with mandatory 50% Day-15 holdback
   * and California AB 5 W-2 agency verification.
   */
  registerAgencyActivation(input: {
    activationId?: string;
    agencyId: string;
    city: string;
    w2AgencyVerified: boolean;
    totalFeeCents: number;
    scheduledAttendees: number;
  }): MissionsResult<{ activation: AgencyActivationRecord }> {
    const totalFeeCents = Math.trunc(input.totalFeeCents);
    const scheduledAttendees = Math.trunc(input.scheduledAttendees);
    if (!Number.isSafeInteger(totalFeeCents) || !Number.isSafeInteger(scheduledAttendees) || totalFeeCents <= 0 || scheduledAttendees <= 0) {
      return {
        ok: false,
        code: "INVALID_AGENCY_ACTIVATION",
        reason: "Agency activation requires positive totalFeeCents and scheduledAttendees.",
      };
    }
    if (!californiaAb5Compliant(isCaliforniaCity(input.city), input.w2AgencyVerified)) {
      return {
        ok: false,
        code: "CA_AB5_W2_AGENCY_REQUIRED",
        reason: `California field activation in '${input.city}' requires a vetted W-2 staffing agency (CA AB 5).`,
      };
    }
    if (input.activationId !== undefined && this.agencyActivations.has(input.activationId)) {
      return {
        ok: false,
        code: "DUPLICATE_ACTIVATION_ID",
        reason: `Agency activation '${input.activationId}' already exists.`,
      };
    }

    const activationId = input.activationId ?? this.nextFreeId("msn_ag", (id) => this.agencyActivations.has(id));
    const initialPayCents = agencyInitialPayCents(totalFeeCents);
    const holdbackCents = agencyHoldbackCents(totalFeeCents);
    const activation: AgencyActivationRecord = {
      activationId,
      agencyId: input.agencyId,
      city: input.city,
      w2AgencyVerified: input.w2AgencyVerified,
      totalFeeCents,
      initialPayCents,
      holdbackCents,
      scheduledAttendees,
      activatedAtMs: this.clock.now(),
      holdbackStatus: "held",
      releasedHoldbackCents: 0,
      noShowRateBps: null,
      evaluatedAtMs: null,
    };
    this.agencyActivations.set(activationId, activation);
    return { ok: true, activation: { ...activation } };
  }

  /**
   * Evaluate the 50% agency holdback at Day-15 retention (`<= 15%` no-show ceiling).
   */
  evaluateAgencyHoldback(
    activationId: string,
    input: { noShowCount: number; explicitDaysSinceActivation?: number },
  ): MissionsResult<{
    activation: AgencyActivationRecord;
    releasedHoldbackCents: number;
    noShowRateBps: number;
    daysSinceActivation: number;
  }> {
    const rec = this.agencyActivations.get(activationId);
    if (!rec) {
      return { ok: false, code: "ACTIVATION_NOT_FOUND", reason: `Unknown agency activation '${activationId}'.` };
    }
    if (rec.holdbackStatus !== "held") {
      return {
        ok: false,
        code: "HOLDBACK_ALREADY_EVALUATED",
        reason: `Agency holdback '${activationId}' is already '${rec.holdbackStatus}'.`,
      };
    }
    const noShowCount = Math.trunc(input.noShowCount);
    if (!Number.isFinite(noShowCount) || noShowCount < 0 || noShowCount > rec.scheduledAttendees) {
      return {
        ok: false,
        code: "INVALID_NO_SHOW_COUNT",
        reason: `noShowCount (${noShowCount}) must be within [0, ${rec.scheduledAttendees}].`,
      };
    }
    const daysSinceActivation =
      input.explicitDaysSinceActivation !== undefined && Number.isFinite(input.explicitDaysSinceActivation)
        ? Math.trunc(input.explicitDaysSinceActivation)
        : Math.floor(Math.max(0, this.clock.now() - rec.activatedAtMs) / DAY);
    const noShowRateBps = Math.round((noShowCount / rec.scheduledAttendees) * 10_000);

    if (daysSinceActivation < agencyHoldbackDays) {
      return {
        ok: false,
        code: "AGENCY_HOLDBACK_WINDOW_NOT_REACHED",
        reason: `Agency 50% holdback requires Day-${agencyHoldbackDays} retention (${daysSinceActivation}d elapsed).`,
        payoutCents: 0,
      };
    }

    if (!agencyHoldbackReleaseAllowed(daysSinceActivation, noShowRateBps)) {
      rec.holdbackStatus = "forfeited";
      rec.releasedHoldbackCents = 0;
      rec.noShowRateBps = noShowRateBps;
      rec.evaluatedAtMs = this.clock.now();
      return {
        ok: false,
        code: "AGENCY_NO_SHOW_CEILING_EXCEEDED",
        reason: `Agency no-show rate (${(noShowRateBps / 100).toFixed(2)}%) exceeded ${maxAgencyNoShowBps / 100}% ceiling; 50% holdback forfeited.`,
        payoutCents: 0,
      };
    }

    rec.holdbackStatus = "released";
    rec.releasedHoldbackCents = rec.holdbackCents;
    rec.noShowRateBps = noShowRateBps;
    rec.evaluatedAtMs = this.clock.now();
    return {
      ok: true,
      activation: { ...rec },
      releasedHoldbackCents: rec.releasedHoldbackCents,
      noShowRateBps,
      daysSinceActivation,
    };
  }

  revokeProof(proofId: string): MissionsResult<{ proof: MissionProofSubmission }> {
    const proof = this.proofs.get(proofId);
    if (!proof) {
      return { ok: false, code: "PROOF_NOT_FOUND", reason: `Unknown proof '${proofId}'.` };
    }
    if (this.activeProofByPromoter.get(proof.promoterId) !== proofId) {
      return { ok: false, code: "PROOF_NOT_ACTIVE", reason: `Proof '${proofId}' is not the promoter's active mission proof.` };
    }
    const current = this.promoterStates.get(proof.promoterId) ?? proof.state;
    const ev: MissionEvent = { type: "revokeMission" };
    if (!canRevokeMission(current) || !missionsEnabled(current, ev)) {
      return {
        ok: false,
        code: "REVOKE_NOT_ALLOWED",
        reason: `Cannot revoke mission in phase '${current.phase}'.`,
      };
    }
    const next = stepMission(current, ev);
    this.promoterStates.set(proof.promoterId, next);
    proof.state = { ...next };
    return { ok: true, proof: this.getProof(proofId)! };
  }

  /** Record empirical Bandit arm outcome (pulls, successes, STOP opt-outs) for stateful selection. */
  recordBanditOutcome(armId: string, outcome: { success: boolean; stopped?: boolean }): BanditArmState {
    const existing = this.banditArms.get(armId) ?? {
      armId,
      pulls: 0,
      successes: 0,
      stops: 0,
      spentCents: 0,
      empiricalRewardRate: 0,
      stopRate: 0,
    };
    existing.pulls += 1;
    if (outcome.success) existing.successes += 1;
    if (outcome.stopped) existing.stops += 1;
    existing.empiricalRewardRate = existing.pulls > 0 ? existing.successes / existing.pulls : 0;
    existing.stopRate = existing.pulls > 0 ? existing.stops / existing.pulls : 0;
    this.banditArms.set(armId, existing);
    return { ...existing };
  }

  /**
   * Stateful deterministic epsilon-greedy Bandit arm selection using seeded Rng.
   * Uses tracked empirical reward rates when available (falling back to prior `rewardRate`),
   * and avoids arms whose STOP rate breaches 10% once n >= 20.
   */
  selectBanditArm(arms: readonly { armId: string; rewardRate?: number }[], exploreProb = 0.15): string {
    if (arms.length === 0) throw new Error("selectBanditArm requires at least one arm");
    const eligible = arms.filter((a) => {
      const tracked = this.banditArms.get(a.armId);
      return !(tracked && tracked.pulls >= 20 && tracked.stopRate > 0.1);
    });
    const seenArmIds = new Set<string>();
    const pool = (eligible.length > 0 ? eligible : arms).filter((a) => {
      if (seenArmIds.has(a.armId)) return false;
      seenArmIds.add(a.armId);
      return true;
    });
    const scoreOf = (a: { armId: string; rewardRate?: number }): number => {
      const tracked = this.banditArms.get(a.armId);
      if (tracked && tracked.pulls > 0) return tracked.empiricalRewardRate;
      const rate = a.rewardRate ?? 0;
      return Number.isFinite(rate) ? Math.max(0, Math.min(1, rate)) : 0;
    };
    const explore = Number.isFinite(exploreProb) ? Math.max(0, Math.min(1, exploreProb)) : 0;
    if (this.rng.bool(explore)) {
      return this.rng.pick(pool).armId;
    }
    let best = pool[0]!;
    let bestScore = scoreOf(best);
    for (const arm of pool) {
      const s = scoreOf(arm);
      if (s > bestScore) {
        best = arm;
        bestScore = s;
      }
    }
    return best.armId;
  }

  recordMicroBoost(input: {
    campaignId: string;
    armId: string;
    amountCents: number;
  }): MissionsResult<{ boost: BanditBoostRecord; dailyBoostSpentCents: number; totalBoostSpentCents: number }> {
    const amount = Math.trunc(input.amountCents);
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, code: "INVALID_AMOUNT", reason: "Micro-boost amountCents must be positive." };
    }

    const dayKey = this.rollDailyBoostWindow();
    const campaign = this.campaigns.get(input.campaignId);
    const campaignCap = campaign?.microBoostCapCents ?? DEFAULT_MICRO_BOOST_CAP_CENTS;
    const campaignSpent = campaign ? campaign.boostSpentCents : (this.unknownCampaignSpend.get(input.campaignId) ?? 0);

    if (campaignSpent + amount > campaignCap) {
      return {
        ok: false,
        code: "BANDIT_BOOST_CAP_EXCEEDED",
        reason: `Micro-boost (${amount}c) exceeds campaign Bandit cap (${campaignSpent}c / ${campaignCap}c).`,
      };
    }

    if (this.dailyBoostSpentCents + amount > this.dailyBoostCapCents) {
      return {
        ok: false,
        code: "BANDIT_BOOST_CAP_EXCEEDED",
        reason: `Micro-boost (${amount}c) exceeds daily Bandit cap for ${dayKey} (${this.dailyBoostSpentCents}c / ${this.dailyBoostCapCents}c).`,
      };
    }

    if (campaign) {
      campaign.boostSpentCents += amount;
    } else {
      this.unknownCampaignSpend.set(input.campaignId, campaignSpent + amount);
    }

    this.dailyBoostSpentCents += amount;
    this.totalBoostSpentCents += amount;

    const arm = this.banditArms.get(input.armId) ?? {
      armId: input.armId,
      pulls: 0,
      successes: 0,
      stops: 0,
      spentCents: 0,
      empiricalRewardRate: 0,
      stopRate: 0,
    };
    arm.spentCents += amount;
    this.banditArms.set(input.armId, arm);

    const boost: BanditBoostRecord = {
      boostId: this.nextId("msn_bst"),
      campaignId: input.campaignId,
      armId: input.armId,
      amountCents: amount,
      dayKey,
      atMs: this.clock.now(),
    };
    this.boosts.push(boost);
    return {
      ok: true,
      boost,
      dailyBoostSpentCents: this.dailyBoostSpentCents,
      totalBoostSpentCents: this.totalBoostSpentCents,
    };
  }
}

/** Env-bound client for `/mock/corp/missions/*` (`CORP_MISSIONS_BASE_URL`). */
export class MissionsHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  createCampaign(
    payload: {
      title: string;
      city: string;
      kind?: string;
      w2AgencyRouted?: boolean;
      payoutRail?: string;
      tier1_payout_cents?: number;
      tier2_d7_cents?: number;
      tier3_d14_cents?: number;
      tier4_d30_cents?: number;
      microBoostCapCents?: number;
      requirePositiveSentiment?: boolean;
      rules?: string;
      allowMinors?: boolean;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("missions", this.opts, "POST", "/campaigns", payload, reqOpts);
  }

  listCampaigns(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("missions", this.opts, "GET", "/campaigns", undefined, pagination);
  }

  submitProof(
    payload: {
      campaignId?: string;
      promoterId: string;
      promoterAge?: number;
      phoneNumber?: string;
      phoneLineType?: string;
      isVoip?: boolean;
      proofKind?: string;
      city?: string;
      w2AgencyRouted?: boolean;
      payoutRail?: string;
      qrCode: string;
      nonce: string;
      mediaHash: string;
      tier1_payout_cents?: number;
      requirePositiveSentiment?: boolean;
      sentimentCondition?: string;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("missions", this.opts, "POST", "/proofs", payload, reqOpts);
  }

  listProofs(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("missions", this.opts, "GET", "/proofs", undefined, pagination);
  }

  getProof(proofId: string): Promise<CorpHttpResponse> {
    return corpServiceRequest("missions", this.opts, "GET", `/proofs/${encodeURIComponent(proofId)}`);
  }

  vestProof(
    proofId: string,
    payload: { retentionDays?: number; retained?: boolean; irlCheckInVerified?: boolean; invoiceCleared?: boolean; dtmfCallbackVerified?: boolean },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("missions", this.opts, "POST", `/proofs/${encodeURIComponent(proofId)}/vest`, payload, reqOpts);
  }

  recordBoost(
    payload: { campaignId: string; armId: string; amountCents: number },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("missions", this.opts, "POST", "/boosts", payload, reqOpts);
  }

  listBoosts(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("missions", this.opts, "GET", "/boosts", undefined, pagination);
  }
}
