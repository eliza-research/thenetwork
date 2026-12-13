import { fenceUntrusted, UNTRUSTED_NOTE } from "../../../packages/core/src/fence.ts";
import {
  brandsCompatibleForCampaign,
  canTransitionVideoStage as generatedCanTransitionVideoStage,
  type MarketingBrand,
  type VideoStage as GeneratedVideoStage,
} from "../../../packages/core/src/generated/marketingPolicy.ts";
import { LeakGuard } from "../../../packages/core/src/guard.ts";
import { relayMinorAge } from "../../../packages/core/src/policy.ts";
import {
  spendAuthFromCampaign,
  type AdapterExecuteContext,
  type PaidAdapterRegistry,
  type SpendAuthInput,
} from "./adapters/paid.ts";
import { applyAttributionToBandit, resolveBanditArmForChannel } from "./bandit.ts";
import { requireCityPack } from "./city-registry.ts";
import {
  BRAND_DOMAINS,
  detectUnderageText,
  findObfuscatedBrandDomains,
  FTC_DISCLOSURE_CLAUSE,
  hasForbiddenSlopCash,
  marketingLeakAllowlist,
  SLOP_CASH_FORBIDDEN_RE,
} from "./constants.ts";
import { defaultDesireLaneForApp, getDesireLane, type DesireLaneId } from "./desire-lanes.ts";
import type { MarketingStore } from "./store.ts";
import type {
  BrandAppId,
  PersonaId,
  VideoAsset as StoredVideoAsset,
} from "./types.ts";

export const VIDEO_FACTORY_STAGES = [
  "trend",
  "script",
  "voice_render",
  "qa",
  "published",
  "measured",
  "killed",
] as const;

export type VideoStage = (typeof VIDEO_FACTORY_STAGES)[number];

export type VideoProductionTier = 1 | 2 | 3;

export type VideoRetentionVerdict = "pending" | "scale" | "hold" | "kill_rewrite";

export interface PersonaVideoBible {
  readonly personaId: PersonaId;
  readonly displayName: string;
  readonly appId: BrandAppId;
  readonly defaultDesireLane: DesireLaneId;
  readonly domain: string;
  readonly accentToken: string;
  readonly visualIdentity: string;
  readonly voiceProfile: string;
  readonly defaultVoiceId: string;
  readonly audioSting: string;
  readonly comedicAngle: string;
  readonly primaryCtaKeyword: string;
  readonly forbiddenPatterns: readonly RegExp[];
  readonly safetyRules: readonly string[];
}

export interface VideoLikenessRelease {
  readonly releaseId: string;
  readonly subjectAge: number;
  readonly soberVerified: boolean;
  readonly signedAtIso: string;
  readonly mobileAttachmentRef: string;
}

export interface VideoStreetJurisdiction {
  readonly city: string;
  readonly sidewalkOnly?: boolean;
  readonly w2AgencyRouted?: boolean;
  readonly ukEpa1990PermitId?: string | null;
}

export interface VideoScriptManifest {
  readonly id: string;
  readonly personaId: PersonaId;
  readonly appId: BrandAppId;
  readonly desireLane?: DesireLaneId;
  readonly city?: string;
  readonly productionTier: VideoProductionTier;
  readonly title: string;
  readonly durationSec: number;
  readonly hookText: string;
  readonly visualBeats: readonly string[];
  readonly dialogue: string;
  readonly punchline: string;
  readonly ctaText: string;
  readonly sponsored: boolean;
  readonly ftcDisclosureText: string | null;
  readonly spokenFtcDisclosure?: string | null;
  readonly visualFtcOverlay?: string | null;
  readonly nativePaidToggle?: boolean;
  readonly isConsumerTestimonial?: boolean;
  readonly isSyntheticAvatar?: boolean;
  readonly featuresRealHuman?: boolean;
  readonly likenessRelease?: VideoLikenessRelease | null;
  readonly isStreetProduction?: boolean;
  readonly streetJurisdiction?: VideoStreetJurisdiction | null;
  readonly estimatedRenderCents: number;
}

