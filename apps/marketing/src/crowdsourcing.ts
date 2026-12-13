// Tier-4 zero-human-intervention hiring, agency booking, creator recruitment,
// outbound outreach gating, and deterministic proof-of-work verification engine (Node 26).
// All outreach, proof approvals, spend authorization, and city labor/flier compliance
// delegate to canonical ./policy.ts, ./constants.ts, and ./cities.ts.

import { RealClock } from "../../../packages/core/src/clock.ts";
import { gmailDraftEligible, gmailOpeningRecoveryMinutes } from "../../../packages/core/src/generated/marketingPolicy.ts";
import {
  GmailComposeNotStarted,
  type GmailLocalAdapter,
  parseGmailDraft,
  type GmailDraft,
} from "./adapters/gmail-draft.ts";
import { type LeakGuard } from "../../../packages/core/src/guard.ts";
import { parseOptOut } from "../../../packages/core/src/replies.ts";
import type { BufferedTrajectoryWriter } from "../../../packages/core/src/trajectory/writer.ts";
import {
  spendAuthFromCampaign,
  type PaidAdapterRegistry,
} from "./adapters/paid.ts";
import {
  type SocialAdapterRegistry,
  type SocialPlatform,
} from "./adapters/social.ts";
import {
  AntiFraudEngine,
  evaluateTripleFtc,
  verifyPhoneLineTypeViaTwilio,
  type TripleFtcCheckInput,
} from "./antifraud.ts";
import {
  isDeployedEnvironment,
  resolveMockBaseUrl,
  stripTrailingSimpleStopLine,
  type MarketingComplianceRuntime,
} from "./compliance-runtime.ts";
import {
  checkCityHiringCompliance,
  getCityConfig,
  matchesCityTransitOrLocality,
  type CityLaunchConfig,
} from "./cities.ts";
import {
  ANTI_POSTING_NOTICE,
  buildOpsContractUrl,
  buildOpsReleaseUrl,
  currencySymbolFor,
  DEFAULT_DAILY_OUTREACH_CAP,
  formatMoney,
  FTC_DISCLOSURE_CLAUSE,
  marketingAdultAge,
  marketingLeakAllowlist,
  MTA_EXCLUSION_NOTICE,
  NY_RELEASE_CLAUSE,
  RENTAHUMAN_BUYER_FEE_RATE,
  RENTAHUMAN_MCP_ENDPOINT,
  renderMarketingEmailTemplate,
} from "./constants.ts";
import type { FiatPayoutState, FiatPayoutTransport } from "./fiat-payout.ts";
import {
  DEFAULT_CONSUMER_PAYOUT_MODE,
  resolvePayoutRailForTask,
  type PayoutSettlementMode,
  type SettlementStatus,
} from "./slop-cash-bridge.ts";
import { detectUnderageText } from "./llm-cache.ts";
import { checkLinkedHumanContactFence, recordHumanOptOut, type NetworkCoreBridge } from "./network-bridge.ts";
import { VETTED_NYC_AGENCIES } from "./nyc-seed.ts";
import { assertNotCraigslistOutbound } from "./platform-playbooks.ts";
import {
  createMarketingLeakGuard,
  evaluateAntiFraudPayout,
  evaluateContactHygiene,
  evaluateOutreachPolicy,
  evaluateProofPolicy,
  evaluateSpendAuth,
  isAdultReading,
  isGlobalOptOutText,
  isLocalQuietHours,
  keyedContactHash,
  minAgeReading,
  PolicyViolationError,
} from "./policy.ts";
import type { MarketingStore } from "./store.ts";
import { HttpValidationError } from "./validation.ts";
import type {
  BudgetEntry,
  Campaign,
  Clock,
  ContactSuppression,
  HumanPartner,
  ImplementationTier,
  MarketingTask,
  OutreachChannel,
  OutreachMessage,
  PhoneLineType,
  ProofKind,
  ProofSubmission,
  TaskKind,
  TaskStatus,
} from "./types.ts";

const ASSIGNABLE_PRE_HIRE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "drafted",
  "posted_or_emailed",
  "applicant_screened",
  "contract_sent",
]);

function isExplicitBanSuppressionReason(reason: string | undefined): boolean {
  return Boolean(
    reason &&
      /(?:^|[^a-z0-9])(?:ban(?:ned)?|fraud(?:ulent)?|sybil|hostile|abus(?:e|ive)|harass(?:ment)?|scam)(?:$|[^a-z0-9])/i.test(
        reason,
      ),
  );
}

export type HiringRole =
  | "street_fliering"
  | "event_activation"
  | "creator_video"
  | "agency_booking"
  | "rentahuman_courier";

export interface HiringPacketOptions {
  neighborhood?: string;
  shiftDate?: string;
  shiftHours?: string;
  qrBatchCode?: string;
  shortLink?: string;
  releaseFormUrl?: string;
  contractUrl?: string;
  targetBrand?: string;
  creatorName?: string;
  recentVideoTitle?: string;
  contractorMode?: "1099_direct" | "w2_agency" | "creator_direct";
  boroughLicenceRef?: string | null;
}

export interface HiringPacket {
  role: HiringRole;
  city: string;
  budgetCents: number;
  craigslistPost: {
    category: "evg" | "lbg" | "tlg" | "crg";
    title: string;
    body: string;
    filterToken: string;
    estimatedPostFeeCents: number;
  };
  rentAHumanPayload: {
    endpoint: typeof RENTAHUMAN_MCP_ENDPOINT;
    tool: "create_bounty";
    params: {
      title: string;
      description: string;
      category: "labor-gigs" | "event-gigs" | "creative-gigs";
      location: {
        city: string;
        state?: string;
        country: string;
        isRemoteAllowed: false;
      };
      pay: { type: "fixed"; amount: number; estimatedHours: number };
      proof: { criteria: string; types: readonly ("photo" | "video" | "link")[] };
      dryRun: true;
    };
  } | null;
  agencyRfpEmail: {
    subject: string;
    body: string;
    targetAgencies: readonly string[];
  };
  creatorBrief: {
    subject: string;
    body: string;
    deliverables: readonly string[];
    ftcClause: string;
    releaseClause: string;
    nyll191dTerms: string;
  };
  compliance: {
    adultAgeFloor: 18;
    ftcDisclosureRequired: true;
    nyCivilRightsReleaseRequired: boolean;
    nyll191dClickwrapIncluded: true;
    localLaborNote: string;
    antiPostingNotice: string;
    mtaExclusionNotice: string;
  };
}

export interface ApplicantScreenInput {
  humanId?: string;
  replyText: string;
  statedAge: number | null;
  city: string;
  filterToken: string;
  hasPriorExperience?: boolean;
  hasIntroClip?: boolean;
}

export interface ApplicantScreenResult {
  passed: boolean;
  optedOut: boolean;
  score: number;
  decision: "auto_hire" | "standby_bench" | "rejected_underage" | "rejected_opt_out" | "rejected_low_score";
  reasons: string[];
}

export interface QueueOutreachInput {
  campaignId: string;
  agentId: string;
  humanId: string;
  channelAccountId?: string | null;
  channel: OutreachChannel;
  tier?: ImplementationTier;
  subject?: string | null;
  bodyText: string;
  dailyOutreachCap?: number;
  delivery?: "standard" | "gmail_review" | "gmail_local";
  direction?: "inbound" | "outbound";
  expectedEmail?: boolean;
  expectedRecipient?: string;
}

export interface OutreachTransport {
  send(req: {
    message: OutreachMessage;
    human: HumanPartner;
    campaign: Campaign;
  }): Promise<{ ok: boolean; externalRef?: string; error?: string }>;
}

export interface DispatchOutreachResult {
  campaignId: string;
  liveMode: boolean;
  sent: number;
  dryRun: number;
  blockedStop: number;
  blockedPolicy: number;
  failed: number;
  messages: OutreachMessage[];
}

export interface SubmitProofInput {
  taskId: string;
  proofKind: ProofKind;
  evidenceUrl?: string | null;
  checkinMediaHashes?: string[];
  qrScansCount?: number;
  verifiedSignupsCount?: number;
  ftcDisclosed: boolean;
  geoTimeValid: boolean;
  likenessReleaseOk?: boolean;
  shiftDone?: boolean;
  workerAge?: number | null;
  verifierNotes?: string | null;
  authorizePayout?: boolean;
  payoutAdapterId?: string;
  payoutIdempotencyKey?: string;
  slopCashEnvEnabled?: boolean;
  phoneLineType?: PhoneLineType;
  phoneE164?: string | null;
  tripleFtc?: TripleFtcCheckInput;
  hasW9?: boolean;
  priorLifetimeCents?: number;
  vestingTier?: 0 | 1 | 2 | 3 | 4;
  trustedOperator?: boolean;
  organicAnchorVerified?: boolean;
}

export interface SubmitProofResult {
  proof: ProofSubmission;
  task: MarketingTask;
  approved: boolean;
  rejectionReason?: string;
  payoutAuthorized: boolean;
  payoutPending?: true;
  settled?: boolean;
  settlementStatus?: SettlementStatus;
  payoutMode?: PayoutSettlementMode;
  payoutError?: string;
  budgetEntry?: BudgetEntry;
  campaign?: Campaign;
}

export interface CrowdsourcingEngineOptions {
  store: MarketingStore;
  clock?: Clock;
  env?: Record<string, string | undefined>;
  transport?: OutreachTransport;
  paidAdapters?: PaidAdapterRegistry;
  fiatPayoutTransport?: FiatPayoutTransport;
  socialAdapters?: SocialAdapterRegistry;
  compliance?: MarketingComplianceRuntime;
  trajectoryWriter?: BufferedTrajectoryWriter;
  leakGuard?: LeakGuard;
  bridge?: NetworkCoreBridge;
  gmailReview?: { account: string; open: (draft: GmailDraft) => Promise<void> };
  gmailLocal?: GmailLocalAdapter;
  antiFraud?: AntiFraudEngine;
}

const VALID_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SOCIAL_CHANNELS = new Set<string>(["x", "instagram", "tiktok", "reddit", "linkedin", "discord"]);

const NYC_DIRECT_BOOKING_AGENCIES: readonly string[] = VETTED_NYC_AGENCIES.filter(
  (agency) => agency.zeroTouchBookingReadiness !== "low_m1",
)
  .slice(0, 7)
  .map((agency) => `${agency.name} (${agency.contactEmailOrIntake})`);

function formatUsd(cents: number): string {
  return (cents / 100).toFixed(2);
}

function splitShiftHours(shiftHours: string): { startTime: string; endTime: string } {
  const withoutDuration = shiftHours.replace(/\s*\([^)]*\)\s*/g, " ").trim();
  const rangeMatch = /^(.+?)\s*(?:–|—|-|\bto\b)\s*(.+)$/i.exec(withoutDuration);
  if (rangeMatch?.[1] && rangeMatch[2]) {
    return {
      startTime: rangeMatch[1].trim(),
      endTime: rangeMatch[2].trim(),
    };
  }
  return {
    startTime: withoutDuration || "1:00 PM",
    endTime: "5:00 PM",
  };
}

function defaultContractorMode(role: HiringRole): "1099_direct" | "w2_agency" | "creator_direct" {
  if (role === "agency_booking") return "w2_agency";
  if (role === "creator_video") return "creator_direct";
  return "1099_direct";
}

const RENTAHUMAN_PREVIEW_ROLES = {
  street_fliering: {
    label: "Sidewalk Street Team",
    category: "labor-gigs",
    work: "Hand out the assigned QR fliers by hand in the approved public area.",
    criteria: "Submit timestamped GPS check-in photos at the start, midpoint, and end, the remaining flier count, and a QR batch scan.",
    types: ["photo"],
  },
  event_activation: {
    label: "Live Event Activator",
    category: "event-gigs",
    work: "Help the event team welcome adult attendees and distribute the assigned QR cards.",
    criteria: "Submit timestamped GPS check-in photos at the start, midpoint, and end, plus a QR batch scan.",
    types: ["photo"],
  },
  creator_video: {
    label: "Street-Interview Video Creator",
    category: "creative-gigs",
    work: "Create a short street-interview video with consenting adults and show the assigned QR batch.",
    criteria: "Submit the public video link and show the assigned QR batch on screen and pinned in the post.",
    types: ["link", "video"],
  },
  rentahuman_courier: {
    label: "Print-Box Courier Pickup & Handoff",
    category: "labor-gigs",
    work: "Collect the assigned boxed flier batch and hand it to the event lead in the stated neighborhood.",
    criteria: "Submit timestamped photos confirming both pickup and handoff of the assigned flier batch.",
    types: ["photo"],
  },
} as const;

