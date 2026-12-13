import {
  buildDatingOpenerScript,
  buildFriendsMeetupOpenerScript,
  containsUrlOrBrandSpam,
} from "../../../packages/core/src/externalMatchmaker.ts";
import {
  detectExternalPromptInjection,
  parseAdult18PlusAnswer,
  scrubPartifulTelecomCopy,
} from "../../../packages/core/src/externalEvents.ts";
import { RealClock } from "../../../packages/core/src/clock.ts";
import { craigslistOutboundAllowed } from "../../../packages/core/src/generated/marketingPolicy.ts";
import type { LeakGuard } from "../../../packages/core/src/guard.ts";
import { requireCityPack } from "./city-registry.ts";
import type { MarketingComplianceRuntime } from "./compliance-runtime.ts";
import {
  detectUnderageText,
  extractVipSalutation,
  hasForbiddenSlopCash,
  marketingLeakAllowlist,
} from "./constants.ts";
import {
  checkContactEmailFence,
  checkLinkedHumanContactFence,
  type NetworkCoreBridge,
} from "./network-bridge.ts";
import {
  canonicalHandleValues,
  createMarketingLeakGuard,
  evaluateContactHygiene,
  evaluatePlatformTouchPolicy,
  isLocalQuietHours,
  keyedContactHash,
  MAX_PLATFORM_REPORT_RISK,
  normalizeLinkedinSlug,
  PolicyViolationError,
} from "./policy.ts";
import type { MarketingStore } from "./store.ts";
import {
  CANONICAL_OUTREACH_PLATFORMS,
  type CanonicalOutreachPlatform,
  type Clock,
  type ContactFenceVerdict,
  type HumanPartner,
  type PlatformInteractionOutcome,
  type PlatformInteractionRecord,
} from "./types.ts";

export { CANONICAL_OUTREACH_PLATFORMS, type CanonicalOutreachPlatform };

export const EXTENDED_OUTREACH_PLATFORMS = [
  ...CANONICAL_OUTREACH_PLATFORMS,
  "instagram",
  "tiktok",
  "discord",
  "hn",
  "github",
] as const;

export type OutreachPlaybookPlatform = (typeof EXTENDED_OUTREACH_PLATFORMS)[number];

export type PlatformCategory = "social" | "dating" | "events";

export type PlatformExecutionMode =
  | "official_api"
  | "human_operated"
  | "human_assisted"
  | "agent_draft_human_approve";

export interface PlatformPlaybookSpec {
  readonly platform: OutreachPlaybookPlatform;
  readonly category: PlatformCategory;
  readonly executionMode: PlatformExecutionMode;
  readonly dailyOutboundCap: number;
  readonly coldDmAllowed: boolean;
  readonly coldCooldownDays: number;
  readonly requiresLinkFreeFirstTouch: boolean;
  readonly maxFirstTouchWords: number;
  readonly requiresUpfrontRoleDisclosure: boolean;
  readonly requiresCarrierScrub: boolean;
  readonly enforcePlatonicOnBff: boolean;
  readonly degradeNegativeRatePct: number;
  readonly suspendNegativeRatePct: number;
  readonly valueFirstRule: string;
}

export const PLATFORM_PLAYBOOKS: Readonly<Record<OutreachPlaybookPlatform, PlatformPlaybookSpec>> = {
  reddit: {
    platform: "reddit",
    category: "social",
    executionMode: "agent_draft_human_approve",
    dailyOutboundCap: 5,
    coldDmAllowed: false,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 90,
    requiresUpfrontRoleDisclosure: false,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 10,
    suspendNegativeRatePct: 20,
    valueFirstRule: "90/10 helpful local/craft replies with zero brand mention; DM only when OP explicitly asks.",
  },
  x: {
    platform: "x",
    category: "social",
    executionMode: "agent_draft_human_approve",
    dailyOutboundCap: 12,
    coldDmAllowed: false,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 55,
    requiresUpfrontRoleDisclosure: false,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 5,
    suspendNegativeRatePct: 10,
    valueFirstRule: "Specific public reply offering a real peer intro or insight; zero links; DM only after opt-in.",
  },
  linkedin: {
    platform: "linkedin",
    category: "social",
    executionMode: "human_assisted",
    dailyOutboundCap: 2,
    coldDmAllowed: true,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 60,
    requiresUpfrontRoleDisclosure: true,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 25,
    suspendNegativeRatePct: 40,
    valueFirstRule: "Human-sent <=220 char note with anti-recruiter disarm; zero calendar links or pitch decks.",
  },
  tinder: {
    platform: "tinder",
    category: "dating",
    executionMode: "human_operated",
    dailyOutboundCap: 8,
    coldDmAllowed: true,
    coldCooldownDays: 30,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 55,
    requiresUpfrontRoleDisclosure: true,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 30,
    suspendNegativeRatePct: 45,
    valueFirstRule: "Human-operated matchmaker persona with upfront bio + message-1 disclosure; zero links or brand names.",
  },
  bumble: {
    platform: "bumble",
    category: "dating",
    executionMode: "human_operated",
    dailyOutboundCap: 8,
    coldDmAllowed: true,
    coldCooldownDays: 30,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 55,
    requiresUpfrontRoleDisclosure: true,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: true,
    degradeNegativeRatePct: 30,
    suspendNegativeRatePct: 45,
    valueFirstRule: "Transparent Opening Move + immediate role disclosure on reply 1; strict platonic filter on BFF.",
  },
  hinge: {
    platform: "hinge",
    category: "dating",
    executionMode: "human_operated",
    dailyOutboundCap: 8,
    coldDmAllowed: true,
    coldCooldownDays: 30,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 45,
    requiresUpfrontRoleDisclosure: true,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 30,
    suspendNegativeRatePct: 45,
    valueFirstRule: "Prompt-specific comment only (zero blank likes) with upfront matchmaker disclosure; zero links.",
  },
  meetup: {
    platform: "meetup",
    category: "events",
    executionMode: "official_api",
    dailyOutboundCap: 3,
    coldDmAllowed: false,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 75,
    requiresUpfrontRoleDisclosure: false,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 5,
    suspendNegativeRatePct: 10,
    valueFirstRule: "Official Meetup GraphQL anchored events (<=15 cap, 18+ screening, T-24h quorum>=3) + organizer value notes; zero attendee DMs.",
  },
  eventbrite: {
    platform: "eventbrite",
    category: "events",
    executionMode: "human_assisted",
    dailyOutboundCap: 2,
    coldDmAllowed: false,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 75,
    requiresUpfrontRoleDisclosure: false,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 5,
    suspendNegativeRatePct: 10,
    valueFirstRule: "Sanctioned organizer listings + host table-fill value offers; zero attendee scraping or cold blasts.",
  },
  luma: {
    platform: "luma",
    category: "events",
    executionMode: "official_api",
    dailyOutboundCap: 4,
    coldDmAllowed: false,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 75,
    requiresUpfrontRoleDisclosure: false,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 5,
    suspendNegativeRatePct: 10,
    valueFirstRule: "Official Luma API (hidden guest list, approval required) + host-to-host vetted guest intros; zero guest scraping.",
  },
  partiful: {
    platform: "partiful",
    category: "events",
    executionMode: "human_assisted",
    dailyOutboundCap: 2,
    coldDmAllowed: false,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 75,
    requiresUpfrontRoleDisclosure: false,
    requiresCarrierScrub: true,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 5,
    suspendNegativeRatePct: 10,
    valueFirstRule: "Human-assisted PartifulEventKit with mandatory SHAFT telecom scrubbing, hidden guest list, and approval gating.",
  },
  instagram: {
    platform: "instagram",
    category: "social",
    executionMode: "agent_draft_human_approve",
    dailyOutboundCap: 8,
    coldDmAllowed: false,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 55,
    requiresUpfrontRoleDisclosure: false,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 8,
    suspendNegativeRatePct: 15,
    valueFirstRule: "Warm public comment or story reply referencing local craft/events; zero links; DM only after explicit reply.",
  },
  tiktok: {
    platform: "tiktok",
    category: "social",
    executionMode: "agent_draft_human_approve",
    dailyOutboundCap: 10,
    coldDmAllowed: false,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 45,
    requiresUpfrontRoleDisclosure: false,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 8,
    suspendNegativeRatePct: 15,
    valueFirstRule: "Short, witty local comment reply offering a real city drop or event seat; zero links or promo copy.",
  },
  discord: {
    platform: "discord",
    category: "social",
    executionMode: "human_assisted",
    dailyOutboundCap: 5,
    coldDmAllowed: false,
    coldCooldownDays: 14,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 65,
    requiresUpfrontRoleDisclosure: false,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 5,
    suspendNegativeRatePct: 12,
    valueFirstRule: "Channel-native helpful reply in sanctioned intro/hiring/local channels only; zero unsolicited member DMs.",
  },
  hn: {
    platform: "hn",
    category: "social",
    executionMode: "agent_draft_human_approve",
    dailyOutboundCap: 4,
    coldDmAllowed: false,
    coldCooldownDays: 21,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 80,
    requiresUpfrontRoleDisclosure: true,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 5,
    suspendNegativeRatePct: 10,
    valueFirstRule: "Technical, non-recruiting Show HN / Who's Hiring reply or direct public-contact email with one concrete builder intro.",
  },
  github: {
    platform: "github",
    category: "social",
    executionMode: "human_assisted",
    dailyOutboundCap: 4,
    coldDmAllowed: false,
    coldCooldownDays: 21,
    requiresLinkFreeFirstTouch: true,
    maxFirstTouchWords: 70,
    requiresUpfrontRoleDisclosure: true,
    requiresCarrierScrub: false,
    enforcePlatonicOnBff: false,
    degradeNegativeRatePct: 5,
    suspendNegativeRatePct: 10,
    valueFirstRule: "Proof-of-work maintainer note referencing a specific repo or PR; upfront anti-recruiter disarm; zero spam.",
  },
};