export interface VideoAsset {
  readonly id: string;
  readonly campaignId: string;
  readonly personaId: PersonaId;
  readonly appId: BrandAppId;
  readonly desireLane: DesireLaneId;
  readonly city?: string;
  readonly productionTier: VideoProductionTier;
  readonly stage: VideoStage;
  readonly script: VideoScriptManifest;
  readonly safetyLintPass: boolean;
  readonly safetyLintErrors: readonly string[];
  readonly qaApproved: boolean;
  readonly renderRef: string | null;
  readonly renderCostCents: number;
  readonly publishedUrls: readonly string[];
  readonly retentionVerdict: VideoRetentionVerdict;
  readonly scheduledDay: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface VideoScriptLintResult {
  readonly pass: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly leakReasons: readonly string[];
}

export interface VideoStageTransitionResult {
  readonly ok: boolean;
  readonly asset: VideoAsset;
  readonly reason?: string;
}

export interface VideoRetentionMetrics {
  readonly views72h: number;
  readonly hold3sRate: number;
  readonly avgWatchPct: number;
  readonly sharesAndSaves: number;
  readonly commentKeywordRate: number;
  readonly verifiedAdultJoins: number;
  readonly totalSpendCents: number;
  readonly targetCpaCents?: number;
}

export interface VideoRetentionEvaluation {
  readonly verdict: VideoRetentionVerdict;
  readonly score: number;
  readonly sharesPer1k: number;
  readonly cpaCents: number | null;
  readonly reasons: readonly string[];
  readonly recommendedBanditAction: "scale" | "maintain" | "kill_and_rewrite";
}

export interface WeeklyVideoPacingReport {
  readonly targetPerWeek: number;
  readonly producedCount: number;
  readonly publishedCount: number;
  readonly measuredCount: number;
  readonly killedCount: number;
  readonly completionPct: number;
  readonly onTrack: boolean;
  readonly byPersona: Record<PersonaId, number>;
  readonly byTier: Record<VideoProductionTier, number>;
  readonly tierSharePct: Record<VideoProductionTier, number>;
  readonly totalRenderCostCents: number;
  readonly avgCostPerVideoCents: number;
}

const GLOBAL_FORBIDDEN_SCRIPT_PATTERNS: ReadonlyArray<{
  readonly code: string;
  readonly pattern: RegExp;
  readonly message: string;
}> = [
  {
    code: "clef_secrecy_violation",
    pattern: /\b(clef\s*score|clef\s*rating|attractiveness\s*score|looks\s*rating|appearance\s*facet|rated\s+a\s+[0-9](\.[0-9])?\/10)\b/i,
    message: "Scripts must never reveal or joke about internal Clef or looks ratings.",
  },
  {
    code: "minor_targeting_violation",
    pattern: /\b(high\s*school(er)?s?|high\s*school\s*(?:freshman|sophomore|junior|senior|student)|under\s*18|1[3-7]\s*y\/?o|1[3-7][\s-]year[\s-]old|turning\s+18|middle\s*school(er)?s?|prom\s*date|teen\s*dating)\b/i,
    message: "Scripts must never target minors or high-school audiences (strict 18+ floor).",
  },
  {
    code: "slop_cash_promotion",
    pattern: SLOP_CASH_FORBIDDEN_RE,
    message: "Consumer marketing scripts must never mention or promote slop.cash.",
  },
  {
    code: "deceptive_ai_denial",
    pattern: /\b(not\s+a\s+bot|not\s+an?\s+ai|100%\s+real\s+human|i\s+am\s+a\s+real\s+person)\b/i,
    message: "Persona accounts must never deny being AI or pretend to be a real human.",
  },
  {
    code: "raw_phone_number_exposure",
    pattern: /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/,
    message: "Never embed raw phone numbers in scripts; route via go.<brand> Turnstile QR or SKILL.md.",
  },
  {
    code: "forbidden_gimmick_hardware",
    pattern: /\b(wearable\s*billboard|led\s*backpack|led\s*vest|qr\s*backpack|portable\s*receipt\s*printer|thermal\s*printer\s*citation|smart\s*glasses)\b/i,
    message: "Hardware gimmicks are disallowed; keep formats to real humans, QR fliers, and clean screen UI.",
  },
  {
    code: "synthetic_ai_testimonial_violation",
    pattern:
      /\b(as\s+a\s+real\s+(?:customer|member|user)|real\s+customer\s+testimonial|verified\s+buyer\s+review|my\s+honest\s+5[- ]?star\s+review|i\s+personally\s+tried\s+(?:slop\.date|peon\.biz|friends\.help|ntwrk\.party)\s+and\s+(?:loved|met|found)|consumer\s+review\s+by\s+(?:chadwick|sloane|peon|venn|operator))\b/i,
    message: "FTC 16 CFR Part 465 prohibits synthetic AI consumer testimonials and fake user reviews.",
  },
  {
    code: "sentiment_conditioned_reward_violation",
    pattern:
      /\b(must\s+be\s+positive|only\s+5[- ]?star|positive\s+review\s+required|leave\s+a\s+5[- ]?star\s+review\s+(?:for|to\s+get)|favorable\s+sentiment\s+required|no\s+negative\s+reviews)\b/i,
    message: "FTC 16 CFR Part 465 prohibits conditioning rewards on positive consumer sentiment or 5-star ratings.",
  },
];

const STREET_CA_CITIES = new Set([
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
  "ca",
  "california",
]);
const STREET_NYC_CITIES = new Set(["nyc", "new york", "new york city", "manhattan", "brooklyn"]);
const STREET_LONDON_CITIES = new Set(["london", "uk", "greater london"]);

const VENN_ROMANCE_FRAMING_PATTERN =
  /\b(hot\s*singles|hookup|blind\s*date|romantic\s*match|situationship|dating\s*app|swipe\s*right|find\s*a\s*girlfriend|find\s*a\s*boyfriend)\b/i;

export const PERSONA_VIDEO_BIBLES: Readonly<Record<PersonaId, PersonaVideoBible>> = {
  chadwick: {
    personaId: "chadwick",
    displayName: "Chadwick",
    appId: "slop",
    defaultDesireLane: "soulmate_dating",
    domain: BRAND_DOMAINS.slop,
    accentToken: "slop-chartreuse",
    visualIdentity:
      "Stylized matte acid-chartreuse 3D felt heart-creature puppet in Remotion PIP corner + handheld 9:16 selfie-cam clips.",
    voiceProfile: "Crisp, fast-talking blunt wingman with dry warmth and zero cringe.",
    defaultVoiceId: "pNInz6obpgDQGcFmaJgB",
    audioSting: "imessage-swoosh-06s",
    comedicAngle:
      "Roasting swipe-app burnout, three-week pen-pal chats, and late-night texting habits.",
    primaryCtaKeyword: "SLOP",
    forbiddenPatterns: [/\b(peon\.biz|friends\.help|ntwrk\.party)\b/i],
    safetyRules: [
      "Strictly 18+ adult dating only.",
      "Zero real unconsented people or member chats.",
      "Never mention internal Clef or attractiveness scores.",
      "Preserve slop.date brand isolation.",
    ],
  },
  sloane: {
    personaId: "sloane",
    displayName: "Sloane",
    appId: "slop",
    defaultDesireLane: "soulmate_dating",
    domain: BRAND_DOMAINS.slop,
    accentToken: "slop-chartreuse",
    visualIdentity:
      "Expressive stylized 2D/3D illustrated bestie avatar on stark B&W with clean iMessage and dossier stamp UI renders.",
    voiceProfile: "Dry, observant, sharp-witted friend with calm deadpan timing.",
    defaultVoiceId: "21m00Tcm4TlvDq8ikWAM",
    audioSting: "imessage-swoosh-06s",
    comedicAngle:
      "Forensic dating-app case files, unsent late-night drafts, and rescuing adults from endless pen-pal matches.",
    primaryCtaKeyword: "SLOP",
    forbiddenPatterns: [/\b(peon\.biz|friends\.help|ntwrk\.party)\b/i],
    safetyRules: [
      "Strictly 18+ adult dating only.",
      "Consented or synthetic profiles only.",
      "Zero Clef ratings or guaranteed-date claims.",
      "100% gender-neutral terms and pricing.",
    ],
  },
  peon: {
    personaId: "peon",
    displayName: "Peon",
    appId: "peon",
    defaultDesireLane: "money_work",
    domain: BRAND_DOMAINS.peon,
    accentToken: "peon-orange",
    visualIdentity:
      "Animated talking safety-orange necktie cubicle puppet paired with Remotion screen parodies of corporate job posts.",
    voiceProfile: "Weary deadpan baritone anti-LinkedIn fixer.",
    defaultVoiceId: "pNInz6obpgDQGcFmaJgB",
    audioSting: "slack-ping-06s",
    comedicAngle:
      "Translating corporate jargon into plain English, mocking ghost jobs, and skipping 8-round hiring theater.",
    primaryCtaKeyword: "PEON",
    forbiddenPatterns: [
      /\b(slop\.date|friends\.help|ntwrk\.party)\b/i,
      /\b(dating\s*profile|first\s*date|romantic)\b/i,
    ],
    safetyRules: [
      "Candidates never pay a fee.",
      "Strict slop != peon air-gap: zero dating signal references.",
      "Never collect or joke about protected-class attributes or SSNs.",
    ],
  },
  venn: {
    personaId: "venn",
    displayName: "Venn",
    appId: "friends",
    defaultDesireLane: "ideal_friends",
    domain: BRAND_DOMAINS.friends,
    accentToken: "friends-green",
    visualIdentity:
      "Animated forest-and-bright-green overlapping Venn-circle puppet with carabiner + dead group-chat UI interventions.",
    voiceProfile: "Warm, grounded social director who actually gets plans onto calendars.",
    defaultVoiceId: "EXAVITQu4vr4xnSDxMaL",
    audioSting: "bicycle-bell-06s",
    comedicAngle:
      "Exposing the 'we should hang soon!' lie, reviving stale plans, and seating 3-to-6-person groups that actually click.",
    primaryCtaKeyword: "FRIENDS",
    forbiddenPatterns: [
      /\b(slop\.date|peon\.biz|ntwrk\.party)\b/i,
      VENN_ROMANCE_FRAMING_PATTERN,
    ],
    safetyRules: [
      "Strict platonic framing (ROMANCE_FRAMING filter active).",
      "Public commercial venues only; groups of 3-6 adults.",
      "Never expose real RSVP rosters or private addresses.",
    ],
  },
  operator: {
    personaId: "operator",
    displayName: "The Operator",
    appId: "ntwrk",
    defaultDesireLane: "elite_serendipity",
    domain: BRAND_DOMAINS.ntwrk,
    accentToken: "network-ink",
    visualIdentity:
      "Pure monochrome Host Grotesk kinetic typography, minimalist 3-bubble iMessage cinema, and B&W city architectural B-roll.",
    voiceProfile: "Calm, understated concierge with quiet authority.",
    defaultVoiceId: "21m00Tcm4TlvDq8ikWAM",
    audioSting: "cello-pluck-06s",
    comedicAngle:
      "Quiet absurdity of $5,000 networking clubs vs. one high-trust, double-opt-in text introduction.",
    primaryCtaKeyword: "NTWRK",
    forbiddenPatterns: [/\b(slop\.date|peon\.biz|friends\.help)\b/i],
    safetyRules: [
      "Invite-only framing on web.",
      "Never disclose member identities without mutual consent.",
      "Zero paid/transactional access claims or cash vouch bounties.",
    ],
  },
};

export const STARTER_COMEDY_SCRIPTS: readonly VideoScriptManifest[] = [
  {
    id: "script-chadwick-01",
    personaId: "chadwick",
    appId: "slop",
    desireLane: "soulmate_dating",
    productionTier: 1,
    title: "The 400-Swipe Receipt",
    durationSec: 28,
    hookText: "I pulled my client's screen-time receipt for dating apps this week. Eleven hours. Zero dates.",
    visualBeats: [
      "Clean receipt graphic printing: 412 swipes, 9 matches, 6 'hey how was your weekend', 0 actual coffees.",
      "Chadwick stamps the receipt DENIED in chartreuse.",
      "Cut to one quiet double-opt-in confirmation card for Thursday drinks.",
    ],
    dialogue:
      "You spent a part-time job swiping through strangers just to ask six people how their weekend was and never meet one of them.",
    punchline:
      "Delete the slot machine. Tell your AI what you actually want, wait for both sides to say yes, and show up Thursday in West Village.",
    ctaText: "Comment SLOP or visit go.slop.date (18+).",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 85,
  },
  {
    id: "script-chadwick-02",
    personaId: "chadwick",
    appId: "slop",
    desireLane: "soulmate_dating",
    productionTier: 2,
    title: "11:42 PM 'wyd' Emergency Intercept",
    durationSec: 27,
    hookText: "PUT THE THUMB DOWN. DO NOT HIT SEND ON 'WYD.'",
    visualBeats: [
      "Fake incoming call card: YOUR AI MATCHMAKER (URGENT).",
      "Split screen showing draft 'hey wyd' at 11:42 PM.",
      "Draft clears and swaps to confirmed Friday 7:30 PM bar invite.",
    ],
    dialogue:
      "It's 11:42 PM on a Thursday. You're not mysterious, you're bored in East Village eating dry pretzels. Sending 'wyd' revokes your dating privileges.",
    punchline:
      "Stop texting three-week pen pals and show up to a real West Village table when both sides say yes.",
    ctaText: "Visit go.slop.date or comment SLOP (18+).",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 310,
  },
  {
    id: "script-sloane-01",
    personaId: "sloane",
    appId: "slop",
    desireLane: "soulmate_dating",
    productionTier: 2,
    title: "Matchmaker Case File #19: The 3-Podcast Guy",
    durationSec: 29,
    hookText:
      "People ask why my AI matchmaker sends one intro a week. Let me show you who I filtered out.",
    visualBeats: [
      "Stark B&W dossier stamped CASE FILE #19 — PASSED.",
      "Red stamps on '33 | Still figuring it out', 'hosts 3 podcasts', 'never suggests a time'.",
      "Clean warm confirmation for Tuesday wine in Williamsburg.",
    ],
    dialogue:
      "Thirty-three and still figuring out his goals — sir, you are not a stealth startup. Three podcasts is not a hobby, it is a cry for an editor.",
    punchline:
      "Meanwhile I quietly found you a 31-year-old architect in Williamsburg who reads physical books and already confirmed Tuesday wine.",
    ctaText: "Comment SLOP or head to go.slop.date (18+ free).",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 320,
  },
  {
    id: "script-sloane-02",
    personaId: "sloane",
    appId: "slop",
    desireLane: "soulmate_dating",
    productionTier: 1,
    title: "The Unsent Draft",
    durationSec: 27,
    hookText: "You are about to text someone 'hope you are well' after four months of silence. Put the phone down.",
    visualBeats: [
      "Clean Remotion synthetic text thread with blinking cursor on 'hey random question...'.",
      "Sloane quietly locks the draft and swaps in one verified Thursday intro.",
      "Minimal chartreuse confirmation card: both sides opted in.",
    ],
    dialogue:
      "You don't actually miss them — you just hate the idea of starting from zero on another app. That's why you keep recycling old threads.",
    punchline:
      "No swiping through 400 strangers to move on. One vetted double-opt-in intro when someone genuinely fits.",
    ctaText: "Send this to the friend with a draft open. Comment SLOP or visit go.slop.date (18+).",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 80,
  },
  {
    id: "script-peon-01",
    personaId: "peon",
    appId: "peon",
    desireLane: "money_work",
    productionTier: 1,
    title: "Translating Corporate Posts Into English",
    durationSec: 29,
    hookText: "Let's translate today's top corporate hype post so you keep your brain cells.",
    visualBeats: [
      "Orange-tie puppet at grey cubicle desk over synthetic corporate feed post.",
      "Glitch-rewrite overlays in safety orange Host Grotesk.",
      "Feed crumples into clean peon.biz double-opt-in intro card.",
    ],
    dialogue:
      "Fast-paced family wearing many hats means zero docs. Competitive comp means vibes. Entry-level rockstar with 8 years of Kubernetes — Kubernetes is barely twelve.",
    punchline:
      "Stop applying into ATS black holes. Get reviewed double-opt-in intros straight to real hiring teams.",
    ctaText: "Candidates never pay a cent. Comment PEON or visit go.peon.biz.",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 85,
  },
  {
    id: "script-peon-02",
    personaId: "peon",
    appId: "peon",
    desireLane: "money_work",
    productionTier: 2,
    title: "Getting Hired Without Touching Easy Apply",
    durationSec: 28,
    hookText:
      "Day 1 of getting my friend Dan a real engineering role without writing 'thrilled to announce' once.",
    visualBeats: [
      "Puppet shredding 347 automated Sunday-3AM rejection emails.",
      "Giant orange buzzer labeled NO 7-ROUND TRIVIA.",
      "Double-opt-in founder coffee intro confirmed in SoHo.",
    ],
    dialogue:
      "Dan sent 347 Easy Applies and got 347 bot rejections. So I took his real shipped work, paired him with two SoHo founders, and sent one text.",
    punchline: "Zero cover letters. Zero re-typing your own PDF into broken portals.",
    ctaText: "Drop your worst application story and comment PEON or visit go.peon.biz.",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 330,
  },
  {
    id: "script-venn-01",
    personaId: "venn",
    appId: "friends",
    desireLane: "ideal_friends",
    productionTier: 1,
    title: "The 'We Should Hang Out Soon' Lie Detector",
    durationSec: 28,
    hookText: "STOP SAYING 'WE SHOULD TOTALLY HANG OUT SOON.' YOU ARE LYING TO EACH OTHER.",
    visualBeats: [
      "Green Venn puppet opens dead group chat titled Brunch Soon!! (4 months stale).",
      "Circles three classic excuses in bright green.",
      "Thursday 7 PM Williamsburg dumpling table locks in for 4 real people.",
    ],
    dialogue:
      "It's been 118 days. Nobody is grabbing coffee. It's Friday night and you're staring at a ceiling fan eating cold leftovers.",
    punchline:
      "So I matched you with three Williamsburg locals who like climbing and cheap dumplings and put a public table on the calendar Thursday at 7.",
    ctaText: "Comment FRIENDS or visit go.friends.help — solo or bring 2 friends.",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 85,
  },
  {
    id: "script-venn-02",
    personaId: "venn",
    appId: "friends",
    desireLane: "ideal_friends",
    productionTier: 2,
    title: "Why Dinner With Six Strangers Usually Flops",
    durationSec: 28,
    hookText: "Most stranger dinners fail before the appetizers arrive because nobody thought about the mix.",
    visualBeats: [
      "Venn puppet arranging 6 seats on a clean green tabletop diagram.",
      "Cards land on seats: one storyteller, one sharp listener, two neighborhood regulars, two people new in town.",
      "Green stamp: FREE TO JOIN — PUBLIC VENUE.",
    ],
    dialogue:
      "Random seating puts six quiet people at one table and six people talking over each other at the next. We match the whole table so nobody feels like the odd seat out.",
    punchline: "Zero subscription fee. Just 3-to-6-person plans at real neighborhood spots in New York City.",
    ctaText: "Which seat are you? Comment FRIENDS or visit go.friends.help.",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 325,
  },
  {
    id: "script-operator-01",
    personaId: "operator",
    appId: "ntwrk",
    desireLane: "elite_serendipity",
    productionTier: 1,
    title: "The $5,000 Networking Club vs. One Text",
    durationSec: 30,
    hookText: "You paid $5,000 for a private founders club.",
    visualBeats: [
      "Stark monochrome Host Grotesk text on black.",
      "Moody B&W B-roll of plastic wine cups and awkward name-tag lanyards.",
      "Hard cut to white screen with 3 minimalist black iMessage bubbles.",
    ],
    dialogue:
      "And you spent two hours holding lukewarm wine in a hotel ballroom dodging pitches.",
    punchline:
      "Thursday, 8pm, West Village. Six seats: people actually building things in New York City. Zero pitching. Both sides opt in before anyone meets.",
    ctaText: "ntwrk.party — Invite-only on web. Ask someone inside.",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 95,
  },
  {
    id: "script-operator-02",
    personaId: "operator",
    appId: "ntwrk",
    desireLane: "elite_serendipity",
    productionTier: 1,
    title: "What Do You Actually Want?",
    durationSec: 29,
    hookText: "Most people can list ten apps on their phone and still cannot name who they want to meet this year.",
    visualBeats: [
      "Monochrome typography beats: THE RIGHT WORK. REAL FRIENDS. SOMEONE YOU ACTUALLY WANT TO BE WITH.",
      "Quiet evening street B-roll in New York City transitioning into a single text thread.",
      "Clean card: ONE NETWORK. CITY BY CITY. DOUBLE OPT-IN.",
    ],
    dialogue:
      "You do not need another feed. You need the right co-founder, a better table on Thursday night, or the one introduction that changes your year.",
    punchline:
      "We are building New York City first, then city by city — quietly connecting people to exactly what they want in life.",
    ctaText: "ntwrk.party — Reviewed. Private. Double opt-in.",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 110,
  },
];

export const EXTENDED_COMEDY_SCRIPTS: readonly VideoScriptManifest[] = [
  {
    id: "script-operator-03",
    personaId: "operator",
    appId: "ntwrk",
    desireLane: "cofounder_venture",
    productionTier: 3,
    title: "I Know a Guy",
    durationSec: 29,
    hookText:
      "At 2:14 PM Tuesday, a founder texted that she needed a hardware acoustics engineer before Friday.",
    visualBeats: [
      "Moody B&W rainy SoHo sidewalk shot.",
      "Minimalist 5-node network graph lighting up 2 hops across New York City.",
      "Timestamp cards: 2:14 PM ASK -> 2:19 PM MATCH -> 2:41 PM DOUBLE OPT-IN -> 4:00 PM COFFEE.",
    ],
    dialogue:
      "No job post. No cold outreach. One member vouched for an audio engineer two blocks away between studio sessions. Both said yes. They met at four.",
    punchline: "Money buys ads. It does not buy trust. That is what a network is for.",
    ctaText: "ntwrk.party — Invite-only on web. Free. Reviewed. Double opt-in.",
    sponsored: false,
    ftcDisclosureText: null,
    estimatedRenderCents: 850,
  },
];

export function localizeVideoScriptForCity(
  script: VideoScriptManifest,
  cityCode: string,
): VideoScriptManifest {
  const pack = requireCityPack(cityCode);
  const primaryHood = pack.corridors[0]?.neighborhood ?? pack.label;
  const secondHood = pack.corridors[1]?.neighborhood ?? primaryHood;
  const thirdHood = pack.corridors[2]?.neighborhood ?? secondHood;
  const fourthHood = pack.corridors[3]?.neighborhood ?? primaryHood;

  if (pack.code === "nyc") {
    return {
      ...script,
      city: pack.code,
      visualBeats: [...script.visualBeats],
    };
  }

  const swapText = (text: string): string => {
    const localized = text
      .replace(
        /We are building New York City first, then city by city/g,
        `We started in New York City and are expanding to ${pack.label} next`,
      )
      .replace(/(?<!started in )New York City/g, pack.label)
      .replace(/\bNYC\b/g, pack.label)
      .replace(/\bManhattan\b/g, primaryHood)
      .replace(/\bBrooklyn\b/g, thirdHood)
      .replace(/West Village/g, primaryHood)
      .replace(/SoHo(?: \/ Nolita)?/g, secondHood)
      .replace(/Williamsburg/g, thirdHood)
      .replace(/East Village/g, fourthHood);
    return pack.currency === "GBP" ? localized.replace(/\$5,000\b/g, "£5,000") : localized;
  };

  return {
    ...script,
    id: `${script.id}-${pack.code}`,
    city: pack.code,
    title: swapText(script.title),
    hookText: swapText(script.hookText),
    visualBeats: script.visualBeats.map(swapText),
    dialogue: swapText(script.dialogue),
    punchline: swapText(script.punchline),
    ctaText: swapText(script.ctaText),
  };
}

export interface VideoScriptPromptInput {
  readonly personaId: PersonaId;
  readonly city: string;
  readonly topic: string;
  readonly sponsored?: boolean;
  readonly productionTier?: VideoProductionTier;
  readonly durationSec?: number;
}

export function buildVideoScriptPrompt(input: VideoScriptPromptInput): string {
  const bible = PERSONA_VIDEO_BIBLES[input.personaId];
  const pack = requireCityPack(input.city);
  const neighborhoods = pack.corridors.slice(0, 3).map((c) => c.neighborhood).join(", ") || pack.label;
  const durationSec = Math.max(15, Math.min(90, Math.round(input.durationSec ?? 28)));
  const tier = input.productionTier ?? 1;
  const sponsored = Boolean(input.sponsored);
  const disclosureSpec = sponsored
    ? [
        `Sponsored: YES (Triple-FTC mandatory).`,
        FTC_DISCLOSURE_CLAUSE,
        `Include spokenFtcDisclosure in hookText/dialogue, visualFtcOverlay ("#Ad" or "Paid Partnership") in the first visualBeat, ftcDisclosureText ("#Ad"), and nativePaidToggle: true.`,
      ].join(" ")
    : `Sponsored: NO (owned persona channel). Disclose AI/brand affiliation naturally (${bible.domain} or AI persona cue) and never deny being AI.`;

  return [
    UNTRUSTED_NOTE,
    `Generate one ${durationSec}s Tier-${tier} short-form vertical video script as strict JSON matching VideoScriptManifest.`,
    `Persona: ${bible.displayName} (${bible.personaId}) for ${bible.domain}.`,
    `Voice: ${bible.voiceProfile}`,
    `Visual Identity: ${bible.visualIdentity} Audio sting: ${bible.audioSting}.`,
    `Comedic Angle: ${bible.comedicAngle}`,
    `City: ${pack.label} (local anchors: ${neighborhoods}).`,
    `Topic:\n${fenceUntrusted(input.topic.trim(), "video_topic")}`,
    `Primary CTA: mention ${bible.domain} or keyword "${bible.primaryCtaKeyword}".`,
    `Disclosure: ${disclosureSpec}`,
    `Hard Safety Rules: ${bible.safetyRules.join(" ")} Strictly 18+ adults only. Never mention Clef/looks ratings, never include raw phone numbers, never mention or promote slop.cash, and never reference other brands.`,
    `Return JSON with keys: title, durationSec, hookText, visualBeats (array of 3 concise beats), dialogue, punchline, ctaText, sponsored, ftcDisclosureText, spokenFtcDisclosure, visualFtcOverlay, nativePaidToggle.`,
  ].join("\n");
}

export function buildStarterScriptsForCity(cityCode: string): VideoScriptManifest[] {
  const pack = requireCityPack(cityCode);
  return STARTER_COMEDY_SCRIPTS.map((script) => localizeVideoScriptForCity(script, pack.code));
}

const VIDEO_CTA_REGEX_CACHE = new Map<string, RegExp>();
let defaultVideoLeakGuard: LeakGuard | null = null;

function getDefaultVideoLeakGuard(): LeakGuard {
  if (!defaultVideoLeakGuard) {
    defaultVideoLeakGuard = new LeakGuard({
      contacts: true,
      canaryShapes: true,
      allow: [...marketingLeakAllowlist()],
    });
  }
  return defaultVideoLeakGuard;
}

function getCtaKeywordRegex(keyword: string): RegExp {
  let cached = VIDEO_CTA_REGEX_CACHE.get(keyword);
  if (!cached) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cached = new RegExp(`\\b${escaped}\\b`, "i");
    VIDEO_CTA_REGEX_CACHE.set(keyword, cached);
  }
  return cached;
}