function parseClockTimeMinutes(token: string): number | null {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(token.trim());
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const meridiem = m[3]?.toLowerCase();
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === "am") hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return hour * 60 + minute;
}

export function parseShiftEstimatedHours(shiftHours: string): number {
  const explicit = /\((\d+(?:\.\d+)?) hours?\)\s*$/i.exec(shiftHours.trim());
  if (explicit?.[1]) {
    const parsed = Number(explicit[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const rangeMatch =
    /(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|–|—|\bto\b)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i.exec(
      shiftHours,
    );
  if (rangeMatch?.[1] && rangeMatch[2]) {
    const startMin = parseClockTimeMinutes(rangeMatch[1]);
    const endMin = parseClockTimeMinutes(rangeMatch[2]);
    if (startMin !== null && endMin !== null) {
      let diff = endMin - startMin;
      if (diff <= 0) diff += 12 * 60;
      if (diff > 0 && diff <= 24 * 60) {
        return Number((diff / 60).toFixed(2));
      }
    }
  }
  return Number.NaN;
}

function buildRentAHumanPreview(input: {
  role: HiringRole;
  city: CityLaunchConfig;
  contractorMode: NonNullable<HiringPacketOptions["contractorMode"]>;
  budgetCents: number;
  neighborhood: string;
  qrBatchCode: string;
  shiftDate: string;
  shiftHours: string;
  antiPostingNotice: string;
  transitNotice: string;
}): HiringPacket["rentAHumanPayload"] {
  const { role, city, contractorMode, budgetCents, neighborhood, qrBatchCode } = input;
  if (role === "agency_booking" || contractorMode === "w2_agency" || city.currency !== "USD") return null;
  if (role === "rentahuman_courier" && city.legal.w2RequiredForStreetTeams) return null;

  const estimatedHours = parseShiftEstimatedHours(input.shiftHours);
  const amount = Math.floor(budgetCents / (1 + RENTAHUMAN_BUYER_FEE_RATE));
  if (!Number.isFinite(estimatedHours) || estimatedHours < 5 / 60 || amount < 100 || amount > 100_000_000) {
    return null;
  }

  const spec = RENTAHUMAN_PREVIEW_ROLES[role];
  const title = `${city.label} ${spec.label} (${neighborhood})`;
  const descriptionParts = [
    spec.work,
    `Neighborhood: ${neighborhood}. QR batch: ${qrBatchCode}.`,
    `Shift: ${input.shiftDate}, ${input.shiftHours} local time.`,
    `Applicants must be ${marketingAdultAge} or older.`,
  ];
  if (role !== "rentahuman_courier") {
    descriptionParts.push(input.antiPostingNotice, input.transitNotice);
  }
  const description = descriptionParts.join(" ");
  const releaseClause =
    city.code === "nyc" ? NY_RELEASE_CLAUSE : city.legal.likenessReleaseStatute;
  const criteria =
    role === "creator_video"
      ? `${spec.criteria} ${FTC_DISCLOSURE_CLAUSE} ${releaseClause}`
      : spec.criteria;
  if (title.length > 200 || description.length > 5_000) return null;

  return {
    endpoint: RENTAHUMAN_MCP_ENDPOINT,
    tool: "create_bounty",
    params: {
      title,
      description,
      category: spec.category,
      location: {
        city: city.label,
        ...(city.stateCode ? { state: city.stateCode } : {}),
        country: city.country,
        isRemoteAllowed: false,
      },
      pay: { type: "fixed", amount, estimatedHours },
      proof: { criteria, types: spec.types },
      dryRun: true,
    },
  };
}

function isPolicyViolationLike(err: unknown): err is PolicyViolationError {
  return (
    err instanceof PolicyViolationError ||
    (err instanceof Error && err.name === "PolicyViolationError" && "code" in err)
  );
}

export class CrowdsourcingEngine {
  private readonly proofLocks = new Map<string, Promise<void>>();
  private activeGmailId: string | null = null;
  private readonly gmailReview: CrowdsourcingEngineOptions["gmailReview"];
  private readonly gmailLocal?: GmailLocalAdapter;
  private readonly antiFraud: AntiFraudEngine;
  private readonly store: MarketingStore;
  private readonly clock: Clock;
  private readonly env: Record<string, string | undefined>;
  private readonly transport?: OutreachTransport;
  private readonly paidAdapters?: PaidAdapterRegistry;
  private readonly fiatPayoutTransport?: FiatPayoutTransport;
  private readonly socialAdapters?: SocialAdapterRegistry;
  private readonly compliance?: MarketingComplianceRuntime;
  private readonly trajectoryWriter?: BufferedTrajectoryWriter;
  private readonly leakGuard: LeakGuard;
  private readonly bridge?: NetworkCoreBridge;

  constructor(opts: CrowdsourcingEngineOptions) {
    this.store = opts.store;
    this.gmailReview = opts.gmailReview;
    this.gmailLocal = opts.gmailLocal;
    this.clock = opts.clock ?? opts.store.clock ?? new RealClock();
    this.antiFraud = opts.antiFraud ?? new AntiFraudEngine({ clock: this.clock });
    this.env = opts.env ?? process.env;
    this.transport = opts.transport;
    this.paidAdapters = opts.paidAdapters;
    this.fiatPayoutTransport = opts.fiatPayoutTransport;
    this.socialAdapters = opts.socialAdapters;
    this.compliance = opts.compliance;
    this.trajectoryWriter = opts.trajectoryWriter;
    this.bridge = opts.bridge;
    this.leakGuard =
      opts.leakGuard ??
      createMarketingLeakGuard(this.env, {
        allow: [...marketingLeakAllowlist([], this.env)],
      });
  }

  buildHiringPacket(
    role: HiringRole | TaskKind,
    city: string,
    budgetCents: number,
    opts: HiringPacketOptions = {},
  ): HiringPacket {
    if (!Number.isSafeInteger(budgetCents) || budgetCents <= 0) {
      throw new PolicyViolationError(
        "INVALID_BUDGET",
        "inv_budget_never_exceeded",
        "Hiring packet budgetCents must be a positive safe integer.",
      );
    }

    const normalizedRole: HiringRole =
      role === "event_activation" ||
      role === "creator_video" ||
      role === "agency_booking" ||
      role === "rentahuman_courier"
        ? role
        : "street_fliering";

    const cityConfig = getCityConfig(city);
    const cityCode = cityConfig.code;
    const cityLabel = cityConfig.label;
    const contractorMode = opts.contractorMode ?? defaultContractorMode(normalizedRole);

    const cityCompliance = checkCityHiringCompliance({
      city: cityCode,
      role: normalizedRole,
      contractorMode,
      boroughLicenceRef: opts.boroughLicenceRef,
    });
    if (!cityCompliance.allowed) {
      throw new PolicyViolationError(
        "CITY_COMPLIANCE_BLOCKED",
        "inv_city_labor_and_flier_law",
        cityCompliance.reasons.join(" "),
      );
    }

    const defaultNeighborhood =
      cityConfig.corridors[0]?.neighborhood ?? "Downtown Core";
    const neighborhood = opts.neighborhood ?? defaultNeighborhood;
    const shiftDate =
      opts.shiftDate ?? new Date(this.clock.now() + 48 * 3_600_000).toISOString().slice(0, 10);
    const shiftHours = opts.shiftHours ?? "1:00 PM – 5:00 PM (4 hours)";
    const qrBatchCode = opts.qrBatchCode ?? `${cityCode.toUpperCase()}-001`;
    const shortLink = opts.shortLink ?? `https://go.ntwrk.party/j/${encodeURIComponent(qrBatchCode)}`;
    const releaseFormUrl = opts.releaseFormUrl ?? buildOpsReleaseUrl(qrBatchCode, this.env);
    const contractUrl = opts.contractUrl ?? buildOpsContractUrl(qrBatchCode, this.env);
    const targetBrand = opts.targetBrand?.trim() || "The Network (ntwrk.party)";
    const currencySymbol = currencySymbolFor(cityConfig.currency);
    const budgetUsd = formatUsd(budgetCents);
    const budgetFormatted = formatMoney(budgetCents, cityConfig.currency);

    const filterToken = `${cityCode.toUpperCase()} ${marketingAdultAge}+ CONFIRMED`;
    const localLaborNote = cityConfig.legal.freelanceStatute;
    const antiPostingNotice =
      cityCode === "nyc" ? ANTI_POSTING_NOTICE : cityConfig.legal.antiPostingRule;
    const mtaExclusionNotice =
      cityCode === "nyc" ? MTA_EXCLUSION_NOTICE : cityConfig.legal.transitExclusionRule;
    const releaseClause =
      cityCode === "nyc" ? NY_RELEASE_CLAUSE : cityConfig.legal.likenessReleaseStatute;

    const roleLabel =
      normalizedRole === "creator_video"
        ? "Street-Interview Video Creator"
        : normalizedRole === "event_activation"
          ? "Live Event Activator"
          : normalizedRole === "agency_booking"
            ? "Agency-Staffed Street Team"
            : normalizedRole === "rentahuman_courier"
              ? "Print-Box Courier"
              : "Hand-to-Hand Flier Street Team";
    const contractorModeLabel =
      contractorMode === "w2_agency"
        ? "W-2 Agency"
        : contractorMode === "creator_direct"
          ? "Creator Direct"
          : "1099 Direct";

    const nyll191dTerms = [
      `Written Contractor Terms (${cityLabel} — ${cityConfig.legal.freelanceStatute}):`,
      `- Itemized Role: ${roleLabel} (${neighborhood}, Batch ${qrBatchCode}, ${contractorModeLabel})`,
      `- Guaranteed Base Compensation: ${budgetFormatted} ${cityConfig.currency} (fiat via Stripe Connect Express or Tremendous; ${currencySymbol}0 upfront worker fee)`,
      `- Payment Due Date: Within 48 hours of approved proof-of-work (hard SLA <= ${cityConfig.legal.payoutSlaDays} days)`,
      `- Mandatory Age Floor: Contractor confirms age ${marketingAdultAge}+ with valid payout eligibility.`,
      `- Record Retention: Clickwrap acceptance stored for 6 years (${contractUrl}).`,
    ].join("\n");

    const clCategory: "evg" | "lbg" | "tlg" | "crg" =
      normalizedRole === "creator_video"
        ? "tlg"
        : normalizedRole === "event_activation"
          ? "evg"
          : "lbg";

    const formatWholeOrCents = (cents: number): string =>
      cents % 100 === 0
        ? `${currencySymbol}${Math.round(cents / 100)}`
        : formatMoney(cents, cityConfig.currency);
    const streetHourlyCents = cityConfig.budgetDefaults.streetShiftHourlyCents;
    const eventHourlyCents = cityConfig.budgetDefaults.eventActivatorHourlyCents;
    const streetHourlyStr = formatWholeOrCents(streetHourlyCents);
    const streetBaseStr = formatWholeOrCents(streetHourlyCents * 4);
    const eventHourlyStr = formatWholeOrCents(eventHourlyCents);
    const eventBaseStr = formatWholeOrCents(eventHourlyCents * 4);

    const craigslistTitle =
      normalizedRole === "creator_video"
        ? `${budgetFormatted} Flat + Bonus — ${cityLabel} Street-Interview Video Creator (${marketingAdultAge}+, ${neighborhood})`
        : normalizedRole === "event_activation"
          ? `${eventHourlyStr}/hr + Bonus — ${cityLabel} Live Event Activator (${neighborhood}, ${marketingAdultAge}+)`
          : `${streetHourlyStr}/hr + Bonus — ${cityLabel} Hand-to-Hand Flier Street Team (${neighborhood}, ${marketingAdultAge}+)`;

    const clHourlyRateLabel =
      normalizedRole === "creator_video" || normalizedRole === "rentahuman_courier"
        ? `${budgetFormatted} Flat`
        : normalizedRole === "event_activation"
          ? `${eventHourlyStr}/hr`
          : `${streetHourlyStr}/hr`;
    const clBaseShiftPay =
      normalizedRole === "creator_video" || normalizedRole === "rentahuman_courier"
        ? budgetFormatted
        : normalizedRole === "event_activation"
          ? eventBaseStr
          : streetBaseStr;
    const clPayLine =
      normalizedRole === "creator_video"
        ? `${budgetFormatted} guaranteed flat fee (${cityConfig.currency}) plus ${currencySymbol}2.50 per unique verified ${marketingAdultAge}+ signup from your personal QR/link.`
        : normalizedRole === "rentahuman_courier"
          ? `${budgetFormatted} guaranteed flat fee (${cityConfig.currency}) for pickup and handoff.`
          : normalizedRole === "event_activation"
            ? `${eventHourlyStr}/hr guaranteed base (${eventBaseStr} per 4-hr shift) plus ${currencySymbol}2 per unique verified ${marketingAdultAge}+ signup from your personal QR card (up to +${currencySymbol}80/shift).`
            : `${streetHourlyStr}/hr guaranteed base (${streetBaseStr} per 4-hr shift) plus ${currencySymbol}2 per unique verified ${marketingAdultAge}+ signup from your personal QR card (up to +${currencySymbol}80/shift).`;
    const clRoleActivityLine =
      normalizedRole === "creator_video"
        ? `Film a short street-interview video with willing ${marketingAdultAge}+ locals on public sidewalks and show your assigned QR card (${qrBatchCode}).`
        : normalizedRole === "event_activation"
          ? `Welcome ${marketingAdultAge}+ attendees and hand out assigned QR cards (${qrBatchCode}) at a local live event.`
          : normalizedRole === "rentahuman_courier"
            ? `Collect the boxed print batch (${qrBatchCode}) and hand it off to the shift lead in ${neighborhood}.`
            : `Start friendly 15-second conversations with willing ${marketingAdultAge}+ pedestrians on public sidewalks and hand out clean QR cards (${qrBatchCode})—zero pushiness.`;

    const { startTime, endTime } = splitShiftHours(shiftHours);
    const renderedCl = renderMarketingEmailTemplate("craigslist_gig_post", {
      CITY_LABEL: cityLabel,
      CITY_CODE: cityCode.toUpperCase(),
      CURRENCY_SYMBOL: currencySymbol,
      BRAND_LINE: targetBrand,
      HOURLY_RATE_LABEL: clHourlyRateLabel,
      BASE_SHIFT_PAY: clBaseShiftPay,
      PAY_LINE: clPayLine,
      ROLE_ACTIVITY_LINE: clRoleActivityLine,
      NEIGHBORHOOD: neighborhood,
      SHIFT_DATE: shiftDate,
      START_TIME: startTime,
      END_TIME: endTime,
      LANDMARK_AND_NEIGHBORHOOD: `${neighborhood} (${cityLabel})`,
      LOCAL_ANTI_POSTING: antiPostingNotice,
      LOCAL_TRANSIT_RULE: mtaExclusionNotice,
      LOCAL_LABOR_STATUTE: localLaborNote,
    });

    const craigslistBody = [
      renderedCl.body,
      "",
      `ASSIGNMENT DETAILS (${cityLabel}):`,
      `- Budget Cap: ${budgetFormatted} ${cityConfig.currency} | Serialized QR Batch ${qrBatchCode} (${shortLink})`,
      ...(normalizedRole === "creator_video"
        ? [`- ${FTC_DISCLOSURE_CLAUSE}`, `- ${releaseClause}`]
        : []),
      `- Required First-Line Filter Token: "${filterToken}"`,
    ].join("\n");

    const rentAHumanPayload = buildRentAHumanPreview({
      role: normalizedRole,
      city: cityConfig,
      contractorMode,
      budgetCents,
      neighborhood,
      qrBatchCode,
      shiftDate,
      shiftHours,
      antiPostingNotice,
      transitNotice: mtaExclusionNotice,
    });

    const isUk = cityConfig.country === "GB" || cityConfig.currency === "GBP";
    const renderedAgency = renderMarketingEmailTemplate("agency_rfp", {
      CITY_LABEL: cityLabel,
      CURRENCY_SYMBOL: currencySymbol,
      BRAND_LINE: targetBrand,
      AGENCY_NAME: `${cityLabel} Staffing`,
      TARGET_DATES: shiftDate,
      HEADCOUNT: "2",
      NEIGHBORHOODS: `${neighborhood} (${cityLabel})`,
      SHIFT_HOURS: shiftHours,
      BUDGET_CAP: budgetUsd,
      LOCAL_ANTI_POSTING: antiPostingNotice,
      LOCAL_TRANSIT_RULE: mtaExclusionNotice,
      LOCAL_LABOR_STATUTE: localLaborNote,
      ...(isUk
        ? {
            STAFFING_CLASS: "PAYE",
            INSURANCE_REQUIREMENT: "Public + Employers' Liability COI",
            PAYMENT_RAILS: "card or Stripe/BACS invoice",
            AGE_PREFERENCE: "18+ mandatory",
          }
        : {}),
    });
    const targetAgencies =
      cityCode === "nyc"
        ? NYC_DIRECT_BOOKING_AGENCIES
        : cityConfig.vendors.recommendedAgencies;

    const agencyBody =
      cityCompliance.requiredNotice && !renderedAgency.body.includes(cityCompliance.requiredNotice)
        ? `${renderedAgency.body}\n\nLocal Compliance Notice: ${cityCompliance.requiredNotice}`
        : renderedAgency.body;
    const agencyRfpEmail = {
      subject: renderedAgency.subject,
      body: agencyBody,
      targetAgencies,
    };

    const creatorDeliverables: readonly string[] = [
      `1 main edited street-interview video (60-90s) published publicly on YouTube/TikTok/IG featuring 3+ verified ${marketingAdultAge}+ interviewees`,
      "2 vertical cutdowns (20-35s) + raw unedited clips uploaded with commercial usage rights",
      `Serialized QR card (${qrBatchCode}) shown on screen + pinned link (${shortLink}) for 30 days`,
      "Mandatory FTC #Ad spoken and on-screen disclosure within first 3 seconds + Paid Partnership toggle",
      `Signed ${marketingAdultAge}+ commercial likeness releases (${releaseFormUrl}) for every recognizable interviewee`,
    ];

    const creatorName = opts.creatorName?.trim() || "there";
    const recentVideoTitle =
      opts.recentVideoTitle?.trim() || `your recent ${cityLabel} street interviews`;
    const renderedCreator = renderMarketingEmailTemplate("creator_street_interview_brief", {
      CITY_LABEL: cityLabel,
      CURRENCY_SYMBOL: currencySymbol,
      BRAND_LINE: targetBrand,
      CREATOR_NAME: creatorName,
      RECENT_VIDEO_TITLE: recentVideoTitle,
      NEIGHBORHOOD: neighborhood,
      PRIMARY_PLATFORM: "YouTube Shorts / TikTok / Instagram Reels",
      CREATOR_SHORTLINK: shortLink,
      FLAT_FEE: budgetUsd,
      BONUS_CAP: formatUsd(Math.min(15_000, budgetCents)),
      RELEASE_FORM_URL: releaseFormUrl,
      CREATOR_CONTRACT_URL: contractUrl,
      TARGET_PUBLISH_DATE: shiftDate,
      LOCAL_LABOR_STATUTE: localLaborNote,
      LOCAL_RELEASE_STATUTE: releaseClause,
    });

    const sigMarker = "\n\nBest,\nCreator Partnerships";
    const creatorBodyWithTerms = renderedCreator.body.includes(sigMarker)
      ? renderedCreator.body.replace(sigMarker, `\n\n${nyll191dTerms}${sigMarker}`)
      : `${renderedCreator.body}\n\n${nyll191dTerms}`;
    const creatorBrief = {
      subject: renderedCreator.subject,
      body: creatorBodyWithTerms,
      deliverables: creatorDeliverables,
      ftcClause: FTC_DISCLOSURE_CLAUSE,
      releaseClause,
      nyll191dTerms,
    };

    return {
      role: normalizedRole,
      city: cityCode,
      budgetCents,
      craigslistPost: {
        category: clCategory,
        title: craigslistTitle,
        body: craigslistBody,
        filterToken,
        estimatedPostFeeCents: cityConfig.vendors.craigslistPostFeeCents,
      },
      rentAHumanPayload,
      agencyRfpEmail,
      creatorBrief,
      compliance: {
        adultAgeFloor: marketingAdultAge as 18,
        ftcDisclosureRequired: true,
        nyCivilRightsReleaseRequired: normalizedRole === "creator_video",
        nyll191dClickwrapIncluded: true,
        localLaborNote,
        antiPostingNotice,
        mtaExclusionNotice,
      },
    };
  }

  async screenApplicantReply(input: ApplicantScreenInput): Promise<ApplicantScreenResult> {
    const optOut = parseOptOut(input.replyText);
    const globalStop = isGlobalOptOutText(input.replyText);
    if (optOut.match !== "none" || globalStop) {
      if (input.humanId) {
        const stoppedHuman = await recordHumanOptOut(this.store, {
          id: input.humanId,
          reason: `applicant_opt_out_${optOut.match !== "none" ? optOut.match : "global_stop"}`,
        });
        if (stoppedHuman.contactEmail) {
          const emailHash = keyedContactHash("email", stoppedHuman.contactEmail, this.env);
          if (emailHash && emailHash !== stoppedHuman.handleOrEmailHmac) {
            await this.store.recordContactSuppression({
              contactHash: emailHash,
              reason: "applicant_opt_out",
              sourceChannel: stoppedHuman.channel,
              isMinor: false,
            });
          }
        }
      }
      return {
        passed: false,
        optedOut: true,
        score: 0,
        decision: "rejected_opt_out",
        reasons: ["applicant_opted_out"],
      };
    }

    let persistedHuman: HumanPartner | null = null;
    if (input.humanId) {
      persistedHuman = await this.store.getHuman(input.humanId);
      if (persistedHuman && input.statedAge !== null && input.statedAge < marketingAdultAge) {
        persistedHuman = await this.store.recordHumanAge(input.humanId, input.statedAge);
      }
    }

    const detectedUnderage = detectUnderageText(input.replyText);
    const safety = persistedHuman ? await this.inspectWorkerSafety(persistedHuman) : null;
    const candidateAge = minAgeReading(
      input.statedAge,
      persistedHuman?.lowestAge,
      detectedUnderage.statedAge,
    );

    if (
      safety?.isKnownMinor ||
      detectedUnderage.isMinor ||
      (candidateAge !== null && candidateAge < marketingAdultAge)
    ) {
      if (persistedHuman && !safety?.hasMinorSuppression) {
        await this.store.recordContactSuppression({
          contactHash: persistedHuman.handleOrEmailHmac,
          reason: safety?.bridgeMinor
            ? (safety.fenceReason ?? "platform_known_minor")
            : (detectedUnderage.reason ?? "underage_applicant"),
          sourceChannel: persistedHuman.channel,
          isMinor: true,
        });
      }
      return {
        passed: false,
        optedOut: false,
        score: 0,
        decision: "rejected_underage",
        reasons: ["worker_must_be_18_plus"],
      };
    }

    if (safety && (safety.bridgeBlockedNonMinor || safety.isBanned || safety.isStopped)) {
      if (safety.isBanned) {
        return {
          passed: false,
          optedOut: false,
          score: 0,
          decision: "rejected_opt_out",
          reasons: [
            persistedHuman?.banned
              ? "human_banned"
              : (safety.nonMinorSuppression?.reason ?? safety.fenceReason ?? "human_banned"),
          ],
        };
      }
      if (safety.bridgeBlockedNonMinor && persistedHuman) {
        const fenceReason = safety.fenceReason ?? "platform_fence_blocked";
        await this.store.markHumanStopped(persistedHuman.id, fenceReason);
        return {
          passed: false,
          optedOut: true,
          score: 0,
          decision: "rejected_opt_out",
          reasons: [fenceReason],
        };
      }
      return {
        passed: false,
        optedOut: true,
        score: 0,
        decision: "rejected_opt_out",
        reasons: ["applicant_opted_out"],
      };
    }

    if (!isAdultReading(candidateAge)) {
      return {
        passed: false,
        optedOut: false,
        score: 0,
        decision: "rejected_underage",
        reasons: ["worker_must_be_18_plus"],
      };
    }

    if (persistedHuman && input.statedAge !== null) {
      await this.store.recordHumanAge(persistedHuman.id, input.statedAge);
    }

    const lower = input.replyText.toLowerCase();
    const reasons: string[] = [];
    let score = 0;

    if (
      lower.includes(input.filterToken.toLowerCase()) ||
      /(?:^|\W)18\+(?:\W|$)/.test(lower)
    ) {
      score += 25;
    } else {
      reasons.push("missing_filter_token");
    }

    if (matchesCityTransitOrLocality(input.city, input.replyText)) {
      score += 25;
    } else {
      reasons.push("missing_local_transit_confirmation");
    }

    if (
      input.hasPriorExperience ||
      /\b(promo|street team|ambassador|hospitality|sales|filming|youtube|tiktok|interview|events?|bartender|actor|comic|host|barista|server|captain|organizer|customer\s+service)\b/i.test(
        lower,
      )
    ) {
      score += 25;
    } else {
      reasons.push("missing_relevant_experience");
    }

    if (
      input.hasIntroClip ||
      /\b(https?:\/\/|clip|reel|portfolio|video|available|can\s+make|confirm(?:ed)?\s+(?:the\s+)?shift|i\s+can\s+do)\b/i.test(
        lower,
      )
    ) {
      score += 25;
    } else {
      reasons.push("missing_intro_clip");
    }

    if (score >= 75) {
      return { passed: true, optedOut: false, score, decision: "auto_hire", reasons };
    }
    if (score >= 50) {
      return { passed: true, optedOut: false, score, decision: "standby_bench", reasons };
    }
    return { passed: false, optedOut: false, score, decision: "rejected_low_score", reasons };
  }

  async screenAndAssignApplicant(
    input: ApplicantScreenInput & { readonly taskId?: string },
  ): Promise<{ readonly screen: ApplicantScreenResult; readonly task: MarketingTask | null }> {
    const screen = await this.screenApplicantReply(input);
    if (input.humanId) {
      const human = await this.store.getHuman(input.humanId);
      if (human) {
        if (screen.optedOut) {
          await this.store.markHumanStopped(human.id, "applicant_opt_out");
        } else if (
          input.statedAge !== null &&
          Number.isFinite(input.statedAge) &&
          (screen.passed || input.statedAge < marketingAdultAge)
        ) {
          const nextAge = minAgeReading(human.lowestAge, input.statedAge);
          if (nextAge !== null && nextAge !== human.lowestAge) {
            await this.store.recordHumanAge(human.id, nextAge);
          }
        }
      }
    }
    let updatedTask: MarketingTask | null = null;
    if (input.taskId && input.humanId && (screen.decision === "auto_hire" || screen.decision === "standby_bench")) {
      const task = await this.store.getTask(input.taskId);
      const canAssignTask =
        task !== null &&
        ASSIGNABLE_PRE_HIRE_TASK_STATUSES.has(task.status) &&
        !(
          task.status === "contract_sent" &&
          task.assigneeHumanId !== null &&
          task.assigneeHumanId !== input.humanId
        );
      if (task && canAssignTask) {
        await this.normalizeTaskMetadata(task.id);
        updatedTask = await this.store.updateTask(task.id, {
          assigneeHumanId: input.humanId,
          ...(input.statedAge !== null && Number.isFinite(input.statedAge)
            ? { assigneeAgeYears: input.statedAge }
            : {}),
          status:
            screen.decision === "auto_hire"
              ? "hired"
              : task.status === "contract_sent"
                ? "contract_sent"
                : "applicant_screened",
        });
      }
    }
    return { screen, task: updatedTask };
  }

  private async normalizeTaskMetadata(taskId: string): Promise<void> {
    const sql = this.store.getSql();
    if (!sql) return;
    await sql`
      update marketing.tasks
      set metadata = case
        when metadata is null then '{}'::jsonb
        when jsonb_typeof(metadata) = 'object' then metadata
        when jsonb_typeof(metadata) = 'string' and (metadata #>> '{}') = '{"logicalStatus":"pending_settlement"}'
          then '{"logicalStatus":"pending_settlement"}'::jsonb
        else '{}'::jsonb
      end
      where id = ${taskId} and (metadata is null or jsonb_typeof(metadata) <> 'object')
    `;
  }

  private async inspectWorkerSafety(human: HumanPartner): Promise<{
    hasMinorSuppression: boolean;
    bridgeMinor: boolean;
    isKnownMinor: boolean;
    bridgeBlockedNonMinor: boolean;
    isStopped: boolean;
    isBanned: boolean;
    nonMinorSuppression: ContactSuppression | null;
    fenceReason: string | undefined;
  }> {
    const emailHash = human.contactEmail
      ? keyedContactHash("email", human.contactEmail, this.env)
      : null;
    const [phoneHash, platformPhoneHash] = await Promise.all([
      this.store.getHumanPhoneHash?.(human.id) ?? Promise.resolve(null),
      this.store.getHumanPlatformPhoneHash?.(human.id) ?? Promise.resolve(null),
    ]);
    const candidateHashes = [
      ...new Set(
        [human.handleOrEmailHmac, emailHash, phoneHash, platformPhoneHash].filter(
          (h): h is string => Boolean(h),
        ),
      ),
    ];
    const [suppressionRows, phoneStopped, fence] = await Promise.all([
      Promise.all(candidateHashes.map((h) => this.store.isContactSuppressed(h))),
      phoneHash ? (this.store.isPhoneHashSuppressed?.(phoneHash) ?? Promise.resolve(false)) : Promise.resolve(false),
      this.bridge ? checkLinkedHumanContactFence(this.bridge, this.store, human) : Promise.resolve(null),
    ]);
    const suppressions = suppressionRows.filter((s): s is ContactSuppression => s !== null);
    const runtimeSuppressed =
      this.compliance && human.contactEmail
        ? this.compliance.suppression.check({
            kind: "email",
            value: human.contactEmail,
            scope: "marketing",
          })
        : null;
    const isRuntimeSuppressed = Boolean(runtimeSuppressed?.suppressed && !runtimeSuppressed.failClosed);
    const runtimeReason = runtimeSuppressed?.record?.reason;
    const hasMinorSuppression =
      suppressions.some((s) => s.isMinor) || Boolean(runtimeSuppressed?.record?.isMinor);
    const bridgeMinor = Boolean(fence && !fence.allowed && fence.knownMinor);
    const isKnownMinor =
      (human.lowestAge !== null && human.lowestAge < marketingAdultAge) ||
      hasMinorSuppression ||
      bridgeMinor;
    const nonMinorSuppression = suppressions.find((s) => !s.isMinor) ?? null;
    const bridgeBlockedNonMinor = Boolean(fence && !fence.allowed && !fence.knownMinor);
    const bridgeBanned = Boolean(
      fence &&
        !fence.allowed &&
        (fence.banned || fence.recycledHold || isExplicitBanSuppressionReason(fence.reason)),
    );
    const bridgeStopped = Boolean(bridgeBlockedNonMinor && !bridgeBanned);
    const hasBanSuppression =
      suppressions.some((s) => !s.isMinor && isExplicitBanSuppressionReason(s.reason)) ||
      (isRuntimeSuppressed &&
        !runtimeSuppressed?.record?.isMinor &&
        isExplicitBanSuppressionReason(runtimeReason));
    const hasStopSuppression =
      suppressions.some((s) => !s.isMinor && !isExplicitBanSuppressionReason(s.reason)) ||
      (isRuntimeSuppressed &&
        !runtimeSuppressed?.record?.isMinor &&
        !isExplicitBanSuppressionReason(runtimeReason));
    const isStopped = human.stopped || phoneStopped || bridgeStopped || hasStopSuppression;
    const isBanned = human.banned || bridgeBanned || hasBanSuppression;
    return {
      hasMinorSuppression,
      bridgeMinor,
      isKnownMinor,
      bridgeBlockedNonMinor,
      isStopped,
      isBanned,
      nonMinorSuppression,
      fenceReason: fence?.reason,
    };
  }

  private async checkContactGate(
    human: HumanPartner,
    campaign: Campaign,
    isCold: boolean,
  ): Promise<{
    allowed: boolean;
    blockedStatus?: "blocked_stop" | "blocked_policy";
    reason?: string;
    contactHash: string;
  }> {
    const contactHash = human.handleOrEmailHmac;
    const emailHash = human.contactEmail
      ? keyedContactHash("email", human.contactEmail, this.env)
      : null;

    const suppression =
      (await this.store.isContactSuppressed(contactHash)) ??
      (emailHash ? await this.store.isContactSuppressed(emailHash) : null);
    const runtimeSuppressed =
      this.compliance && human.contactEmail
        ? this.compliance.suppression.check({
            kind: "email",
            value: human.contactEmail,
            scope: "marketing",
          })
        : null;
    const isRuntimeSuppressed = Boolean(runtimeSuppressed?.suppressed && !runtimeSuppressed.failClosed);

    let bridgeBanned = false;
    let bridgeStopped = false;
    let bridgeMinor = false;
    let bridgeReason: string | undefined;
    if (this.bridge) {
      const verdict = await checkLinkedHumanContactFence(this.bridge, this.store, human);
      if (!verdict.allowed) {
        bridgeBanned = verdict.banned || verdict.recycledHold || (!verdict.globallyStopped && !verdict.knownMinor);
        bridgeStopped = verdict.globallyStopped;
        bridgeMinor = verdict.knownMinor;
        bridgeReason = verdict.reason;
      }
    }

    const isKnownMinor =
      (human.lowestAge !== null && human.lowestAge < marketingAdultAge) ||
      Boolean(suppression?.isMinor) ||
      Boolean(runtimeSuppressed?.record?.isMinor) ||
      bridgeMinor;
    const isStopped =
      human.stopped ||
      bridgeStopped ||
      isRuntimeSuppressed ||
      Boolean(suppression && suppression.reason.includes("stop"));
    const isBanned =
      human.banned ||
      bridgeBanned ||
      Boolean(suppression && !suppression.isMinor && !suppression.reason.includes("stop"));

    const nowMs = this.clock.now();
    const stats = await this.store.getContactTouchpointStats(contactHash, nowMs);
    const hygiene = evaluateContactHygiene({
      isStopped,
      isBanned,
      isKnownMinor,
      lockdown: campaign.riskDial === "lockdown",
      isCold,
      isQuietHours: isLocalQuietHours(campaign.city, nowMs),
      daysSinceCold: stats.daysSinceLastCold,
      coldTouches30d: stats.coldTouches30d,
      unansweredCold: stats.unansweredColdStreak,
      opTouchesToday: stats.opTouchesToday,
    });

    if (!hygiene.allowed) {
      return {
        allowed: false,
        blockedStatus: isStopped ? "blocked_stop" : "blocked_policy",
        reason: bridgeReason ?? hygiene.reason,
        contactHash,
      };
    }

    return { allowed: true, contactHash };
  }

  async queueOutreach(input: QueueOutreachInput): Promise<OutreachMessage> {
    if (input.channel === "craigslist" && input.direction !== "inbound") {
      assertNotCraigslistOutbound("craigslist", true);
    }
    const review = input.delivery === "gmail_review";
    const localGmail = input.delivery === "gmail_local" || input.channel === "gmail_local";
    if (!review && (input.expectedEmail || input.expectedRecipient)) {
      throw new HttpValidationError(400, "INVALID_DELIVERY", "Choose Gmail review for an expected email draft.");
    }
    const leaks = this.leakGuard.check(`${input.subject ?? ""}\n${input.bodyText}`);
    const [campaign, human] = await Promise.all([
      this.store.getCampaign(input.campaignId),
      this.store.getHuman(input.humanId),
    ]);
    let gmailRecipient: string | undefined;
    if (review) {
      if (!gmailDraftEligible(input.channel === "email", input.direction !== "inbound", input.expectedEmail === true)) {
        throw new HttpValidationError(400, "INVALID_GMAIL_REVIEW", "Confirm that the recipient expects this operational email.");
      }
      const draft = parseGmailDraft({ account: this.gmailReview?.account, to: human?.contactEmail?.trim(), subject: input.subject, text: input.bodyText });
      if ((input.expectedRecipient?.trim().toLowerCase() ?? "") !== draft.to.trim().toLowerCase()) {
        throw new HttpValidationError(409, "RECIPIENT_CHANGED", "Check the contact's current address and confirm the recipient again.");
      }
      gmailRecipient = draft.to;
    }
    let blocked: "blocked_stop" | "blocked_policy" | undefined;
    if (campaign && human) {
      const isCold = !review &&
        ((input.tier ?? 1) === 1 || input.channel === "email" || localGmail) &&
        human.role !== "street_worker" &&
        human.role !== "creator";
      const gate = await this.checkContactGate(human, campaign, isCold);
      if (!gate.allowed) blocked = gate.blockedStatus ?? "blocked_policy";
    }
    return this.store.createOutreachMessage({
      campaignId: input.campaignId,
      agentId: input.agentId,
      humanId: input.humanId,
      channelAccountId: input.channelAccountId ?? null,
      channel: input.delivery === "gmail_local" ? "gmail_local" : input.channel,
      tier: input.tier ?? 1,
      subject: input.subject ?? null,
      bodySummary: input.bodyText,
      leakCheckPass: leaks.length === 0,
      desiredStatus: blocked ?? (review ? "gmail_pending" : "queued"),
      gmailRecipient,
      dailyOutreachCap: input.dailyOutreachCap,
    });
  }

  private async checkGmailDraft(message: OutreachMessage, state: "gmail_pending" | "gmail_opening", claimedAt?: Date): Promise<void> {
    const [campaign, human, phoneHash] = await Promise.all([
      this.store.getCampaign(message.campaignId),
      this.store.getHuman(message.humanId),
      this.store.getHumanPhoneHash?.(message.humanId),
    ]);
    if (!campaign || !human) throw new HttpValidationError(404, "NOT_FOUND", "The contact or campaign no longer exists.");
    const [gate, phoneStopped] = await Promise.all([
      this.checkContactGate(human, campaign, false),
      phoneHash ? this.store.isPhoneHashSuppressed?.(phoneHash) : false,
    ]);
    const policy = evaluateOutreachPolicy({
      human,
      lockdown: campaign.riskDial === "lockdown",
      leakCheckPass: message.leakCheckPass && this.leakGuard.check(`${message.subject ?? ""}\n${message.bodySummary}`).length === 0,
    });
    const currentAddress = human.contactEmail?.trim().toLowerCase();
    const addressChanged = !message.gmailRecipient || currentAddress !== message.gmailRecipient.toLowerCase();
    if (gate.allowed && policy.allowed && !phoneStopped && !addressChanged) return;
    const blocked = phoneStopped ? "blocked_stop" : gate.blockedStatus ?? policy.blockedStatus ?? "blocked_policy";
    await this.store.transitionGmailDraft(message.id, state, blocked, claimedAt);
    const reason = addressChanged ? "The contact's email changed." : "The contact or campaign is blocked for this email.";
    throw new HttpValidationError(403, "GMAIL_BLOCKED", state === "gmail_opening" ? `${reason} Discard the open draft in Gmail.` : reason);
  }

  async openReviewedEmail(id: string): Promise<OutreachMessage> {
    if (!this.gmailReview) throw new HttpValidationError(403, "GMAIL_DISABLED", "Gmail review is disabled.");
    if (this.activeGmailId) throw new HttpValidationError(409, "GMAIL_IN_USE", "A Gmail draft is opening. Wait for it to finish.");
    this.activeGmailId = id;
    try {
      const message = await this.store.getOutreachMessage(id);
      if (!message) throw new HttpValidationError(404, "NOT_FOUND", "Outreach message not found.");
      if (message.status !== "gmail_pending") throw new HttpValidationError(409, "GMAIL_STATE", "Refresh the inbox to see the current draft status.");
      await this.checkGmailDraft(message, "gmail_pending");
      const draft = parseGmailDraft({ account: this.gmailReview.account, to: message.gmailRecipient, subject: message.subject, text: message.bodySummary });
      const claim = await this.store.transitionGmailDraft(id, "gmail_pending", "gmail_opening");
      if (!claim?.gmailOpeningAt) throw new HttpValidationError(409, "GMAIL_STATE", "This draft is no longer pending.");
      const claimedAt = new Date(claim.gmailOpeningAt);
      try {
        await this.gmailReview.open(draft);
      } catch (err) {
        const unopened = err instanceof GmailComposeNotStarted;
        const updated = await this.store.transitionGmailDraft(id, "gmail_opening", unopened ? "gmail_pending" : "gmail_uncertain", claimedAt);
        if (!updated) throw new HttpValidationError(409, "GMAIL_STATE", "The draft changed during opening. Discard any partial copy in Gmail.");
        throw new HttpValidationError(503, "GMAIL_UNAVAILABLE", unopened ? err.message : "Check Gmail for a partial draft before retrying.");
      }
      await this.checkGmailDraft(message, "gmail_opening", claimedAt);
      const reviewed = await this.store.transitionGmailDraft(id, "gmail_opening", "gmail_review", claimedAt);
      if (!reviewed) throw new HttpValidationError(409, "GMAIL_STATE", "The draft changed during opening. Discard it in Gmail.");
      return reviewed;
    } finally {
      this.activeGmailId = null;
    }
  }

  async resetReviewedEmail(id: string): Promise<OutreachMessage | null> {
    if (this.activeGmailId === id) return null;
    const uncertain = await this.store.transitionGmailDraft(id, "gmail_uncertain", "gmail_pending");
    if (uncertain) return uncertain;
    const cutoff = new Date(this.clock.now() - gmailOpeningRecoveryMinutes * 60_000);
    return this.store.transitionGmailDraft(id, "gmail_opening", "gmail_pending", cutoff);
  }

  async dispatchPendingOutreach(
    campaignId: string,
    opts: { dailyOutreachCap?: number; dryRun?: boolean } = {},
  ): Promise<DispatchOutreachResult> {
    const campaign = await this.store.getCampaign(campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${campaignId}`);

    const queued = await this.store.listOutreachMessages({ campaignId, status: "queued" });
    const mockHttpActive = resolveMockBaseUrl(this.env) !== null;
    const localGmailConfigured =
      !isDeployedEnvironment(this.env) && Boolean(this.gmailLocal?.isConfigured());
    const hasLiveChannel =
      Boolean(this.transport) ||
      Boolean(this.paidAdapters?.isLiveBillingEnabled()) ||
      Boolean(this.socialAdapters && mockHttpActive);
    const generalLiveMode =
      !opts.dryRun &&
      (mockHttpActive || (hasLiveChannel && this.env.MARKETING_LIVE_SEND === "1"));
    const dailyCap = opts.dailyOutreachCap ?? DEFAULT_DAILY_OUTREACH_CAP;

    let sent = 0;
    let dryRun = 0;
    let blockedStop = 0;
    let blockedPolicy = 0;
    let failed = 0;
    const processed: OutreachMessage[] = [];

    for (const msg of queued) {
      if (msg.channel === "craigslist") {
        const updated = await this.store.updateOutreachStatus(
          msg.id,
          "blocked_policy",
          "craigslist_outbound_forbidden",
        );
        blockedPolicy += 1;
        processed.push(updated);
        continue;
      }

      const human = await this.store.getHuman(msg.humanId);
      if (!human) {
        const updated = await this.store.updateOutreachStatus(msg.id, "failed");
        failed += 1;
        processed.push(updated);
        continue;
      }

      const isCold =
        (msg.tier === 1 || msg.channel === "email" || msg.channel === "gmail_local") &&
        human.role !== "street_worker" &&
        human.role !== "creator";
      const contactGate = await this.checkContactGate(human, campaign, isCold);
      if (!contactGate.allowed) {
        const blockedStatus = contactGate.blockedStatus ?? "blocked_policy";
        const updated = await this.store.updateOutreachStatus(msg.id, blockedStatus);
        if (blockedStatus === "blocked_stop") blockedStop += 1;
        else blockedPolicy += 1;
        processed.push(updated);
        continue;
      }

      const subjectOrBodyLeaks = this.leakGuard.check(`${msg.subject ?? ""}\n${msg.bodySummary}`);
      const policyDecision = evaluateOutreachPolicy({
        human,
        lockdown: campaign.riskDial === "lockdown",
        leakCheckPass: msg.leakCheckPass && subjectOrBodyLeaks.length === 0,
        dailyOutreachCap: dailyCap,
      });

      if (!policyDecision.allowed) {
        const blockedStatus = policyDecision.blockedStatus ?? "blocked_policy";
        const updated = await this.store.updateOutreachStatus(msg.id, blockedStatus);
        if (blockedStatus === "blocked_stop") blockedStop += 1;
        else blockedPolicy += 1;
        processed.push(updated);
        continue;
      }

      const msgUsesLocalGmail =
        localGmailConfigured &&
        (msg.channel === "gmail_local" ||
          (msg.channel === "email" && !this.paidAdapters?.isLiveBillingEnabled()));
      const liveMode = generalLiveMode || (!opts.dryRun && msgUsesLocalGmail);

      if (!liveMode) {
        const updated = await this.store.updateOutreachStatus(
          msg.id,
          "drafted",
          `dry-run:${msg.id}`,
        );
        dryRun += 1;
        processed.push(updated);
        continue;
      }

      try {
        if (this.transport) {
          const res = await this.transport.send({ message: msg, human, campaign });
          if (res.ok) {
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              "sent",
              res.externalRef ?? `live:${msg.id}`,
            );
            await this.store.recordContactTouchpoint({
              contactHash: contactGate.contactHash,
              campaignId: campaign.id,
              surface: "outreach",
              isCold,
              answered: false,
            });
            sent += 1;
            processed.push(updated);
          } else {
            const failRef = res.error?.trim()
              ? `failed:${res.error.trim().slice(0, 180)}`
              : undefined;
            const updated = await this.store.updateOutreachStatus(msg.id, "failed", failRef);
            failed += 1;
            processed.push(updated);
          }
          continue;
        }

        if (
          this.gmailLocal &&
          this.gmailLocal.isConfigured() &&
          (msg.channel === "gmail_local" ||
            (msg.channel === "email" && !this.paidAdapters?.isLiveBillingEnabled()))
        ) {
          const recipientEmail = (msg.gmailRecipient ?? human.contactEmail ?? "").trim();
          if (!VALID_EMAIL_RE.test(recipientEmail)) {
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              "failed",
              "error:missing_or_invalid_contact_email",
            );
            failed += 1;
            processed.push(updated);
            continue;
          }
          const subject = msg.subject ?? `Quick note for ${campaign.city.toUpperCase()}`;
          const outreachAppId = campaign.appId !== "all" ? campaign.appId : undefined;
          const cleanBody = stripTrailingSimpleStopLine(msg.bodySummary) || msg.bodySummary;
          const gmailRes = await this.gmailLocal.dispatch({
            to: recipientEmail,
            subject,
            text: cleanBody,
            mode: this.gmailLocal.isSendEnabled() ? "send" : "draft",
            isCommercial: true,
            isCold,
            isAiGenerated: true,
            autoAppendCanSpamFooter: true,
            ...(outreachAppId ? { appId: outreachAppId } : {}),
            campaignId: campaign.id,
            humanId: human.id,
            city: campaign.city,
            idempotencyKey: `outreach:${msg.id}`,
            targetStopped: human.stopped,
          });
          if (gmailRes.ok) {
            const nextStatus = gmailRes.mode === "draft" ? "drafted" : "sent";
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              nextStatus,
              gmailRes.externalRef ??
                (nextStatus === "drafted" ? `gmail_local:draft:${msg.id}` : `gmail_local:${msg.id}`),
            );
            if (nextStatus === "sent") {
              await this.store.recordContactTouchpoint({
                contactHash: contactGate.contactHash,
                campaignId: campaign.id,
                surface: "outreach",
                isCold,
                answered: false,
              });
              if (gmailRes.mode === "dry_run") dryRun += 1;
              else sent += 1;
            } else {
              dryRun += 1;
            }
            processed.push(updated);
          } else {
            const nextStatus =
              gmailRes.mode === "blocked_stop"
                ? "blocked_stop"
                : gmailRes.mode === "blocked_policy"
                  ? "blocked_policy"
                  : "failed";
            const reasonDetail = gmailRes.reason?.trim()
              ? `${nextStatus}:${gmailRes.reason.trim().slice(0, 180)}`
              : undefined;
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              nextStatus,
              reasonDetail,
            );
            if (nextStatus === "blocked_stop") blockedStop += 1;
            else if (nextStatus === "blocked_policy") blockedPolicy += 1;
            else failed += 1;
            processed.push(updated);
          }
          continue;
        }

        if (this.paidAdapters && (msg.channel === "email" || msg.channel === "gmail_local")) {
          const recipientEmail = (msg.gmailRecipient ?? human.contactEmail ?? "").trim();
          if (!VALID_EMAIL_RE.test(recipientEmail)) {
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              "failed",
              "error:missing_or_invalid_contact_email",
            );
            failed += 1;
            processed.push(updated);
            continue;
          }
          const useLocalTransport = msg.channel === "gmail_local";
          const contactKey = human.contactEmail ?? human.handleOrEmailHmac;
          const outreachBrandOpts = campaign.appId !== "all" ? { appId: campaign.appId } : undefined;
          const envelope = useLocalTransport
            ? undefined
            : this.compliance?.buildCanSpamEmailEnvelope(contactKey, "email", outreachBrandOpts);
          const localFooter = useLocalTransport
            ? this.compliance?.buildGmailLocalCanSpamFooter(contactKey, outreachBrandOpts)
            : undefined;
          const baseBody =
            envelope || (localFooter && !msg.bodySummary.includes("/api/unsubscribe"))
              ? stripTrailingSimpleStopLine(msg.bodySummary) || msg.bodySummary
              : msg.bodySummary;
          const finalText = envelope
            ? `${baseBody}\n\n${envelope.footerText}`
            : localFooter && !msg.bodySummary.includes("/api/unsubscribe")
              ? `${baseBody}\n\n${localFooter}`
              : msg.bodySummary;
          if (this.compliance) {
            const lint = this.compliance.lintCopy({
              channel: "email",
              ...(useLocalTransport ? { transport: "gmail_local" as const } : {}),
              text: finalText,
              subject: msg.subject ?? `The Network ${campaign.city.toUpperCase()} Opportunity`,
              isCommercial: true,
              isAiGenerated: true,
              headers: envelope?.headers,
            });
            const entropy = this.compliance.checkTemplateEntropy(
              `campaign:${campaign.id}:email`,
              msg.bodySummary,
            );
            if (!lint.ok || !entropy.ok) {
              const updated = await this.store.updateOutreachStatus(
                msg.id,
                "blocked_policy",
                `blocked:${!lint.ok ? lint.violations.join(",") : entropy.reason ?? "entropy"}`,
              );
              blockedPolicy += 1;
              processed.push(updated);
              continue;
            }
          }
          const receipt = await this.paidAdapters.execute(
            "email",
            {
              to: recipientEmail,
              subject: msg.subject ?? `Quick note for ${campaign.city.toUpperCase()}`,
              text: finalText,
              city: campaign.city,
              humanId: human.id,
              isCold,
              ...(envelope ? { headers: envelope.headers } : {}),
            },
            {
              spend: spendAuthFromCampaign(campaign, 1, {
                tier: msg.tier === 4 ? 4 : 3,
                useSlopCash: false,
                env: this.env,
              }),
              idempotencyKey: `outreach:${msg.id}`,
              campaignId: campaign.id,
              targetStopped: human.stopped,
            },
          );
          if (receipt.ok) {
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              "sent",
              receipt.externalRef ?? `adapter:${msg.id}`,
            );
            await this.store.recordContactTouchpoint({
              contactHash: contactGate.contactHash,
              campaignId: campaign.id,
              surface: "outreach",
              isCold,
              answered: false,
            });
            if (receipt.mode === "live") sent += 1;
            else dryRun += 1;
            processed.push(updated);
          } else {
            const failRef = receipt.reason?.trim()
              ? `failed:${receipt.reason.trim().slice(0, 180)}`
              : undefined;
            const updated = await this.store.updateOutreachStatus(msg.id, "failed", failRef);
            failed += 1;
            processed.push(updated);
          }
          continue;
        }

        if (this.socialAdapters && SOCIAL_CHANNELS.has(msg.channel)) {
          if (this.compliance) {
            const entropy = this.compliance.checkTemplateEntropy(
              `campaign:${campaign.id}:${msg.channel}`,
              msg.bodySummary,
            );
            if (!entropy.ok) {
              const updated = await this.store.updateOutreachStatus(
                msg.id,
                "blocked_policy",
                `blocked:${entropy.reason ?? "entropy"}`,
              );
              blockedPolicy += 1;
              processed.push(updated);
              continue;
            }
          }
          const isLinkedinCold = msg.channel === "linkedin" && isCold;
          const isLocalEmulatedSocial =
            resolveMockBaseUrl(this.env) !== null && !isDeployedEnvironment(this.env);
          const recipientTarget =
            (msg.gmailRecipient?.trim() || human.displayLabel || human.handleOrEmailHmac).trim();
          const socialRes = await this.socialAdapters.dispatch({
            platform: msg.channel as SocialPlatform,
            action: isLinkedinCold ? "connect" : "dm",
            text: msg.bodySummary,
            title: msg.subject ?? undefined,
            campaignId: campaign.id,
            recipientHandle: recipientTarget,
            isDm: !isLinkedinCold,
            hasRecordedConsent: !isCold || isLocalEmulatedSocial,
            idempotencyKey: `outreach:${msg.id}`,
          });
          if (socialRes.ok) {
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              "sent",
              socialRes.externalRef ?? `social:${msg.channel}:${msg.id}`,
            );
            await this.store.recordContactTouchpoint({
              contactHash: contactGate.contactHash,
              campaignId: campaign.id,
              surface: "outreach",
              isCold,
              answered: false,
            });
            if (socialRes.mode === "dry_run") dryRun += 1;
            else sent += 1;
            processed.push(updated);
          } else {
            const nextStatus = socialRes.mode === "blocked_policy" ? "blocked_policy" : "failed";
            const updated = await this.store.updateOutreachStatus(msg.id, nextStatus);
            if (nextStatus === "blocked_policy") blockedPolicy += 1;
            else failed += 1;
            processed.push(updated);
          }
          continue;
        }

        if (this.paidAdapters && msg.channel === "sms_opted_in") {
          const rawCandidate = (msg.gmailRecipient ?? human.displayLabel ?? "").trim();
          const phone = /^\+[1-9]\d{6,14}$/.test(rawCandidate) ? rawCandidate : "";
          if (!phone) {
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              "blocked_policy",
              "blocked_unwired:sms_opted_in:missing_e164",
            );
            blockedPolicy += 1;
            processed.push(updated);
            continue;
          }
          const smsReceipt = await this.paidAdapters.execute(
            "sms_voice",
            {
              action: "sms",
              toE164: phone,
              body: msg.bodySummary,
              optedIn: !isCold,
            },
            {
              spend: spendAuthFromCampaign(campaign, 2, {
                tier: msg.tier === 4 ? 4 : 3,
                useSlopCash: false,
                env: this.env,
              }),
              idempotencyKey: `outreach:${msg.id}`,
              campaignId: campaign.id,
              targetStopped: human.stopped,
            },
          );
          if (smsReceipt.ok) {
            const nextStatus = smsReceipt.mode === "live" ? "sent" : "drafted";
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              nextStatus,
              smsReceipt.externalRef ?? `sms:${msg.id}`,
            );
            await this.store.recordContactTouchpoint({
              contactHash: contactGate.contactHash,
              campaignId: campaign.id,
              surface: "outreach",
              isCold,
              answered: false,
            });
            if (smsReceipt.mode === "live") sent += 1;
            else dryRun += 1;
            processed.push(updated);
          } else {
            const nextStatus = smsReceipt.mode === "blocked_policy" ? "blocked_policy" : "failed";
            const updated = await this.store.updateOutreachStatus(
              msg.id,
              nextStatus,
              smsReceipt.reason ? `${nextStatus}:${smsReceipt.reason.slice(0, 180)}` : undefined,
            );
            if (nextStatus === "blocked_policy") blockedPolicy += 1;
            else failed += 1;
            processed.push(updated);
          }
          continue;
        }

        const updated = await this.store.updateOutreachStatus(
          msg.id,
          "blocked_policy",
          `blocked_unwired:${msg.channel}`,
        );
        blockedPolicy += 1;
        processed.push(updated);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const updated = await this.store.updateOutreachStatus(
          msg.id,
          "failed",
          `failed:${errMsg.slice(0, 180)}`,
        );
        failed += 1;
        processed.push(updated);
      }
    }

    return {
      campaignId,
      liveMode: generalLiveMode,
      sent,
      dryRun,
      blockedStop,
      blockedPolicy,
      failed,
      messages: processed,
    };
  }

  private async advanceFiatPayout(taskId: string, proofId: string): Promise<FiatPayoutState> {
    if (!this.fiatPayoutTransport) return { kind: "blocked", reason: "FIAT_PAYOUT_TRANSPORT_UNVERIFIED" };
    const admission = await this.store.claimFiatPayout({ taskId, proofId });
    if (admission.kind !== "dispatch") return admission;
    const outcome = await this.fiatPayoutTransport.dispatch(admission.claim).catch(() => ({ kind: "unknown" } as const));
    return this.store.finishFiatPayout(admission.claim, outcome);
  }

  async reconcileFiatPayout(taskId: string): Promise<FiatPayoutState | null> {
    if (!this.fiatPayoutTransport) return null;
    const claim = await this.store.readPendingFiatPayout(taskId);
    if (!claim) return null;
    const outcome = await this.fiatPayoutTransport.lookup(claim).catch(() => ({ kind: "unknown" } as const));
    return this.store.finishFiatPayout(claim, outcome);
  }

  private async withProofLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.proofLocks.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.proofLocks.set(key, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.proofLocks.get(key) === tail) this.proofLocks.delete(key);
    }
  }

  async submitAndEvaluateProof(input: SubmitProofInput): Promise<SubmitProofResult> {
    const task = await this.store.getTask(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);
    const lockKey = task.assigneeHumanId ?? task.id;
    const deferredFiat: { current: { proof: ProofSubmission; task: MarketingTask } | null } = {
      current: null,
    };
    const result = await this.withProofLock(lockKey, () =>
      this.submitAndEvaluateProofLocked(input, (proof, deferredTask) => {
        deferredFiat.current = { proof, task: deferredTask };
      }),
    );
    if (!deferredFiat.current) return result;
    const { proof, task: evaluatedTask } = deferredFiat.current;
    try {
      const payout = await this.advanceFiatPayout(evaluatedTask.id, proof.id);
      if (payout.kind === "blocked") {
        return {
          proof, task: evaluatedTask, approved: true,
          payoutAuthorized: false, payoutMode: DEFAULT_CONSUMER_PAYOUT_MODE, payoutError: payout.reason,
        };
      }
      if (payout.kind === "pending") {
        return {
          proof, task: payout.task, approved: true,
          payoutAuthorized: false, payoutPending: true, settled: false,
          settlementStatus: "pending_settlement", payoutMode: DEFAULT_CONSUMER_PAYOUT_MODE,
        };
      }
      return {
        proof, task: payout.task, approved: true, payoutAuthorized: true,
        settled: true, settlementStatus: "settled", payoutMode: DEFAULT_CONSUMER_PAYOUT_MODE,
        budgetEntry: payout.entry, campaign: payout.campaign,
      };
    } catch (err) {
      const currentTask = await this.store.getTask(evaluatedTask.id) ?? evaluatedTask;
      if (currentTask.status === "payout_queued") {
        return {
          proof, task: currentTask, approved: true,
          payoutAuthorized: false, payoutPending: true, settled: false,
          settlementStatus: "pending_settlement", payoutMode: DEFAULT_CONSUMER_PAYOUT_MODE,
        };
      }
      return {
        proof, task: currentTask, approved: true, payoutAuthorized: false,
        payoutMode: DEFAULT_CONSUMER_PAYOUT_MODE,
        payoutError: isPolicyViolationLike(err) ? err.code : "FIAT_PAYOUT_UNAVAILABLE",
      };
    }
  }

  private async submitAndEvaluateProofLocked(
    input: SubmitProofInput,
    deferFiatDispatch: (proof: ProofSubmission, task: MarketingTask) => void,
  ): Promise<SubmitProofResult> {
    const task = await this.store.getTask(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);
    const campaign = await this.store.getCampaign(task.campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${task.campaignId}`);
    const human = task.assigneeHumanId ? await this.store.getHuman(task.assigneeHumanId) : null;
    const workerSafety = human ? await this.inspectWorkerSafety(human) : null;
    if (human && workerSafety?.bridgeMinor && !workerSafety.hasMinorSuppression) {
      await this.store.recordContactSuppression({
        contactHash: human.handleOrEmailHmac,
        reason: workerSafety.fenceReason ?? "platform_known_minor",
        sourceChannel: human.channel,
        isMinor: true,
      });
    }

    const workerAge = workerSafety?.isKnownMinor
      ? -1
      : (minAgeReading(input.workerAge, task.assigneeAgeYears, human?.lowestAge) ?? -1);
    const workerBanned = Boolean(human?.banned || workerSafety?.isBanned);

    const evidenceUrl = input.evidenceUrl?.trim() || null;
    const hasEvidenceUrl = Boolean(evidenceUrl && /^https?:\/\//i.test(evidenceUrl));
    const mediaHashes = (input.checkinMediaHashes ?? []).map((h) => h.trim()).filter(Boolean);

    let duplicateMediaHash: string | null = null;
    for (const hash of mediaHashes) {
      if (await this.store.hasMediaHash(hash, task.id)) {
        duplicateMediaHash = hash;
        break;
      }
    }

    const verifiedSignupsOrShiftDone = Boolean(
      input.shiftDone ||
        (input.verifiedSignupsCount ?? 0) > 0 ||
        (input.qrScansCount ?? 0) > 0 ||
        mediaHashes.length >= 2,
    );

    const proof = await this.store.createProof({
      taskId: task.id,
      proofKind: input.proofKind,
      evidenceUrl: hasEvidenceUrl ? evidenceUrl : null,
      checkinMediaHashes: mediaHashes,
      qrScansCount: input.qrScansCount ?? 0,
      verifiedSignupsCount: input.verifiedSignupsCount ?? 0,
      ftcDisclosed: input.ftcDisclosed && (!input.tripleFtc || evaluateTripleFtc(input.tripleFtc).passed),
      geoTimeValid: input.geoTimeValid,
      likenessReleaseOk:
        input.proofKind === "creator_video" ? Boolean(input.likenessReleaseOk) : true,
      verifierNotes: duplicateMediaHash
        ? `duplicate_media_hash:${duplicateMediaHash}`
        : (input.verifierNotes ?? null),
    });

    if (!duplicateMediaHash) {
      for (const hash of mediaHashes) {
        if (await this.store.hasMediaHash(hash, task.id)) {
          duplicateMediaHash = hash;
          break;
        }
      }
    }

    if (duplicateMediaHash) {
      const rejectedEval = await this.store.evaluateProof(proof.id, {
        workerAge: -1,
        workerBanned: true,
        shiftDone: false,
        verifierNotes: `duplicate_media_hash:${duplicateMediaHash}`,
      });
      return {
        proof: rejectedEval.proof,
        task: rejectedEval.task,
        approved: false,
        rejectionReason: "duplicate_media_hash",
        payoutAuthorized: false,
      };
    }

    const preApproveDecision = evaluateProofPolicy({
      proof,
      workerAge,
      workerBanned,
      shiftDone: verifiedSignupsOrShiftDone,
      requireHttpEvidenceUrl: true,
    });

    const evaluation = await this.store.evaluateProof(proof.id, {
      workerAge,
      workerBanned,
      shiftDone: preApproveDecision.approved ? verifiedSignupsOrShiftDone : false,
      verifierNotes: preApproveDecision.approved
        ? (input.verifierNotes ?? undefined)
        : input.verifierNotes
          ? `${input.verifierNotes} (${preApproveDecision.reason ?? "proof_rejected"})`
          : `Rejected: ${preApproveDecision.reason ?? "proof_rejected"}`,
    });

    const approved = preApproveDecision.approved && evaluation.approved;
    if (!approved) {
      return {
        proof: evaluation.proof,
        task: evaluation.task,
        approved: false,
        rejectionReason: preApproveDecision.reason ?? evaluation.reason ?? "proof_rejected",
        payoutAuthorized: false,
      };
    }

    if (input.authorizePayout === false || evaluation.task.amountCents <= 0) {
      return {
        proof: evaluation.proof,
        task: evaluation.task,
        approved: true,
        payoutAuthorized: false,
      };
    }

    const workerClaims = human
      ? await this.store.listAntiFraudClaims({ workerId: human.id, limit: 500 })
      : [];
    const latestClaim = [...workerClaims].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    )[0];
    const lineTypeSeverity = (t: string | undefined): number => {
      if (t === "voip") return 4;
      if (t === "prepaid" || t === "mvno") return 3;
      if (t === "landline" || t === "mobile" || t === "postpaid") return 1;
      return 0;
    };
    const allLineTypes = [
      input.phoneLineType,
      latestClaim?.phoneLineType,
      ...workerClaims.map((c) => c.phoneLineType),
    ].filter((t): t is NonNullable<typeof input.phoneLineType> => Boolean(t));
    let effectivePhoneLineType =
      allLineTypes.sort((a, b) => lineTypeSeverity(b) - lineTypeSeverity(a))[0] ?? "unknown";
    if (effectivePhoneLineType === "unknown" && this.paidAdapters) {
      const candidatePhone =
        input.phoneE164?.trim() ||
        (human && typeof Reflect.get(human, "contactPhone") === "string"
          ? String(Reflect.get(human, "contactPhone")).trim()
          : "");
      if (candidatePhone) {
        const lookup = await verifyPhoneLineTypeViaTwilio({
          phoneE164: candidatePhone,
          paidAdapters: this.paidAdapters,
          campaign,
          idempotencyKey: `proof-lookup:${evaluation.task.id}:${this.clock.now()}`,
          env: this.env,
        }).catch(() => null);
        if (lookup?.phoneLineType && lookup.phoneLineType !== "unknown") {
          effectivePhoneLineType = lookup.phoneLineType;
        }
      }
    }
    const priorLifetimeCents = Math.max(
      input.priorLifetimeCents ?? 0,
      human ? await this.store.getLifetimePersonBonusCents(human.id) : 0,
    );
    const currentYearNum = new Date(this.clock.now()).getUTCFullYear();
    const annualPaidFromTasks = human
      ? await this.store.getAnnualWorkerPaidCents(human.id, currentYearNum)
      : 0;
    const currentYearStr = String(currentYearNum);
    let annualFromClaims = 0;
    for (const c of workerClaims) {
      if (c.status === "approved" && c.createdAt.startsWith(currentYearStr)) {
        annualFromClaims += Math.max(0, c.amountCents);
      }
    }
    const annualWorkerCents = Math.max(annualPaidFromTasks, annualFromClaims);
    const clusterQuarantined = workerClaims.some((c) => c.status === "quarantined");
    const storedW9 = Boolean(human && Reflect.get(human, "w9Verified") === true);
    const effectiveHasW9 = Boolean(input.hasW9 ?? storedW9);

    const effectiveTier = input.vestingTier ?? evaluation.task.tier;

    const antiFraudDecision = evaluateAntiFraudPayout({
      tier: effectiveTier,
      amountCents: evaluation.task.amountCents,
      phoneLineType: effectivePhoneLineType,
      priorLifetimeCents,
      annualWorkerCents,
      hasW9: effectiveHasW9,
      mediaDuplicate: duplicateMediaHash !== null,
      clusterQuarantined,
    });
    if (!antiFraudDecision.allowed) {
      return {
        proof: evaluation.proof,
        task: evaluation.task,
        approved: true,
        payoutAuthorized: false,
        payoutError: `ANTIFRAUD_BLOCKED (${antiFraudDecision.reason ?? "antifraud_policy_blocked"}): payout rejected by anti-fraud policy.`,
      };
    }

    const antiFraudEval = this.antiFraud.evaluateClaim({
      campaignId: campaign.id,
      personKey: evaluation.task.assigneeHumanId ?? evaluation.task.id,
      workerId: evaluation.task.assigneeHumanId ?? evaluation.task.id,
      taskId: evaluation.task.id,
      vestingTier: effectiveTier,
      amountCents: evaluation.task.amountCents,
      phoneLineType: effectivePhoneLineType,
      priorLifetimeCents,
      annualWorkerCents,
      hasW9: effectiveHasW9,
      trustedOperator: input.trustedOperator,
      organicAnchorVerified: input.organicAnchorVerified,
      mediaHash: mediaHashes[0] ?? null,
      knownMediaHashes: duplicateMediaHash ? new Set([duplicateMediaHash]) : undefined,
      clusterQuarantined,
      videoUrl: input.proofKind === "creator_video" ? evidenceUrl : undefined,
      requireVideoUrl: input.proofKind === "creator_video" && Boolean(evidenceUrl),
      createdAtIso: new Date(this.clock.now()).toISOString(),
    });
    if (!antiFraudEval.allowed) {
      return {
        proof: evaluation.proof,
        task: evaluation.task,
        approved: true,
        payoutAuthorized: false,
        payoutError: `ANTIFRAUD_BLOCKED (${antiFraudEval.status}): ${antiFraudEval.reasons.join(", ")}`,
      };
    }

    const slopCashEnvEnabled =
      input.slopCashEnvEnabled ?? this.env.MARKETING_SLOP_CASH_ENABLED === "1";
    const resolvedPayout = resolvePayoutRailForTask(evaluation.task);
    const useSlopCash = evaluation.task.payoutRail === "slop_cash";
    const fiatPayoutActive =
      this.env.MARKETING_LIVE_BILLING === "1" ||
      (resolveMockBaseUrl(this.env) !== null && this.fiatPayoutTransport !== undefined);
    if (!useSlopCash && fiatPayoutActive) {
      deferFiatDispatch(evaluation.proof, evaluation.task);
      return {
        proof: evaluation.proof, task: evaluation.task, approved: true,
        payoutAuthorized: false, payoutPending: true, settled: false,
        settlementStatus: "pending_settlement", payoutMode: DEFAULT_CONSUMER_PAYOUT_MODE,
      };
    }

    const spendDecision = evaluateSpendAuth({
      campaign,
      tier: evaluation.task.tier,
      amountCents: evaluation.task.amountCents,
      useSlopCash,
      slopCashEnvEnabled,
      taskKind: evaluation.task.taskKind,
    });
    if (!spendDecision.allowed) {
      const payoutError =
        spendDecision.code === "SLOP_CASH_DISABLED" || spendDecision.code === "SLOP_CASH_OSS_ONLY"
          ? `${spendDecision.code}: ${spendDecision.reason ?? "slop.cash settlement is disabled."}`
          : `SPEND_NOT_AUTHORIZED (${spendDecision.code ?? "POLICY_BLOCKED"}): ${spendDecision.reason ?? "payout rejected by proved marketingPolicy."}`;
      return {
        proof: evaluation.proof,
        task: evaluation.task,
        approved: true,
        payoutAuthorized: false,
        payoutMode: resolvedPayout.payoutMode,
        payoutError,
      };
    }

    if (useSlopCash) {
      // slop.cash on-chain escrow settles asynchronously at UTC monthly close; never mark unsettled tasks "paid".
      await this.normalizeTaskMetadata(evaluation.task.id);
      const pendingTask = await this.store.updateTask(evaluation.task.id, {
        status: "pending_settlement",
        slopCashEnvEnabled,
      });
      await this.store.recordOperatorAudit({
        actor: "crowdsourcing",
        action: "slop_cash_pending_settlement",
        targetType: "task",
        targetId: evaluation.task.id,
        detail: {
          campaignId: campaign.id,
          proofId: evaluation.proof.id,
          payoutRail: "slop_cash",
          settled: false,
          settlementStatus: "pending_settlement",
        },
      });
      return {
        proof: evaluation.proof,
        task: pendingTask,
        approved: true,
        payoutAuthorized: false,
        payoutPending: true,
        settled: false,
        settlementStatus: "pending_settlement",
        payoutMode: "slop_cash",
      };
    }

    const idempotencyKey =
      input.payoutIdempotencyKey ?? `payout:${evaluation.task.id}`;
    const adapterId =
      input.payoutAdapterId ??
      (resolvedPayout.payoutRail === "fiat_tremendous"
        ? "payout_tremendous"
        : "payout_stripe");

    try {
      const paid = await this.store.markTaskPaid(evaluation.task.id, {
        adapterId,
        idempotencyKey,
        slopCashEnvEnabled,
        annualW9Recheck: { hasW9: effectiveHasW9 },
      });
      return {
        proof: evaluation.proof,
        task: paid.task,
        approved: true,
        payoutAuthorized: true,
        settled: true,
        settlementStatus: "settled",
        payoutMode: resolvedPayout.payoutMode,
        budgetEntry: paid.entry,
        campaign: paid.campaign,
      };
    } catch (err) {
      const msg = isPolicyViolationLike(err)
        ? `${err.code}: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
      return {
        proof: evaluation.proof,
        task: evaluation.task,
        approved: true,
        payoutAuthorized: false,
        payoutMode: resolvedPayout.payoutMode,
        payoutError: msg,
      };
    }
  }
}

export interface WorkerToMemberCandidateProposal {
  readonly eligible: boolean;
  readonly reason?: string;
  readonly candidate?: {
    readonly campaignId: string;
    readonly city: string;
    readonly appId: "peon" | "friends";
    readonly desireLane: "peon_gigs" | "ideal_friends";
    readonly sourcePlatform: string;
    readonly contactIdentifier: string;
    readonly identifierKind: "email" | "handle";
    readonly displayLabel: string;
    readonly ageConfirmed18Plus: true;
    readonly sourceAuthority: number;
    readonly profileCompleteness: number;
    readonly intentSpecificity: number;
    readonly localityMatch: number;
    readonly replyLikelihood: number;
    readonly valueDelivered: true;
    readonly attendedIrlEvent: boolean;
    readonly notes: string;
  };
}

export function buildWorkerToMemberIntakeCandidate(input: {
  readonly task: MarketingTask;
  readonly human: HumanPartner;
  readonly proof: ProofSubmission;
  readonly targetApp?: "peon" | "friends";
}): WorkerToMemberCandidateProposal {
  const { task, human, proof } = input;
  const targetApp: "peon" | "friends" = input.targetApp ?? "peon";
  if (proof.verdict !== "verified") {
    return { eligible: false, reason: "proof_not_verified" };
  }
  if (human.banned || human.stopped) {
    return { eligible: false, reason: "human_suppressed_or_banned" };
  }
  const lowestAge = minAgeReading(task.assigneeAgeYears, human.lowestAge);
  if (lowestAge === null || lowestAge < marketingAdultAge) {
    return { eligible: false, reason: "age_18_plus_not_verified" };
  }
  const contactIdentifier = human.contactEmail?.trim() || human.handleOrEmailHmac;
  const identifierKind: "email" | "handle" = human.contactEmail?.trim() ? "email" : "handle";
  const attendedIrlEvent =
    task.taskKind === "street_fliering" ||
    task.taskKind === "event_activation" ||
    task.taskKind === "agency_booking";

  return {
    eligible: true,
    candidate: {
      campaignId: task.campaignId,
      city: human.city,
      appId: targetApp,
      desireLane: targetApp === "friends" ? "ideal_friends" : "peon_gigs",
      sourcePlatform: `reverse_classifieds:${task.taskKind}`,
      contactIdentifier,
      identifierKind,
      displayLabel: human.displayLabel,
      ageConfirmed18Plus: true,
      sourceAuthority: 0.9,
      profileCompleteness: 0.85,
      intentSpecificity: 0.85,
      localityMatch: 0.95,
      replyLikelihood: 0.88,
      valueDelivered: true,
      attendedIrlEvent,
      notes: `Completed verified ${task.taskKind} (${task.id}); eligible for ${targetApp} adult member invite.`,
    },
  };
}

export interface PeonInternalOpsPostingInput {
  readonly city: string;
  readonly role: "venue_scout" | "event_host" | "flyer_captain" | "video_shooter";
  readonly neighborhood?: string;
  readonly hourlyRateUsd: number;
  readonly shiftHours: number;
  readonly existingActiveOpsTasksInCity?: number;
  readonly maxActivePerCity?: number;
}

export interface PeonInternalOpsPostingResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly appId: "peon";
  readonly desireLane: "peon_gigs";
  readonly city: string;
  readonly requiresW2Agency: boolean;
  readonly disclosure: string;
  readonly title: string;
  readonly brief: string;
  readonly totalBudgetCents: number;
  readonly minAge: 18;
}

export function buildPeonInternalOpsPosting(
  input: PeonInternalOpsPostingInput,
): PeonInternalOpsPostingResult {
  const cityCfg = getCityConfig(input.city);
  const cap = Math.max(1, Math.min(3, Math.floor(input.maxActivePerCity ?? 3)));
  const existing = Math.max(0, Math.floor(input.existingActiveOpsTasksInCity ?? 0));
  const hood = input.neighborhood?.trim() || cityCfg.corridors[0]?.neighborhood || cityCfg.label;
  const requiresW2Agency =
    (input.role === "flyer_captain" || input.role === "venue_scout") &&
    cityCfg.legal.w2RequiredForStreetTeams;
  const safeHours = Math.max(1, Math.min(8, Number(input.shiftHours) || 2));
  const safeRateUsd = Math.max(20, Math.min(120, Number(input.hourlyRateUsd) || 30));
  const totalBudgetCents = Math.round(safeHours * safeRateUsd * 100);
  const disclosure = "Posted by The Network (official) — transparent paid local operations sprint.";
  const roleLabel = input.role.replace(/_/g, " ");
  const title = `The Network (official) — ${cityCfg.label} ${roleLabel} (${hood})`;
  const brief = [
    disclosure,
    `Role: ${roleLabel} in ${hood}, ${cityCfg.label} (${safeHours}h at ${currencySymbolFor(cityCfg.currency)}${safeRateUsd}/hr, fiat payout only).`,
    requiresW2Agency
      ? `Compliance: ${cityCfg.legal.laborClassification} (${cityCfg.legal.freelanceStatute}) Must book via vetted W-2 staffing agency.`
      : "Compliance: 18+ verified adults only; public venues only; standard W-9/1099 threshold applies.",
    cityCfg.legal.antiPostingRule,
  ].join(" ");

  if (existing >= cap) {
    return {
      allowed: false,
      reason: `ops_city_cap_reached:${existing}/${cap}`,
      appId: "peon",
      desireLane: "peon_gigs",
      city: cityCfg.code,
      requiresW2Agency,
      disclosure,
      title,
      brief,
      totalBudgetCents,
      minAge: 18,
    };
  }

  return {
    allowed: true,
    appId: "peon",
    desireLane: "peon_gigs",
    city: cityCfg.code,
    requiresW2Agency,
    disclosure,
    title,
    brief,
    totalBudgetCents,
    minAge: 18,
  };
}

export interface NetworkExchangeOpsTaskInput {
  readonly city: string;
  readonly kind: "cohost_dinner" | "venue_scouting" | "table_setup";
  readonly neighborhood?: string;
  readonly dateLabel: string;
  readonly existingActiveOpsTasksInCity?: number;
  readonly maxActivePerCity?: number;
}

export interface NetworkExchangeOpsTaskResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly appId: "ntwrk";
  readonly desireLane: "local_services";
  readonly city: string;
  readonly disclosure: string;
  readonly title: string;
  readonly description: string;
  readonly minAge: 18;
}

export function buildNetworkExchangeOpsTask(
  input: NetworkExchangeOpsTaskInput,
): NetworkExchangeOpsTaskResult {
  const cityCfg = getCityConfig(input.city);
  const cap = Math.max(1, Math.min(3, Math.floor(input.maxActivePerCity ?? 3)));
  const existing = Math.max(0, Math.floor(input.existingActiveOpsTasksInCity ?? 0));
  const hood = input.neighborhood?.trim() || cityCfg.corridors[0]?.neighborhood || cityCfg.label;
  const disclosure = "Official community ops request from The Network (official).";
  const kindLabel = input.kind.replace(/_/g, " ");
  const title = `The Network (official) — ${kindLabel} in ${hood} (${input.dateLabel})`;
  const description = [
    disclosure,
    `Looking for one 18+ local adult in ${hood}, ${cityCfg.label} for ${kindLabel} on ${input.dateLabel}.`,
    "Public commercial venue only. Double opt-in confirmation required before sharing exact venue.",
  ].join(" ");

  if (existing >= cap) {
    return {
      allowed: false,
      reason: `ops_city_cap_reached:${existing}/${cap}`,
      appId: "ntwrk",
      desireLane: "local_services",
      city: cityCfg.code,
      disclosure,
      title,
      description,
      minAge: 18,
    };
  }

  return {
    allowed: true,
    appId: "ntwrk",
    desireLane: "local_services",
    city: cityCfg.code,
    disclosure,
    title,
    description,
    minAge: 18,
  };
}

export interface CityAmbassadorOnboardingInput {
  readonly city: string;
  readonly appId: "friends" | "peon" | "ntwrk" | "slop";
  readonly campaignId: string;
  readonly sequenceNumber: number;
  readonly ambassadorLabel?: string;
}

export interface CityAmbassadorOnboardingPacket {
  readonly city: string;
  readonly appId: "friends" | "peon" | "ntwrk" | "slop";
  readonly batchCode: string;
  readonly clickwrapUrl: string;
  readonly referralDestinationUrl: string;
  readonly requiresW2ForPaidStreetShifts: boolean;
  readonly complianceNotice: string;
  readonly ftcNotice: string;
  readonly minAge: 18;
}

export function buildCityAmbassadorOnboardingPacket(
  input: CityAmbassadorOnboardingInput,
): CityAmbassadorOnboardingPacket {
  const cityCfg = getCityConfig(input.city);
  const seq = String(Math.max(1, Math.floor(input.sequenceNumber))).padStart(3, "0");
  const batchCode = `${cityCfg.code.toUpperCase()}-AMB-${input.appId.toUpperCase()}-${seq}`;
  const domainMap: Record<CityAmbassadorOnboardingInput["appId"], string> = {
    slop: "https://slop.date",
    peon: "https://peon.biz",
    friends: "https://friends.help",
    ntwrk: "https://ntwrk.party",
  };
  const clickwrapUrl = buildOpsContractUrl(batchCode);
  const referralParams = new URLSearchParams({
    utm_source: "city_ambassador",
    utm_medium: "scout_qr",
    utm_campaign: input.campaignId,
    utm_content: batchCode,
    city: cityCfg.code,
  });
  const referralDestinationUrl = `${domainMap[input.appId]}/?${referralParams.toString()}`;
  const requiresW2ForPaidStreetShifts = cityCfg.legal.w2RequiredForStreetTeams;
  const complianceNotice = [
    `18+ verified adults only (${input.ambassadorLabel?.trim() || "city ambassador"}).`,
    requiresW2ForPaidStreetShifts
      ? `Paid street distribution in ${cityCfg.label} requires W-2 agency payroll (${cityCfg.legal.laborClassification}).`
      : `Independent ambassador referral kits follow ${cityCfg.label} rules; fiat payouts only; W-9 required above $500/yr.`,
    cityCfg.legal.antiPostingRule,
  ].join(" ");

  return {
    city: cityCfg.code,
    appId: input.appId,
    batchCode,
    clickwrapUrl,
    referralDestinationUrl,
    requiresW2ForPaidStreetShifts,
    complianceNotice,
    ftcNotice: FTC_DISCLOSURE_CLAUSE,
    minAge: 18,
  };
}
