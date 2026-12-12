import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { RealClock } from "../../../packages/core/src/clock.ts";
import { detectExternalPromptInjection } from "../../../packages/core/src/externalEvents.ts";
import {
  spendAuthFromCampaign,
  type AdapterExecuteContext,
  type PaidAdapterRegistry,
} from "./adapters/paid.ts";
import { getCityConfig } from "./cities.ts";
import {
  isDeployedEnvironment,
  resolveMockBaseUrl,
  stripTrailingSimpleStopLine,
  type MarketingComplianceRuntime,
} from "./compliance-runtime.ts";
import {
  BRAND_DISPLAY_NAMES,
  BRAND_DOMAINS,
  detectUnderageText,
  formatMoney,
  hasForbiddenSlopCash,
  marketingLeakAllowlist,
  RENTAHUMAN_BUYER_FEE_RATE,
  RENTAHUMAN_MCP_ENDPOINT,
} from "./constants.ts";
import {
  buildBdVenueCandidate,
  checkContactEmailFence,
  checkLinkedHumanContactFence,
  closureVenueNameKey,
  type BdVenueCandidateOptions,
  type NetworkCoreBridge,
} from "./network-bridge.ts";
import {
  createMarketingLeakGuard,
  evaluateBdDealBounds,
  evaluateBdKitOrLivePolicy,
  evaluateContactHygiene,
  isLocalQuietHours,
  keyedContactHash,
  PolicyViolationError,
} from "./policy.ts";
import { computeMarketingPhoneHash, type MarketingStore } from "./store.ts";
import type {
  AppId,
  BdDeal,
  BdDealStage,
  BdVenueCandidate,
  Clock,
  ContactFenceVerdict,
  QrBatch,
  QrBatchAssigneeType,
} from "./types.ts";

export { buildBdVenueCandidate };

export const BD_PIPELINE_STAGES: readonly BdDealStage[] = [
  "prospect",
  "enriched",
  "pitched",
  "negotiating",
  "contracted",
  "kit_shipped",
  "live",
  "audited",
  "closed_lost",
] as const;

export const DEFAULT_MAX_VENUE_OFFER_CENTS = 25_000;
export const CONTRACT_RETENTION_YEARS = 6;
export const MYSTERY_AUDIT_DELAY_DAYS = 14;
export const DEFAULT_MYSTERY_AUDIT_PAYOUT_CENTS = 2_000;

export type BdContractKind =
  | "venue_placement"
  | "event_host_afterparty"
  | "nyll_191d_contractor";

export interface BdClickwrapContract {
  readonly dealId: string;
  readonly kind: BdContractKind;
  readonly city: string;
  readonly version: string;
  readonly text: string;
  readonly contractHash: string;
  readonly generatedAtIso: string;
  readonly retainUntilIso: string;
  readonly payoutSlaDays: number;
}

export interface DtmfCallbackChallenge {
  readonly dealId: string;
  readonly businessPhone: string;
  readonly pinHash: string;
  readonly issuedAtIso: string;
  readonly expiresAtIso: string;
  readonly callbackWindowNote: string;
  readonly failedAttempts?: number;
}

export interface QrBatchPlan {
  readonly batchCode: string;
  readonly destinationUrl: string;
  readonly shortUrlPreview: string;
  readonly dubPatchPayload: {
    readonly endpoint: string;
    readonly method: "PATCH";
    readonly body: {
      readonly url: string;
      readonly externalId: string;
      readonly tagNames: readonly string[];
    };
  };
}

export interface Day14MysteryAuditPayload {
  readonly dealId: string;
  readonly venueName: string;
  readonly city: string;
  readonly auditDueAtIso: string;
  readonly endpoint: string;
  readonly tool: "create_bounty";
  readonly params: {
    readonly title: string;
    readonly city: string;
    readonly category: "labor-gigs";
    readonly location: {
      readonly city: string;
      readonly state?: string;
      readonly country: string;
      readonly isRemoteAllowed: false;
    };
    readonly pay: {
      readonly type: "fixed";
      readonly amount: number;
      readonly estimatedHours: number;
    };
    readonly proof: {
      readonly criteria: string;
      readonly types: readonly ["photo", "text"];
    };
    readonly dryRun: true;
    readonly payoutUsd: number;
    readonly buyerFeeUsd: number;
    readonly totalEscrowUsd: number;
    readonly description: string;
    readonly requiredProofs: readonly string[];
  };
}

export interface BdStageTransitionResult {
  readonly allowed: boolean;
  readonly deal: BdDeal;
  readonly reason?: string;
}

const ALLOWED_BD_TRANSITIONS: Readonly<Record<BdDealStage, readonly BdDealStage[]>> = {
  prospect: ["enriched", "closed_lost"],
  enriched: ["pitched", "closed_lost"],
  pitched: ["negotiating", "closed_lost"],
  negotiating: ["contracted", "closed_lost"],
  contracted: ["kit_shipped", "live", "closed_lost"],
  kit_shipped: ["live", "audited", "closed_lost"],
  live: ["audited", "closed_lost"],
  audited: ["closed_lost"],
  closed_lost: [],
};

const APP_SHORT_DOMAINS: Record<AppId, string> = {
  slop: "go.slop.date",
  peon: "go.peon.biz",
  friends: "go.friends.help",
  ntwrk: "go.ntwrk.party",
  all: "go.ntwrk.party",
};

function addUtcYears(isoMs: number, years: number): string {
  const d = new Date(isoMs);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function cleanVenueDisplayName(rawName: string): string {
  return rawName.replace(/\s*\(Principal:[^)]*\)\s*$/i, "").replace(/\s+/g, " ").trim() || rawName.trim();
}

function brandLabelForApp(app: AppId): string {
  if (app === "all") return `The Network (${BRAND_DOMAINS.ntwrk})`;
  return `${BRAND_DISPLAY_NAMES[app]} (${BRAND_DOMAINS[app]})`;
}

function contractKindLabel(kind: BdContractKind): string {
  if (kind === "venue_placement") return "Venue Tabletop Placement";
  if (kind === "event_host_afterparty") return "Event Host Afterparty";
  return "Independent Contractor Engagement";
}

export interface BdVenuePitchResult {
  readonly subject: string;
  readonly body: string;
}

export function buildBdVenuePitch(
  deal: Pick<BdDeal, "venueName" | "city" | "vertical" | "offeredCents"> & {
    readonly neighborhood?: string | null;
  },
): BdVenuePitchResult {
  const cityCfg = getCityConfig(deal.city);
  const venue = cleanVenueDisplayName(deal.venueName);
  const location = deal.neighborhood?.trim() || cityCfg.label;
  const offerClause =
    deal.offeredCents > 0
      ? ` We can also cover up to ${formatMoney(deal.offeredCents, cityCfg.currency)} for a small set of custom coasters.`
      : "";

  if (deal.vertical === "slop") {
    return {
      subject: `Quiet weeknight dates at ${venue}`,
      body: `Hi ${venue} team — we set up reviewed 18+ local date nights in ${location}, and guests cover their own tabs. Would love to send a few weeknight pairs your way.${offerClause} Open to a quick note on dates?`,
    };
  }
  if (deal.vertical === "peon") {
    return {
      subject: `Small builder coffees at ${venue}`,
      body: `Hi ${venue} team — we host quiet, off-the-record morning coffees for local engineers and founders in ${location} (zero pitching, everyone buys their own drinks). Would love to bring a small table through on a weekday.${offerClause} Open to a quick note?`,
    };
  }
  if (deal.vertical === "friends") {
    return {
      subject: `Small neighborhood tables at ${venue}`,
      body: `Hi ${venue} team — we seat 4-to-6-person platonic neighborhood groups in ${location} on quieter weeknights, and everyone covers their own tab. Would love to bring a regular table to ${venue}.${offerClause} Open to a quick note on dates?`,
    };
  }
  return {
    subject: `6-seat weeknight dinners at ${venue}`,
    body: `Hi ${venue} team — we host quiet 6-seat off-the-record dinners in ${location} for local founders, researchers, and artists (everyone covers their own tab). Would love to bring a table to ${venue} on a quieter weeknight.${offerClause} Open to a quick note on dates?`,
  };
}

function sanitizeBatchSegment(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18);
}

export const MAX_DTMF_CHALLENGES = 500;
export const MAX_DTMF_FAILED_ATTEMPTS = 5;

const DTMF_STATE_KEY_PREFIX = "dtmf:";

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface BdRuntimeStateStore {
  getRuntimeState?<T = Record<string, unknown>>(stateKey: string): Promise<T | null>;
  setRuntimeState?(stateKey: string, state: unknown): Promise<void>;
  deleteRuntimeState?(stateKey: string): Promise<void>;
  verifyDtmfChallengeAtomic?(
    stateKey: string,
    verifyFn: (challenge: DtmfCallbackChallenge) => {
      readonly verified: boolean;
      readonly reason?: string;
    },
    maxFailedAttempts: number,
  ): Promise<{ readonly verified: boolean; readonly reason?: string }>;
}

export class BdPipelineEngine {
  private readonly clock: Clock;
  private readonly maxVenueOfferCents: number;
  private readonly dtmfChallenges = new Map<string, DtmfCallbackChallenge>();
  private readonly dtmfVerifyLocks = new Map<string, Promise<unknown>>();
  private readonly maxDtmfChallenges: number;
  private readonly runtimeStore?: BdRuntimeStateStore;
  private readonly env: Record<string, string | undefined>;
  private lastSigningSecret: string | null = null;

  constructor(opts?: {
    readonly clock?: Clock;
    readonly maxVenueOfferCents?: number;
    readonly maxDtmfChallenges?: number;
    readonly store?: BdRuntimeStateStore;
    readonly env?: Record<string, string | undefined>;
    readonly signingSecret?: string;
  }) {
    this.clock = opts?.clock ?? new RealClock();
    this.maxVenueOfferCents = opts?.maxVenueOfferCents ?? DEFAULT_MAX_VENUE_OFFER_CENTS;
    this.maxDtmfChallenges = Math.max(1, opts?.maxDtmfChallenges ?? MAX_DTMF_CHALLENGES);
    this.runtimeStore = opts?.store;
    this.env = opts?.env ?? process.env;
    this.lastSigningSecret = opts?.signingSecret?.trim() || null;
  }