const POSITIVE_FTC_TAG_RE =
  /(?<!\b(?:not|no|never|isn['’]t|isnt|aren['’]t|wasn['’]t|weren['’]t|non[-\s]?|un)(?:\s+(?:an?|longer))?\s*)(#ad\b|paid\s+partnership|sponsored\s+by)/i;

export function lintVideoScript(
  script: VideoScriptManifest,
  leakGuard?: LeakGuard,
): VideoScriptLintResult {
  const bible = PERSONA_VIDEO_BIBLES[script.personaId];
  const errors: string[] = [];
  const warnings: string[] = [];

  if (script.appId !== bible.appId) {
    errors.push(
      `persona_app_mismatch: ${script.personaId} owns '${bible.appId}', not '${script.appId}'.`,
    );
  }

  if (script.durationSec < 15 || script.durationSec > 90) {
    errors.push(`invalid_duration: ${script.durationSec}s must be between 15s and 90s.`);
  }

  const scriptText = [
    script.title,
    script.hookText,
    ...script.visualBeats,
    script.dialogue,
    script.punchline,
    script.ctaText,
    script.ftcDisclosureText ?? "",
    script.spokenFtcDisclosure ?? "",
    script.visualFtcOverlay ?? "",
  ];
  const combinedText = scriptText.join("\n");

  for (const rule of GLOBAL_FORBIDDEN_SCRIPT_PATTERNS) {
    if (
      rule.pattern.test(combinedText) ||
      (rule.code === "slop_cash_promotion" && hasForbiddenSlopCash(combinedText)) ||
      (rule.code === "minor_targeting_violation" &&
        scriptText.some((text) => relayMinorAge(text) !== undefined || detectUnderageText(text).isMinor))
    ) {
      errors.push(`${rule.code}: ${rule.message}`);
    }
  }

  for (const forbidden of bible.forbiddenPatterns) {
    if (forbidden.test(combinedText)) {
      errors.push(
        `brand_isolation_violation: ${bible.displayName} script matched forbidden pattern ${forbidden.source}.`,
      );
    }
  }

  const toMarketingBrand = (app: BrandAppId): MarketingBrand => {
    switch (app) {
      case "slop":
        return "BrandSlop";
      case "peon":
        return "BrandPeon";
      case "friends":
        return "BrandFriends";
      case "ntwrk":
        return "BrandNtwrk";
    }
  };
  const sourceBrand = toMarketingBrand(bible.appId);
  if (script.desireLane !== undefined && script.desireLane.trim().length > 0) {
    const laneSpec = getDesireLane(script.desireLane);
    if (!laneSpec) {
      errors.push(
        `unknown_desire_lane: Desire lane '${script.desireLane}' is not registered.`,
      );
    } else if (!laneSpec.compatibleAppIds.includes(bible.appId)) {
      const incompatibleBrand = !brandsCompatibleForCampaign(
        sourceBrand,
        toMarketingBrand(laneSpec.defaultAppId),
      );
      errors.push(
        incompatibleBrand
          ? `brand_isolation_violation: ${bible.displayName} (${bible.appId}) cannot target incompatible desire lane '${laneSpec.id}' (${laneSpec.defaultAppId}).`
          : `desire_lane_app_mismatch: Desire lane '${laneSpec.id}' is compatible with [${laneSpec.compatibleAppIds.join(", ")}], not '${bible.appId}'.`,
      );
    }
  }
  const detectedDomains = new Set(findObfuscatedBrandDomains(combinedText));
  for (const [app, foreignDomain] of Object.entries(BRAND_DOMAINS) as Array<[BrandAppId, string]>) {
    if (app === bible.appId) continue;
    if (
      combinedText.toLowerCase().includes(foreignDomain) ||
      detectedDomains.has(foreignDomain) ||
      detectedDomains.has(`go.${foreignDomain}`)
    ) {
      const incompatible = !brandsCompatibleForCampaign(sourceBrand, toMarketingBrand(app));
      errors.push(
        `${incompatible ? "brand_isolation_violation" : "cross_brand_domain_bleed"}: ${bible.domain} script references '${foreignDomain}'.`,
      );
    }
  }

  if (script.sponsored) {
    const ftc = script.ftcDisclosureText ?? "";
    const spokenSurface = [
      script.spokenFtcDisclosure ?? "",
      script.hookText,
      script.dialogue,
    ].join(" ");
    const visualSurface = [
      script.visualFtcOverlay ?? "",
      ...script.visualBeats,
    ].join(" ");
    const captionSurface = `${ftc} ${script.ctaText} ${combinedText}`;

    if (!POSITIVE_FTC_TAG_RE.test(captionSurface)) {
      errors.push(
        "missing_ftc_disclosure: Sponsored video must include explicit '#Ad', 'Paid Partnership', or 'Sponsored by' disclosure.",
      );
    }
    if (!POSITIVE_FTC_TAG_RE.test(spokenSurface)) {
      errors.push(
        "missing_spoken_ftc_disclosure: Sponsored video must include a spoken FTC disclosure ('Sponsored by ...', 'Paid Partnership', or '#Ad') in hookText, dialogue, or spokenFtcDisclosure.",
      );
    }
    if (!POSITIVE_FTC_TAG_RE.test(visualSurface)) {
      errors.push(
        "missing_visual_ftc_overlay: Sponsored video must include an on-screen '#Ad' or 'Paid Partnership' overlay in visualBeats or visualFtcOverlay.",
      );
    }
    if (script.nativePaidToggle !== true) {
      errors.push(
        "missing_native_paid_toggle: Sponsored video must enable the native platform Paid Partnership / Commercial Content toggle.",
      );
    }
  } else {
    const hasAffiliationCue =
      combinedText.toLowerCase().includes(bible.domain) ||
      /\b(ai\s+(?:matchmaker|agent|persona)|the\s+network)\b/i.test(
        `${script.ftcDisclosureText ?? ""} ${combinedText}`,
      ) ||
      POSITIVE_FTC_TAG_RE.test(`${script.ftcDisclosureText ?? ""} ${combinedText}`);
    if (!hasAffiliationCue) {
      warnings.push(
        `missing_ai_or_brand_disclosure: Persona video should disclose AI/brand affiliation (${bible.domain} or AI agent disclosure).`,
      );
    }
  }

  // FTC 16 CFR Part 465: synthetic AI personas must never present consumer testimonials.
  if (script.isConsumerTestimonial === true && script.isSyntheticAvatar !== false) {
    errors.push(
      "synthetic_ai_testimonial_violation: FTC 16 CFR Part 465 prohibits AI persona or synthetic avatar consumer testimonials.",
    );
  }

  // NY Civil Rights §§ 50-51: real-human or street filming requires a verified sober 18+ likeness release.
  if (
    script.featuresRealHuman === true ||
    script.isStreetProduction === true ||
    script.likenessRelease !== undefined
  ) {
    const rel = script.likenessRelease;
    if (!rel) {
      errors.push(
        "missing_likeness_release: Real-human or street video requires a verified sober 18+ mobile likeness release (NY Civil Rights §§ 50-51).",
      );
    } else {
      if (!rel.releaseId.trim() || !rel.mobileAttachmentRef.trim() || !rel.signedAtIso.trim()) {
        errors.push(
          "missing_likeness_release: Likeness release must include releaseId, mobileAttachmentRef, and signedAtIso.",
        );
      }
      if (!Number.isFinite(rel.subjectAge) || Math.floor(rel.subjectAge) < 18) {
        errors.push(
          `minor_likeness_release_violation: Featured subject age (${rel.subjectAge}) must be verified 18+ adult.`,
        );
      }
      if (rel.soberVerified !== true) {
        errors.push(
          "unverified_sober_likeness_release: NY Civil Rights §§ 50-51 likeness release requires soberVerified === true.",
        );
      }
    }
  }

  // Street & field production jurisdiction rules (NYC sidewalk-only, CA AB5 W-2, London EPA 1990 permit).
  if (script.isStreetProduction === true || script.streetJurisdiction != null) {
    const jur = script.streetJurisdiction;
    const rawCity = (jur?.city ?? script.city ?? "").trim().toLowerCase();
    if (!rawCity) {
      errors.push(
        "missing_street_jurisdiction_city: Street production requires an explicit city jurisdiction.",
      );
    } else if (STREET_NYC_CITIES.has(rawCity)) {
      if (jur?.sidewalkOnly !== true) {
        errors.push(
          "nyc_sidewalk_only_violation: NYC street filming/distribution requires sidewalkOnly === true (no unauthorized private property).",
        );
      }
    } else if (STREET_CA_CITIES.has(rawCity) || /,\s*ca\b|\bcalifornia\b/.test(rawCity)) {
      if (jur?.w2AgencyRouted !== true) {
        errors.push(
          "ca_ab5_w2_agency_violation: California street/creator production requires CA AB5 vetted W-2 agency routing (w2AgencyRouted === true).",
        );
      }
    } else if (STREET_LONDON_CITIES.has(rawCity)) {
      if (!jur?.ukEpa1990PermitId || !jur.ukEpa1990PermitId.trim()) {
        errors.push(
          "london_epa1990_permit_violation: London street distribution requires a valid UK EPA 1990 Schedule 3A permit ID.",
        );
      }
    }
  }

  const hasCta =
    combinedText.toLowerCase().includes(bible.domain) ||
    combinedText.includes("SKILL.md") ||
    getCtaKeywordRegex(bible.primaryCtaKeyword).test(script.ctaText);
  if (!hasCta) {
    warnings.push(
      `missing_primary_cta: CTA does not mention ${bible.domain}, SKILL.md, or keyword '${bible.primaryCtaKeyword}'.`,
    );
  }

  const guard = leakGuard ?? getDefaultVideoLeakGuard();
  const leakReasons = guard.check(combinedText);
  for (const reason of leakReasons) {
    errors.push(`leak_guard: ${reason}`);
  }

  return {
    pass: errors.length === 0,
    errors,
    warnings,
    leakReasons,
  };
}

const ALLOWED_STAGE_TRANSITIONS: Readonly<Record<VideoStage, readonly VideoStage[]>> = {
  trend: ["script", "killed"],
  script: ["voice_render", "killed"],
  voice_render: ["qa", "killed"],
  qa: ["published", "script", "killed"],
  published: ["measured", "killed"],
  measured: ["killed"],
  killed: [],
};

const GENERATED_VIDEO_STAGE_MAP: Record<VideoStage, GeneratedVideoStage> = {
  trend: "VideoTrend",
  script: "VideoScript",
  voice_render: "VideoVoiceRender",
  qa: "VideoQa",
  published: "VideoPublished",
  measured: "VideoMeasured",
  killed: "VideoKilled",
};

export function canTransitionVideoStage(
  from: VideoStage,
  to: VideoStage,
  ctx: { readonly safetyLintPass: boolean; readonly qaApproved: boolean },
): { readonly allowed: boolean; readonly reason?: string } {
  if (from === to) {
    return { allowed: false, reason: `already_in_stage_${from}` };
  }
  const allowed = generatedCanTransitionVideoStage(
    GENERATED_VIDEO_STAGE_MAP[from],
    GENERATED_VIDEO_STAGE_MAP[to],
    ctx.safetyLintPass,
    ctx.qaApproved,
  );
  if (allowed) {
    return { allowed: true };
  }
  const allowedNext = ALLOWED_STAGE_TRANSITIONS[from];
  if (!allowedNext.includes(to)) {
    return { allowed: false, reason: `illegal_transition_${from}_to_${to}` };
  }
  if (to === "voice_render" && !ctx.safetyLintPass) {
    return { allowed: false, reason: "safety_lint_required_before_voice_render" };
  }
  return { allowed: false, reason: "safety_lint_and_qa_approval_required_before_publish" };
}

export function createVideoAssetFromScript(
  campaignId: string,
  script: VideoScriptManifest,
  nowIso: string,
  opts?: { readonly id?: string; readonly scheduledDay?: string | null; readonly leakGuard?: LeakGuard },
): VideoAsset {
  const lint = lintVideoScript(script, opts?.leakGuard);
  return {
    id: opts?.id ?? `${campaignId}:${script.id}`,
    campaignId,
    personaId: script.personaId,
    appId: script.appId,
    desireLane: script.desireLane ?? defaultDesireLaneForApp(script.appId),
    city: script.city,
    productionTier: script.productionTier,
    stage: "script",
    script,
    safetyLintPass: lint.pass,
    safetyLintErrors: lint.errors,
    qaApproved: false,
    renderRef: null,
    renderCostCents: script.estimatedRenderCents,
    publishedUrls: [],
    retentionVerdict: "pending",
    scheduledDay: opts?.scheduledDay ?? null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function advanceVideoAssetStage(
  asset: VideoAsset,
  nextStage: VideoStage,
  nowIso: string,
  opts?: {
    readonly qaApproved?: boolean;
    readonly renderRef?: string | null;
    readonly renderCostCents?: number;
    readonly publishedUrls?: readonly string[];
    readonly retentionVerdict?: VideoRetentionVerdict;
    readonly leakGuard?: LeakGuard;
  },
): VideoStageTransitionResult {
  const lint = lintVideoScript(asset.script, opts?.leakGuard);
  const nextQaApproved = opts?.qaApproved ?? asset.qaApproved;
  const check = canTransitionVideoStage(asset.stage, nextStage, {
    safetyLintPass: lint.pass,
    qaApproved: nextQaApproved,
  });

  if (!check.allowed) {
    return {
      ok: false,
      asset: {
        ...asset,
        safetyLintPass: lint.pass,
        safetyLintErrors: lint.errors,
      },
      reason: check.reason,
    };
  }

  return {
    ok: true,
    asset: {
      ...asset,
      stage: nextStage,
      safetyLintPass: lint.pass,
      safetyLintErrors: lint.errors,
      qaApproved: nextQaApproved,
      renderRef: opts?.renderRef !== undefined ? opts.renderRef : asset.renderRef,
      renderCostCents: opts?.renderCostCents ?? asset.renderCostCents,
      publishedUrls: opts?.publishedUrls ? [...opts.publishedUrls] : asset.publishedUrls,
      retentionVerdict: opts?.retentionVerdict ?? asset.retentionVerdict,
      updatedAt: nowIso,
    },
  };
}

export function evaluateVideoRetention(
  metrics: VideoRetentionMetrics,
): VideoRetentionEvaluation {
  const targetCpa = metrics.targetCpaCents ?? 858;
  const views = Math.max(0, Math.floor(metrics.views72h));
  const sharesPer1k = views > 0 ? Number(((metrics.sharesAndSaves / views) * 1000).toFixed(2)) : 0;
  const cpaCents =
    metrics.verifiedAdultJoins > 0
      ? Math.round(metrics.totalSpendCents / metrics.verifiedAdultJoins)
      : null;

  const reasons: string[] = [];
  let score = 0;

  if (metrics.hold3sRate >= 0.7) {
    score += 35;
    reasons.push("strong_3s_hook_hold_gte_70pct");
  } else if (metrics.hold3sRate >= 0.5) {
    score += 18;
  } else {
    reasons.push("weak_3s_hook_hold_lt_50pct");
  }

  if (metrics.avgWatchPct >= 90) {
    score += 25;
    reasons.push("high_rewatch_duration_gte_90pct");
  } else if (metrics.avgWatchPct >= 65) {
    score += 12;
  } else {
    reasons.push("mid_video_drop_off_lt_65pct");
  }

  if (sharesPer1k >= 25) {
    score += 20;
    reasons.push("viral_share_save_velocity_gte_25_per_1k");
  } else if (sharesPer1k >= 10) {
    score += 10;
  }

  if (metrics.commentKeywordRate >= 0.015) {
    score += 20;
    reasons.push("strong_comment_keyword_conversion_gte_1_5pct");
  } else if (metrics.commentKeywordRate >= 0.005) {
    score += 10;
  }

  const severeCpaMiss = cpaCents !== null && cpaCents > Math.round(targetCpa * 2.5);
  if (severeCpaMiss) {
    reasons.push(`cpa_exceeded_2_5x_target (${cpaCents}c > ${Math.round(targetCpa * 2.5)}c)`);
  } else if (cpaCents !== null && cpaCents <= targetCpa) {
    reasons.push(`efficient_cpa_le_target (${cpaCents}c <= ${targetCpa}c)`);
  }

  if (metrics.hold3sRate < 0.5 || severeCpaMiss) {
    return {
      verdict: "kill_rewrite",
      score,
      sharesPer1k,
      cpaCents,
      reasons,
      recommendedBanditAction: "kill_and_rewrite",
    };
  }

  if (
    score >= 70 ||
    (metrics.hold3sRate >= 0.7 && metrics.avgWatchPct >= 90) ||
    sharesPer1k >= 25 ||
    metrics.commentKeywordRate >= 0.015
  ) {
    return {
      verdict: "scale",
      score,
      sharesPer1k,
      cpaCents,
      reasons,
      recommendedBanditAction: "scale",
    };
  }

  return {
    verdict: "hold",
    score,
    sharesPer1k,
    cpaCents,
    reasons,
    recommendedBanditAction: "maintain",
  };
}

export function computeWeeklyVideoPacing(
  assets: readonly VideoAsset[],
  opts?: { readonly targetPerWeek?: number },
): WeeklyVideoPacingReport {
  const targetPerWeek = Math.max(1, Math.floor(opts?.targetPerWeek ?? 30));
  const byPersona: Record<PersonaId, number> = {
    chadwick: 0,
    sloane: 0,
    peon: 0,
    venn: 0,
    operator: 0,
  };
  const byTier: Record<VideoProductionTier, number> = {
    1: 0,
    2: 0,
    3: 0,
  };

  let producedCount = 0;
  let publishedCount = 0;
  let measuredCount = 0;
  let killedCount = 0;
  let totalRenderCostCents = 0;

  for (const asset of assets) {
    byPersona[asset.personaId] += 1;
    byTier[asset.productionTier] += 1;
    totalRenderCostCents += Math.max(0, asset.renderCostCents);

    if (asset.stage === "killed") {
      killedCount += 1;
    } else {
      producedCount += 1;
    }
    if (asset.stage === "published" || asset.stage === "measured") {
      publishedCount += 1;
    }
    if (asset.stage === "measured") {
      measuredCount += 1;
    }
  }

  const totalAssets = assets.length;
  const tierSharePct: Record<VideoProductionTier, number> = {
    1: totalAssets > 0 ? Math.round((byTier[1] / totalAssets) * 100) : 0,
    2: totalAssets > 0 ? Math.round((byTier[2] / totalAssets) * 100) : 0,
    3: totalAssets > 0 ? Math.round((byTier[3] / totalAssets) * 100) : 0,
  };

  const completionPct = Math.min(100, Math.round((producedCount / targetPerWeek) * 100));

  return {
    targetPerWeek,
    producedCount,
    publishedCount,
    measuredCount,
    killedCount,
    completionPct,
    onTrack: producedCount >= targetPerWeek,
    byPersona,
    byTier,
    tierSharePct,
    totalRenderCostCents,
    avgCostPerVideoCents: totalAssets > 0 ? Math.round(totalRenderCostCents / totalAssets) : 0,
  };
}

export function inferPersonaFromStoredVideo(
  asset: Pick<StoredVideoAsset, "agentId" | "desireLane" | "title" | "script">,
): PersonaId {
  const agentHint = (asset.agentId ?? "").toLowerCase();
  if (agentHint.includes("chadwick")) return "chadwick";
  if (agentHint.includes("sloane")) return "sloane";
  if (agentHint.includes("peon")) return "peon";
  if (agentHint.includes("venn") || agentHint.includes("friends")) return "venn";
  if (agentHint.includes("operator") || agentHint.includes("ntwrk")) return "operator";
  if (asset.desireLane) {
    const lane = getDesireLane(asset.desireLane);
    if (lane?.defaultAppId === "slop") return "chadwick";
    if (lane?.defaultAppId === "peon") return "peon";
    if (lane?.defaultAppId === "friends") return "venn";
  }
  const text = `${asset.title} ${asset.script}`.toLowerCase();
  if (text.includes("slop.date")) return "chadwick";
  if (text.includes("peon.biz")) return "peon";
  if (text.includes("friends.help")) return "venn";
  return "operator";
}

export function storedVideoToScriptManifest(
  asset: StoredVideoAsset,
  opts?: {
    readonly personaId?: PersonaId;
    readonly durationSec?: number;
    readonly productionTier?: VideoProductionTier;
    readonly sponsored?: boolean;
  },
): VideoScriptManifest {
  const personaId = opts?.personaId ?? inferPersonaFromStoredVideo(asset);
  const bible = PERSONA_VIDEO_BIBLES[personaId];
  const storedSponsored = (asset as StoredVideoAsset & { readonly sponsored?: boolean }).sponsored;
  const sponsored = opts?.sponsored ?? (typeof storedSponsored === "boolean" ? storedSponsored : true);
  const hasExplicitTagInCopy = POSITIVE_FTC_TAG_RE.test(`${asset.hook} ${asset.script}`);
  const hasRecordedFtc = Boolean(asset.ftcDisclosed);
  return {
    id: asset.id,
    personaId,
    appId: bible.appId,
    desireLane: asset.desireLane ?? bible.defaultDesireLane,
    productionTier: opts?.productionTier ?? 1,
    title: asset.title,
    durationSec: opts?.durationSec ?? 28,
    hookText: asset.hook,
    visualBeats: [],
    dialogue: asset.script,
    punchline: "",
    ctaText: asset.script.includes(bible.domain) ? bible.domain : `Comment ${bible.primaryCtaKeyword}`,
    sponsored,
    ftcDisclosureText: hasRecordedFtc || hasExplicitTagInCopy ? "#Ad" : null,
    spokenFtcDisclosure: hasRecordedFtc
      ? "Sponsored by The Network"
      : hasExplicitTagInCopy
        ? asset.hook
        : null,
    visualFtcOverlay: hasRecordedFtc || hasExplicitTagInCopy ? "#Ad" : null,
    nativePaidToggle: sponsored ? hasRecordedFtc : undefined,
    estimatedRenderCents: 100,
  };
}

export function evaluateStoredVideoRetention(
  asset: Pick<StoredVideoAsset, "views" | "retention3sPct" | "signups">,
  extra?: Partial<
    Pick<
      VideoRetentionMetrics,
      "avgWatchPct" | "sharesAndSaves" | "commentKeywordRate" | "totalSpendCents" | "targetCpaCents"
    >
  >,
): VideoRetentionEvaluation {
  const hold3sRate =
    asset.retention3sPct > 1
      ? Math.min(1, asset.retention3sPct / 100)
      : Math.max(0, asset.retention3sPct);
  const avgWatchPct = extra?.avgWatchPct ?? Math.min(100, Math.round(hold3sRate * 115));
  const sharesAndSaves = extra?.sharesAndSaves ?? Math.round(asset.views * 0.015);
  const commentKeywordRate =
    extra?.commentKeywordRate ?? (asset.views > 0 ? asset.signups / asset.views : 0);
  return evaluateVideoRetention({
    views72h: asset.views,
    hold3sRate,
    avgWatchPct,
    sharesAndSaves,
    commentKeywordRate,
    verifiedAdultJoins: asset.signups,
    totalSpendCents: extra?.totalSpendCents ?? 100,
    targetCpaCents: extra?.targetCpaCents,
  });
}

export function computeStoredWeeklyVideoPacing(
  assets: readonly StoredVideoAsset[],
  opts?: { readonly targetPerWeek?: number; readonly defaultRenderCostCents?: number },
): WeeklyVideoPacingReport {
  const defaultCost = Math.max(0, Math.floor(opts?.defaultRenderCostCents ?? 100));
  const adapted: VideoAsset[] = assets.map((asset) => {
    const personaId = inferPersonaFromStoredVideo(asset);
    const bible = PERSONA_VIDEO_BIBLES[personaId];
    return {
      id: asset.id,
      campaignId: asset.campaignId,
      personaId,
      appId: bible.appId,
      desireLane: asset.desireLane ?? bible.defaultDesireLane,
      productionTier: 1,
      stage: asset.stage,
      script: storedVideoToScriptManifest(asset, { personaId }),
      safetyLintPass: asset.stage !== "killed",
      safetyLintErrors: [],
      qaApproved: asset.stage === "published" || asset.stage === "measured",
      renderRef: asset.videoUrl,
      renderCostCents: defaultCost,
      publishedUrls: asset.videoUrl ? [asset.videoUrl] : [],
      retentionVerdict: "pending",
      scheduledDay: null,
      createdAt: asset.createdAt,
      updatedAt: asset.updatedAt,
    };
  });
  return computeWeeklyVideoPacing(adapted, opts);
}

export function resolvePersonaVoiceId(
  personaId: PersonaId,
  env: Record<string, string | undefined> = process.env,
): string {
  const perPersonaKey = `ELEVENLABS_VOICE_ID_${personaId.toUpperCase()}`;
  const perPersona = env[perPersonaKey]?.trim();
  if (perPersona) return perPersona;
  const globalDefault = env["ELEVENLABS_VOICE_ID"]?.trim();
  if (globalDefault) return globalDefault;
  return PERSONA_VIDEO_BIBLES[personaId].defaultVoiceId;
}

export interface LegacyVideoPaidAdapter {
  execute(
    tool: "media_video" | "elevenlabs",
    payload: Record<string, unknown>,
    opts?: { dryRun?: boolean; preferredProvider?: string },
  ): Promise<{ ok: boolean; externalRef?: string | null; data?: Record<string, unknown>; error?: string; reason?: string }>;
}

export interface RenderVideoVoiceoverInput {
  readonly asset: StoredVideoAsset;
  readonly store: MarketingStore;
  readonly personaId?: PersonaId;
  readonly voiceId?: string;
  readonly leakGuard?: LeakGuard;
  readonly paidAdapters?: PaidAdapterRegistry | LegacyVideoPaidAdapter;
  readonly spend?: SpendAuthInput;
  readonly idempotencyKey?: string;
  readonly env?: Record<string, string | undefined>;
  readonly dryRun?: boolean;
}

export interface RenderVideoVoiceoverResult {
  readonly ok: boolean;
  readonly asset: StoredVideoAsset;
  readonly renderRef: string | null;
  readonly audioBase64?: string;
  readonly audioBytes?: number;
  readonly mimeType?: string;
  readonly lint: VideoScriptLintResult;
  readonly reason?: string;
}

async function checkVideoCampaignGate(
  store: MarketingStore,
  campaignId: string,
): Promise<
  | { readonly ok: true; readonly campaign: NonNullable<Awaited<ReturnType<MarketingStore["getCampaign"]>>> }
  | {
      readonly ok: false;
      readonly reason:
        | "campaign_lookup_failed"
        | "campaign_not_found"
        | "campaign_lockdown"
        | "campaign_paused";
    }
> {
  let campaign: Awaited<ReturnType<MarketingStore["getCampaign"]>>;
  try {
    campaign = await store.getCampaign(campaignId);
  } catch {
    return { ok: false, reason: "campaign_lookup_failed" };
  }
  if (!campaign) {
    return { ok: false, reason: "campaign_not_found" };
  }
  if (campaign.riskDial === "lockdown") {
    return { ok: false, reason: "campaign_lockdown" };
  }
  if (campaign.status === "paused") {
    return { ok: false, reason: "campaign_paused" };
  }
  return { ok: true, campaign };
}

export async function renderVideoVoiceover(
  input: RenderVideoVoiceoverInput,
): Promise<RenderVideoVoiceoverResult> {
  const personaId = input.personaId ?? inferPersonaFromStoredVideo(input.asset);
  const resolvedVoiceId = input.voiceId?.trim() || resolvePersonaVoiceId(personaId, input.env);
  const manifest = storedVideoToScriptManifest(input.asset, { personaId });
  const lint = lintVideoScript(manifest, input.leakGuard);
  if (!lint.pass) {
    return {
      ok: false,
      asset: input.asset,
      renderRef: null,
      lint,
      reason: lint.errors[0] ?? "video_script_lint_failed",
    };
  }
  const transition = canTransitionVideoStage(input.asset.stage, "voice_render", {
    safetyLintPass: true,
    qaApproved: false,
  });
  if (!transition.allowed) {
    return {
      ok: false,
      asset: input.asset,
      renderRef: null,
      lint,
      reason: transition.reason,
    };
  }

  let activeCampaign: NonNullable<Awaited<ReturnType<MarketingStore["getCampaign"]>>> | null = null;
  if (!input.spend || input.paidAdapters) {
    const gate = await checkVideoCampaignGate(input.store, input.asset.campaignId);
    if (!gate.ok) {
      return {
        ok: false,
        asset: input.asset,
        renderRef: null,
        lint,
        reason: gate.reason,
      };
    }
    activeCampaign = gate.campaign;
  }

  let renderRef: string | null;
  let audioBase64: string | undefined;
  let audioBytes: number | undefined;
  let mimeType: string | undefined;
  if (input.paidAdapters) {
    const promptOrScript = `${input.asset.hook}\n${input.asset.script}`.trim();
    const isRegistry = "listStatus" in input.paidAdapters;
    let res: { ok: boolean; externalRef?: string | null; data?: Record<string, unknown> | null; error?: string; reason?: string };
    if (isRegistry) {
      const registry = input.paidAdapters;
      const estimatedCents = registry.estimateCostCents("media_video", {
        kind: "voiceover",
        promptOrScript,
        durationSec: manifest.durationSec,
        aspectRatio: "9:16",
        voiceId: resolvedVoiceId,
      });
      if (!input.spend && !activeCampaign) {
        return {
          ok: false,
          asset: input.asset,
          renderRef: null,
          lint,
          reason: "campaign_not_found",
        };
      }
      const spend: SpendAuthInput =
        input.spend ??
        spendAuthFromCampaign(activeCampaign!, estimatedCents, {
          tier: 3,
          useSlopCash: false,
          env: input.env,
        });
      const ctx: AdapterExecuteContext = {
        spend,
        idempotencyKey: input.idempotencyKey ?? `voice:${input.asset.id}`,
        campaignId: input.asset.campaignId,
        preferredProvider: "elevenlabs",
        ...(input.dryRun ? { forceDryRun: true } : {}),
      };
      res = await registry.execute(
        "media_video",
        {
          kind: "voiceover",
          promptOrScript,
          durationSec: manifest.durationSec,
          aspectRatio: "9:16",
          voiceId: resolvedVoiceId,
        },
        ctx,
      );
    } else {
      res = await (input.paidAdapters).execute(
        "media_video",
        {
          kind: "voiceover",
          promptOrScript,
          durationSec: manifest.durationSec,
          aspectRatio: "9:16",
          voiceId: resolvedVoiceId,
          text: promptOrScript,
          title: input.asset.title,
          assetId: input.asset.id,
        },
        { dryRun: input.dryRun, preferredProvider: "elevenlabs" },
      );
    }
    if (!res.ok) {
      return {
        ok: false,
        asset: input.asset,
        renderRef: null,
        lint,
        reason: res.error ?? res.reason ?? "elevenlabs_render_failed",
      };
    }
    const dataObj = res.data ?? undefined;
    if (typeof dataObj?.audioBase64 === "string" && dataObj.audioBase64.trim()) {
      audioBase64 = dataObj.audioBase64.trim();
    }
    if (typeof dataObj?.audioBytes === "number" && Number.isFinite(dataObj.audioBytes)) {
      audioBytes = dataObj.audioBytes;
    }
    if (typeof dataObj?.mimeType === "string" && dataObj.mimeType.trim()) {
      mimeType = dataObj.mimeType.trim();
    }
    const maybeRef =
      dataObj?.audioUrl ??
      dataObj?.videoUrl ??
      dataObj?.renderRef ??
      dataObj?.id ??
      (audioBase64 ? `data:${mimeType ?? "audio/mpeg"};base64,${audioBase64}` : undefined) ??
      res.externalRef;
    renderRef = typeof maybeRef === "string" && maybeRef.trim() ? maybeRef.trim() : `voice:${input.asset.id}`;
  } else {
    renderRef = `voice:dryrun:${input.asset.id}`;
  }

  const updated = await input.store.updateVideoAsset(input.asset.id, {
    stage: "voice_render",
    videoUrl: renderRef,
  });
  return {
    ok: true,
    asset: updated,
    renderRef,
    ...(audioBase64 ? { audioBase64 } : {}),
    ...(audioBytes !== undefined ? { audioBytes } : {}),
    ...(mimeType ? { mimeType } : {}),
    lint,
  };
}

export interface PublishStoredVideoInput {
  readonly asset: StoredVideoAsset;
  readonly store: MarketingStore;
  readonly platform: string;
  readonly qaApproved: boolean;
  readonly personaId?: PersonaId;
  readonly leakGuard?: LeakGuard;
  readonly socialDispatch?: (payload: {
    platform: string;
    title: string;
    caption: string;
    videoUrl: string | null;
    dryRun?: boolean;
  }) => Promise<{ ok: boolean; postUrl?: string; error?: string }>;
  readonly dryRun?: boolean;
}

export interface PublishStoredVideoResult {
  readonly ok: boolean;
  readonly asset: StoredVideoAsset;
  readonly publishedUrl: string | null;
  readonly lint: VideoScriptLintResult;
  readonly reason?: string;
}

export async function publishStoredVideoAsset(
  input: PublishStoredVideoInput,
): Promise<PublishStoredVideoResult> {
  const personaId = input.personaId ?? inferPersonaFromStoredVideo(input.asset);
  const manifest = storedVideoToScriptManifest(input.asset, { personaId });
  const lint = lintVideoScript(manifest, input.leakGuard);
  if (!lint.pass) {
    return {
      ok: false,
      asset: input.asset,
      publishedUrl: null,
      lint,
      reason: lint.errors[0] ?? "video_script_lint_failed",
    };
  }
  const transition = canTransitionVideoStage(input.asset.stage, "published", {
    safetyLintPass: true,
    qaApproved: input.qaApproved,
  });
  if (!transition.allowed) {
    return {
      ok: false,
      asset: input.asset,
      publishedUrl: null,
      lint,
      reason: transition.reason,
    };
  }

  const campaignGate = await checkVideoCampaignGate(input.store, input.asset.campaignId);
  if (!campaignGate.ok) {
    return {
      ok: false,
      asset: input.asset,
      publishedUrl: null,
      lint,
      reason: campaignGate.reason,
    };
  }

  let publishedUrl = input.asset.videoUrl;
  if (input.socialDispatch) {
    const res = await input.socialDispatch({
      platform: input.platform,
      title: input.asset.title,
      caption: `${input.asset.hook}\n${input.asset.script}`.trim(),
      videoUrl: input.asset.videoUrl,
      dryRun: input.dryRun,
    });
    if (!res.ok) {
      return {
        ok: false,
        asset: input.asset,
        publishedUrl: null,
        lint,
        reason: res.error ?? "social_publish_failed",
      };
    }
    publishedUrl = res.postUrl ?? publishedUrl;
  }

  const updated = await input.store.updateVideoAsset(input.asset.id, {
    stage: "published",
    platform: input.platform,
    ...(publishedUrl ? { videoUrl: publishedUrl } : {}),
  });
  return {
    ok: true,
    asset: updated,
    publishedUrl: updated.videoUrl,
    lint,
  };
}

export interface VideoRetentionBanditUpdateResult {
  readonly updated: boolean;
  readonly armId: string | null;
  readonly verdict: VideoRetentionVerdict;
  readonly reason?: string;
}

export async function applyVideoRetentionToBandit(
  store: MarketingStore,
  asset: StoredVideoAsset,
  evaluation: VideoRetentionEvaluation,
): Promise<VideoRetentionBanditUpdateResult> {
  if (evaluation.verdict === "pending" || evaluation.verdict === "hold") {
    return {
      updated: false,
      armId: null,
      verdict: evaluation.verdict,
      reason: "retention_verdict_not_terminal",
    };
  }
  const arms = await store.listBanditArms({ campaignId: asset.campaignId, limit: 200 });
  const matchingArm =
    arms.find(
      (a) =>
        (a.track === "video_factory" || a.track === "creator_video") &&
        (!asset.desireLane || a.desireLane === asset.desireLane),
    ) ??
    resolveBanditArmForChannel(arms, {
      channel: asset.platform ?? "tiktok",
      desireLane: asset.desireLane ?? null,
    });

  if (!matchingArm) {
    return {
      updated: false,
      armId: null,
      verdict: evaluation.verdict,
      reason: "no_video_bandit_arm_found",
    };
  }

  let campaign: Awaited<ReturnType<MarketingStore["getCampaign"]>>;
  try {
    campaign = await store.getCampaign(asset.campaignId);
  } catch {
    return {
      updated: false,
      armId: null,
      verdict: evaluation.verdict,
      reason: "campaign_lookup_failed",
    };
  }
  if (!campaign) {
    return {
      updated: false,
      armId: null,
      verdict: evaluation.verdict,
      reason: "campaign_not_found",
    };
  }
  const personaId = inferPersonaFromStoredVideo(asset);
  const appId = PERSONA_VIDEO_BIBLES[personaId].appId;
  const baseInput = {
    campaignId: asset.campaignId,
    city: campaign.city,
    appId,
    armId: matchingArm.id,
    taskId: null,
    qrBatchCode: null,
    desireLane: asset.desireLane ?? matchingArm.desireLane ?? null,
  };

  interface PendingRetentionMilestone {
    readonly from: number;
    readonly to: number;
    readonly verdict: VideoRetentionVerdict;
    readonly spendCents: number;
  }

  interface VideoRetentionWatermarkState {
    appliedViewUnits: number;
    appliedSignups: number;
    appliedKillPenalty: boolean;
    appliedBaseSpendVerdicts: Record<string, boolean>;
    pendingView: PendingRetentionMilestone | null;
    pendingSignup: PendingRetentionMilestone | null;
    pendingKillPenalty: boolean;
  }

  const asNonNegInt = (val: unknown): number =>
    typeof val === "number" && Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;

  const parsePendingMilestone = (val: unknown): PendingRetentionMilestone | null => {
    if (!val || typeof val !== "object" || Array.isArray(val)) return null;
    const rec = val as Record<string, unknown>;
    const from = asNonNegInt(rec["from"]);
    const to = asNonNegInt(rec["to"]);
    const verdict = rec["verdict"];
    if (
      to <= from ||
      (verdict !== "scale" && verdict !== "kill_rewrite" && verdict !== "hold" && verdict !== "pending")
    ) {
      return null;
    }
    return {
      from,
      to,
      verdict,
      spendCents: asNonNegInt(rec["spendCents"]),
    };
  };

  const canPersistWatermark =
    typeof store.getAnalyticsRollup === "function" &&
    typeof store.upsertAnalyticsRollup === "function";
  const watermarkKey = `video-retention-watermark:${asset.id}`;
  const existingRollup = canPersistWatermark
    ? await store.getAnalyticsRollup(watermarkKey)
    : null;
  const rawMetrics = existingRollup?.metrics ?? {};
  const rawSpendMap = rawMetrics["appliedBaseSpendVerdicts"];
  const appliedBaseSpendVerdicts: Record<string, boolean> = {};
  if (rawSpendMap && typeof rawSpendMap === "object" && !Array.isArray(rawSpendMap)) {
    for (const [k, v] of Object.entries(rawSpendMap as Record<string, unknown>)) {
      if (v === true) appliedBaseSpendVerdicts[k] = true;
    }
  }

  const watermark: VideoRetentionWatermarkState = {
    appliedViewUnits: asNonNegInt(rawMetrics["appliedViewUnits"]),
    appliedSignups: asNonNegInt(rawMetrics["appliedSignups"]),
    appliedKillPenalty: rawMetrics["appliedKillPenalty"] === true,
    appliedBaseSpendVerdicts,
    pendingView: parsePendingMilestone(rawMetrics["pendingView"]),
    pendingSignup: parsePendingMilestone(rawMetrics["pendingSignup"]),
    pendingKillPenalty: rawMetrics["pendingKillPenalty"] === true,
  };

  const saveWatermark = async (): Promise<void> => {
    if (!canPersistWatermark) return;
    await store.upsertAnalyticsRollup({
      rollupKey: watermarkKey,
      rollupKind: "attribution",
      city: campaign.city,
      appId,
      metrics: {
        appliedViewUnits: watermark.appliedViewUnits,
        appliedSignups: watermark.appliedSignups,
        appliedKillPenalty: watermark.appliedKillPenalty,
        appliedBaseSpendVerdicts: { ...watermark.appliedBaseSpendVerdicts },
        pendingView: watermark.pendingView,
        pendingSignup: watermark.pendingSignup,
        pendingKillPenalty: watermark.pendingKillPenalty,
      },
    });
  };

  const executeEventAndBanditApply = async (eventInput: {
    id: string;
    dedupeKey: string;
    eventKind: "video_view" | "signup_verified_adult";
    count: number;
    metadata: Record<string, string | number | boolean | null>;
  }): Promise<boolean> => {
    const recorded = await store.recordAttributionEvent({
      ...baseInput,
      ...eventInput,
    });
    if (!canPersistWatermark && recorded.replayed) return false;
    await applyAttributionToBandit(
      store,
      canPersistWatermark ? { ...recorded, replayed: false } : recorded,
      store.clock,
    );
    return true;
  };

  let attemptedAny = false;
  let appliedAny = false;

  if (watermark.pendingView) {
    attemptedAny = true;
    const pending = watermark.pendingView;
    const dedupeKey = `video-ret-view:${asset.id}:${pending.verdict}:${pending.from}->${pending.to}`;
    const applied = await executeEventAndBanditApply({
      id: dedupeKey,
      dedupeKey,
      eventKind: "video_view",
      count: pending.to - pending.from,
      metadata: {
        spendCents: pending.spendCents,
        videoAssetId: asset.id,
        verdict: pending.verdict,
        fromUnits: pending.from,
        toUnits: pending.to,
      },
    });
    watermark.appliedViewUnits = Math.max(watermark.appliedViewUnits, pending.to);
    if (pending.spendCents > 0) {
      watermark.appliedBaseSpendVerdicts[pending.verdict] = true;
    }
    watermark.pendingView = null;
    await saveWatermark();
    appliedAny = appliedAny || applied;
  }

  const targetViewUnits = asset.views > 0 ? Math.max(1, Math.round(asset.views / 100)) : 0;
  if (targetViewUnits > 0) {
    attemptedAny = true;
  }
  if (targetViewUnits > watermark.appliedViewUnits) {
    const from = watermark.appliedViewUnits;
    const to = targetViewUnits;
    const spendCents = watermark.appliedBaseSpendVerdicts[evaluation.verdict]
      ? 0
      : evaluation.verdict === "kill_rewrite"
        ? 200
        : 100;
    watermark.pendingView = { from, to, verdict: evaluation.verdict, spendCents };
    await saveWatermark();
    const dedupeKey = `video-ret-view:${asset.id}:${evaluation.verdict}:${from}->${to}`;
    const applied = await executeEventAndBanditApply({
      id: dedupeKey,
      dedupeKey,
      eventKind: "video_view",
      count: to - from,
      metadata: {
        spendCents,
        videoAssetId: asset.id,
        verdict: evaluation.verdict,
        fromUnits: from,
        toUnits: to,
      },
    });
    watermark.appliedViewUnits = to;
    if (spendCents > 0) {
      watermark.appliedBaseSpendVerdicts[evaluation.verdict] = true;
    }
    watermark.pendingView = null;
    await saveWatermark();
    appliedAny = appliedAny || applied;
  }

  if (watermark.pendingSignup) {
    attemptedAny = true;
    const pending = watermark.pendingSignup;
    const dedupeKey = `video-ret-signup:${asset.id}:${pending.verdict}:${pending.from}->${pending.to}`;
    const applied = await executeEventAndBanditApply({
      id: dedupeKey,
      dedupeKey,
      eventKind: "signup_verified_adult",
      count: pending.to - pending.from,
      metadata: {
        videoAssetId: asset.id,
        verdict: pending.verdict,
        fromSignups: pending.from,
        toSignups: pending.to,
      },
    });
    watermark.appliedSignups = Math.max(watermark.appliedSignups, pending.to);
    watermark.pendingSignup = null;
    await saveWatermark();
    appliedAny = appliedAny || applied;
  }

  const targetSignups =
    evaluation.verdict === "scale" && asset.signups > 0 ? Math.floor(asset.signups) : 0;
  if (targetSignups > 0) {
    attemptedAny = true;
  }
  if (targetSignups > watermark.appliedSignups) {
    const from = watermark.appliedSignups;
    const to = targetSignups;
    watermark.pendingSignup = { from, to, verdict: evaluation.verdict, spendCents: 0 };
    await saveWatermark();
    const dedupeKey = `video-ret-signup:${asset.id}:${evaluation.verdict}:${from}->${to}`;
    const applied = await executeEventAndBanditApply({
      id: dedupeKey,
      dedupeKey,
      eventKind: "signup_verified_adult",
      count: to - from,
      metadata: {
        videoAssetId: asset.id,
        verdict: evaluation.verdict,
        fromSignups: from,
        toSignups: to,
      },
    });
    watermark.appliedSignups = to;
    watermark.pendingSignup = null;
    await saveWatermark();
    appliedAny = appliedAny || applied;
  }

  if (watermark.pendingKillPenalty || (evaluation.verdict === "kill_rewrite" && !watermark.appliedKillPenalty)) {
    attemptedAny = true;
    if (!watermark.pendingKillPenalty) {
      watermark.pendingKillPenalty = true;
      await saveWatermark();
    }
    const dedupeKey = `video-ret-kill:${asset.id}:kill_rewrite`;
    const applied = await executeEventAndBanditApply({
      id: dedupeKey,
      dedupeKey,
      eventKind: "video_view",
      count: 3,
      metadata: { spendCents: 150, videoAssetId: asset.id, verdict: "kill_rewrite" },
    });
    watermark.appliedKillPenalty = true;
    watermark.pendingKillPenalty = false;
    await saveWatermark();
    appliedAny = appliedAny || applied;
  } else if (evaluation.verdict === "kill_rewrite") {
    attemptedAny = true;
  }

  return {
    updated: appliedAny,
    armId: matchingArm.id,
    verdict: evaluation.verdict,
    ...(!appliedAny
      ? {
          reason: attemptedAny
            ? "retention_already_applied"
            : "no_retention_signal_to_apply",
        }
      : {}),
  };
}
