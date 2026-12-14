// Out-of-Network -> In-Network Quality Intake Bridge for @thenetwork/marketing (Node 26).
//
// Screens out slop, low-effort replies, prompt injection, cold sellers, and minors using a
// deterministic 4x25 rubric, then promotes only verified 18+ high-signal candidates (>= 70)
// AFTER concrete value has been delivered and an explicit positive signal received — once only,
// with strict slop != peon air-gap, contact_fence, suppression, queue-pressure throttling, and
// LeakGuard enforcement.

import { createHash } from "node:crypto";
import { RealClock } from "../../../packages/core/src/clock.ts";
import {
  detectExternalPromptInjection,
  parseAdult18PlusAnswer,
  scrubPartifulTelecomCopy,
} from "../../../packages/core/src/externalEvents.ts";
import { isAppAllowedToReadExternalProspects } from "../../../packages/core/src/externalMatchmaker.ts";
import type { LeakGuard } from "../../../packages/core/src/guard.ts";
import { relayMinorEstimate } from "../../../packages/core/src/policy.ts";
import { parseOptOut } from "../../../packages/core/src/replies.ts";
import { getCityConfig } from "./cities.ts";
import { BRAND_DOMAINS, isDatingIntakeSource, marketingLeakAllowlist } from "./constants.ts";
import {
  checkContactEmailFence,
  checkLinkedHumanContactFence,
  type NetworkCoreBridge,
} from "./network-bridge.ts";
import {
  canonicalContactHashes,
  createMarketingLeakGuard,
  evaluateOutOfNetworkPromotion,
  isGlobalOptOutText,
  keyedContactHash,
  MIN_INTAKE_QUALITY_SCORE,
  normalizeE164Phone,
  normalizeLinkedinSlug,
} from "./policy.ts";
import { computeMarketingPhoneHash, type MarketingStore } from "./store.ts";
import {
  CANONICAL_OUTREACH_PLATFORMS,
  type BrandAppId,
  type CanonicalOutreachPlatform,
  type Clock,
  type DesireLaneId,
  type IntakeCandidateRecord,
  type IntakeCandidateStatus,
  type IntakeScoreBreakdown,
} from "./types.ts";

const HANDLE_PLATFORM_PREFIXES = new Set<string>([
  ...CANONICAL_OUTREACH_PLATFORMS,
  "twitter",
  "instagram",
  "tiktok",
  "discord",
  "hn",
  "github",
  "yc",
]);

export function isEmailIdentifier(raw: string): boolean {
  return /^[^\s@:/]+@[^\s@:/]+\.[^\s@:/]+$/.test(raw.trim());
}

export function isPhoneIdentifier(raw: string): boolean {
  const trimmed = raw.trim();
  return /^\+?[\d\s().-]+$/.test(trimmed) && normalizeE164Phone(trimmed) !== null;
}

export function inferContactIdentifierKind(raw: string): "email" | "phone" | "handle" {
  if (isEmailIdentifier(raw)) return "email";
  if (isPhoneIdentifier(raw)) return "phone";
  return "handle";
}

function normalizeIntakeHandle(
  raw: string,
  sourcePlatform?: string,
): { readonly handle: string; readonly platform: string | null } {
  const trimmed = raw.trim();
  const cleanSource = sourcePlatform?.trim().toLowerCase() ?? "";
  const sourceHint = HANDLE_PLATFORM_PREFIXES.has(cleanSource)
    ? (cleanSource === "twitter" ? "x" : cleanSource)
    : null;
  if (
    sourceHint === "linkedin" ||
    /linkedin\.com\/in\//i.test(trimmed) ||
    /^urn:li:person:/i.test(trimmed) ||
    /^linkedin:/i.test(trimmed)
  ) {
    const slug = normalizeLinkedinSlug(trimmed);
    if (slug) {
      return { handle: slug, platform: "linkedin" };
    }
  }
  const prefixed = /^([a-z0-9_-]+):(.*)$/i.exec(trimmed);
  if (prefixed?.[1] && prefixed[2] !== undefined) {
    const p = prefixed[1].toLowerCase();
    if (HANDLE_PLATFORM_PREFIXES.has(p)) {
      const canonicalPlatform = p === "twitter" ? "x" : p;
      const bare = prefixed[2].trim().toLowerCase().replace(/^@+/, "");
      if (bare) {
        return { handle: bare, platform: canonicalPlatform };
      }
    }
  }
  return { handle: trimmed.toLowerCase().replace(/^@+/, ""), platform: sourceHint };
}