  getEnv(): Record<string, string | undefined> {
    return this.env;
  }

  private resolveDtmfSigningSecret(explicitSecret?: string): string {
    const direct = explicitSecret?.trim() || this.lastSigningSecret?.trim();
    if (direct) return direct;
    const fromEnv =
      this.env.MARKETING_DTMF_SECRET?.trim() ||
      this.env.PLATFORM_HASH_KEY?.trim() ||
      this.env.MARKETING_CONTACT_HASH_KEY?.trim() ||
      this.env.MARKETING_UNSUBSCRIBE_SECRET?.trim();
    if (fromEnv) return fromEnv;
    if (this.env.MARKETING_TOKEN?.trim()) {
      return createHmac("sha256", this.env.MARKETING_TOKEN.trim())
        .update("bd-dtmf-v1")
        .digest("hex");
    }
    return "marketing-dev-dtmf-secret";
  }

  private async runWithDtmfDealLock<T>(dealId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.dtmfVerifyLocks.get(dealId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.dtmfVerifyLocks.set(dealId, next);
    try {
      return await next;
    } finally {
      if (this.dtmfVerifyLocks.get(dealId) === next) {
        this.dtmfVerifyLocks.delete(dealId);
      }
    }
  }

  pruneExpiredDtmfChallenges(): number {
    const nowMs = this.clock.now();
    let removed = 0;
    for (const [dealId, challenge] of this.dtmfChallenges.entries()) {
      const expMs = Date.parse(challenge.expiresAtIso);
      if (!Number.isFinite(expMs) || nowMs > expMs) {
        this.dtmfChallenges.delete(dealId);
        removed += 1;
      }
    }
    return removed;
  }

  getDtmfChallenge(dealId: string): DtmfCallbackChallenge | null {
    this.pruneExpiredDtmfChallenges();
    return this.dtmfChallenges.get(dealId) ?? null;
  }

  get activeDtmfChallengeCount(): number {
    this.pruneExpiredDtmfChallenges();
    return this.dtmfChallenges.size;
  }

  verifyStoredDtmfPin(
    dealId: string,
    submittedPin: string,
    signingSecret?: string,
  ): { readonly verified: boolean; readonly reason?: string } {
    const challenge = this.getDtmfChallenge(dealId);
    if (!challenge) {
      return { verified: false, reason: "dtmf_challenge_missing_or_expired" };
    }
    const priorFailures = challenge.failedAttempts ?? 0;
    if (priorFailures >= MAX_DTMF_FAILED_ATTEMPTS) {
      this.dtmfChallenges.delete(dealId);
      return { verified: false, reason: "dtmf_max_attempts_exceeded" };
    }
    const res = this.verifyDtmfPin(challenge, submittedPin, signingSecret);
    if (res.verified) {
      this.dtmfChallenges.delete(dealId);
      return res;
    }
    const nextFailures = priorFailures + 1;
    if (nextFailures >= MAX_DTMF_FAILED_ATTEMPTS) {
      this.dtmfChallenges.delete(dealId);
      return { verified: false, reason: "dtmf_max_attempts_exceeded" };
    }
    this.dtmfChallenges.set(dealId, { ...challenge, failedAttempts: nextFailures });
    return res;
  }

  async createPersistedDtmfChallenge(
    dealId: string,
    businessPhone: string,
    signingSecret: string,
    ttlMinutes = 15,
  ): Promise<{
    readonly challenge: DtmfCallbackChallenge;
    readonly expectedPin?: string;
    readonly plaintextPinForVoice: string;
    readonly deliveryPin: string;
    readonly pinRedacted: boolean;
  }> {
    const issued = this.createDtmfCallbackChallenge(dealId, businessPhone, signingSecret, ttlMinutes);
    if (typeof this.runtimeStore?.setRuntimeState === "function") {
      await this.runtimeStore.setRuntimeState(`${DTMF_STATE_KEY_PREFIX}${dealId}`, issued.challenge);
    }
    const deployed = isDeployedEnvironment(this.env);
    return deployed
      ? {
          challenge: issued.challenge,
          plaintextPinForVoice: issued.expectedPin,
          deliveryPin: issued.expectedPin,
          pinRedacted: true,
        }
      : {
          challenge: issued.challenge,
          expectedPin: issued.expectedPin,
          plaintextPinForVoice: issued.expectedPin,
          deliveryPin: issued.expectedPin,
          pinRedacted: false,
        };
  }

  async verifyPersistedDtmfPin(
    dealId: string,
    submittedPin: string,
    signingSecret?: string,
  ): Promise<{ readonly verified: boolean; readonly reason?: string }> {
    const stateKey = `${DTMF_STATE_KEY_PREFIX}${dealId}`;
    if (typeof this.runtimeStore?.verifyDtmfChallengeAtomic === "function") {
      const result = await this.runtimeStore.verifyDtmfChallengeAtomic(
        stateKey,
        (challenge) => this.verifyDtmfPin(challenge, submittedPin, signingSecret),
        MAX_DTMF_FAILED_ATTEMPTS,
      );
      if (
        result.verified ||
        result.reason === "dtmf_max_attempts_exceeded" ||
        result.reason === "dtmf_challenge_missing_or_expired" ||
        result.reason === "dtmf_challenge_expired"
      ) {
        this.dtmfChallenges.delete(dealId);
      }
      return result;
    }

    return this.runWithDtmfDealLock(dealId, async () => {
      if (typeof this.runtimeStore?.getRuntimeState === "function") {
        const persisted = await this.runtimeStore.getRuntimeState<DtmfCallbackChallenge>(stateKey);
        if (persisted && persisted.dealId === dealId) {
          this.dtmfChallenges.set(dealId, persisted);
        } else {
          this.dtmfChallenges.delete(dealId);
        }
      }
      const result = this.verifyStoredDtmfPin(dealId, submittedPin, signingSecret);
      if (
        result.verified ||
        result.reason === "dtmf_max_attempts_exceeded" ||
        !this.dtmfChallenges.has(dealId)
      ) {
        if (typeof this.runtimeStore?.deleteRuntimeState === "function") {
          await this.runtimeStore.deleteRuntimeState(stateKey);
        }
      } else if (typeof this.runtimeStore?.setRuntimeState === "function") {
        const updated = this.dtmfChallenges.get(dealId);
        if (updated) {
          await this.runtimeStore.setRuntimeState(stateKey, updated);
        }
      }
      return result;
    });
  }

  validateDealBoundsForWrite(
    deal: Pick<BdDeal, "offeredCents" | "phoneCallbackVerified" | "contractHash" | "stage" | "qrBatchId">,
    maxVenueCents = this.maxVenueOfferCents,
    opts?: { readonly contactSafe?: boolean },
  ): { readonly allowed: boolean; readonly reason?: string } {
    if (!Number.isFinite(deal.offeredCents) || deal.offeredCents < 0) {
      return { allowed: false, reason: "invalid_offered_cents" };
    }
    if (deal.offeredCents > maxVenueCents) {
      return { allowed: false, reason: "bd_offer_exceeds_cap" };
    }
    if (
      deal.stage === "contracted" ||
      deal.stage === "kit_shipped" ||
      deal.stage === "live" ||
      deal.stage === "audited"
    ) {
      const bounds =
        deal.stage === "kit_shipped" || deal.stage === "live"
          ? evaluateBdKitOrLivePolicy({
              offeredCents: deal.offeredCents,
              maxVenueCents,
              dtmfCallbackVerified: deal.phoneCallbackVerified,
              contractSigned: Boolean(deal.contractHash && deal.contractHash.trim().length >= 16),
              contactSafe: opts?.contactSafe ?? true,
            })
          : this.evaluateBounds(deal, maxVenueCents);
      if (!bounds.allowed) return bounds;
    }
    if ((deal.stage === "kit_shipped" || deal.stage === "live") && !deal.qrBatchId) {
      return { allowed: false, reason: "qr_batch_required_before_kit_shipped_or_live" };
    }
    return { allowed: true };
  }

  toVenueCandidate(deal: BdDeal, opts?: BdVenueCandidateOptions): BdVenueCandidate | null {
    return buildBdVenueCandidate(deal, {
      ...opts,
      nowIso: opts?.nowIso ?? new Date(this.clock.now()).toISOString(),
    });
  }

  evaluateBounds(
    deal: Pick<BdDeal, "offeredCents" | "phoneCallbackVerified" | "contractHash"> & {
      readonly stage?: BdDealStage;
    },
    maxVenueCents = this.maxVenueOfferCents,
  ): { readonly allowed: boolean; readonly reason?: string } {
    if (deal.stage === "closed_lost") {
      return { allowed: false, reason: "bd_deal_closed_lost" };
    }
    return evaluateBdDealBounds({
      offeredCents: deal.offeredCents,
      maxVenueCents,
      hasPhoneCallback: deal.phoneCallbackVerified,
      contractSigned: Boolean(deal.contractHash && deal.contractHash.trim().length >= 16),
    });
  }

  transitionStage(
    deal: BdDeal,
    nextStage: BdDealStage,
    opts?: {
      readonly maxVenueCents?: number;
      readonly notes?: string | null;
      readonly contactSafe?: boolean;
    },
  ): BdStageTransitionResult {
    const allowedNext = ALLOWED_BD_TRANSITIONS[deal.stage];
    if (!allowedNext.includes(nextStage)) {
      return {
        allowed: false,
        deal,
        reason: `illegal_bd_transition_${deal.stage}_to_${nextStage}`,
      };
    }

    if (nextStage === "contracted" || nextStage === "kit_shipped" || nextStage === "live") {
      const maxCents = opts?.maxVenueCents ?? this.maxVenueOfferCents;
      const bounds =
        nextStage === "kit_shipped" || nextStage === "live"
          ? evaluateBdKitOrLivePolicy({
              offeredCents: deal.offeredCents,
              maxVenueCents: maxCents,
              dtmfCallbackVerified: deal.phoneCallbackVerified,
              contractSigned: Boolean(deal.contractHash && deal.contractHash.trim().length >= 16),
              contactSafe: opts?.contactSafe ?? true,
            })
          : this.evaluateBounds(deal, maxCents);
      if (!bounds.allowed) {
        return {
          allowed: false,
          deal,
          reason: bounds.reason ?? "bd_deal_out_of_bounds",
        };
      }
    }

    if ((nextStage === "kit_shipped" || nextStage === "live") && !deal.qrBatchId) {
      return {
        allowed: false,
        deal,
        reason:
          nextStage === "kit_shipped"
            ? "qr_batch_required_before_kit_shipped"
            : "qr_batch_required_before_live",
      };
    }

    const nowIso = new Date(this.clock.now()).toISOString();
    return {
      allowed: true,
      deal: {
        ...deal,
        stage: nextStage,
        notes: opts?.notes !== undefined ? opts.notes : deal.notes,
        updatedAt: nowIso,
      },
    };
  }

  createDtmfCallbackChallenge(
    dealId: string,
    businessPhone: string,
    signingSecret: string,
    ttlMinutes = 15,
  ): { readonly challenge: DtmfCallbackChallenge; readonly expectedPin: string } {
    const cleanPhone = businessPhone.trim();
    if (!/^\+?[1-9]\d{7,14}$/.test(cleanPhone.replace(/[\s()-]/g, ""))) {
      throw new Error("Valid E.164 or numeric business phone is required for DTMF callback.");
    }
    const nowMs = this.clock.now();
    const issuedAtIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(nowMs + Math.max(1, ttlMinutes) * 60_000).toISOString();
    this.lastSigningSecret = signingSecret;
    const digest = createHmac("sha256", signingSecret)
      .update(`${dealId}:${cleanPhone}:${issuedAtIso}`)
      .digest("hex");
    const numeric = 100_000 + (Number.parseInt(digest.slice(0, 8), 16) % 900_000);
    const expectedPin = String(numeric).padStart(6, "0");
    const pinHash = createHmac("sha256", signingSecret)
      .update(`${dealId}:${expectedPin}`)
      .digest("hex");

    const challenge: DtmfCallbackChallenge = {
      dealId,
      businessPhone: cleanPhone,
      pinHash,
      issuedAtIso,
      expiresAtIso,
      callbackWindowNote:
        "15-second automated Twilio SIP verification to public Google Maps business landline (14:00-16:15 local pre-service window only).",
    };

    this.pruneExpiredDtmfChallenges();
    if (this.dtmfChallenges.has(dealId)) {
      this.dtmfChallenges.delete(dealId);
    }
    while (this.dtmfChallenges.size >= this.maxDtmfChallenges) {
      const oldestKey = this.dtmfChallenges.keys().next().value;
      if (oldestKey === undefined) break;
      this.dtmfChallenges.delete(oldestKey);
    }
    this.dtmfChallenges.set(dealId, challenge);

    return {
      expectedPin,
      challenge,
    };
  }

  verifyDtmfPin(
    challenge: DtmfCallbackChallenge,
    submittedPin: string,
    signingSecret?: string,
  ): { readonly verified: boolean; readonly reason?: string } {
    const nowMs = this.clock.now();
    const expMs = Date.parse(challenge.expiresAtIso);
    if (!Number.isFinite(expMs) || nowMs > expMs) {
      return { verified: false, reason: "dtmf_challenge_expired" };
    }
    const normalized = submittedPin.trim();
    if (!/^\d{6}$/.test(normalized)) {
      return { verified: false, reason: "invalid_dtmf_pin_format" };
    }
    const secret = this.resolveDtmfSigningSecret(signingSecret);
    const candidateHash = createHmac("sha256", secret)
      .update(`${challenge.dealId}:${normalized}`)
      .digest("hex");
    if (!timingSafeHexEqual(candidateHash, challenge.pinHash)) {
      return { verified: false, reason: "dtmf_pin_mismatch" };
    }
    return { verified: true };
  }

  generateClickwrapContract(
    deal: Pick<BdDeal, "id" | "city" | "venueName" | "vertical" | "offeredCents">,
    kind: BdContractKind,
  ): BdClickwrapContract {
    const cityCfg = getCityConfig(deal.city);
    const nowMs = this.clock.now();
    const generatedAtIso = new Date(nowMs).toISOString();
    const retainUntilIso = addUtcYears(nowMs, CONTRACT_RETENTION_YEARS);
    const offeredFormatted = formatMoney(deal.offeredCents, cityCfg.currency);
    const venueLabel = cleanVenueDisplayName(deal.venueName);
    const brandLabel = brandLabelForApp(deal.vertical);
    const version = "2026.11-v2";

    const scopeLine =
      kind === "venue_placement"
        ? `Partner venue "${venueLabel}" authorizes tabletop/coaster placement of serialized bot-protected QR materials for ${brandLabel} in ${cityCfg.label}. Zero raw phone numbers printed; zero exterior posting. Partner may remove materials at any time with zero penalty; The Network makes no guarantee of minimum foot traffic.`
        : kind === "event_host_afterparty"
          ? `Event host "${venueLabel}" authorizes post-event double-opt-in guest matching via bot-protected QR signage for ${brandLabel} (${cityCfg.label}) strictly for consenting 18+ attendees. Host may discontinue signage at any time with zero penalty.`
          : `Independent contractor engagement for "${venueLabel}" under ${cityCfg.legal.freelanceStatute}.`;

    const agreementTypeSuffix =
      kind === "nyll_191d_contractor"
        ? cityCfg.code === "nyc"
          ? " (NYLL § 191-d)"
          : ""
        : ` (${kind})`;
    const text = [
      `THE NETWORK — CLICKWRAP PARTNER AGREEMENT (${version})`,
      `Deal ID: ${deal.id}`,
      `Agreement Type: ${contractKindLabel(kind)}${agreementTypeSuffix}`,
      `Partner: ${venueLabel}`,
      `City: ${cityCfg.label} (${cityCfg.code})`,
      `Brand: ${brandLabel}`,
      `Authorized Offer Cap: ${offeredFormatted} ${cityCfg.currency}`,
      `Generated At: ${generatedAtIso}`,
      `Mandatory Archive Retention Until: ${retainUntilIso} (${CONTRACT_RETENTION_YEARS} years)`,
      "",
      "1. SCOPE & VERIFICATION:",
      scopeLine,
      "",
      "2. AGE FLOOR & CONSENT:",
      "Strictly 18+ verified adult participation for all paid placements, events, and promotional bonuses. Global STOP opt-outs apply immediately.",
      "",
      "3. STATUTORY & PAYMENT TERMS:",
      cityCfg.legal.freelanceStatute,
      cityCfg.legal.antiPostingRule,
      cityCfg.legal.disclosureAuthority,
      `Payment Due SLA: Within ${cityCfg.legal.payoutSlaDays} days of verified outcome proof (no upfront unverified cash release).`,
    ].join("\n");

    return {
      dealId: deal.id,
      kind,
      city: cityCfg.code,
      version,
      text,
      contractHash: sha256Hex(text),
      generatedAtIso,
      retainUntilIso,
      payoutSlaDays: cityCfg.legal.payoutSlaDays,
    };
  }

  buildQrBatchPlan(input: {
    readonly deal: Pick<BdDeal, "id" | "city" | "venueName" | "vertical">;
    readonly prefix?: "COAST" | "EVT" | "FLIER" | "SLEEVE";
    readonly sequenceNumber: number;
    readonly dubLinkId?: string | null;
    readonly env?: Record<string, string | undefined>;
  }): QrBatchPlan {
    const cityCode = getCityConfig(input.deal.city).code.toUpperCase();
    const prefix = input.prefix ?? "COAST";
    const venueSlug = sanitizeBatchSegment(input.deal.venueName) || "PARTNER";
    const seq = String(Math.max(1, Math.floor(input.sequenceNumber))).padStart(3, "0");
    const batchCode = `${prefix}-${cityCode}-${venueSlug}-${seq}`;
    const shortDomain = APP_SHORT_DOMAINS[input.deal.vertical];
    const destinationUrl = `https://${shortDomain}/j/${encodeURIComponent(batchCode)}?deal=${encodeURIComponent(input.deal.id)}`;
    const externalId = `bd:${input.deal.id}:${batchCode}`;
    const rawDubId = input.dubLinkId?.trim() ?? "";
    const linkId =
      rawDubId && !/^https?:\/\//i.test(rawDubId)
        ? rawDubId
        : `ext_${externalId}`;
    const mockBase = resolveMockBaseUrl(input.env ?? process.env);
    const dubBase = mockBase ? `${mockBase}/ops/dub/links` : "https://api.dub.co/links";

    return {
      batchCode,
      destinationUrl,
      shortUrlPreview: mockBase
        ? `${mockBase}/go/${encodeURIComponent(batchCode)}`
        : `https://${shortDomain}/${batchCode}`,
      dubPatchPayload: {
        endpoint: `${dubBase}/${encodeURIComponent(linkId)}`,
        method: "PATCH",
        body: {
          url: destinationUrl,
          externalId,
          tagNames: [cityCode.toLowerCase(), input.deal.vertical, prefix.toLowerCase()],
        },
      },
    };
  }

  bindQrBatchRecord(
    batch: QrBatch,
    assigneeType: QrBatchAssigneeType,
    assigneeId: string,
    destinationUrl: string,
    dubLinkId?: string | null,
  ): QrBatch {
    return {
      ...batch,
      assignedToType: assigneeType,
      assignedToId: assigneeId,
      destinationUrl,
      dubLinkId: dubLinkId !== undefined ? dubLinkId : batch.dubLinkId,
    };
  }

  buildDay14MysteryAuditPayload(
    deal: Pick<BdDeal, "id" | "city" | "venueName" | "qrBatchId"> & {
      readonly batchCode?: string | null;
      readonly neighborhood?: string | null;
    },
    shippedAtIso: string,
    workerPayoutCents = DEFAULT_MYSTERY_AUDIT_PAYOUT_CENTS,
    env?: Record<string, string | undefined>,
  ): Day14MysteryAuditPayload {
    const cityCfg = getCityConfig(deal.city);
    const shippedMs = Date.parse(shippedAtIso);
    const baseMs = Number.isFinite(shippedMs) ? shippedMs : this.clock.now();
    const auditDueAtIso = new Date(
      baseMs + MYSTERY_AUDIT_DELAY_DAYS * 86_400_000,
    ).toISOString();

    const safePayoutCents = Math.max(100, Math.floor(workerPayoutCents));
    const buyerFeeCents = Math.round(safePayoutCents * RENTAHUMAN_BUYER_FEE_RATE);
    const totalEscrowCents = safePayoutCents + buyerFeeCents;
    const mockBase = resolveMockBaseUrl(env ?? process.env);
    const venueLabel = cleanVenueDisplayName(deal.venueName);
    const locationLabel = deal.neighborhood?.trim()
      ? `${deal.neighborhood.trim()}, ${cityCfg.label}`
      : cityCfg.label;
    const batchLabel = deal.batchCode?.trim() || deal.qrBatchId || "assigned";

    const requiredProofs = [
      "1 timestamped exterior storefront photo confirming venue location",
      "1 timestamped interior tabletop/coaster photo showing readable batch QR code",
      "Short status note confirming whether staff knew about the placement",
    ] as const;

    return {
      dealId: deal.id,
      venueName: venueLabel,
      city: cityCfg.code,
      auditDueAtIso,
      endpoint: mockBase ? `${mockBase}/ops/rentahuman/api/mcp` : RENTAHUMAN_MCP_ENDPOINT,
      tool: "create_bounty",
      params: {
        title: `Day-14 Venue Placement Audit — ${venueLabel} (${locationLabel})`,
        city: cityCfg.label,
        category: "labor-gigs",
        location: {
          city: cityCfg.label,
          ...(cityCfg.stateCode ? { state: cityCfg.stateCode } : {}),
          country: cityCfg.country,
          isRemoteAllowed: false,
        },
        pay: {
          type: "fixed",
          amount: safePayoutCents,
          estimatedHours: 1,
        },
        proof: {
          criteria: requiredProofs.join(" "),
          types: ["photo", "text"],
        },
        dryRun: true,
        payoutUsd: Number((safePayoutCents / 100).toFixed(2)),
        buyerFeeUsd: Number((buyerFeeCents / 100).toFixed(2)),
        totalEscrowUsd: Number((totalEscrowCents / 100).toFixed(2)),
        description: [
          `Visit public commercial venue "${venueLabel}" (${locationLabel}) on or after ${auditDueAtIso.slice(0, 10)} during open business hours.`,
          `Verify serialized QR coasters or tabletop cards (Batch ${batchLabel}) are visibly placed for 18+ guests.`,
          "Do not disrupt staff or photograph private patrons without consent. 18+ auditors only.",
        ].join(" "),
        requiredProofs,
      },
    };
  }
}

export interface BdOutreachGateInput {
  readonly deal: Pick<BdDeal, "id" | "campaignId" | "contactEmail" | "businessPhone"> & {
    readonly city?: string;
    readonly stage?: BdDealStage;
  };
  readonly store: MarketingStore;
  readonly bridge?: NetworkCoreBridge;
  readonly clock?: Clock;
  readonly lockdown?: boolean;
  readonly isCold?: boolean;
  readonly isQuietHours?: boolean;
  readonly env?: Record<string, string | undefined>;
}

export interface BdOutreachGateResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly contactHash?: string;
}