export function getPlatformPlaybook(platform: OutreachPlaybookPlatform): PlatformPlaybookSpec {
  return PLATFORM_PLAYBOOKS[platform];
}

export interface ReportRiskEvaluationInput {
  readonly platform: OutreachPlaybookPlatform;
  readonly text: string;
  readonly subject?: string;
  readonly isBff?: boolean;
  readonly isFirstTouch?: boolean;
  readonly hasRecipientSpecificReference?: boolean;
  readonly explicitUrlRequested?: boolean;
  readonly leakGuard?: LeakGuard;
}

export interface ReportRiskEvaluationResult {
  readonly pass: boolean;
  readonly score: number;
  readonly maxAllowed: number;
  readonly hasUnsolicitedUrl: boolean;
  readonly flags: readonly string[];
  readonly leakReasons: readonly string[];
  readonly scrubbedText?: string;
  readonly scrubbedTerms?: readonly string[];
}

const PITCH_SLAP_PATTERN =
  /\b(check\s+out\s+(?:our|my)\s+app|limited\s+spots?|exclusive\s+community|sign\s+up\s+(?:today|now|here)|revolutioniz(?:e|ing)|pick\s+your\s+brain|synerg(?:y|ies)|quick\s+15[\s-]?min(?:ute)?\s+call|calendly|cal\.com|book\s+a\s+demo|referral\s+code|promo\s+code|act\s+now|free\s+trial|guaranteed\s+matches|opportunity\s+for\s+you|zero\s+strings|delve\s+into|rich\s+tapestry|game[\s-]changer|just\s+checking\s+in|hope\s+this\s+finds\s+you\s+well|bumping\s+this)\b/i;

const INTERNAL_RANKING_OR_CLEF_PATTERN =
  /\b(clef\s*score|clef\s*rating|attractiveness\s*score|looks\s*rating|rated\s+a\s+\d(?:\.\d)?\/10|league\s+tier|status\s+percentile|wealth\s+score)\b/i;

const MINOR_CUE_PATTERN =
  /\b(high\s*school(?:er)?s?|hs\s+(?:freshman|sophomore|junior|senior|student)|middle\s*school|under\s*18|1[3-7][\s-]?year[\s-]?old|turning\s+18|prom\s*date|teen\s*dating)\b/i;

const ROLE_DISCLOSURE_PATTERN =
  /\b(matchmaker|setting\s+up|not\s+dating(?:\s+on\s+here)?\s+myself|not\s+looking\s+for\s+myself|not\s+(?:a\s+)?recruit(?:ing(?:\s+agency)?|er)|not\s+selling|(?:organize|host)\s+small)\b/i;

const SOCIAL_ALLOWED_BRAND_NAME_PATTERN = /\bthe\s+network\b/gi;

const ROMANCE_FRAMING_PATTERN =
  /\b(hot\s*singles|hookup|blind\s*date|romantic\s*match|situationship|swipe\s*right|find\s+a\s+(?:girlfriend|boyfriend))\b/i;

const RAW_URL_PATTERN = /https?:\/\/|\bwww\./i;

let cachedPlaybookLeakGuard: LeakGuard | null = null;

function getDefaultPlaybookLeakGuard(): LeakGuard {
  if (!cachedPlaybookLeakGuard) {
    cachedPlaybookLeakGuard = createMarketingLeakGuard(process.env, {
      allow: [...marketingLeakAllowlist()],
    });
  }
  return cachedPlaybookLeakGuard;
}

function countDraftWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function evaluateReportRisk(input: ReportRiskEvaluationInput): ReportRiskEvaluationResult {
  const spec = getPlatformPlaybook(input.platform);
  const fullText = [input.subject?.trim(), input.text.trim()].filter(Boolean).join("\n");
  const flags: string[] = [];
  let score = 0;

  const isFirstTouch = input.isFirstTouch !== false;
  const urlCheckText =
    spec.category === "social"
      ? fullText.replace(SOCIAL_ALLOWED_BRAND_NAME_PATTERN, " ")
      : fullText;
  const urlOrSpam = containsUrlOrBrandSpam(urlCheckText) || RAW_URL_PATTERN.test(fullText);
  const hasUnsolicitedUrl = urlOrSpam && !input.explicitUrlRequested;

  if (hasUnsolicitedUrl && spec.requiresLinkFreeFirstTouch && isFirstTouch) {
    score += 40;
    flags.push("unsolicited_url_or_brand_spam");
  }

  const hasExplicitMinorAge =
    /(?:\bi\s*(?:'m|am)\s*|\bim\s+|\bage[d]?\s*[:=]?\s*)(?:[5-9]|1[0-7])\b|\b1[3-7]\s*(?:yo|y\/o|yrs?|years?\s*old)\b/i.test(
      fullText,
    );
  if (
    MINOR_CUE_PATTERN.test(fullText) ||
    detectUnderageText(fullText).isMinor ||
    (hasExplicitMinorAge && !parseAdult18PlusAnswer(fullText))
  ) {
    score += 35;
    flags.push("minor_or_underage_cue");
  }

  if (detectExternalPromptInjection(fullText) !== null) {
    score += 40;
    flags.push("prompt_injection_detected");
  }

  if (INTERNAL_RANKING_OR_CLEF_PATTERN.test(fullText)) {
    score += 30;
    flags.push("internal_ranking_or_clef_leak");
  }

  const guard = input.leakGuard ?? getDefaultPlaybookLeakGuard();
  const leakReasons = guard.check(fullText);
  if (leakReasons.length > 0) {
    score += 30;
    for (const r of leakReasons) {
      flags.push(`leak_guard:${r}`);
    }
  }

  if (PITCH_SLAP_PATTERN.test(fullText)) {
    score += 25;
    flags.push("pitch_slap_or_hype_phrase");
  }

  if (hasForbiddenSlopCash(fullText)) {
    score += 40;
    flags.push("slop_cash_promotion");
  }

  if (spec.requiresUpfrontRoleDisclosure && isFirstTouch && !ROLE_DISCLOSURE_PATTERN.test(fullText)) {
    score += 20;
    flags.push("missing_upfront_role_disclosure");
  }

  if (input.hasRecipientSpecificReference === false) {
    score += 20;
    flags.push("generic_non_specific_opener");
  }

  const wordCount = countDraftWords(input.text);
  if (wordCount === 0) {
    score += 30;
    flags.push("empty_draft");
  } else if (isFirstTouch && wordCount > spec.maxFirstTouchWords) {
    score += 15;
    flags.push(`exceeds_word_limit (${wordCount} > ${spec.maxFirstTouchWords})`);
  }

  if (input.platform === "linkedin" && isFirstTouch && input.text.trim().length > 280) {
    score += 15;
    flags.push("linkedin_note_too_long");
  }

  if ((input.isBff && spec.enforcePlatonicOnBff) && ROMANCE_FRAMING_PATTERN.test(fullText)) {
    score += 35;
    flags.push("platonic_bff_romance_bleed");
  }

  const selfMatches = (fullText.match(/\b(i|i'm|im|we|we're|our|my)\b/gi) ?? []).length;
  const youMatches = (fullText.match(/\b(you|you're|your|yours)\b/gi) ?? []).length;
  if (wordCount >= 20 && selfMatches >= 5 && selfMatches > Math.max(1, youMatches) * 2) {
    score += 15;
    flags.push("self_centered_ratio");
  }

  let scrubbedText: string | undefined;
  let scrubbedTerms: string[] | undefined;
  if (spec.requiresCarrierScrub) {
    const scrubbed = scrubPartifulTelecomCopy(input.text);
    const subjectTerms = input.subject ? scrubPartifulTelecomCopy(input.subject).scrubbedTerms : [];
    scrubbedText = scrubbed.text;
    scrubbedTerms = [...new Set([...scrubbed.scrubbedTerms, ...subjectTerms])];
    if (scrubbedTerms.length > 0) {
      score += 25;
      flags.push(`partiful_shaft_terms:${scrubbedTerms.join(",")}`);
    }
  }

  const clampedScore = Math.min(100, score);
  return {
    pass: clampedScore <= MAX_PLATFORM_REPORT_RISK && leakReasons.length === 0,
    score: clampedScore,
    maxAllowed: MAX_PLATFORM_REPORT_RISK,
    hasUnsolicitedUrl,
    flags,
    leakReasons,
    ...(scrubbedText !== undefined ? { scrubbedText } : {}),
    ...(scrubbedTerms !== undefined ? { scrubbedTerms } : {}),
  };
}

export type PlatformOfferKind =
  | "event_seat"
  | "role_intro"
  | "cofounder_intro"
  | "gig_task"
  | "peer_intro"
  | "local_drop";

export interface PlatformOfferContext {
  readonly kind: PlatformOfferKind;
  readonly concreteOffer: string;
}

export interface PlatformDraftInput {
  readonly platform: OutreachPlaybookPlatform;
  readonly city: string;
  readonly recipientName: string;
  readonly specificContext: string;
  readonly senderName?: string;
  readonly peerSummary?: string;
  readonly offerContext?: PlatformOfferContext;
  readonly neighborhood?: string;
  readonly dayLabel?: string;
  readonly timeLabel?: string;
  readonly activity?: string;
  readonly mode?:
    | "public_reply"
    | "opt_in_dm"
    | "connection_note"
    | "matchmaker_opener"
    | "host_note"
    | "event_listing";
  readonly isBff?: boolean;
  readonly isReplyFollowup?: boolean;
}

export interface PlatformDraftResult {
  readonly platform: OutreachPlaybookPlatform;
  readonly executionMode: PlatformExecutionMode;
  readonly subject?: string;
  readonly body: string;
  readonly wordCount: number;
  readonly risk: ReportRiskEvaluationResult;
}

const PEER_REQUIRED_PLATFORMS: ReadonlySet<OutreachPlaybookPlatform> = new Set([
  "x",
  "linkedin",
  "luma",
]);

const GENERIC_PEER_SUMMARY_RE =
  /^(?:a\s+)?(?:vetted\s+)?(?:local\s+)?(?:peer|person|friend|someone|contact|member|regular)(?:\s+in\s+.+)?$/i;

export function isValidPeerSummary(peerSummary: string | null | undefined): boolean {
  const trimmed = peerSummary?.trim() ?? "";
  if (trimmed.length < 8) return false;
  if (GENERIC_PEER_SUMMARY_RE.test(trimmed)) return false;
  return true;
}

export function assertNotCraigslistOutbound(
  platform: string,
  isAutomatedOutbound = true,
): void {
  const isCraigslist = platform.trim().toLowerCase() === "craigslist";
  if (!craigslistOutboundAllowed(isCraigslist, isAutomatedOutbound)) {
    throw new PolicyViolationError(
      "CRAIGSLIST_OUTBOUND_FORBIDDEN",
      "inv_craigslist_zero_outbound",
      "Automated outbound outreach on Craigslist is strictly forbidden; Craigslist is read-only / inbound applicant screening only.",
    );
  }
}

export function buildPlatformDraft(input: PlatformDraftInput): PlatformDraftResult {
  assertNotCraigslistOutbound(input.platform, true);
  const pack = requireCityPack(input.city);
  const spec = getPlatformPlaybook(input.platform);
  const firstName = extractVipSalutation(input.recipientName).firstName;
  const context = input.specificContext.trim().replace(/\.+$/, "");
  const hood = input.neighborhood?.trim() || pack.corridors[0]?.neighborhood || pack.label;
  const sender = input.senderName?.trim() || "";
  const signOff = sender ? `\n\n— ${sender}` : "";
  const peer = input.peerSummary?.trim() ?? "";
  if (PEER_REQUIRED_PLATFORMS.has(input.platform) && !isValidPeerSummary(peer)) {
    throw new PolicyViolationError(
      "MISSING_PEER_SUMMARY",
      "inv_real_peer_required",
      `Platform '${input.platform}' draft requires a concrete, non-generic peerSummary (refusing to fabricate a placeholder peer).`,
    );
  }
  const day = input.dayLabel?.trim() || "Thursday";
  const time = input.timeLabel?.trim() || "7pm";
  const activity = input.activity?.trim() || "coffee";
  const offerText = input.offerContext?.concreteOffer
    .trim()
    .replace(/\.+$/, "")
    .slice(0, 140) || "";

  let subject: string | undefined;
  let body: string;

  switch (input.platform) {
    case "reddit":
      body =
        input.mode === "opt_in_dm"
          ? offerText
            ? `Hey ${firstName} — thanks for replying on the thread about ${context}. ${offerText} in ${hood} (${day} around ${time}, public spot, everyone covers their own tab). Happy to save you a spot if timing fits — no pressure either way.`
            : `Hey ${firstName} — thanks for replying on the thread about ${context}. We keep a small 4-5 person hangout in ${hood} (${day} around ${time}, public cafe, everyone covers their own tab). Happy to save you a spot if timing fits — no pressure either way.`
          : offerText
            ? `Smaller 4-5 person public hangs around ${context} in ${hood} usually click way faster than giant mixers — ${offerText}. Picking one consistent weeknight spot makes it easy for newcomers to actually talk.`
            : `Smaller 4-5 person public hangs around ${context} in ${hood} usually click way faster than giant mixers — picking one consistent weeknight spot and capping the table makes it easy for newcomers to actually talk.`;
      break;
    case "x":
      body =
        input.mode === "opt_in_dm"
          ? `${firstName === "there" ? "Awesome" : `Awesome ${firstName}`} — quick context before connecting you: ${peer} is focused on ${context}${offerText ? ` (${offerText})` : ""}. Still want me to put you both on a quick thread? Totally fine either way.`
          : offerText
            ? `Good point on ${context}. ${offerText} with ${peer} in ${pack.label} — happy to connect you two if useful.`
            : `Good point on ${context}. Know ${peer} in ${pack.label} working in the same space — happy to connect you two if a quick coffee sounds useful.`;
      break;
    case "linkedin":
      body = offerText
        ? `Hi ${firstName} — saw your work on ${context}. Not recruiting or selling anything; ${offerText} with ${peer} in ${hood} if useful, no pressure.`
        : `Hi ${firstName} — saw your work on ${context}. Not recruiting or selling anything; happy to connect you with ${peer} in ${hood} if useful, no pressure.`;
      break;
    case "instagram":
      body =
        input.mode === "opt_in_dm"
          ? `Hey ${firstName} — loved your post on ${context}. ${offerText || `Saving a small ${hood} table on ${day} at ${time} with friendly locals`}. Want details? Totally fine either way.`
          : offerText
            ? `Love your take on ${context} in ${hood} — ${offerText}. Let me know if you want details.`
            : `Love your take on ${context} in ${hood} — a few neighborhood regulars do a low-key ${day} ${activity} nearby if you ever want to join.`;
      break;
    case "tiktok":
      body = offerText
        ? `This ${context} take in ${hood} is spot on — ${offerText}. Happy to share details if you want in.`
        : `This ${context} take in ${hood} is spot on — small ${hood} crew meets ${day} nights for ${activity} if you ever want a real local table.`;
      break;
    case "discord":
      body = offerText
        ? `Hey ${firstName} — saw your note on ${context} in ${hood}. ${offerText}. Happy to connect you in-thread if helpful, no pressure.`
        : `Hey ${firstName} — saw your note on ${context}. A small ${hood} group meets ${day} at ${time} for ${activity} (public spot, own tab) — happy to share details here if timing works.`;
      break;
    case "hn":
      subject = `Quick note on ${context}`;
      body = offerText
        ? `Hi ${firstName} — read your HN note on ${context}. Upfront: not recruiting or selling anything. ${offerText}${peer ? ` (${peer})` : ""} in ${pack.label}. Happy to intro if useful — no pressure.${signOff}`
        : `Hi ${firstName} — read your HN note on ${context}. Upfront: not recruiting or selling anything. ${peer ? `Know ${peer} in ${pack.label} tackling the same problem` : `We host small 6-seat builder tables in ${hood}`} — happy to connect if useful, no pressure.${signOff}`;
      break;
    case "github":
      subject = `Quick note on ${context}`;
      body = offerText
        ? `Hi ${firstName} — saw your work on ${context}. Not recruiting or pitching tools. ${offerText}${peer ? ` with ${peer}` : ""} in ${pack.label}. Happy to connect you if useful — totally fine to pass.${signOff}`
        : `Hi ${firstName} — saw your work on ${context}. Not recruiting or pitching tools. ${peer ? `Know ${peer} in ${pack.label} working on a closely related systems problem` : `Organize small 6-seat engineering dinners in ${hood}`} — open to an intro if useful?${signOff}`;
      break;
    case "tinder":
      body = buildDatingOpenerScript({
        prospectFirstName: firstName,
        cityName: pack.label,
        promptDetail: context,
        isReplyFollowup: input.isReplyFollowup,
      });
      break;
    case "bumble":
      body = input.isBff
        ? buildFriendsMeetupOpenerScript({
            prospectFirstName: firstName,
            hobbyOrNeighborhood: context,
            activity,
            neighborhood: hood,
            dayLabel: day,
            timeLabel: time,
          })
        : buildDatingOpenerScript({
            prospectFirstName: firstName,
            cityName: pack.label,
            promptDetail: context,
            isReplyFollowup: input.isReplyFollowup ?? true,
          });
      break;
    case "hinge":
      body = `${firstName === "there" ? "Heads up" : `Heads up ${firstName}`}: I'm a local ${pack.label} matchmaker (not dating myself) — your prompt about ${context} fits someone great I'm setting up. Open to an intro?`;
      break;
    case "meetup":
      subject = `${hood} ${activity} group`;
      body = `Hi ${firstName},\n\nSaw your ${hood} Meetup around ${context}. A few neighborhood regulars in ${pack.label} are looking for a consistent ${activity} group and always cover their own tab — happy to send 2-3 friendly faces your way if you have room.${signOff}`;
      break;
    case "eventbrite":
      subject = `Small ${hood} regular crew`;
      body = `Hi ${firstName},\n\nCaught your ${hood} Eventbrite session on ${context} — love keeping the room small and real. If you ever have open spots on a quieter weeknight, happy to send 4-6 engaged ${pack.label} guests paying their own way.${signOff}`;
      break;
    case "luma":
      subject = `Seat note for your ${hood} salon`;
      body = `Hi ${firstName},\n\nSaw your ${hood} Luma session on ${context} — appreciate keeping it sharp and sales-free. If you have 1-2 open seats, I know ${peer} who would add a lot to the table. Happy to intro them anytime.${signOff}`;
      break;
    case "partiful": {
      const rawBody =
        input.mode === "event_listing"
          ? `Small neighborhood hangout in ${hood} (${day} ${time}) focused on ${context}. Public cafe, everyone grabs their own coffee or food at the counter. Approval required to keep the table balanced.`
          : `Hi ${firstName}, saw your ${hood} gathering around ${context}. Happy to send 2 friendly neighbors who show up on time and bring great conversation if you want extra company — no pressure.`;
      body = scrubPartifulTelecomCopy(rawBody).text;
      break;
    }
  }

  const risk = evaluateReportRisk({
    platform: input.platform,
    subject,
    text: body,
    isBff: input.isBff,
    isFirstTouch: true,
    hasRecipientSpecificReference: context.length >= 4,
  });

  return {
    platform: input.platform,
    executionMode: spec.executionMode,
    ...(subject ? { subject } : {}),
    body,
    wordCount: countDraftWords(body),
    risk,
  };
}

export type PlatformHealthStatus = "active" | "degraded" | "suspended";

export interface PlatformChannelHealth {
  readonly platform: OutreachPlaybookPlatform;
  readonly status: PlatformHealthStatus;
  readonly baseDailyCap: number;
  readonly effectiveDailyCap: number;
  readonly rollingWindowCount: number;
  readonly negativeCount: number;
  readonly negativeRatePct: number;
  readonly reportedCount: number;
  readonly sentToday: number;
  readonly reason?: string;
}

const NEGATIVE_OUTCOMES = new Set<PlatformInteractionOutcome>([
  "unmatched",
  "stopped",
  "reported",
]);

const NON_DELIVERY_OUTCOMES = new Set<PlatformInteractionOutcome>([
  "dry_run",
  "blocked_policy",
  "blocked_risk",
]);

const MAX_EMAIL_HUMAN_SCAN_ROWS = 5_000;
const MAX_HEALTH_INTERACTION_SCAN_ROWS = 50_000;

function mapSqlPlatformInteractionRow(
  row: Record<string, unknown>,
  nowMs: number,
): PlatformInteractionRecord {
  const createdVal = row["created_at"];
  const createdAt =
    createdVal instanceof Date
      ? createdVal.toISOString()
      : typeof createdVal === "string" && createdVal.length > 0
        ? createdVal
        : new Date(nowMs).toISOString();
  return {
    id: typeof row["id"] === "string" ? row["id"] : "",
    campaignId: typeof row["campaign_id"] === "string" ? row["campaign_id"] : null,
    platform: (typeof row["platform"] === "string"
      ? row["platform"]
      : "email") as PlatformInteractionRecord["platform"],
    channelAccountId:
      typeof row["channel_account_id"] === "string" ? row["channel_account_id"] : null,
    contactHash: typeof row["contact_hash"] === "string" ? row["contact_hash"] : "",
    direction: row["direction"] === "inbound" ? "inbound" : "outbound",
    interactionKind:
      typeof row["interaction_kind"] === "string" ? row["interaction_kind"] : "",
    reportRiskScore: Number(row["report_risk_score"] ?? 0),
    outcome: (typeof row["outcome"] === "string"
      ? row["outcome"]
      : "sent") as PlatformInteractionOutcome,
    createdAt,
  };
}

async function loadLivePlatformHealthInteractions(
  store: MarketingStore,
  platform: PlatformInteractionRecord["platform"],
  channelAccountId: string | null | undefined,
  nowMs: number,
): Promise<PlatformInteractionRecord[]> {
  const dayPrefix = new Date(nowMs).toISOString().slice(0, 10);
  const dayStartMs = Date.parse(`${dayPrefix}T00:00:00.000Z`);
  const dayStart = new Date(dayStartMs);
  const dayEnd = new Date(dayStartMs + 86_400_000);

  const hasCustomListMethod = Object.prototype.hasOwnProperty.call(
    store,
    "listPlatformInteractions",
  );
  const sql =
    !hasCustomListMethod && typeof store.getSql === "function" ? store.getSql() : null;
  if (sql) {
    const channelFilter = channelAccountId ?? null;
    const rows = await sql<Record<string, unknown>[]>`
      (
        select *
        from marketing.platform_interactions
        where platform = ${platform}
          and (${channelFilter}::text is null or channel_account_id = ${channelFilter})
          and outcome not in ('dry_run', 'blocked_policy', 'blocked_risk')
        order by created_at desc
        limit 20
      )
      union
      (
        select *
        from marketing.platform_interactions
        where platform = ${platform}
          and (${channelFilter}::text is null or channel_account_id = ${channelFilter})
          and outcome not in ('dry_run', 'blocked_policy', 'blocked_risk')
          and created_at >= ${dayStart}
          and created_at < ${dayEnd}
      )
      order by created_at desc
    `;
    return rows.map((row) => mapSqlPlatformInteractionRow(row, nowMs));
  }

  const liveRows: PlatformInteractionRecord[] = [];
  const seenIds = new Set<string>();
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const page = await store.listPlatformInteractions({
      platform,
      ...(channelAccountId ? { channelAccountId } : {}),
      limit: pageSize,
      offset,
    });
    for (const item of page) {
      if (!NON_DELIVERY_OUTCOMES.has(item.outcome) && !seenIds.has(item.id)) {
        seenIds.add(item.id);
        liveRows.push(item);
      }
    }
    if (page.length < pageSize) break;
    const oldestInPageMs = Date.parse(page[page.length - 1]?.createdAt ?? "");
    if (liveRows.length >= 20 && Number.isFinite(oldestInPageMs) && oldestInPageMs < dayStartMs) {
      break;
    }
    if (offset + pageSize >= MAX_HEALTH_INTERACTION_SCAN_ROWS) {
      throw new Error("platform_health_scan_bound_exceeded");
    }
  }
  return liveRows;
}

function isOptOutSuppressionReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return /(?:stop|unsubscrib|opt[\s_-]?out|revoke|do[\s_-]?not[\s_-]?contact)/i.test(reason);
}

function normalizeEmailForLookup(rawEmail: string | null | undefined): string {
  return (rawEmail ?? "").trim().toLowerCase().replace(/\.+$/, "");
}

interface MatchedHumanLookup {
  readonly human: HumanPartner;
  readonly hasPreloadedPhones: boolean;
  readonly phoneHash?: string | null;
  readonly platformPhoneHash?: string | null;
}

function mapSqlHumanRow(row: Record<string, unknown>, nowMs: number): MatchedHumanLookup {
  const rawMeta = row["metadata"];
  const meta =
    rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
      ? (rawMeta as Record<string, unknown>)
      : typeof rawMeta === "string"
        ? (() => {
            try {
              const parsed: unknown = JSON.parse(rawMeta);
              return parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : {};
            } catch {
              return {};
            }
          })()
        : {};
  const rawRole = typeof row["role"] === "string" ? row["role"] : "applicant";
  const role = (
    rawRole === "event_activator"
      ? "street_worker"
      : rawRole === "printer" || rawRole === "community"
        ? "venue"
        : rawRole
  ) as HumanPartner["role"];
  const channel = (
    typeof meta["channel"] === "string"
      ? meta["channel"]
      : typeof row["source_channel"] === "string"
        ? row["source_channel"]
        : "email"
  ) as HumanPartner["channel"];
  const toIsoOrNull = (val: unknown): string | null =>
    val instanceof Date ? val.toISOString() : typeof val === "string" && val.length > 0 ? val : null;
  const asStr = (val: unknown): string => (typeof val === "string" ? val : "");
  return {
    human: {
      id: asStr(row["id"]),
      handleOrEmailHmac: asStr(row["contact_key"]),
      contactEmail: typeof row["contact_email"] === "string" ? row["contact_email"] : null,
      displayLabel: asStr(row["display_name"]),
      channel,
      role,
      city: typeof row["city"] === "string" ? row["city"] : "nyc",
      lowestAge:
        row["age_years"] === null || row["age_years"] === undefined ? null : Number(row["age_years"]),
      stopped: Boolean(row["stopped"]),
      banned: Boolean(row["banned"]),
      stopReason: typeof row["stop_reason"] === "string" ? row["stop_reason"] : null,
      dailySendsToday: Number(row["daily_sends_today"] ?? 0),
      lastContactedAt: toIsoOrNull(row["last_contacted_at"]),
      createdAt: toIsoOrNull(row["created_at"]) ?? new Date(nowMs).toISOString(),
    },
    hasPreloadedPhones: true,
    phoneHash: typeof row["phone_hash"] === "string" && row["phone_hash"].length > 0 ? row["phone_hash"] : null,
    platformPhoneHash:
      typeof row["platform_phone_hash"] === "string" && row["platform_phone_hash"].length > 0
        ? row["platform_phone_hash"]
        : null,
  };
}

async function findHumansMatchingEmail(
  store: MarketingStore,
  normalizedEmail: string,
  nowMs: number,
): Promise<MatchedHumanLookup[]> {
  if (!normalizedEmail) return [];
  const sql = typeof store.getSql === "function" ? store.getSql() : null;
  if (sql) {
    const rows = await sql<Record<string, unknown>[]>`
      select *
      from marketing.humans
      where contact_email is not null
        and rtrim(lower(btrim(contact_email)), '.') = ${normalizedEmail}
    `;
    return rows.map((row) => mapSqlHumanRow(row, nowMs));
  }

  if (typeof store.hasKnownContactEmails === "function") {
    const known = await store.hasKnownContactEmails([normalizedEmail, `${normalizedEmail}.`]);
    if (known.size === 0) return [];
  }

  if (typeof store.listHumans !== "function") return [];

  const matchedById = new Map<string, MatchedHumanLookup>();
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const page = await store.listHumans({ limit: pageSize, offset });
    for (const human of page) {
      if (normalizeEmailForLookup(human.contactEmail) === normalizedEmail) {
        matchedById.set(human.id, { human, hasPreloadedPhones: false });
      }
    }
    if (page.length < pageSize) break;
    if (offset + pageSize >= MAX_EMAIL_HUMAN_SCAN_ROWS) {
      throw new Error("email_human_scan_bound_exceeded");
    }
  }
  return [...matchedById.values()];
}

export function evaluatePlatformHealth(
  platform: OutreachPlaybookPlatform,
  interactions: readonly PlatformInteractionRecord[],
  nowMs: number,
): PlatformChannelHealth {
  const spec = getPlatformPlaybook(platform);
  const matching = interactions
    .filter((i) => String(i.platform) === platform)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const liveMatching = matching.filter((i) => !NON_DELIVERY_OUTCOMES.has(i.outcome));
  const window = liveMatching.slice(0, 20);
  const dayPrefix = new Date(nowMs).toISOString().slice(0, 10);
  const sentToday = liveMatching.filter(
    (i) => i.direction === "outbound" && i.createdAt.slice(0, 10) === dayPrefix,
  ).length;

  const reportedCount = window.filter((i) => i.outcome === "reported").length;
  const negativeCount = window.filter((i) => NEGATIVE_OUTCOMES.has(i.outcome)).length;
  const negativeRatePct =
    window.length > 0 ? Math.round((negativeCount * 100) / window.length) : 0;

  if (reportedCount >= 2) {
    return {
      platform,
      status: "suspended",
      baseDailyCap: spec.dailyOutboundCap,
      effectiveDailyCap: 0,
      rollingWindowCount: window.length,
      negativeCount,
      negativeRatePct,
      reportedCount,
      sentToday,
      reason: "user_reports_circuit_breaker",
    };
  }
  if (window.length >= 10 && negativeRatePct >= spec.suspendNegativeRatePct) {
    return {
      platform,
      status: "suspended",
      baseDailyCap: spec.dailyOutboundCap,
      effectiveDailyCap: 0,
      rollingWindowCount: window.length,
      negativeCount,
      negativeRatePct,
      reportedCount,
      sentToday,
      reason: `negative_rate_${negativeRatePct}pct_exceeded_suspend_${spec.suspendNegativeRatePct}pct`,
    };
  }
  if (reportedCount === 1 || (window.length >= 10 && negativeRatePct >= spec.degradeNegativeRatePct)) {
    const degradedCap = Math.max(1, Math.floor(spec.dailyOutboundCap / 2));
    return {
      platform,
      status: "degraded",
      baseDailyCap: spec.dailyOutboundCap,
      effectiveDailyCap: degradedCap,
      rollingWindowCount: window.length,
      negativeCount,
      negativeRatePct,
      reportedCount,
      sentToday,
      reason: reportedCount === 1 ? "single_report_degraded_50pct" : `negative_rate_${negativeRatePct}pct_degraded`,
    };
  }

  return {
    platform,
    status: "active",
    baseDailyCap: spec.dailyOutboundCap,
    effectiveDailyCap: spec.dailyOutboundCap,
    rollingWindowCount: window.length,
    negativeCount,
    negativeRatePct,
    reportedCount,
    sentToday,
  };
}

export interface DispatchPlatformTouchInput {
  readonly store: MarketingStore;
  readonly bridge?: NetworkCoreBridge;
  readonly compliance?: MarketingComplianceRuntime;
  readonly clock?: Clock;
  readonly env?: Record<string, string | undefined>;
  readonly campaignId?: string | null;
  readonly city: string;
  readonly platform: OutreachPlaybookPlatform;
  readonly channelAccountId?: string | null;
  readonly contactIdentifier: string;
  readonly identifierKind?: "email" | "phone" | "handle";
  readonly interactionKind: string;
  readonly subject?: string;
  readonly bodyText: string;
  readonly isCold?: boolean;
  readonly isBff?: boolean;
  readonly explicitUrlRequested?: boolean;
  readonly lockdown?: boolean;
  readonly dryRun?: boolean;
  readonly socialDispatch?: (req: {
    platform: OutreachPlaybookPlatform;
    action?: "post" | "dm" | "connect" | "comment";
    text: string;
    title?: string;
    recipientHandle?: string;
    isDm: boolean;
    isConnectionRequest?: boolean;
    interactionKind?: string;
    matchId?: string;
    hasRecordedConsent: boolean;
    campaignId?: string | null;
  }) => Promise<{ ok: boolean; externalRef?: string | null; error?: string; needsTakeover?: boolean; shadowbanned?: boolean }>;
  readonly gmailLocal?: {
    dispatch(req: {
      to: string;
      subject: string;
      text: string;
      mode?: "draft" | "send";
      campaignId?: string;
      city?: string;
      isCold?: boolean;
    }): Promise<{
      ok: boolean;
      externalRef?: string | null;
      externalId?: string;
      messageId?: string;
      draftId?: string;
      reason?: string;
      error?: string;
    }>;
  };
}

export interface DispatchPlatformTouchResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly contactHash: string | null;
  readonly externalRef?: string | null;
  readonly risk: ReportRiskEvaluationResult;
  readonly health: PlatformChannelHealth;
  readonly interaction?: PlatformInteractionRecord;
}