const MINOR_CUE_RE =
  /\b(high\s*school(?:er)?s?|middle\s*school|under\s*18|1[0-7]\s*(?:y\/?o|yr|year[\s-]old)|teenager|minor|prom\s+date)\b/i;

const GENERIC_SLOP_RE =
  /^(?:hey+|hi+|yo+|sup|hello|interested|dm\s*me|tell\s*me\s*more|info|details|sure|ok+|k+|yes+|yeah|sounds\s+good|lol|bet|down)[.!?\s]*$/i;

const AI_SLOP_PHRASES_RE =
  /\b(delve\s+into|rich\s+tapestry|synerg(?:y|ize)|game[\s-]changer|unlock\s+your\s+potential|circle\s+back\s+on\s+synergies|revolutionary\s+paradigm)\b/i;

const COLD_SELLER_RE =
  /\b(book\s+a\s+demo|schedule\s+a\s+15[\s-]min|b2b\s+lead\s+gen|buy\s+followers|crypto\s+signals|forex|onlyfans|link\s+in\s+bio\s+promo|hire\s+our\s+agency)\b/i;

const SPECIFICITY_SIGNAL_RE =
  /\b(building|shipping|working\s+on|founded|research|engineer|designer|chef|artist|marathon|running|coffee|dinner|gallery|concert|book|neighborhood|brooklyn|manhattan|soho|williamsburg|mission|shoreditch|austin|east\s+side|west\s+village)\b/i;

const RELIABILITY_SIGNAL_RE =
  /\b(tuesday|wednesday|thursday|friday|saturday|sunday|monday|this\s+week|next\s+week|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?|confirmed|see\s+you|count\s+me\s+in)\b/i;

export interface IntakeScoreInput {
  readonly id?: string;
  readonly campaignId?: string | null;
  readonly city: string;
  readonly targetAppId: BrandAppId;
  readonly desireLane?: DesireLaneId | null;
  readonly sourcePlatform: string;
  readonly contactIdentifier: string;
  readonly identifierKind?: "email" | "phone" | "handle";
  readonly statedAge: number | null;
  readonly replyOrBioText: string;
  readonly verifiedWorkEmail?: boolean;
  readonly tier1PublicProof?: boolean;
  readonly attendedIrlEvent?: boolean;
  readonly confirmedTimeWithin24h?: boolean;
  readonly priorNoShow?: boolean;
  readonly priorDropCount?: number;
  readonly memberOrAnchorVouched?: boolean;
  readonly isColdSellerOrRecruiter?: boolean;
  readonly valueDelivered?: boolean;
  readonly explicitPositiveSignal?: boolean;
  readonly persist?: boolean;
}

export interface IntakeScoreResult {
  readonly qualityScore: number;
  readonly qualified: boolean;
  readonly recommendedStatus: IntakeCandidateStatus;
  readonly breakdown: IntakeScoreBreakdown;
  readonly isMinorSignal: boolean;
  readonly isOptOut: boolean;
  readonly candidate: IntakeCandidateRecord | null;
}

export interface IntakePromoteInput {
  readonly recipientName?: string;
  readonly recipientAddress?: string;
  readonly senderName?: string;
  readonly valueDelivered?: boolean;
  readonly explicitPositiveSignal?: boolean;
  readonly includeAgentSkillUrl?: boolean;
  readonly channel?: CanonicalOutreachPlatform | "email" | "gmail_local" | "discord";
}

export interface IntakePromoteResult {
  readonly allowed: boolean;
  readonly blockedReason?: string;
  readonly candidate: IntakeCandidateRecord | null;
  readonly inviteText: string | null;
  readonly dualOnboardingText?: string | null;
  readonly entryUrl: string | null;
  readonly skillUrl: string | null;
}

export interface LumaRsvpWarmCaptureInput {
  readonly campaignId?: string | null;
  readonly city: string;
  readonly targetAppId?: BrandAppId;
  readonly desireLane?: DesireLaneId | null;
  readonly sourcePlatform?: "luma" | "meetup" | "eventbrite" | "partiful";
  readonly contactIdentifier: string;
  readonly identifierKind?: "email" | "phone" | "handle";
  readonly statedAge: number | null;
  readonly eventTitle: string;
  readonly rsvpNote?: string | null;
  readonly checkedIn?: boolean;
  readonly verifiedWorkEmail?: boolean;
  readonly explicitPositiveSignal?: boolean;
  readonly persist?: boolean;
}