const BD_OPT_OUT_REASON_RE = /(?:stop|unsub|opt[\s_-]*out|revoke|refusal)/i;

function isBdOptOutReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && BD_OPT_OUT_REASON_RE.test(reason);
}

interface BdContactSafetyEvaluation {
  readonly emailHash: string | null;
  readonly phoneHash: string | null;
  readonly contactHash: string | null;
  readonly lookupHashes: readonly string[];
  readonly isKnownMinor: boolean;
  readonly isStopped: boolean;
  readonly isBanned: boolean;
  readonly contactSafe: boolean;
  readonly bridgeReason?: string;
  readonly reason?: string;
}

function resolveBdContactEnv(
  explicitEnv: Record<string, string | undefined> | undefined,
  store: MarketingStore,
  engine?: BdPipelineEngine,
): Record<string, string | undefined> {
  const base = explicitEnv ?? engine?.getEnv() ?? process.env;
  if (
    base.PLATFORM_HASH_KEY?.trim() ||
    base.MARKETING_CONTACT_HASH_KEY?.trim() ||
    base.MARKETING_HASH_KEY?.trim()
  ) {
    return base;
  }
  const storeHashKey = (store as unknown as { readonly hashKey?: unknown }).hashKey;
  if (typeof storeHashKey === "string" && storeHashKey.trim().length > 0) {
    return { ...base, PLATFORM_HASH_KEY: storeHashKey.trim() };
  }
  return base;
}