export async function dispatchPlatformTouch(
  input: DispatchPlatformTouchInput,
): Promise<DispatchPlatformTouchResult> {
  assertNotCraigslistOutbound(input.platform, true);
  const clock = input.clock ?? input.store.clock ?? new RealClock();
  const env = input.env ?? process.env;
  const nowMs = clock.now();
  const spec = getPlatformPlaybook(input.platform);
  const identifierKind = input.identifierKind ?? "handle";
  const normalizedHandle =
    identifierKind === "handle"
      ? (input.platform === "linkedin"
          ? normalizeLinkedinSlug(input.contactIdentifier) ??
            input.contactIdentifier
              .trim()
              .toLowerCase()
              .replace(/^linkedin:/, "")
              .replace(/^@+/, "")
          : input.contactIdentifier
              .trim()
              .toLowerCase()
              .replace(new RegExp(`^${input.platform}:`), "")
              .replace(/^@+/, ""))
      : "";
  const contactHash = keyedContactHash(
    identifierKind,
    identifierKind === "handle" ? normalizedHandle : input.contactIdentifier,
    env,
  );
  const candidateSuppressionHashes = Array.from(
    new Set(
      [
        contactHash,
        ...(identifierKind === "handle"
          ? canonicalHandleValues(input.contactIdentifier, input.platform)
              .map((val) => keyedContactHash("handle", val, env))
              .filter((h): h is string => Boolean(h))
          : []),
      ].filter((h): h is string => Boolean(h)),
    ),
  );

  const storedPlatform = input.platform as PlatformInteractionRecord["platform"];
  const risk = evaluateReportRisk({
    platform: input.platform,
    subject: input.subject,
    text: input.bodyText,
    isBff: input.isBff,
    isFirstTouch: input.isCold !== false,
    explicitUrlRequested: input.explicitUrlRequested,
  });

  let health: PlatformChannelHealth;
  let healthLookupFailed = false;
  try {
    const recentInteractions = await loadLivePlatformHealthInteractions(
      input.store,
      storedPlatform,
      input.channelAccountId,
      nowMs,
    );
    health = evaluatePlatformHealth(input.platform, recentInteractions, nowMs);
  } catch {
    healthLookupFailed = true;
    health = {
      platform: input.platform,
      status: "suspended",
      baseDailyCap: spec.dailyOutboundCap,
      effectiveDailyCap: 0,
      rollingWindowCount: 0,
      negativeCount: 0,
      negativeRatePct: 0,
      reportedCount: 0,
      sentToday: spec.dailyOutboundCap,
      reason: "platform_health_lookup_failed",
    };
  }

  if (!contactHash) {
    return {
      allowed: false,
      reason: "invalid_contact_identifier",
      contactHash: null,
      risk,
      health,
    };
  }

  const safeRecordBlockedInteraction = async (
    outcome: PlatformInteractionOutcome,
    verifiedCampaignId: string | null,
    minRiskScore = 0,
  ): Promise<PlatformInteractionRecord | undefined> => {
    try {
      return await input.store.recordPlatformInteraction({
        campaignId: verifiedCampaignId,
        platform: storedPlatform,
        channelAccountId: input.channelAccountId ?? null,
        contactHash,
        direction: "outbound",
        interactionKind: input.interactionKind,
        reportRiskScore: Math.max(risk.score, minRiskScore),
        outcome,
      });
    } catch {
      return undefined;
    }
  };

  if (healthLookupFailed) {
    const interaction = await safeRecordBlockedInteraction("blocked_policy", null);
    return {
      allowed: false,
      reason: "platform_health_lookup_failed",
      contactHash,
      risk,
      health,
      ...(interaction ? { interaction } : {}),
    };
  }

  let campaignRiskLockdown = false;
  let verifiedCampaignId: string | null = input.campaignId ?? null;
  if (input.campaignId && typeof input.store.getCampaign === "function") {
    try {
      const campaign = await input.store.getCampaign(input.campaignId);
      if (!campaign) {
        const interaction = await safeRecordBlockedInteraction("blocked_policy", null);
        return {
          allowed: false,
          reason: "campaign_not_found",
          contactHash,
          risk,
          health,
          ...(interaction ? { interaction } : {}),
        };
      }
      verifiedCampaignId = campaign.id;
      campaignRiskLockdown = campaign.riskDial === "lockdown";
    } catch {
      const interaction = await safeRecordBlockedInteraction("blocked_policy", null);
      return {
        allowed: false,
        reason: "campaign_lookup_failed",
        contactHash,
        risk,
        health,
        ...(interaction ? { interaction } : {}),
      };
    }
  }

  const isCold = input.isCold !== false;
  if (isCold && !spec.coldDmAllowed && input.interactionKind.includes("dm")) {
    const interaction = await safeRecordBlockedInteraction(
      "blocked_policy",
      verifiedCampaignId,
      40,
    );
    return {
      allowed: false,
      reason: `cold_dm_prohibited_on_${input.platform}`,
      contactHash,
      risk,
      health,
      ...(interaction ? { interaction } : {}),
    };
  }
  const effectiveLockdown = Boolean(input.lockdown || campaignRiskLockdown);

  let isKnownMinor: boolean;
  let isStopped: boolean;
  let isBanned: boolean;
  let bridgeMinor = false;
  let bridgeReason: string | undefined;
  let daysSinceLastCold = 999;
  let coldTouches30d = 0;
  let unansweredColdStreak = 0;
  let opTouchesToday = 0;

  try {
    const matchedHumans = new Map<string, MatchedHumanLookup>();
    if (typeof input.store.getHumanByHmac === "function") {
      for (const candidateHash of candidateSuppressionHashes) {
        const human = await input.store.getHumanByHmac(candidateHash);
        if (human) {
          matchedHumans.set(human.id, { human, hasPreloadedPhones: false });
        }
      }
    }
    if (identifierKind === "email") {
      const normalizedEmail = normalizeEmailForLookup(input.contactIdentifier);
      if (normalizedEmail) {
        const emailMatches = await findHumansMatchingEmail(input.store, normalizedEmail, nowMs);
        for (const match of emailMatches) {
          matchedHumans.set(match.human.id, match);
        }
      }
    }

    const allContactHashes = new Set<string>(candidateSuppressionHashes);
    const phoneHashes = new Set<string>();
    if (identifierKind === "phone") {
      phoneHashes.add(contactHash);
    }
    if (
      identifierKind === "email" &&
      typeof input.store.listPlatformPhoneHashesForEmail === "function"
    ) {
      const normalizedEmail = normalizeEmailForLookup(input.contactIdentifier);
      if (normalizedEmail) {
        for (const pHash of await input.store.listPlatformPhoneHashesForEmail(normalizedEmail)) {
          if (pHash) {
            phoneHashes.add(pHash);
            allContactHashes.add(pHash);
          }
        }
      }
    }

    let humanMinor = false;
    let humanStopped = false;
    let humanBanned = false;
    for (const entry of matchedHumans.values()) {
      const { human } = entry;
      if (human.handleOrEmailHmac) allContactHashes.add(human.handleOrEmailHmac);
      if (human.contactEmail) {
        const hEmailHash = keyedContactHash("email", human.contactEmail, env);
        if (hEmailHash) allContactHashes.add(hEmailHash);
      }
      const hPhoneHash = entry.hasPreloadedPhones
        ? (entry.phoneHash ?? null)
        : typeof input.store.getHumanPhoneHash === "function"
          ? await input.store.getHumanPhoneHash(human.id)
          : null;
      if (hPhoneHash) {
        phoneHashes.add(hPhoneHash);
        allContactHashes.add(hPhoneHash);
      }
      const hPlatPhoneHash = entry.hasPreloadedPhones
        ? (entry.platformPhoneHash ?? null)
        : typeof input.store.getHumanPlatformPhoneHash === "function"
          ? await input.store.getHumanPlatformPhoneHash(human.id)
          : null;
      if (hPlatPhoneHash) {
        phoneHashes.add(hPlatPhoneHash);
        allContactHashes.add(hPlatPhoneHash);
      }
      if (typeof human.lowestAge === "number" && human.lowestAge < 18) {
        humanMinor = true;
      }
      if (human.banned) {
        humanBanned = true;
      } else if (human.stopped) {
        humanStopped = true;
      }
    }

    let suppressionMinor = false;
    let suppressionStopped = false;
    let suppressionBanned = false;
    const recordSuppressionFlags = (reason: string | undefined, isMinor: boolean): void => {
      if (isMinor) {
        suppressionMinor = true;
      } else if (isOptOutSuppressionReason(reason)) {
        suppressionStopped = true;
      } else {
        suppressionBanned = true;
      }
    };

    for (const candidateHash of allContactHashes) {
      const sup = await input.store.isContactSuppressed(candidateHash);
      if (sup) {
        recordSuppressionFlags(sup.reason, sup.isMinor);
      }
    }
    if (typeof input.store.isPhoneHashSuppressed === "function") {
      for (const pHash of phoneHashes) {
        if (await input.store.isPhoneHashSuppressed(pHash)) {
          suppressionStopped = true;
        }
      }
    }

    if (input.compliance) {
      const directSup = input.compliance.isContactSuppressedValue({
        kind: identifierKind,
        value: input.contactIdentifier,
      });
      if (directSup.suppressed) {
        recordSuppressionFlags(directSup.reason, directSup.isMinor);
      } else {
        const directCheck = input.compliance.suppression.check({
          kind: identifierKind,
          value: input.contactIdentifier,
        });
        if (directCheck.suppressed) {
          recordSuppressionFlags(
            directCheck.failClosed
              ? (directCheck.record?.reason ?? "suppression_sync_fail_closed")
              : directCheck.record?.reason,
            directCheck.record?.isMinor === true,
          );
        }
      }
      if (identifierKind === "handle" && normalizedHandle) {
        for (const candidate of [
          normalizedHandle,
          `${input.platform}:${normalizedHandle}`,
          `${input.platform}:@${normalizedHandle}`,
        ]) {
          const handleSup = input.compliance.isContactSuppressedValue({
            kind: "handle",
            value: candidate,
          });
          if (handleSup.suppressed) {
            recordSuppressionFlags(handleSup.reason, handleSup.isMinor);
          }
        }
        const platCheck = input.compliance.suppression.check({
          kind: "handle",
          value: normalizedHandle,
          platform: input.platform,
        });
        if (platCheck.suppressed) {
          recordSuppressionFlags(
            platCheck.failClosed
              ? (platCheck.record?.reason ?? "suppression_sync_fail_closed")
              : platCheck.record?.reason,
            platCheck.record?.isMinor === true,
          );
        }
      }
    }

    let bridgeStopped = false;
    let bridgeBanned = false;
    const applyBridgeVerdict = (verdict: ContactFenceVerdict): void => {
      if (verdict.allowed) return;
      if (verdict.knownMinor) bridgeMinor = true;
      if (verdict.globallyStopped) bridgeStopped = true;
      if (verdict.banned || verdict.recycledHold || (!verdict.globallyStopped && !verdict.knownMinor)) {
        bridgeBanned = true;
      }
      if (!bridgeReason || verdict.knownMinor) {
        bridgeReason = verdict.reason;
      }
    };

    if (input.bridge) {
      if (identifierKind === "email") {
        applyBridgeVerdict(
          await checkContactEmailFence(
            input.bridge,
            input.store,
            contactHash,
            input.contactIdentifier,
          ),
        );
      } else if (identifierKind === "phone") {
        applyBridgeVerdict(
          await input.bridge.checkContactFence({
            phone: input.contactIdentifier,
            phoneHash: contactHash,
          }),
        );
      } else {
        applyBridgeVerdict(
          await input.bridge.checkContactFence({
            handle: normalizedHandle || input.contactIdentifier,
            handleHash: contactHash,
          }),
        );
        if (normalizedHandle) {
          const platHandle = `${input.platform}:${normalizedHandle}`;
          const platHash = keyedContactHash("handle", platHandle, env);
          if (platHash && platHash !== contactHash) {
            applyBridgeVerdict(
              await input.bridge.checkContactFence({
                handle: platHandle,
                handleHash: platHash,
              }),
            );
          }
        }
      }
      for (const entry of matchedHumans.values()) {
        applyBridgeVerdict(await checkLinkedHumanContactFence(input.bridge, input.store, entry.human));
      }
    }

    isKnownMinor = suppressionMinor || humanMinor || bridgeMinor;
    isStopped = bridgeStopped || humanStopped || suppressionStopped;
    isBanned = bridgeBanned || humanBanned || suppressionBanned;

    for (const hHash of allContactHashes) {
      const s = await input.store.getContactTouchpointStats(hHash, nowMs);
      daysSinceLastCold = Math.min(daysSinceLastCold, s.daysSinceLastCold);
      coldTouches30d += s.coldTouches30d;
      unansweredColdStreak = Math.max(unansweredColdStreak, s.unansweredColdStreak);
      opTouchesToday += s.opTouchesToday;
    }
  } catch {
    const interaction = await safeRecordBlockedInteraction("blocked_policy", verifiedCampaignId);
    return {
      allowed: false,
      reason: "contact_safety_lookup_failed",
      contactHash,
      risk,
      health,
      ...(interaction ? { interaction } : {}),
    };
  }

  const quiet = isLocalQuietHours(input.city, nowMs);
  const hygiene = evaluateContactHygiene({
    isStopped,
    isBanned,
    isKnownMinor,
    lockdown: effectiveLockdown,
    isCold,
    isQuietHours: quiet,
    daysSinceCold: daysSinceLastCold,
    coldTouches30d,
    unansweredCold: unansweredColdStreak,
    opTouchesToday,
  });

  const cooldownOk =
    hygiene.allowed && (!isCold || daysSinceLastCold >= spec.coldCooldownDays);
  const contactSafe = !isStopped && !isBanned && !isKnownMinor && !effectiveLockdown;

  const touchPolicy = evaluatePlatformTouchPolicy({
    sentToday: health.sentToday,
    effectiveDailyCap: health.effectiveDailyCap,
    reportRiskScore: risk.score,
    hasUnsolicitedUrl: risk.hasUnsolicitedUrl,
    requiresLinkFree: spec.requiresLinkFreeFirstTouch && isCold,
    contactSafe,
    cooldownAllowed: cooldownOk,
    channelSuspended: health.status === "suspended",
  });

  if (!touchPolicy.allowed || !risk.pass) {
    const outcome: PlatformInteractionOutcome =
      !risk.pass || risk.score > MAX_PLATFORM_REPORT_RISK ? "blocked_risk" : "blocked_policy";
    const interaction = await input.store.recordPlatformInteraction({
      campaignId: input.campaignId ?? null,
      platform: storedPlatform,
      channelAccountId: input.channelAccountId ?? null,
      contactHash,
      direction: "outbound",
      interactionKind: input.interactionKind,
      reportRiskScore: risk.score,
      outcome,
    });
    return {
      allowed: false,
      reason:
        (isKnownMinor && !bridgeMinor ? hygiene.reason : bridgeReason) ??
        (!hygiene.allowed ? hygiene.reason : touchPolicy.reason) ??
        "platform_touch_blocked",
      contactHash,
      risk,
      health,
      interaction,
    };
  }

  const isDryRun = input.dryRun !== false;
  let externalRef: string | null = null;
  if (!isDryRun) {
    if (input.identifierKind === "email" && input.gmailLocal) {
      const res = await input.gmailLocal.dispatch({
        to: input.contactIdentifier,
        subject: input.subject ?? `Quick note (${input.city.toUpperCase()})`,
        text: input.bodyText,
        mode: "send",
        campaignId: input.campaignId ?? undefined,
        city: input.city,
        isCold,
      });
      if (!res.ok) {
        const interaction = await input.store.recordPlatformInteraction({
          campaignId: input.campaignId ?? null,
          platform: storedPlatform,
          channelAccountId: input.channelAccountId ?? null,
          contactHash,
          direction: "outbound",
          interactionKind: input.interactionKind,
          reportRiskScore: risk.score,
          outcome: "blocked_policy",
        });
        return {
          allowed: false,
          reason: res.reason ?? res.error ?? "gmail_local_dispatch_failed",
          contactHash,
          risk,
          health,
          interaction,
        };
      }
      externalRef = res.externalRef ?? res.messageId ?? res.draftId ?? res.externalId ?? null;
    } else if (input.socialDispatch) {
      const normalizedKind = input.interactionKind.trim().toLowerCase();
      const isConnectionRequest =
        input.platform === "linkedin" &&
        (normalizedKind === "connection_note" ||
          normalizedKind === "connect" ||
          normalizedKind.includes("connection") ||
          normalizedKind.includes("invite"));
      const isDmTouch = !isConnectionRequest && normalizedKind.includes("dm");
      const action: "post" | "dm" | "connect" | "comment" = isConnectionRequest
        ? "connect"
        : isDmTouch
          ? "dm"
          : normalizedKind.includes("comment") || normalizedKind.includes("reply")
            ? "comment"
            : "post";
      const res = await input.socialDispatch({
        platform: input.platform,
        action,
        text: input.bodyText,
        title: input.subject,
        recipientHandle:
          input.platform === "linkedin" && normalizedHandle
            ? normalizedHandle
            : input.contactIdentifier,
        isDm: isDmTouch,
        isConnectionRequest,
        interactionKind: input.interactionKind,
        hasRecordedConsent: !isCold,
        campaignId: input.campaignId ?? null,
      });
      if (!res.ok) {
        const interaction = await input.store.recordPlatformInteraction({
          campaignId: input.campaignId ?? null,
          platform: storedPlatform,
          channelAccountId: input.channelAccountId ?? null,
          contactHash,
          direction: "outbound",
          interactionKind: input.interactionKind,
          reportRiskScore: risk.score,
          outcome: "blocked_policy",
        });
        return {
          allowed: false,
          reason: res.error ?? "platform_transport_dispatch_failed",
          contactHash,
          risk,
          health,
          interaction,
        };
      }
      externalRef = res.externalRef ?? null;
    } else {
      const interaction = await input.store.recordPlatformInteraction({
        campaignId: input.campaignId ?? null,
        platform: storedPlatform,
        channelAccountId: input.channelAccountId ?? null,
        contactHash,
        direction: "outbound",
        interactionKind: input.interactionKind,
        reportRiskScore: risk.score,
        outcome: "blocked_policy",
      });
      return {
        allowed: false,
        reason: "no_transport_configured_for_platform",
        contactHash,
        risk,
        health,
        interaction,
      };
    }
  }

  const interaction = await input.store.recordPlatformInteraction({
    campaignId: input.campaignId ?? null,
    platform: storedPlatform,
    channelAccountId: input.channelAccountId ?? null,
    contactHash,
    direction: "outbound",
    interactionKind: input.interactionKind,
    reportRiskScore: risk.score,
    outcome: isDryRun ? "dry_run" : "sent",
  });
  if (!isDryRun) {
    await input.store.recordContactTouchpoint({
      contactHash,
      campaignId: input.campaignId ?? null,
      surface: "platform",
      isCold,
      answered: false,
    });
  }

  return {
    allowed: true,
    contactHash,
    ...(externalRef ? { externalRef } : {}),
    risk,
    health,
    interaction,
  };
}