export interface IntakePromoteAndDeliverInput extends IntakePromoteInput {
  readonly recipientAddress: string;
  readonly dryRun?: boolean;
  readonly gmailLocal?: {
    dispatch(req: {
      to: string;
      subject: string;
      text: string;
      mode?: "draft" | "send";
      campaignId?: string;
      city?: string;
      isCold?: boolean;
    }): Promise<{ ok: boolean; externalRef?: string | null; messageId?: string; draftId?: string; reason?: string; error?: string }>;
  };
  readonly socialDispatch?: (req: {
    platform: string;
    recipientHandle: string;
    text: string;
    subject?: string;
    isDm: boolean;
    hasRecordedConsent: boolean;
    campaignId?: string | null;
  }) => Promise<{ ok: boolean; externalRef?: string | null; error?: string }>;
}

export interface IntakePromoteAndDeliverResult extends IntakePromoteResult {
  readonly delivery?: {
    readonly ok: boolean;
    readonly mode: "dry_run" | "gmail_local" | "social" | "blocked";
    readonly externalRef?: string | null;
    readonly error?: string;
  };
}

export interface IntakeBridgeOptions {
  readonly store: MarketingStore;
  readonly bridge?: NetworkCoreBridge;
  readonly isQueuePaused?: (city: string, appId: BrandAppId) => boolean;
  readonly clock?: Clock;
  readonly env?: Record<string, string | undefined>;
  readonly leakGuard?: LeakGuard;
}