async function evaluateBdContactSafety(input: {
  readonly deal: Pick<BdDeal, "contactEmail" | "businessPhone">;
  readonly store: MarketingStore;
  readonly bridge?: NetworkCoreBridge;
  readonly engine?: BdPipelineEngine;
  readonly env?: Record<string, string | undefined>;
}): Promise<BdContactSafetyEvaluation> {
  const env = resolveBdContactEnv(input.env, input.store, input.engine);
  const emailHash = input.deal.contactEmail
    ? keyedContactHash("email", input.deal.contactEmail, env)
    : null;
  const phoneHash = input.deal.businessPhone
    ? keyedContactHash("phone", input.deal.businessPhone, env)
    : null;
  const hashKey =
    env.PLATFORM_HASH_KEY?.trim() ||
    env.MARKETING_CONTACT_HASH_KEY?.trim() ||
    env.MARKETING_HASH_KEY?.trim() ||
    undefined;
  const legacyPhoneHash = input.deal.businessPhone
    ? computeMarketingPhoneHash(input.deal.businessPhone, hashKey)
    : null;
  const contactHash = emailHash ?? phoneHash;
  const lookupHashes = [...new Set([emailHash, phoneHash, legacyPhoneHash].filter((h): h is string => Boolean(h)))];

  let suppressionMinor = false;
  let suppressionStopped = false;
  let suppressionBanned = false;
  for (const hash of lookupHashes) {
    const sup = await input.store.isContactSuppressed(hash);
    if (!sup) continue;
    if (sup.isMinor) {
      suppressionMinor = true;
    } else if (isBdOptOutReason(sup.reason)) {
      suppressionStopped = true;
    } else {
      suppressionBanned = true;
    }
  }

  let humanMinor = false;
  let humanStopped = false;
  let humanBanned = false;
  let bridgeBanned = false;
  let bridgeStopped = false;
  let bridgeMinor = false;
  let bridgeReason: string | undefined;

  if (typeof input.store.getHumanByHmac === "function") {
    const seenHumanIds = new Set<string>();
    for (const hash of lookupHashes) {
      const human = await input.store.getHumanByHmac(hash);
      if (!human || seenHumanIds.has(human.id)) continue;
      seenHumanIds.add(human.id);
      if (typeof human.lowestAge === "number" && human.lowestAge < 18) {
        humanMinor = true;
      }
      if (human.banned) {
        humanBanned = true;
      } else if (human.stopped) {
        humanStopped = true;
      }
      if (input.bridge && typeof input.store.getHumanPlatformPhoneHash === "function") {
        const linkedVerdict = await checkLinkedHumanContactFence(input.bridge, input.store, human);
        if (!linkedVerdict.allowed) {
          const optOutVerdict = linkedVerdict.globallyStopped || isBdOptOutReason(linkedVerdict.reason);
          bridgeBanned =
            bridgeBanned ||
            linkedVerdict.banned ||
            linkedVerdict.recycledHold ||
            (!optOutVerdict && !linkedVerdict.knownMinor);
          bridgeStopped = bridgeStopped || optOutVerdict;
          bridgeMinor = bridgeMinor || linkedVerdict.knownMinor;
          bridgeReason = bridgeReason ?? linkedVerdict.reason;
        }
      }
    }
  }

  if (typeof input.store.isPhoneHashSuppressed === "function") {
    for (const ph of new Set([phoneHash, legacyPhoneHash].filter((h): h is string => Boolean(h)))) {
      if (await input.store.isPhoneHashSuppressed(ph)) {
        suppressionStopped = true;
      }
    }
  }

  if (input.bridge) {
    let verdict: ContactFenceVerdict | null =
      input.deal.contactEmail && emailHash
        ? await checkContactEmailFence(input.bridge, input.store, emailHash, input.deal.contactEmail)
        : null;
    if ((!verdict || verdict.allowed) && (input.deal.businessPhone || phoneHash)) {
      verdict = await input.bridge.checkContactFence({
        phone: input.deal.businessPhone ?? null,
        phoneHash,
        email: input.deal.contactEmail ?? null,
      });
    }
    if (verdict && !verdict.allowed) {
      const optOutVerdict = verdict.globallyStopped || isBdOptOutReason(verdict.reason);
      bridgeBanned =
        bridgeBanned ||
        (!optOutVerdict && (verdict.banned || verdict.recycledHold || !verdict.knownMinor));
      bridgeStopped = bridgeStopped || optOutVerdict;
      bridgeMinor = bridgeMinor || verdict.knownMinor;
      bridgeReason = bridgeReason ?? verdict.reason;
    }
  }

  const isKnownMinor = suppressionMinor || humanMinor || bridgeMinor;
  const isStopped = bridgeStopped || suppressionStopped || humanStopped;
  const isBanned = bridgeBanned || suppressionBanned || humanBanned;
  const contactSafe = !isKnownMinor && !isStopped && !isBanned;
  const reason = isKnownMinor
    ? (bridgeReason ?? "known_minor")
    : isStopped
      ? (bridgeReason ?? "contact_stopped")
      : isBanned
        ? (bridgeReason ?? "contact_banned")
        : undefined;

  return {
    emailHash,
    phoneHash,
    contactHash,
    lookupHashes,
    isKnownMinor,
    isStopped,
    isBanned,
    contactSafe,
    ...(bridgeReason ? { bridgeReason } : {}),
    ...(reason ? { reason } : {}),
  };
}

export async function gateBdOutreach(input: BdOutreachGateInput): Promise<BdOutreachGateResult> {
  const env = input.env ?? process.env;
  const clock = input.clock ?? input.store.clock ?? new RealClock();
  const safety = await evaluateBdContactSafety({
    deal: input.deal,
    store: input.store,
    bridge: input.bridge,
    env,
  });
  const { contactHash } = safety;
  if (input.deal.stage === "closed_lost") {
    return {
      allowed: false,
      reason: "bd_outreach_blocked_closed_lost",
      ...(contactHash ? { contactHash } : {}),
    };
  }
  if (!contactHash) {
    return { allowed: false, reason: "missing_bd_contact_address" };
  }

  const touchHashes = [...new Set([safety.emailHash, safety.phoneHash].filter((h): h is string => Boolean(h)))];
  const statsList = await Promise.all(
    (touchHashes.length > 0 ? touchHashes : [contactHash]).map((h) =>
      input.store.getContactTouchpointStats(h, clock.now()),
    ),
  );
  const stats = statsList.reduce(
    (acc, cur) => ({
      daysSinceLastCold: Math.min(acc.daysSinceLastCold, cur.daysSinceLastCold),
      // Each touchpoint row carries exactly one contact hash, so counts sum across hashes.
      coldTouches30d: acc.coldTouches30d + cur.coldTouches30d,
      unansweredColdStreak: Math.max(acc.unansweredColdStreak, cur.unansweredColdStreak),
      opTouchesToday: acc.opTouchesToday + cur.opTouchesToday,
    }),
    {
      daysSinceLastCold: Number.POSITIVE_INFINITY,
      coldTouches30d: 0,
      unansweredColdStreak: 0,
      opTouchesToday: 0,
    },
  );
  if (statsList.length > 1 && statsList.every((s) => Array.isArray(s.unansweredColdTouchesAt))) {
    let combinedStreak = 0;
    for (const s of statsList) {
      for (const iso of s.unansweredColdTouchesAt ?? []) {
        const ts = Date.parse(iso);
        const brokenByOther = statsList.some(
          (o) => o !== s && o.lastRepliedAt != null && Date.parse(o.lastRepliedAt) >= ts,
        );
        if (!brokenByOther) combinedStreak += 1;
      }
    }
    stats.unansweredColdStreak = combinedStreak;
  }

  const quietHours =
    input.isQuietHours !== undefined
      ? Boolean(input.isQuietHours)
      : input.deal.city
        ? isLocalQuietHours(input.deal.city, clock.now())
        : false;
  const hygiene = evaluateContactHygiene({
    isStopped: safety.isStopped,
    isBanned: safety.isBanned,
    isKnownMinor: safety.isKnownMinor,
    lockdown: Boolean(input.lockdown),
    isCold: input.isCold ?? true,
    isQuietHours: quietHours,
    daysSinceCold: stats.daysSinceLastCold,
    coldTouches30d: stats.coldTouches30d,
    unansweredCold: stats.unansweredColdStreak,
    opTouchesToday: stats.opTouchesToday,
  });

  if (!hygiene.allowed) {
    return {
      allowed: false,
      reason: safety.bridgeReason ?? hygiene.reason,
      contactHash,
    };
  }
  return { allowed: true, contactHash };
}

export async function recordBdOutreachTouch(
  store: MarketingStore,
  input: {
    readonly contactHash: string;
    readonly campaignId?: string | null;
    readonly isCold?: boolean;
    readonly answered?: boolean;
  },
): Promise<void> {
  await store.recordContactTouchpoint({
    contactHash: input.contactHash,
    campaignId: input.campaignId ?? null,
    surface: "bd",
    isCold: input.isCold ?? true,
    answered: input.answered ?? false,
  });
}

export async function syncVenueClosuresFromBridge(
  store: MarketingStore,
  bridge: NetworkCoreBridge,
  opts: { readonly city?: string; readonly campaignId?: string } = {},
): Promise<{ readonly checked: number; readonly flaggedDealIds: string[] }> {
  const closures = await bridge.getVenueClosureSignals(opts.city);
  if (closures.length === 0) {
    return { checked: 0, flaggedDealIds: [] };
  }
  const deals = await store.listBdDeals({
    campaignId: opts.campaignId,
    city: opts.city,
    limit: 500,
  });
  const closureMap = new Map(
    closures.map(c => [closureVenueNameKey(c.city, c.name), c]),
  );
  const flaggedDealIds: string[] = [];
  for (const deal of deals) {
    if (deal.stage === "closed_lost") continue;
    const key = closureVenueNameKey(deal.city, deal.venueName);
    const signal = closureMap.get(key);
    if (!signal) continue;
    const tag = `[platform_venue_closure:${signal.status}:${signal.closureReports}]`;
    const baseNotes = (deal.notes ?? "")
      .replace(/\s*\[platform_venue_closure:[^\]]*\]/g, "")
      .trimEnd();
    const nextNotes = [baseNotes, tag].filter(Boolean).join(" ");
    // Skip only when the notes already are exactly the normalised form, so
    // notes that accumulated several tags under the old append-only
    // behaviour still converge to the single current tag.
    if (deal.notes === nextNotes && signal.status !== "closed_permanent") continue;
    await store.updateBdDeal(deal.id, {
      notes: nextNotes,
      ...(signal.status === "closed_permanent" ? { stage: "closed_lost" } : {}),
    });
    flaggedDealIds.push(deal.id);
  }
  return { checked: closures.length, flaggedDealIds };
}

export type BdPaidAdapterLike =
  | PaidAdapterRegistry
  | {
      execute(
        tool: "dub" | "rentahuman" | "email",
        payload: Record<string, unknown>,
        opts?: Record<string, unknown>,
      ): Promise<{
        ok: boolean;
        mode?: string;
        data?: Record<string, unknown>;
        externalRef?: string | null;
        reason?: string;
        error?: string;
      }>;
    };

async function buildBdPaidContext(
  store: MarketingStore,
  campaignId: string,
  amountCents: number,
  idempotencyKey: string,
  dryRun: boolean,
): Promise<AdapterExecuteContext & { dryRun: boolean }> {
  const campaign = await store.getCampaign(campaignId);
  return {
    campaignId,
    idempotencyKey,
    spend: campaign
      ? spendAuthFromCampaign(campaign, amountCents)
      : {
          tier: 3,
          amountCents,
          perTaskCapCents: 25_000,
          dailySpentCents: 0,
          dailyCapCents: 25_000,
          monthlySpentCents: 0,
          monthlyCapCents: 500_000,
          billingArmed: false,
          lockdown: false,
          useSlopCash: false,
          slopCashEnabled: false,
        },
    forceDryRun: dryRun,
    dryRun,
  };
}

export interface PrepareBdKitShipmentInput {
  readonly deal: BdDeal;
  readonly store: MarketingStore;
  readonly engine?: BdPipelineEngine;
  readonly bridge?: NetworkCoreBridge;
  readonly env?: Record<string, string | undefined>;
  readonly clock?: Clock;
  readonly prefix?: "COAST" | "EVT" | "FLIER" | "SLEEVE";
  readonly sequenceNumber?: number;
  readonly printQty?: number;
  readonly workerPayoutCents?: number;
  readonly paidAdapters?: BdPaidAdapterLike;
  readonly dryRun?: boolean;
  readonly dispatchAuditImmediately?: boolean;
}

export interface PrepareBdKitShipmentResult {
  readonly deal: BdDeal;
  readonly qrPlan: QrBatchPlan;
  readonly qrBatch: QrBatch;
  readonly auditPayload: Day14MysteryAuditPayload;
  readonly auditScheduledFor: string;
  readonly dubDispatch?: { ok: boolean; data?: Record<string, unknown>; error?: string };
  readonly printDispatch?: { ok: boolean; externalRef?: string | null; data?: Record<string, unknown>; error?: string };
  readonly auditDispatch?: { ok: boolean; data?: Record<string, unknown>; error?: string };
}

export interface DispatchDueMysteryAuditInput {
  readonly deal: BdDeal & { readonly auditDueAt?: string | null };
  readonly store: MarketingStore;
  readonly paidAdapters: BdPaidAdapterLike;
  readonly engine?: BdPipelineEngine;
  readonly bridge?: NetworkCoreBridge;
  readonly env?: Record<string, string | undefined>;
  readonly clock?: Clock;
  readonly workerPayoutCents?: number;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

export interface DispatchDueMysteryAuditResult {
  readonly dispatched: boolean;
  readonly reason?: string;
  readonly auditDueAtIso: string | null;
  readonly auditPayload?: Day14MysteryAuditPayload;
  readonly auditDispatch?: { ok: boolean; data?: Record<string, unknown>; error?: string };
}

const AUDIT_DUE_NOTE_RE = /\[audit_due:([^\]]+)\]/;
const AUDIT_DISPATCHED_NOTE_RE = /\[audit_dispatched:([^\]]+)\]/;
const MAX_DEAL_NOTES_CHARS = 2000;