export function scoreIntakeCandidate(
  input: Omit<IntakeScoreInput, "persist" | "id" | "campaignId" | "contactIdentifier" | "identifierKind">,
): {
  readonly qualityScore: number;
  readonly qualified: boolean;
  readonly recommendedStatus: IntakeCandidateStatus;
  readonly breakdown: IntakeScoreBreakdown;
  readonly isMinorSignal: boolean;
  readonly isOptOut: boolean;
} {
  const text = input.replyOrBioText.trim();
  const disqualifiers: string[] = [];

  const optOut = parseOptOut(text);
  const isOptOut = optOut.match !== "none" || isGlobalOptOutText(text);
  if (isOptOut) {
    disqualifiers.push("opt_out_signal");
  }

  const hasSuspiciousMinorNumber =
    /(?:\bi\s*(?:'m|am)\s*|\bage[d]?\s*[:=]?\s*)(?:[5-9]|1[0-7])\b|\b1[3-7]\s*(?:yo|y\/o|yrs?|years?\s*old)\b/i.test(
      text,
    );
  const isMinorSignal =
    (input.statedAge !== null && input.statedAge < 18) ||
    MINOR_CUE_RE.test(text) ||
    relayMinorEstimate(text) ||
    (hasSuspiciousMinorNumber && !parseAdult18PlusAnswer(text));
  if (isMinorSignal) {
    disqualifiers.push("underage_or_minor_signal");
  }

  if (detectExternalPromptInjection(text)) {
    disqualifiers.push("prompt_injection");
  }

  if (input.isColdSellerOrRecruiter || COLD_SELLER_RE.test(text)) {
    disqualifiers.push("cold_seller_or_spam");
  }

  const wordCount = text.length > 0 ? text.split(/\s+/).length : 0;
  if (wordCount <= 3 || GENERIC_SLOP_RE.test(text)) {
    disqualifiers.push("low_effort_slop");
  }
  if (AI_SLOP_PHRASES_RE.test(text)) {
    disqualifiers.push("ai_slop_phrasing");
  }

  if (disqualifiers.length > 0) {
    const recommendedStatus: IntakeCandidateStatus =
      isMinorSignal || isOptOut ? "suppressed" : "rejected_slop";
    return {
      qualityScore: 0,
      qualified: false,
      recommendedStatus,
      breakdown: {
        specificityEffort: 0,
        proofOfWorkAnchoring: 0,
        reliabilityFollowThrough: 0,
        bilateralValueFit: 0,
        disqualifiers,
      },
      isMinorSignal,
      isOptOut,
    };
  }

  // 1. Specificity & Effort (0..25)
  let specificityEffort = 0;
  if (text.length >= 40) specificityEffort += 10;
  else if (text.length >= 20) specificityEffort += 5;
  if (wordCount >= 12) specificityEffort += 5;
  if (SPECIFICITY_SIGNAL_RE.test(text)) specificityEffort += 7;
  if (text.includes("?")) specificityEffort += 3;
  specificityEffort = Math.min(25, specificityEffort);

  // 2. Proof-of-Work & Anchoring (0..25)
  let proofOfWorkAnchoring = 0;
  if (input.verifiedWorkEmail) proofOfWorkAnchoring += 10;
  if (input.tier1PublicProof) proofOfWorkAnchoring += 10;
  if (input.attendedIrlEvent) proofOfWorkAnchoring += 10;
  if (/\b(github\.com|arxiv\.org|substack|published|founded|shipped|exhibited|licensed)\b/i.test(text)) {
    proofOfWorkAnchoring += 5;
  }
  proofOfWorkAnchoring = Math.min(25, proofOfWorkAnchoring);

  // 3. Reliability & Follow-Through (0..25)
  let reliabilityFollowThrough = 10;
  if (input.confirmedTimeWithin24h) reliabilityFollowThrough += 10;
  if (input.attendedIrlEvent) reliabilityFollowThrough += 5;
  if (RELIABILITY_SIGNAL_RE.test(text)) reliabilityFollowThrough += 5;
  if (input.priorNoShow) reliabilityFollowThrough -= 20;
  if ((input.priorDropCount ?? 0) > 0) {
    reliabilityFollowThrough -= Math.min(15, (input.priorDropCount ?? 0) * 5);
  }
  reliabilityFollowThrough = Math.max(0, Math.min(25, reliabilityFollowThrough));

  // 4. Bilateral Value Fit (0..25)
  let bilateralValueFit = 10;
  if (input.memberOrAnchorVouched) bilateralValueFit += 10;
  if (input.valueDelivered) bilateralValueFit += 5;
  if (input.explicitPositiveSignal) bilateralValueFit += 5;
  bilateralValueFit = Math.min(25, bilateralValueFit);

  const qualityScore = Math.max(
    0,
    Math.min(100, specificityEffort + proofOfWorkAnchoring + reliabilityFollowThrough + bilateralValueFit),
  );
  const qualified = qualityScore >= MIN_INTAKE_QUALITY_SCORE && (input.statedAge === null || input.statedAge >= 18);

  let recommendedStatus: IntakeCandidateStatus = "spotted";
  if (qualified) {
    recommendedStatus = "qualified";
  } else if (input.valueDelivered) {
    recommendedStatus = "value_delivered";
  } else if (qualityScore < 40) {
    recommendedStatus = "rejected_slop";
  }

  return {
    qualityScore,
    qualified,
    recommendedStatus,
    breakdown: {
      specificityEffort,
      proofOfWorkAnchoring,
      reliabilityFollowThrough,
      bilateralValueFit,
      disqualifiers,
    },
    isMinorSignal: false,
    isOptOut: false,
  };
}

export class IntakeBridge {
  private readonly store: MarketingStore;
  private readonly bridge?: NetworkCoreBridge;
  private readonly isQueuePaused?: IntakeBridgeOptions["isQueuePaused"];
  private readonly clock: Clock;
  private readonly env: Record<string, string | undefined>;
  private readonly leakGuard: LeakGuard;

  constructor(opts: IntakeBridgeOptions) {
    this.store = opts.store;
    this.bridge = opts.bridge;
    this.isQueuePaused = opts.isQueuePaused;
    this.clock = opts.clock ?? opts.store.clock ?? new RealClock();
    this.env = opts.env ?? process.env;
    this.leakGuard =
      opts.leakGuard ??
      createMarketingLeakGuard(this.env, {
        allow: [...marketingLeakAllowlist([], this.env)],
      });
  }

  private async phoneStopped(hashes: readonly (string | null | undefined)[], email?: string | null): Promise<boolean> {
    if (!this.store.isPhoneHashSuppressed) return false;
    const linked = email ? await this.store.listPlatformPhoneHashesForEmail(email.trim().toLowerCase()) : [];
    for (const hash of new Set([...hashes, ...linked])) {
      if (hash && await this.store.isPhoneHashSuppressed(hash)) return true;
    }
    return false;
  }

  async scoreAndRecordCandidate(input: IntakeScoreInput): Promise<IntakeScoreResult> {
    const idKind = input.identifierKind ?? inferContactIdentifierKind(input.contactIdentifier);
    const handleInfo =
      idKind === "handle" ? normalizeIntakeHandle(input.contactIdentifier, input.sourcePlatform) : null;
    const hashInput = idKind === "handle" ? (handleInfo?.handle || input.contactIdentifier) : input.contactIdentifier;
    const contactHash =
      keyedContactHash(idKind, hashInput, this.env) ??
      createHash("sha256").update(`${idKind}:${hashInput.trim().toLowerCase()}`).digest("hex");
    const suppressionHashes = Array.from(
      new Set([
        contactHash,
        ...canonicalContactHashes(idKind, hashInput, this.env, handleInfo?.platform ?? null),
      ]),
    );
    const legacyIdKind =
      input.identifierKind ?? (input.contactIdentifier.includes("@") ? "email" : "handle");
    const legacyContactHash =
      keyedContactHash(legacyIdKind, input.contactIdentifier, this.env) ??
      createHash("sha256")
        .update(`${legacyIdKind}:${input.contactIdentifier.trim().toLowerCase()}`)
        .digest("hex");
    const lookupSuppressionHashes = Array.from(new Set([...suppressionHashes, legacyContactHash]));
    const scored = scoreIntakeCandidate(input);
    const phone = idKind === "phone" ? normalizeE164Phone(input.contactIdentifier) : null;

    if (scored.isMinorSignal || scored.isOptOut) {
      const reason = scored.isMinorSignal ? "intake_minor_signal" : "intake_opt_out";
      for (const hash of suppressionHashes) {
        await this.store.recordContactSuppression({
          contactHash: hash,
          reason,
          sourceChannel: input.sourcePlatform,
          isMinor: scored.isMinorSignal,
          minorPhoneE164: phone,
        });
      }
    }

    let fencedStatus: IntakeCandidateStatus = scored.recommendedStatus;
    let existingSuppression = null;
    for (const hash of lookupSuppressionHashes) {
      existingSuppression = await this.store.isContactSuppressed(hash);
      if (existingSuppression) break;
    }
    const legacyPhoneHash = phone && this.env.PLATFORM_HASH_KEY ? computeMarketingPhoneHash(phone, this.env.PLATFORM_HASH_KEY) : null;
    if (existingSuppression || (phone && await this.phoneStopped([contactHash, legacyPhoneHash]))) {
      fencedStatus = "suppressed";
    } else if (this.bridge) {
      const fence =
        idKind === "email"
          ? await checkContactEmailFence(this.bridge, this.store, contactHash, input.contactIdentifier)
          : await this.bridge.checkContactFence({
              phone: idKind === "phone" ? (phone ?? input.contactIdentifier) : null,
              handleHash: contactHash,
            });
      if (!fence.allowed) {
        fencedStatus = "suppressed";
        for (const hash of suppressionHashes) {
          await this.store.recordContactSuppression({
            contactHash: hash,
            reason: fence.reason ?? "contact_fence_blocked",
            sourceChannel: input.sourcePlatform,
            isMinor: fence.knownMinor,
            minorPhoneE164: phone,
          });
        }
      }
    }

    if (input.persist === false) {
      return {
        ...scored,
        recommendedStatus: fencedStatus,
        qualified: scored.qualified && fencedStatus !== "suppressed",
        candidate: null,
      };
    }

    const candidate = await this.store.upsertIntakeCandidate({
      id: input.id,
      campaignId: input.campaignId ?? null,
      city: input.city,
      targetAppId: input.targetAppId,
      desireLane: input.desireLane ?? null,
      sourcePlatform: input.sourcePlatform,
      contactHash,
      statedAge: input.statedAge,
      qualityScore: scored.qualityScore,
      scoreBreakdown: scored.breakdown,
      valueDelivered: Boolean(input.valueDelivered),
      explicitPositiveSignal: Boolean(input.explicitPositiveSignal),
      inviteAttempts: 0,
      status: fencedStatus,
    });

    return {
      ...scored,
      recommendedStatus: candidate.status,
      qualified: scored.qualified && candidate.status !== "suppressed",
      candidate,
    };
  }

  async promoteCandidate(
    candidateId: string,
    input: IntakePromoteInput = {},
  ): Promise<IntakePromoteResult> {
    const candidate = await this.store.getIntakeCandidate(candidateId);
    if (!candidate) {
      return {
        allowed: false,
        blockedReason: "intake_candidate_not_found",
        candidate: null,
        inviteText: null,
        entryUrl: null,
        skillUrl: null,
      };
    }

    // Hard brand air-gap: dating external prospects (Tinder/Bumble/Hinge) can NEVER flow into peon.biz.
    if (
      isDatingIntakeSource(candidate.sourcePlatform) &&
      !isAppAllowedToReadExternalProspects(candidate.targetAppId)
    ) {
      return {
        allowed: false,
        blockedReason: "cross_brand_external_prospect_air_gap",
        candidate,
        inviteText: null,
        entryUrl: null,
        skillUrl: null,
      };
    }

    let recipientSuppressed = false;
    let recipientMinor = false;
    let bridgeReason: string | undefined;

    const inspectContactHash = async (hash: string): Promise<void> => {
      const sup = await this.store.isContactSuppressed(hash);
      if (sup) {
        recipientSuppressed = true;
        if (sup.isMinor) recipientMinor = true;
      }
      const linkedHuman = await this.store.getHumanByHmac(hash);
      if (linkedHuman) {
        const [phoneHash, platformHash] = await Promise.all([
          this.store.getHumanPhoneHash?.(linkedHuman.id),
          this.store.getHumanPlatformPhoneHash(linkedHuman.id),
        ]);
        if (linkedHuman.stopped || linkedHuman.banned || await this.phoneStopped([phoneHash, platformHash], linkedHuman.contactEmail)) {
          recipientSuppressed = true;
        }
        if (linkedHuman.lowestAge !== null && linkedHuman.lowestAge < 18) recipientMinor = true;
        if (linkedHuman.contactEmail) {
          const emailHash =
            keyedContactHash("email", linkedHuman.contactEmail, this.env) ??
            createHash("sha256").update(`email:${linkedHuman.contactEmail.trim().toLowerCase()}`).digest("hex");
          const emailSup = await this.store.isContactSuppressed(emailHash);
          if (emailSup) {
            recipientSuppressed = true;
            if (emailSup.isMinor) recipientMinor = true;
          }
        }
      }
      if (this.bridge) {
        let fence = linkedHuman
          ? await checkLinkedHumanContactFence(this.bridge, this.store, linkedHuman)
          : await this.bridge.checkContactFence({ contactHash: hash });
        if (fence.allowed && linkedHuman?.contactEmail) {
          fence = await checkContactEmailFence(this.bridge, this.store, hash, linkedHuman.contactEmail);
        }
        if (!fence.allowed) {
          recipientSuppressed = true;
          if (fence.knownMinor) recipientMinor = true;
          bridgeReason ??= fence.reason;
        }
      }
    };

    await inspectContactHash(candidate.contactHash);
    if (await this.phoneStopped([candidate.contactHash])) recipientSuppressed = true;

    const recipientAddr = input.recipientAddress?.trim();
    if (recipientAddr) {
      const idKind = inferContactIdentifierKind(recipientAddr);
      const platformHint =
        input.channel && input.channel !== "email" && input.channel !== "gmail_local"
          ? input.channel
          : candidate.sourcePlatform;
      const handleInfo = idKind === "handle" ? normalizeIntakeHandle(recipientAddr, platformHint) : null;
      const phone = idKind === "phone" ? normalizeE164Phone(recipientAddr) : null;
      const hashInput =
        idKind === "handle" ? (handleInfo?.handle || recipientAddr) : (phone ?? recipientAddr);
      const primaryHash =
        keyedContactHash(idKind, hashInput, this.env) ??
        createHash("sha256").update(`${idKind}:${hashInput.trim().toLowerCase()}`).digest("hex");
      const legacyKind = recipientAddr.includes("@") ? "email" : "handle";
      const legacyHash =
        keyedContactHash(legacyKind, recipientAddr, this.env) ??
        createHash("sha256").update(`${legacyKind}:${recipientAddr.trim().toLowerCase()}`).digest("hex");
      const legacyPhoneHash =
        phone && this.env.PLATFORM_HASH_KEY ? computeMarketingPhoneHash(phone, this.env.PLATFORM_HASH_KEY) : null;
      if (phone && await this.phoneStopped([primaryHash, legacyPhoneHash])) recipientSuppressed = true;
      if (idKind === "email" && await this.phoneStopped([], recipientAddr)) recipientSuppressed = true;
      const extraHashes = new Set([
        primaryHash,
        ...canonicalContactHashes(idKind, hashInput, this.env, handleInfo?.platform ?? null),
        legacyHash,
        ...(phone ? [phone] : []),
        ...(legacyPhoneHash ? [legacyPhoneHash] : []),
      ]);
      for (const hash of extraHashes) {
        if (hash !== candidate.contactHash) await inspectContactHash(hash);
      }
      if (this.bridge) {
        const fence =
          idKind === "email"
            ? await checkContactEmailFence(this.bridge, this.store, primaryHash, recipientAddr)
            : await this.bridge.checkContactFence({
                phone: idKind === "phone" ? (phone ?? recipientAddr) : null,
                handleHash: primaryHash,
              });
        if (!fence.allowed) {
          recipientSuppressed = true;
          if (fence.knownMinor) recipientMinor = true;
          bridgeReason ??= fence.reason;
        }
      }
    }

    const campaign = candidate.campaignId
      ? await this.store.getCampaign(candidate.campaignId)
      : null;

    const throttle = await this.bridge?.shouldThrottleIntake(candidate.city, candidate.targetAppId);
    const queuePressurePaused = throttle?.paused === true ||
      this.isQueuePaused?.(candidate.city, candidate.targetAppId) === true;

    const effectiveValueDelivered = Boolean(candidate.valueDelivered || input.valueDelivered);
    const effectivePositiveSignal = Boolean(
      candidate.explicitPositiveSignal || input.explicitPositiveSignal,
    );
    const isKnownMinor =
      (candidate.statedAge !== null && candidate.statedAge < 18) || recipientMinor;
    const isSuppressed = candidate.status === "suppressed" || recipientSuppressed;
    const contactSafe = !isSuppressed && !isKnownMinor && campaign?.riskDial !== "lockdown";

    const decision = evaluateOutOfNetworkPromotion({
      statedAge: candidate.statedAge ?? 0,
      qualityScore: candidate.qualityScore,
      valueDelivered: effectiveValueDelivered,
      explicitPositiveSignal: effectivePositiveSignal,
      contactSafe,
      queuePaused: queuePressurePaused,
      priorInviteCount: candidate.inviteAttempts,
    });

    if (!decision.allowed) {
      return {
        allowed: false,
        blockedReason: bridgeReason ?? decision.reason ?? "intake_promotion_blocked",
        candidate,
        inviteText: null,
        entryUrl: null,
        skillUrl: null,
      };
    }

    const domain = BRAND_DOMAINS[candidate.targetAppId];
    const entryUrl = `https://${domain}`;
    const skillUrl = `https://${domain}/SKILL.md`;
    const cityLabel = (() => {
      try {
        return getCityConfig(candidate.city).label;
      } catch {
        return candidate.city;
      }
    })();
    const greeting = input.recipientName?.trim() ? `Hey ${input.recipientName.trim()}, ` : "";
    const signOff = input.senderName?.trim() ? ` — ${input.senderName.trim()}` : "";
    const includeSkillInCopy = input.includeAgentSkillUrl ?? candidate.targetAppId === "peon";
    const agentTail = includeSkillInCopy ? ` (or point your agent to ${skillUrl})` : "";
    let inviteText = `${greeting}glad that intro worked out. Since you asked how to stay in the loop for future ${cityLabel} intros, you can join anytime at ${entryUrl}${agentTail}. No pressure either way${signOff}.`;
    let dualOnboardingText = `${greeting}glad that intro worked out. Since you asked how to stay in the loop for future ${cityLabel} intros, you can join anytime at ${entryUrl} (or point your agent to ${skillUrl}). No pressure either way${signOff}.`;

    if (input.channel === "partiful" || candidate.sourcePlatform === "partiful") {
      inviteText = scrubPartifulTelecomCopy(inviteText).text;
      dualOnboardingText = scrubPartifulTelecomCopy(dualOnboardingText).text;
    }

    const leaks = this.leakGuard.check(`${inviteText}\n${dualOnboardingText}`);
    if (leaks.length > 0) {
      return {
        allowed: false,
        blockedReason: `leak_guard_blocked:${leaks[0]}`,
        candidate,
        inviteText: null,
        dualOnboardingText: null,
        entryUrl: null,
        skillUrl: null,
      };
    }

    const updated = await this.store.recordIntakeInvite(candidate);
    if (!updated) {
      const current = await this.store.getIntakeCandidate(candidate.id);
      const blockedReason = !current
        ? "intake_candidate_not_found"
        : current.inviteAttempts > 0
          ? "candidate_already_invited"
          : "intake_candidate_changed";
      return {
        allowed: false,
        blockedReason,
        candidate: current,
        inviteText: null,
        dualOnboardingText: null,
        entryUrl: null,
        skillUrl: null,
      };
    }

    return {
      allowed: true,
      candidate: updated,
      inviteText,
      dualOnboardingText,
      entryUrl,
      skillUrl,
    };
  }

  async scoreLumaRsvpCandidate(input: LumaRsvpWarmCaptureInput): Promise<IntakeScoreResult> {
    const targetAppId: BrandAppId = input.targetAppId ?? "friends";
    const noteText = input.rsvpNote?.trim();
    const replyOrBioText = noteText
      ? `${noteText} (Confirmed for ${input.eventTitle} in ${input.city})`
      : `Confirmed RSVP and attended ${input.eventTitle} in ${input.city} this week.`;
    const idKind = input.identifierKind ?? inferContactIdentifierKind(input.contactIdentifier);
    return this.scoreAndRecordCandidate({
      campaignId: input.campaignId ?? null,
      city: input.city,
      targetAppId,
      desireLane: input.desireLane ?? (targetAppId === "friends" ? "ideal_friends" : "elite_serendipity"),
      sourcePlatform: input.sourcePlatform ?? "luma",
      contactIdentifier: input.contactIdentifier,
      identifierKind: idKind,
      statedAge: input.statedAge,
      replyOrBioText,
      verifiedWorkEmail:
        input.verifiedWorkEmail ?? (idKind === "email" && isEmailIdentifier(input.contactIdentifier)),
      attendedIrlEvent: input.checkedIn !== false,
      confirmedTimeWithin24h: true,
      valueDelivered: true,
      explicitPositiveSignal: Boolean(input.explicitPositiveSignal),
      persist: input.persist !== false,
    });
  }

  async promoteAndDeliverCandidate(
    candidateId: string,
    input: IntakePromoteAndDeliverInput,
  ): Promise<IntakePromoteAndDeliverResult> {
    const promoted = await this.promoteCandidate(candidateId, {
      ...input,
      includeAgentSkillUrl: input.includeAgentSkillUrl ?? true,
    });
    if (!promoted.allowed || !promoted.inviteText || !promoted.candidate) {
      return promoted;
    }
    const isDryRun = input.dryRun !== false;
    if (isDryRun) {
      return {
        ...promoted,
        delivery: {
          ok: true,
          mode: "dry_run",
          externalRef: `dryrun:intake:${promoted.candidate.id}`,
        },
      };
    }
    const defaultSocialChannel: IntakePromoteInput["channel"] =
      promoted.candidate.sourcePlatform === "discord" ||
      (CANONICAL_OUTREACH_PLATFORMS as readonly string[]).includes(promoted.candidate.sourcePlatform)
        ? (promoted.candidate.sourcePlatform as CanonicalOutreachPlatform | "discord")
        : "luma";
    const channel =
      input.channel ?? (isEmailIdentifier(input.recipientAddress) ? "gmail_local" : defaultSocialChannel);
    if ((channel === "email" || channel === "gmail_local") && input.gmailLocal) {
      const res = await input.gmailLocal.dispatch({
        to: input.recipientAddress,
        subject: `Staying in the loop (${promoted.candidate.city.toUpperCase()})`,
        text: promoted.inviteText,
        mode: "send",
        campaignId: promoted.candidate.campaignId ?? undefined,
        city: promoted.candidate.city,
        isCold: false,
      });
      return {
        ...promoted,
        delivery: {
          ok: res.ok,
          mode: "gmail_local",
          externalRef: res.externalRef ?? res.messageId ?? res.draftId ?? null,
          ...(res.ok ? {} : { error: res.reason ?? res.error ?? "gmail_dispatch_failed" }),
        },
      };
    }
    if (input.socialDispatch) {
      const res = await input.socialDispatch({
        platform: channel,
        recipientHandle: input.recipientAddress,
        text: promoted.inviteText,
        isDm: true,
        hasRecordedConsent: true,
        campaignId: promoted.candidate.campaignId ?? null,
      });
      return {
        ...promoted,
        delivery: {
          ok: res.ok,
          mode: "social",
          externalRef: res.externalRef ?? null,
          ...(res.ok ? {} : { error: res.error ?? "social_dispatch_failed" }),
        },
      };
    }
    return {
      ...promoted,
      delivery: {
        ok: false,
        mode: "blocked",
        error: "no_delivery_transport_configured",
      },
    };
  }
}

export function scoreLumaRsvpCandidate(
  bridge: IntakeBridge,
  input: LumaRsvpWarmCaptureInput,
): Promise<IntakeScoreResult> {
  return bridge.scoreLumaRsvpCandidate(input);
}

export function promoteAndDeliverCandidate(
  bridge: IntakeBridge,
  candidateId: string,
  input: IntakePromoteAndDeliverInput,
): Promise<IntakePromoteAndDeliverResult> {
  return bridge.promoteAndDeliverCandidate(candidateId, input);
}

export function createIntakeBridge(opts: IntakeBridgeOptions): IntakeBridge {
  return new IntakeBridge(opts);
}