/** Append a machine marker to deal notes, truncating the free text so the marker itself always survives the notes cap. */
function appendDealNoteMarker(notes: string | null | undefined, marker: string): string {
  if (!notes) return marker;
  const joined = `${notes} ${marker}`;
  if (joined.length <= MAX_DEAL_NOTES_CHARS) return joined;
  return `${notes.slice(0, MAX_DEAL_NOTES_CHARS - marker.length - 1)} ${marker}`;
}

export function extractDealAuditDueAt(
  deal: Pick<BdDeal, "notes"> & { readonly auditDueAt?: string | null },
): string | null {
  if (typeof deal.auditDueAt === "string" && deal.auditDueAt.trim().length > 0) {
    return deal.auditDueAt.trim();
  }
  const match = deal.notes ? AUDIT_DUE_NOTE_RE.exec(deal.notes) : null;
  return match?.[1]?.trim() || null;
}

async function executeMysteryAuditBounty(
  store: MarketingStore,
  deal: BdDeal,
  auditPayload: Day14MysteryAuditPayload,
  batchCode: string,
  auditNeighborhood: string,
  paidAdapters: BdPaidAdapterLike,
  dryRun: boolean,
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const isRegistry = "listStatus" in paidAdapters;
  const totalEscrowCents = Math.round(auditPayload.params.totalEscrowUsd * 100);
  const auditCtx = await buildBdPaidContext(
    store,
    deal.campaignId,
    totalEscrowCents,
    `bd-audit:${deal.id}:${batchCode}`,
    dryRun,
  );
  const rawAudit = isRegistry
    ? await paidAdapters.execute(
        "rentahuman",
        {
          title: auditPayload.params.title,
          city: auditPayload.params.city,
          brief: auditPayload.params.description,
          neighborhood: auditNeighborhood,
          shiftHours: auditPayload.params.pay.estimatedHours,
          budgetCents: totalEscrowCents,
          qrBatchCode: batchCode,
        },
        auditCtx,
      )
    : await (
        paidAdapters as unknown as {
          execute(
            tool: "rentahuman",
            payload: Record<string, unknown>,
            ctx: AdapterExecuteContext & { dryRun: boolean },
          ): Promise<{
            ok: boolean;
            data?: Record<string, unknown>;
            error?: string;
            reason?: string;
          }>;
        }
      ).execute(
        "rentahuman",
        {
          ...auditPayload.params,
          dueAtIso: auditPayload.auditDueAtIso,
        },
        auditCtx,
      );
  return {
    ok: rawAudit.ok,
    data: rawAudit.data ?? undefined,
    ...("error" in rawAudit && rawAudit.error
      ? { error: rawAudit.error }
      : !rawAudit.ok && "reason" in rawAudit && rawAudit.reason
        ? { error: rawAudit.reason }
        : {}),
  };
}

export async function dispatchDueMysteryAudit(
  input: DispatchDueMysteryAuditInput,
): Promise<DispatchDueMysteryAuditResult> {
  const clock = input.clock ?? input.store.clock ?? new RealClock();
  const engine = input.engine ?? new BdPipelineEngine({ clock, store: input.store });
  const dueAtIso = extractDealAuditDueAt(input.deal);
  if (!dueAtIso) {
    return { dispatched: false, reason: "no_audit_scheduled", auditDueAtIso: null };
  }
  if (input.deal.stage === "closed_lost" || input.deal.stage === "audited") {
    return {
      dispatched: false,
      reason: input.deal.stage === "closed_lost" ? "bd_deal_closed_lost" : "bd_deal_already_audited",
      auditDueAtIso: dueAtIso,
    };
  }
  if (input.deal.notes && AUDIT_DISPATCHED_NOTE_RE.test(input.deal.notes)) {
    return { dispatched: false, reason: "audit_already_dispatched", auditDueAtIso: dueAtIso };
  }
  const dueMs = Date.parse(dueAtIso);
  if (!input.force && !Number.isFinite(dueMs)) {
    return { dispatched: false, reason: "audit_due_date_invalid", auditDueAtIso: dueAtIso };
  }
  if (!input.force && clock.now() < dueMs) {
    return { dispatched: false, reason: "audit_not_due_yet", auditDueAtIso: dueAtIso };
  }
  const safety = await evaluateBdContactSafety({
    deal: input.deal,
    store: input.store,
    bridge: input.bridge,
    engine,
    env: input.env,
  });
  if (!safety.contactSafe) {
    return {
      dispatched: false,
      reason: safety.reason ?? "bd_contact_unsafe",
      auditDueAtIso: dueAtIso,
    };
  }
  const batches = await input.store.listQrBatches({
    campaignId: input.deal.campaignId,
    city: input.deal.city,
  });
  const matchedBatch = batches.find((b) => b.id === input.deal.qrBatchId || b.assignedToId === input.deal.id);
  const batchCode = matchedBatch?.batchCode ?? input.deal.qrBatchId ?? "assigned";
  const cityCfg = getCityConfig(input.deal.city);
  const auditNeighborhood = cityCfg.corridors[0]?.neighborhood ?? cityCfg.label;
  const shippedAtIso = new Date(
    (Number.isFinite(dueMs) ? dueMs : clock.now()) - MYSTERY_AUDIT_DELAY_DAYS * 86_400_000,
  ).toISOString();
  const auditPayload = engine.buildDay14MysteryAuditPayload(
    { ...input.deal, batchCode, neighborhood: auditNeighborhood },
    shippedAtIso,
    input.workerPayoutCents,
  );
  const auditDispatch = await executeMysteryAuditBounty(
    input.store,
    input.deal,
    auditPayload,
    batchCode,
    auditNeighborhood,
    input.paidAdapters,
    Boolean(input.dryRun),
  );
  if (auditDispatch.ok) {
    const marker = `[audit_dispatched:${new Date(clock.now()).toISOString()}]`;
    const nextNotes = appendDealNoteMarker(input.deal.notes, marker);
    await input.store.updateBdDeal(input.deal.id, { notes: nextNotes });
  }
  return {
    dispatched: auditDispatch.ok,
    ...(auditDispatch.ok ? {} : { reason: auditDispatch.error ?? "audit_dispatch_failed" }),
    auditDueAtIso: dueAtIso,
    auditPayload,
    auditDispatch,
  };
}

export async function dispatchDueBdAudits(input: {
  readonly store: MarketingStore;
  readonly paidAdapters: BdPaidAdapterLike;
  readonly bridge?: NetworkCoreBridge;
  readonly env?: Record<string, string | undefined>;
  readonly clock?: Clock;
  readonly city?: string;
  readonly campaignId?: string;
  readonly dryRun?: boolean;
}): Promise<{
  readonly checked: number;
  readonly dispatchedDealIds: readonly string[];
  readonly failedDealIds: readonly string[];
}> {
  const deals = await input.store.listBdDeals({
    campaignId: input.campaignId,
    city: input.city,
    limit: 500,
  });
  const dispatchedDealIds: string[] = [];
  const failedDealIds: string[] = [];
  for (const deal of deals) {
    if (deal.stage === "closed_lost" || deal.stage === "audited") continue;
    try {
      const res = await dispatchDueMysteryAudit({
        deal,
        store: input.store,
        paidAdapters: input.paidAdapters,
        bridge: input.bridge,
        env: input.env,
        clock: input.clock,
        dryRun: input.dryRun,
      });
      if (res.dispatched) {
        dispatchedDealIds.push(deal.id);
      }
    } catch {
      failedDealIds.push(deal.id);
    }
  }
  return { checked: deals.length, dispatchedDealIds, failedDealIds };
}

export interface BringAFriendQrBatchInput {
  readonly city: string;
  readonly appId: "slop" | "friends";
  readonly campaignId: string;
  readonly sequenceNumber: number;
  readonly neighborhood?: string;
  readonly env?: Record<string, string | undefined>;
}

export interface BringAFriendQrBatchPlan {
  readonly appId: "slop" | "friends";
  readonly loopKind: "nominate_one_friend" | "three_plus_three_table";
  readonly city: string;
  readonly batchCode: string;
  readonly destinationUrl: string;
  readonly shortUrlPreview: string;
  readonly cardHeadline: string;
  readonly adultOnlyNotice: string;
}

export function buildBringAFriendQrBatchPlan(
  input: BringAFriendQrBatchInput,
): BringAFriendQrBatchPlan {
  const cityCfg = getCityConfig(input.city);
  const seq = String(Math.max(1, Math.floor(input.sequenceNumber))).padStart(3, "0");
  const batchCode = `${cityCfg.code.toUpperCase()}-BAF-${input.appId.toUpperCase()}-${seq}`;
  const isSlop = input.appId === "slop";
  const baseDomain = isSlop ? "https://slop.date" : "https://friends.help";
  const shortDomain = APP_SHORT_DOMAINS[input.appId];
  const loopKind = isSlop ? "nominate_one_friend" : "three_plus_three_table";
  const params = new URLSearchParams({
    utm_source: "bring_a_friend_qr",
    utm_medium: "offline_card",
    utm_campaign: input.campaignId,
    utm_content: batchCode,
    loop: loopKind,
    city: cityCfg.code,
  });
  const destinationUrl = `${baseDomain}/?${params.toString()}`;
  const hood = input.neighborhood?.trim() || cityCfg.corridors[0]?.neighborhood || cityCfg.label;
  const cardHeadline = isSlop
    ? `Nominate one great single friend in ${hood} — real offline dates, zero swiping.`
    : `Bring a friend to a ${hood} 3+3 dinner table — 6 locals who actually show up.`;
  return {
    appId: input.appId,
    loopKind,
    city: cityCfg.code,
    batchCode,
    destinationUrl,
    shortUrlPreview: `https://${shortDomain}/${batchCode}`,
    cardHeadline,
    adultOnlyNotice: "18+ verified adults only. Double opt-in before any intro.",
  };
}

export async function prepareBdKitShipment(
  input: PrepareBdKitShipmentInput,
): Promise<PrepareBdKitShipmentResult> {
  if (input.deal.stage === "closed_lost") {
    throw new PolicyViolationError(
      "BD_DEAL_CLOSED_LOST",
      "canShipBdKitOrGoLive",
      "Cannot ship physical QR kit for a closed_lost BD deal.",
    );
  }
  const clock = input.clock ?? input.store.clock ?? new RealClock();
  const engine = input.engine ?? new BdPipelineEngine({ clock, store: input.store });
  const safety = await evaluateBdContactSafety({
    deal: input.deal,
    store: input.store,
    bridge: input.bridge,
    engine,
    env: input.env,
  });
  const kitSafetyPolicy = evaluateBdKitOrLivePolicy({
    offeredCents: Math.max(0, Math.min(DEFAULT_MAX_VENUE_OFFER_CENTS, input.deal.offeredCents)),
    maxVenueCents: DEFAULT_MAX_VENUE_OFFER_CENTS,
    dtmfCallbackVerified: true,
    contractSigned: true,
    contactSafe: safety.contactSafe,
  });
  if (!kitSafetyPolicy.allowed) {
    throw new PolicyViolationError(
      "BD_CONTACT_UNSAFE",
      "canShipBdKitOrGoLive",
      `Cannot ship physical QR kit when venue contact is suppressed, stopped, banned, or minor (${safety.reason ?? kitSafetyPolicy.reason ?? "bd_contact_unsafe"}).`,
    );
  }
  const existingBatches = await input.store.listQrBatches({
    campaignId: input.deal.campaignId,
    city: input.deal.city,
  });
  const sequenceNumber = input.sequenceNumber ?? existingBatches.length + 1;
  const qrPlan = engine.buildQrBatchPlan({
    deal: input.deal,
    prefix: input.prefix ?? "COAST",
    sequenceNumber,
  });

  let dubLinkId: string | null = null;
  let dubDispatch: { ok: boolean; data?: Record<string, unknown>; error?: string } | undefined;
  const isRegistry = Boolean(input.paidAdapters && "listStatus" in input.paidAdapters);
  if (input.paidAdapters) {
    const dubCtx = await buildBdPaidContext(
      input.store,
      input.deal.campaignId,
      0,
      `bd-dub:${input.deal.id}:${qrPlan.batchCode}`,
      Boolean(input.dryRun),
    );
    const rawDub = isRegistry
      ? await (input.paidAdapters as PaidAdapterRegistry).execute(
          "qr_links",
          {
            destinationUrl: qrPlan.destinationUrl,
            slug: qrPlan.batchCode,
            externalId: qrPlan.dubPatchPayload.body.externalId,
            qrBatchCode: qrPlan.batchCode,
            tags: [...qrPlan.dubPatchPayload.body.tagNames],
          },
          dubCtx,
        )
      : await (
          input.paidAdapters as {
            execute(
              tool: "dub",
              payload: Record<string, unknown>,
              ctx: AdapterExecuteContext & { dryRun: boolean },
            ): Promise<{
              ok: boolean;
              data?: Record<string, unknown>;
              externalRef?: string | null;
              error?: string;
              reason?: string;
            }>;
          }
        ).execute(
          "dub",
          {
            url: qrPlan.destinationUrl,
            externalId: qrPlan.dubPatchPayload.body.externalId,
            tagNames: [...qrPlan.dubPatchPayload.body.tagNames],
            key: qrPlan.batchCode,
          },
          dubCtx,
        );
    dubDispatch = {
      ok: rawDub.ok,
      data: rawDub.data ?? undefined,
      ...("error" in rawDub && rawDub.error
        ? { error: rawDub.error }
        : !rawDub.ok && "reason" in rawDub && rawDub.reason
          ? { error: rawDub.reason }
          : {}),
    };
    const dataId =
      typeof rawDub.data?.id === "string" && rawDub.data.id.trim()
        ? rawDub.data.id.trim()
        : typeof rawDub.data?.linkId === "string" && rawDub.data.linkId.trim()
          ? rawDub.data.linkId.trim()
          : null;
    const extRef =
      typeof rawDub.externalRef === "string" &&
      rawDub.externalRef.trim() &&
      !/^https?:\/\//i.test(rawDub.externalRef.trim())
        ? rawDub.externalRef.trim()
        : null;
    const maybeId = dataId ?? extRef;
    if (maybeId) {
      dubLinkId = maybeId;
    }
  }

  const existingBatch = await input.store.getQrBatchByCode(qrPlan.batchCode);
  const qrBatch = existingBatch
    ? await input.store.updateQrBatch(existingBatch.id, {
        destinationUrl: qrPlan.destinationUrl,
        dubLinkId,
        assignedToType: "bd_deal",
        assignedToId: input.deal.id,
      })
    : await input.store.createQrBatch({
        campaignId: input.deal.campaignId,
        city: input.deal.city,
        batchCode: qrPlan.batchCode,
        destinationUrl: qrPlan.destinationUrl,
        dubLinkId,
        printQty: input.printQty ?? 250,
        assignedToType: "bd_deal",
        assignedToId: input.deal.id,
      });

  const cityCfg = getCityConfig(input.deal.city);
  const auditNeighborhood = cityCfg.corridors[0]?.neighborhood ?? cityCfg.label;
  const auditPayload = engine.buildDay14MysteryAuditPayload(
    { ...input.deal, qrBatchId: qrBatch.id, batchCode: qrBatch.batchCode, neighborhood: auditNeighborhood },
    new Date(clock.now()).toISOString(),
    input.workerPayoutCents,
  );
  const auditMarker = `[audit_due:${auditPayload.auditDueAtIso}]`;
  const nextNotes = input.deal.notes?.includes("[audit_due:")
    ? input.deal.notes.replace(AUDIT_DUE_NOTE_RE, auditMarker)
    : appendDealNoteMarker(input.deal.notes, auditMarker);
  const dealPatch = {
    qrBatchId: qrBatch.id,
    notes: nextNotes,
    auditDueAt: auditPayload.auditDueAtIso,
  } as Parameters<MarketingStore["updateBdDeal"]>[1];
  const updatedDeal = await input.store.updateBdDeal(input.deal.id, dealPatch);

  let printDispatch:
    | { ok: boolean; externalRef?: string | null; data?: Record<string, unknown>; error?: string }
    | undefined;
  if (input.paidAdapters && isRegistry) {
    const qty = input.printQty ?? 250;
    const printCtx = await buildBdPaidContext(
      input.store,
      input.deal.campaignId,
      Math.max(100, Math.round(qty * 4)),
      `bd-print:${input.deal.id}:${qrPlan.batchCode}`,
      Boolean(input.dryRun),
    );
    const rawPrint = await (input.paidAdapters as PaidAdapterRegistry).execute(
      "print_fliers",
      {
        quantity: qty,
        productType: "tabletop_cards",
        qrBatchCode: qrPlan.batchCode,
        destinationAddress: `${input.deal.venueName}, ${input.deal.city.toUpperCase()}`,
        artworkUrl: qrPlan.destinationUrl,
      },
      { ...printCtx, preferredProvider: "printful" },
    );
    printDispatch = {
      ok: rawPrint.ok,
      externalRef: rawPrint.externalRef ?? null,
      data: rawPrint.data ?? undefined,
      ...(!rawPrint.ok && rawPrint.reason ? { error: rawPrint.reason } : {}),
    };
  }

  let auditDispatch: { ok: boolean; data?: Record<string, unknown>; error?: string } | undefined;
  if (input.paidAdapters && input.dispatchAuditImmediately === true) {
    auditDispatch = await executeMysteryAuditBounty(
      input.store,
      updatedDeal,
      auditPayload,
      qrBatch.batchCode,
      auditNeighborhood,
      input.paidAdapters,
      Boolean(input.dryRun),
    );
  }

  return {
    deal: updatedDeal,
    qrPlan,
    qrBatch,
    auditPayload,
    auditScheduledFor: auditPayload.auditDueAtIso,
    ...(dubDispatch ? { dubDispatch } : {}),
    ...(printDispatch ? { printDispatch } : {}),
    ...(auditDispatch ? { auditDispatch } : {}),
  };
}

const VALID_BD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface DispatchBdEmailInput {
  readonly deal: BdDeal;
  readonly store: MarketingStore;
  readonly agentId: string;
  readonly subject: string;
  readonly body: string;
  readonly toEmail?: string | null;
  readonly mode?: "draft" | "send";
  readonly bridge?: NetworkCoreBridge;
  readonly compliance?: MarketingComplianceRuntime;
  readonly clock?: Clock;
  readonly env?: Record<string, string | undefined>;
  readonly lockdown?: boolean;
  readonly isCold?: boolean;
  readonly ignoreQuietHours?: boolean;
  readonly forceDryRun?: boolean;
  readonly dryRun?: boolean;
  readonly gmailLocal?: {
    dispatch(input: {
      to: string;
      subject: string;
      text: string;
      mode?: "draft" | "send";
      isCommercial?: boolean;
      isCold?: boolean;
      isAiGenerated?: boolean;
      autoAppendCanSpamFooter?: boolean;
      campaignId?: string;
      appId?: string;
      brandName?: string;
      humanId?: string;
      city?: string;
      idempotencyKey?: string;
      targetStopped?: boolean;
      forceDryRun?: boolean;
    }): Promise<{
      ok: boolean;
      mode?: string;
      status?: string;
      externalRef?: string | null;
      threadId?: string | null;
      reason?: string;
      error?: string;
    }>;
  };
  readonly paidAdapters?: BdPaidAdapterLike;
}

export interface DispatchBdEmailResult {
  readonly ok: boolean;
  readonly deal: BdDeal;
  readonly mode: "draft" | "send" | "dry_run";
  readonly transport: "gmail_local" | "email" | "dry_run";
  readonly outreachMessageId?: string;
  readonly externalRef?: string | null;
  readonly contactHash?: string;
  readonly blockedStatus?: "blocked_stop" | "blocked_policy";
  readonly reason?: string;
}

export async function dispatchBdEmail(
  input: DispatchBdEmailInput,
): Promise<DispatchBdEmailResult> {
  const env = input.env ?? process.env;
  const clock = input.clock ?? input.store.clock ?? new RealClock();
  const mode = input.mode ?? "send";
  const isCold = input.isCold ?? true;
  const email = (input.toEmail ?? input.deal.contactEmail ?? "").trim();
  const channel: "gmail_local" | "email" = input.gmailLocal ? "gmail_local" : "email";
  if (!VALID_BD_EMAIL_RE.test(email)) {
    return {
      ok: false,
      deal: input.deal,
      mode,
      transport: channel,
      blockedStatus: "blocked_policy",
      reason: "missing_or_invalid_bd_contact_email",
    };
  }

  const combinedDraft = `${input.subject}\n${input.body}`;
  const leakGuard = createMarketingLeakGuard(env, {
    allow: [...marketingLeakAllowlist([], env)],
  });
  const leakReasons = leakGuard.check(combinedDraft);
  if (leakReasons.length > 0) {
    return {
      ok: false,
      deal: input.deal,
      mode,
      transport: channel,
      blockedStatus: "blocked_policy",
      reason: `leak_guard_blocked:${leakReasons.join(",")}`,
    };
  }
  if (hasForbiddenSlopCash(combinedDraft)) {
    return {
      ok: false,
      deal: input.deal,
      mode,
      transport: channel,
      blockedStatus: "blocked_policy",
      reason: "slop_cash_promotion_blocked",
    };
  }
  if (detectUnderageText(combinedDraft).isMinor) {
    return {
      ok: false,
      deal: input.deal,
      mode,
      transport: channel,
      blockedStatus: "blocked_policy",
      reason: "underage_cue_blocked",
    };
  }
  const injectionLabel = detectExternalPromptInjection(combinedDraft);
  if (injectionLabel) {
    return {
      ok: false,
      deal: input.deal,
      mode,
      transport: channel,
      blockedStatus: "blocked_policy",
      reason: `prompt_injection_blocked:${injectionLabel}`,
    };
  }

  const gate = await gateBdOutreach({
    deal: {
      id: input.deal.id,
      campaignId: input.deal.campaignId,
      city: input.deal.city,
      stage: input.deal.stage,
      contactEmail: email,
      businessPhone: input.deal.businessPhone,
    },
    store: input.store,
    bridge: input.bridge,
    clock,
    lockdown: input.lockdown,
    isCold,
    isQuietHours: input.ignoreQuietHours ? false : undefined,
    env,
  });
  if (!gate.allowed) {
    const blockedStatus = isBdOptOutReason(gate.reason) ? "blocked_stop" : "blocked_policy";
    return {
      ok: false,
      deal: input.deal,
      mode,
      transport: channel,
      contactHash: gate.contactHash,
      blockedStatus,
      reason: gate.reason ?? "bd_outreach_blocked",
    };
  }

  const contactHash = gate.contactHash ?? keyedContactHash("email", email, env);
  if (!contactHash) {
    return {
      ok: false,
      deal: input.deal,
      mode,
      transport: channel,
      blockedStatus: "blocked_policy",
      reason: "missing_bd_contact_hash",
    };
  }

  const human = await input.store.upsertHuman({
    handleOrEmailHmac: contactHash,
    displayLabel: input.deal.venueName,
    channel,
    role: "venue",
    city: input.deal.city,
    contactEmail: email,
  });

  const outreach = await input.store.createOutreachMessage({
    campaignId: input.deal.campaignId,
    agentId: input.agentId,
    humanId: human.id,
    channel,
    tier: 1,
    subject: input.subject,
    bodySummary: input.body,
    leakCheckPass: true,
    desiredStatus: "queued",
  });

  const dryRunActive = Boolean(input.dryRun || input.forceDryRun);
  const transportFailure = (
    err: unknown,
  ): {
    ok: false;
    mode?: string;
    externalRef?: string | null;
    threadId?: string | null;
    data?: Record<string, unknown> | null;
    reason: string;
    error?: string;
  } => ({ ok: false, reason: err instanceof Error ? err.message : String(err) });
  let dispatchOk = false;
  let dispatchMode: string = mode;
  let externalRef: string | null = null;
  let dispatchError: string | undefined;

  if (dryRunActive) {
    dispatchOk = true;
    dispatchMode = "dry_run";
    externalRef = `dryrun:bd:${outreach.id}`;
  } else if (input.gmailLocal) {
    const cleanBody = stripTrailingSimpleStopLine(input.body) || input.body;
    const res = await input.gmailLocal.dispatch({
      to: email,
      subject: input.subject,
      text: cleanBody,
      mode,
      isCommercial: true,
      isCold,
      isAiGenerated: true,
      autoAppendCanSpamFooter: true,
      campaignId: input.deal.campaignId,
      appId: input.deal.vertical,
      humanId: human.id,
      city: input.deal.city,
      idempotencyKey: `bd:${input.deal.id}:${outreach.id}`,
      targetStopped: false,
      forceDryRun: input.forceDryRun,
    }).catch(transportFailure);
    dispatchOk = res.ok;
    dispatchMode = res.mode ?? mode;
    externalRef = res.externalRef ?? res.threadId ?? null;
    dispatchError = res.reason ?? res.error;
  } else if (mode === "draft") {
    dispatchOk = true;
    dispatchMode = "draft";
    externalRef = `bd:draft:${outreach.id}`;
  } else if (input.paidAdapters) {
    const envelope = input.compliance?.buildCanSpamEmailEnvelope(email, "email", {
      appId: input.deal.vertical,
    });
    const baseBody = envelope ? stripTrailingSimpleStopLine(input.body) || input.body : input.body;
    const finalText = envelope ? `${baseBody}\n\n${envelope.footerText}` : input.body;
    if (input.compliance) {
      const lint = input.compliance.lintCopy({
        channel: "email",
        text: finalText,
        subject: input.subject,
        isCommercial: true,
        isAiGenerated: true,
        headers: envelope?.headers,
      });
      if (!lint.ok) {
        const blockReason = `blocked_policy:${lint.violations.join(",")}`;
        await input.store.updateOutreachStatus(outreach.id, "blocked_policy", blockReason.slice(0, 180));
        return {
          ok: false,
          deal: input.deal,
          mode,
          transport: channel,
          outreachMessageId: outreach.id,
          contactHash,
          blockedStatus: "blocked_policy",
          reason: lint.violations.join(","),
        };
      }
    }
    const paidCtx = await buildBdPaidContext(
      input.store,
      input.deal.campaignId,
      0,
      `bd:${input.deal.id}:${outreach.id}`,
      dryRunActive,
    );
    const res = await (
      input.paidAdapters as {
        execute(
          tool: "email",
          payload: Record<string, unknown>,
          ctx: AdapterExecuteContext & { dryRun: boolean },
        ): Promise<{
          ok: boolean;
          mode?: string;
          data?: Record<string, unknown> | null;
          externalRef?: string | null;
          reason?: string;
          error?: string;
        }>;
      }
    ).execute(
      "email",
      {
        to: email,
        subject: input.subject,
        text: finalText,
        mode,
        isCold,
        city: input.deal.city,
        humanId: human.id,
        ...(envelope ? { headers: envelope.headers } : {}),
      },
      paidCtx,
    ).catch(transportFailure);
    dispatchOk = res.ok;
    dispatchMode = res.mode ?? mode;
    const maybeRef = res.externalRef ?? res.data?.id ?? res.data?.messageId ?? res.data?.draftId;
    externalRef = typeof maybeRef === "string" ? maybeRef : null;
    dispatchError = res.reason ?? res.error;
  } else {
    dispatchError = "no_email_transport_configured";
  }

  if (!dispatchOk) {
    const failStatus =
      dispatchMode === "blocked_stop"
        ? "blocked_stop"
        : dispatchMode === "blocked_policy"
          ? "blocked_policy"
          : "failed";
    const reasonRef =
      externalRef ??
      (dispatchError?.trim() ? `${failStatus}:${dispatchError.trim().slice(0, 180)}` : undefined);
    await input.store.updateOutreachStatus(outreach.id, failStatus, reasonRef);
    return {
      ok: false,
      deal: input.deal,
      mode,
      transport: channel,
      outreachMessageId: outreach.id,
      contactHash,
      ...(failStatus !== "failed" ? { blockedStatus: failStatus } : {}),
      reason: dispatchError ?? "bd_email_dispatch_failed",
    };
  }

  const persistedDeal =
    email !== (input.deal.contactEmail ?? "")
      ? await input.store.updateBdDeal(input.deal.id, { contactEmail: email })
      : input.deal;

  if (mode === "draft" || dispatchMode === "draft" || dispatchMode === "dry_run" || dryRunActive) {
    await input.store.updateOutreachStatus(
      outreach.id,
      "drafted",
      externalRef ?? `bd:draft:${outreach.id}`,
    );
    return {
      ok: true,
      deal: persistedDeal,
      mode: dispatchMode === "dry_run" || dryRunActive ? "dry_run" : "draft",
      transport: dryRunActive ? "dry_run" : channel,
      outreachMessageId: outreach.id,
      externalRef,
      contactHash,
    };
  }

  await input.store.updateOutreachStatus(outreach.id, "sent", externalRef ?? undefined);
  await recordBdOutreachTouch(input.store, {
    contactHash,
    campaignId: input.deal.campaignId,
    isCold,
    answered: false,
  });

  const nextDeal =
    persistedDeal.stage === "prospect" || persistedDeal.stage === "enriched"
      ? await input.store.updateBdDeal(persistedDeal.id, { stage: "pitched" })
      : persistedDeal;

  return {
    ok: true,
    deal: nextDeal,
    mode: "send",
    transport: channel,
    outreachMessageId: outreach.id,
    externalRef,
    contactHash,
  };
}
