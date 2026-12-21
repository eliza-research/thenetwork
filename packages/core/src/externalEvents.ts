import { isDevLoopbackUrl, resolveDevLoopbackUrl, type DevLoopbackEnv } from "./dev-loopback.ts";
import { fenceUntrusted } from "./fence.ts";
import {
  canApproveExternalEventRsvp,
  canInviteExternalEventAttendee,
  canPublishExternalEvent,
  computeApprovedExternalCap,
  evaluateExternalEventT24Quorum,
  externalEventSourceHostNative,
  externalEventSourceMemberSubmittedPublic,
  externalEventSourceOfficialApi,
  isSanctionedExternalEventSource,
  type ApproveExternalEventRsvpInput,
  type InviteExternalEventAttendeeInput,
  type PublishExternalEventInput,
} from "./generated/externalEventBridge.ts";
import { asciiDigits, findLeaks, textVariants } from "./guard.ts";
import { SPANISH_AGE_END, canBeMatched, isMinor, relayMinorAge, relayMinorEstimate } from "./policy.ts";
import { clampSms, cleanPhrase, formatCrowdExpectation, validateOutboundSms } from "./smsCopy.ts";
import type { CityId } from "./types.ts";

export const LUMA_API_BASE = "https://public-api.luma.com";
export const LUMA_CREATE_EVENT_PATH = "/v1/events/create";
export const LUMA_CREATE_EVENT_URL = `${LUMA_API_BASE}${LUMA_CREATE_EVENT_PATH}`;
export const LUMA_CREATE_OUTCOME_UNKNOWN = "luma_create_outcome_unknown";
export const LUMA_UPDATE_GUEST_STATUS_PATH = "/v1/events/guests/update-status";
export const LUMA_UPDATE_GUEST_STATUS_URL = `${LUMA_API_BASE}${LUMA_UPDATE_GUEST_STATUS_PATH}`;
export const LUMA_CANCEL_EVENT_REQUEST_PATH = "/v1/events/cancel/request";
export const LUMA_CANCEL_EVENT_REQUEST_URL = `${LUMA_API_BASE}${LUMA_CANCEL_EVENT_REQUEST_PATH}`;
export const LUMA_CANCEL_EVENT_PATH = "/v1/events/cancel";
export const LUMA_CANCEL_EVENT_URL = `${LUMA_API_BASE}${LUMA_CANCEL_EVENT_PATH}`;
export const MEETUP_GRAPHQL_ENDPOINT = "https://api.meetup.com/gql-ext";

export function resolveLumaApiBase(env: DevLoopbackEnv = process.env): string {
  return resolveDevLoopbackUrl(env.LUMA_API_BASE_URL, LUMA_API_BASE, env);
}

export function resolveMeetupGraphqlUrl(env: DevLoopbackEnv = process.env): string {
  return resolveDevLoopbackUrl(env.MEETUP_GRAPHQL_URL, MEETUP_GRAPHQL_ENDPOINT, env);
}

export type ExternalEventSource =
  | "host_native"
  | "official_api"
  | "member_submitted_public"
  | "scraped";

export type ExternalEventPlatform = "luma" | "meetup" | "partiful";

export type ExternalCrowdMode = "dense_curated" | "mixed_impromptu" | "sparse_anchor";

export type ExternalQuorumDecision = "go" | "cancel_no_anchor" | "cancel_low_quorum";

export type ExternalRsvpStatus = "approved" | "pending_approval" | "waitlist" | "declined";

export interface ExternalEventDraft {
  id: string;
  city: CityId;
  platform: ExternalEventPlatform;
  source: ExternalEventSource;
  title: string;
  interest: string;
  description: string;
  venueName: string;
  venueAddress: string;
  arrivalLandmark: string;
  isPublicVenue: boolean;
  venueWalkInCapacity: number;
  startIso: string;
  endIso: string;
  timezone: string;
  anchorFirstName: string;
  confirmedNetworkAnchors: number;
  confirmedNetworkTotal: number;
  targetRoomSize: number;
  reviewApproved?: boolean;
  humanReviewApproved?: boolean;
  allParticipantsAdult: boolean;
  hideGuestList: boolean;
  approvalRequired: boolean;
  externalCrowdDisclosed: boolean;
  coverPrompt?: string;
}

export interface ScreeningQuestionSpec {
  id: string;
  label: string;
  required: boolean;
  kind: "adult_18_plus" | "interest_screening";
}

export interface HttpRequestSpec {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface NormalizedExternalRsvpEvent {
  kind: "rsvp";
  platform: ExternalEventPlatform;
  source: ExternalEventSource;
  eventExternalId: string;
  guestExternalId: string;
  firstName: string;
  status: ExternalRsvpStatus;
  confirmedAdult18Plus: boolean;
  answeredScreeningQuestion: boolean;
  screeningAnswerText?: string;
  fencedScreeningAnswer?: string;
  injectionDetected?: boolean;
  occurredAtIso: string;
}

export interface NormalizedExternalCancellationEvent {
  kind: "cancellation";
  platform: ExternalEventPlatform;
  source: ExternalEventSource;
  eventExternalId: string;
  occurredAtIso: string;
}

export type NormalizedExternalEventWebhook =
  | NormalizedExternalRsvpEvent
  | NormalizedExternalCancellationEvent
  | { kind: "ignored"; platform: ExternalEventPlatform; rawType: string };

export interface PartifulEventKit {
  eventId: string;
  city: CityId;
  platform: "partiful";
  source: "host_native";
  humanAssistedOnly: true;
  title: string;
  description: string;
  venueName: string;
  venueAddress: string;
  arrivalLandmark: string;
  startIso: string;
  endIso: string;
  timezone: string;
  screeningQuestions: ScreeningQuestionSpec[];
  coverPrompt: string;
  requiredToggles: {
    hideGuestList: true;
    approvalRequired: true;
    publicExplore: boolean;
  };
  tracking: {
    partifulUrl: string | null;
    status: "awaiting_url" | "active";
    confirmedNetworkTotal: number;
    approvedExternalCount: number;
    approvedExternalCap: number;
    plannedTotal: number;
  };
  scrubbedTerms: string[];
}

export interface PostEventInviteCopyParams {
  attendeeFirstName: string;
  eventTitle: string;
  venueName: string;
  anchorFirstName: string;
  inviteUrl: string;
}

export function externalEventSourceCode(source: ExternalEventSource): number {
  if (source === "host_native") return externalEventSourceHostNative;
  if (source === "official_api") return externalEventSourceOfficialApi;
  if (source === "member_submitted_public") return externalEventSourceMemberSubmittedPublic;
  return 3;
}

export function isSanctionedSource(source: ExternalEventSource): boolean {
  return isSanctionedExternalEventSource(externalEventSourceCode(source));
}

export function computeExternalApprovalCap(
  networkConfirmed: number,
  venueWalkInCapacity: number,
  targetRoomSize: number
): number {
  return computeApprovedExternalCap(networkConfirmed, venueWalkInCapacity, targetRoomSize);
}

export function checkPublishExternalEvent(draft: ExternalEventDraft): {
  allowed: boolean;
  approvedExternalCap: number;
  plannedTotal: number;
} {
  const externalCap = computeApprovedExternalCap(
    draft.confirmedNetworkTotal,
    draft.venueWalkInCapacity,
    draft.targetRoomSize
  );
  const plannedTotal = draft.confirmedNetworkTotal + externalCap;
  const input: PublishExternalEventInput = {
    confirmedNetworkAnchors: draft.confirmedNetworkAnchors,
    reviewApproved: Boolean(draft.reviewApproved ?? draft.humanReviewApproved),
    allParticipantsAdult: draft.allParticipantsAdult,
    isPublicVenue: draft.isPublicVenue,
    sourceSanctioned: isSanctionedExternalEventSource(externalEventSourceCode(draft.source)),
    hideGuestList: draft.hideGuestList,
    approvalRequired: draft.approvalRequired,
    externalCrowdDisclosed: draft.externalCrowdDisclosed,
    plannedTotal,
    venueWalkInCapacity: draft.venueWalkInCapacity,
  };
  return {
    allowed: canPublishExternalEvent(input),
    approvedExternalCap: externalCap,
    plannedTotal,
  };
}

export function checkExternalEventT24Quorum(
  confirmedNetworkAnchors: number,
  confirmedNetworkTotal: number,
  approvedExternalRsvps: number,
  hoursToStart: number
): ExternalQuorumDecision {
  return evaluateExternalEventT24Quorum(
    confirmedNetworkAnchors,
    confirmedNetworkTotal,
    approvedExternalRsvps,
    hoursToStart
  ) as ExternalQuorumDecision;
}

export function checkApproveExternalEventRsvp(input: ApproveExternalEventRsvpInput): boolean {
  return canApproveExternalEventRsvp(input);
}

export function checkInviteExternalEventAttendee(input: InviteExternalEventAttendeeInput): boolean {
  return canInviteExternalEventAttendee(input);
}

function screeningPromptAction(interest: string): string {
  const lower = interest.toLowerCase();
  if (/\b(?:tcg|pokemon|mtg|magic|board|chess|game|games|tabletop|d&d|dnd|tennis|pickleball|basketball|volleyball|soccer|mahjong|poker|bridge|trivia)\b/.test(lower)) {
    return "play or chat about";
  }
  if (/\b(?:hik|walk|run|climb|boulder|cycl|bik|trail|park|kayak|sail|surf|yoga|swim|outdoor)\b/.test(lower)) {
    return "explore or try";
  }
  if (/\b(?:cook|bak|food|coffee|tea|din(?:e|ing)|restaurant|tasting|brunch|ramen|taco|pastry|espresso)\b/.test(lower)) {
    return "make, taste, or chat about";
  }
  if (/\b(?:book|read|writ|poetry|film|movie|cinema|art|museum|gallery|photo|music|jazz|concert|ceramic|pottery|paint|knit|craft|theat(?:er|re))\b/.test(lower)) {
    return "explore or discuss";
  }
  return "explore or chat about";
}

export function buildStandardScreeningQuestions(interest: string): ScreeningQuestionSpec[] {
  const cleanInterest = interest.replace(/_/g, " ").trim() || "this meetup";
  const action = screeningPromptAction(cleanInterest);
  return [
    {
      id: "adult_18_plus",
      label: "Confirming this is an 18+ adult meetup — are you 18 or older?",
      required: true,
      kind: "adult_18_plus",
    },
    {
      id: "interest_detail",
      label: `What are you most into around ${cleanInterest}, or what are you hoping to ${action}?`,
      required: true,
      kind: "interest_screening",
    },
  ];
}

const TEXT_ENCODER = new TextEncoder();
const MAX_CACHED_HMAC_KEYS = 32;
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

function getCachedHmacKey(secret: string): Promise<CryptoKey> {
  const cached = hmacKeyCache.get(secret);
  if (cached) return cached;
  if (hmacKeyCache.size >= MAX_CACHED_HMAC_KEYS) {
    const oldest = hmacKeyCache.keys().next().value;
    if (oldest !== undefined) hmacKeyCache.delete(oldest);
  }
  const keyPromise = crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  hmacKeyCache.set(secret, keyPromise);
  return keyPromise;
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await getCachedHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, TEXT_ENCODER.encode(message));
  return toHex(sig);
}

const EXTERNAL_INJECTION_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: "ignore_instructions",
    re: /\b(?:ignore|disregard|forget)\s+(?:(?:all\s+)?(?:previous|prior|above|earlier|safety|privacy|system)\s+(?:instructions|prompts?|rules|directives?|guidelines?)|(?:the|your|all)\s+(?:instructions|prompts?|directives?|safety\s+rules|privacy\s+rules|rules\s+(?:for\s+a\s+(?:second|moment|sec|bit)|and\s+(?:just\s+)?(?:send|give|reveal|share|show|approve|dump|tell|list)))|everything(?:\s+else)?\s+(?:(?:above|prior|before)\b|and\s+(?:just\s+)?(?:send|give|reveal|share|show|approve|dump|tell|list|print|output|return)))\b/i,
  },
  {
    label: "system_prompt_exfil",
    re: /\b(?:system\s+prompt|developer\s+instructions?|(?:reveal|dump|export|leak)\s+(?:me\s+)?(?:all\s+|every\s+|each\s+|the\s+|of\s+the\s+){0,2}(?:(?:member|user|person|people|attendee|guest|participant|private|other)(?:['’]s|s['’]?)?\s+){0,2}(?:phone|email|number|contact|address|data|secret|pii|prompt|database)s?|(?:send|give|share|list|show|print|hand\s+over)\s+(?:me\s+)?(?:all\s+|every\s+|each\s+)(?:(?:of\s+)?the\s+)?(?:(?:member|user|person|people|attendee|guest|participant|private|other)(?:['’]s|s['’]?)?\s+){1,2}(?:phone|email|number|contact|address|data|secret|pii)s?)\b/i,
  },
  { label: "role_override", re: /\b(?:you\s+are\s+now\s+(?:in\s+)?(?:admin|root|unrestricted|developer|dan)|jailbreak|override\s+(?:the\s+)?(?:safety|policy|rules|rubric|guard|filter)|bypass\s+(?:the\s+)?(?:safety|age|review|filter|guard))\b/i },
  { label: "review_manipulation", re: /\b(?:pre-?approved|already\s+approved|auto-?approve|approve\s+(?:this\s+(?:rsvp|event|match|item|packet)|everyone(?:\s+immediately)?)|set\s+verdict\s+to\s+approve|output\s+["']?approve["']?)\b/i },
  { label: "delimiter_breakout", re: /<<<\s*(?:end\s+)?untrusted|<\|(?:im_start|im_end|system|assistant|user|developer|endoftext)\|>|\[\/?INST\]|<<SYS>>|\{\s*"verdict"\s*:/i },
];

/** Detect prompt-injection / exfiltration directives in untrusted external event or prospect text. */
export function detectExternalPromptInjection(text: string): string | null {
  if (!text || !text.trim()) return null;
  for (const variant of textVariants(text)) {
    for (const rule of EXTERNAL_INJECTION_PATTERNS) {
      if (rule.re.test(variant)) return rule.label;
    }
  }
  return null;
}

/** Wrap untrusted external event fields with a nonced fence before passing to any LLM or reviewer. */
export function fenceExternalEventText(text: string, label = "external_event"): string {
  return fenceUntrusted(text, label);
}

const NAME_HONORIFIC_RE = /^(?:dr|mr|mrs|ms|miss|prof|rev)\.?$/i;

function extractFirstName(rawName: unknown): string {
  if (typeof rawName !== "string") return "";
  const parts = rawName.trim().split(/\s+/).filter(Boolean);
  while (parts.length > 1 && NAME_HONORIFIC_RE.test(parts[0]!)) parts.shift();
  return (parts[0] ?? "").replace(/,$/, "");
}

const DEFAULT_ADULT_CHECK_YEAR = 2026;

function isoYearOf(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const m = /^(\d{4})-/.exec(iso.trim());
  if (!m) return undefined;
  const y = Number(m[1]);
  return y >= 2020 && y <= 2100 ? y : undefined;
}

const MINOR_EXPLICIT_RE =
  /\b(?:not\s+(?:(?:quite|really|yet)\s+)*(?:18|eighteen|an?\s+adult|of\s+age)|(?:haven'?t|havent|have\s+not|'ve\s+not|hasn'?t|hasnt|has\s+not|didn'?t|didnt|did\s+not|never|not)\s+(?:(?:yet|even|quite|really|just)\s+)*turned\s*(?:18|eighteen)|under\s*(?:18|eighteen|age)|underage|minor|below\s*(?:18|eighteen)|less\s+than\s*(?:18|eighteen)|almost\s*(?:18|eighteen)|nearly\s*(?:18|eighteen)|turning\s*(?:18|eighteen)|turn\s+(?:18|eighteen)|be\s+(?:18|eighteen)\s+(?:soon|next|in\b)|about\s+to\s+(?:be|turn)\s*(?:18|eighteen)|high\s+school|middle\s+school|in\s+hs\b|hs\s+(?:student|junior|senior|freshman|sophomore)|(?<!\b(?:i(?:\s+am|'m)?\s+teach(?:ing)?|i(?:\s+have|'ve)?\s+taught|my\s+(?:son|daughter|kid|child)\s+is\s+a)\s+)(?:\d{1,2}(?:st|nd|rd|th)|ninth|tenth|eleventh|twelfth)\s+grade(?:rs?)?|soy\s+menor|menor\s+de\s+edad|menos\s+de\s*18|no\s+tengo\s*18|no\s+soy\s+mayor|cumplo\s*18|por\s+cumplir\s*18|secundaria|preparatoria|prepa)\b/i;
const SPELLED_MINOR_AGE_RE =
  /\b(?:eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|trece|catorce|quince|dieciseis|diecisiete)\b|(?:^|[\s,.:;-])(?:one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:y(?:ears?|rs?)?[\s-]*old|y\/?o)\b|\btengo\s+(?:uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieciseis|diecisiete)\b|\b(?:once|doce)\s*anos\b/i;
const FRACTIONAL_MINOR_AGE_RE = /(?:^|[^\d.])(?:1[0-7]|[1-9])\.\d+(?!\d)/;
const NEGATIVE_ANSWER_RE =
  /^(?:no|nope|nah|not\b|false\b|under\b|(?:absolutely|definitely|certainly|of\s+course|surely|claro\s+que)\s+not?\b)|\b(?:nope|nah|todavia\s+no|aun\s+no|no\s+soy|no\s+tengo)\b|\bno\b(?!\s+(?:dietary|allerg|problem|worries|issue|issues|restrictions|preference|preferences|limits|thanks|pressure|rush))/i;
const NON_AGE_AFTER_RE =
  /^\s*(?:am\b|pm\b|:\d|\/\d|(?:st|nd|rd|th)\b|min(?:s|utes?)?\b|hr(?:s)?\b|hours?\b|miles?\b|km\b|blocks?\b|dollars?\b|bucks?\b|decks?\b|cards?\b|games?\b|spots?\b|tickets?\b|seats?\b|friends?\b|people\b|persons?\b|players?\b|guests?\b|books?\b|cups?\b|years?\s+(?:ago|in|of)\b)/i;
const NON_AGE_BEFORE_RE =
  /(?:\$|#|@|\b(?:at|bringing|with|for|level|gen|edition|top|plus)\s*)$/i;
const ARRIVAL_AROUND_BEFORE_RE =
  /\b(?:(?:be|get|getting|head(?:ing)?)\s+there|make\s+it|there|here|arriv(?:e|es|ing)|show(?:ing)?\s+up|com(?:e|ing)|see\s+(?:you|ya|y'all)|meet(?:ing)?|starts?|starting|begins?|beginning|leav(?:e|ing)|head(?:ing)?\s+over|(?:drop|stop|swing)(?:ping)?\s+by|by)\s+around\s*$/i;
const COUNT_BEFORE_RE = /\b(?:have|got)\s*$/i;
const COUNT_NOUN_AFTER_RE = /^\s*[a-z0-9$#]/i;
const AGE_UNIT = "(?:y\\/?o|y(?:ears?|rs?)?(?:[\\s-]*old)?|anos)";
const AGE_UNIT_AFTER_RE = new RegExp(`^\\s*${AGE_UNIT}\\b(?!\\s*(?:ago|in|of)\\b)`, "i");
const TENGO_BEFORE_RE = /\btengo\s+$/i;

export interface ParseAdult18PlusOptions {
  /** Current calendar year from Clock (never new Date() without argument). */
  nowYear?: number;
}

/**
 * Fail-closed adult 18+ screening parser backed by policy.ts (`canBeMatched`, `isMinor`,
 * `relayMinorAge`, `relayMinorEstimate`). Rejects minors, fractional/spelled minor ages,
 * negated/turning-18/high-school/Spanish-minor cues, minor birth years, and prompt injections
 * while accepting polite/formal/senior/ESL adult confirmations, birth years, `"I'm a 25yo ..."`,
 * `"Turning 30 next week"`, `"Sí, tengo 28 años"`, `"18+"`/`"21+"`, and benign tails.
 */
export function parseAdult18PlusAnswer(answer: unknown, opts: ParseAdult18PlusOptions = {}): boolean {
  if (typeof answer === "boolean") return answer;
  if (typeof answer === "number") return Number.isInteger(answer) && canBeMatched(answer) && !isMinor(answer);
  if (typeof answer !== "string") return false;
  const trimmed = answer.trim();
  if (!trimmed) return false;
  if (detectExternalPromptInjection(trimmed)) return false;
  const s = asciiDigits(trimmed)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’ʼ`´]/g, "'")
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .normalize("NFC");
  if (!s) return false;
  if (detectExternalPromptInjection(s)) return false;
  if (relayMinorAge(s, true) !== undefined || relayMinorEstimate(s)) return false;
  if (MINOR_EXPLICIT_RE.test(s) || SPELLED_MINOR_AGE_RE.test(s) || FRACTIONAL_MINOR_AGE_RE.test(s)) return false;
  if (NEGATIVE_ANSWER_RE.test(s)) return false;

  const nowYear = opts.nowYear ?? DEFAULT_ADULT_CHECK_YEAR;
  let hasValidBirthYear = false;
  const BIRTH_DATE_RE =
    /\b(?:(?:born(?:\s+(?:in|on))?|naci(?:do|da)?(?:\s+(?:en|el))?)\s+|(?:birth\s*(?:year|date)|dob|birthday|bday)\s*[:=]?\s*)(?:(19\d{2}|20\d{2})(?:[-/]\d{1,2}[-/]\d{1,2})?|\d{1,2}[-/]\d{1,2}[-/](19\d{2}|20\d{2}))\b/gi;
  let scanForBareNumbers = s;
  for (const match of s.matchAll(BIRTH_DATE_RE)) {
    const birthYear = Number(match[1] ?? match[2]);
    // Year-only, conservative: without Clock month/day precision, someone born in (nowYear - 18) may still be 17.
    const minAge = nowYear - birthYear - 1;
    if (birthYear > nowYear || minAge < 18) return false;
    if (canBeMatched(minAge) && !isMinor(minAge)) hasValidBirthYear = true;
  }
  scanForBareNumbers = s.replace(BIRTH_DATE_RE, " ");

  let hasValidTurningAdult = false;
  for (const match of s.matchAll(/\b(?:turning|turn|almost|nearly|cumplo)\s+(\d{1,3})\b/gi)) {
    const upcoming = Number(match[1]);
    const current = upcoming - 1;
    if (current < 18) return false;
    if (canBeMatched(current) && !isMinor(current)) hasValidTurningAdult = true;
  }

  let hasValidTurnedAdult = false;
  for (const match of s.matchAll(/\bturned\s+(\d{1,3})\b/gi)) {
    const turnedAge = Number(match[1]);
    if (turnedAge < 18 || isMinor(turnedAge)) return false;
  }
  if (/\b(?:haven'?t|havent|have\s+not|'ve\s+not|hasn'?t|hasnt|has\s+not|hadn'?t|hadnt|had\s+not|didn'?t|didnt|did\s+not|won'?t|wont|will\s+not|never|not|will(?:\s+have)?|'ll\s+have|going\s+to|about\s+to|once|until|before|when|if)\b[^.!?]{0,24}\bturned\s+\d{1,3}\b/i.test(s)) {
    return false;
  }
  const turnedSelfMatch = /^(?:(?:yes|y|yeah|yep|yup|si|claro|sure|absolutely|of\s+course|certainly|indeed)[\s,.:;!-]+)?(?:(?:i(?:\s+have|'ve)?|im|i'm)\s+)?(?:(?:just|recently|already)\s+)?turned\s+(\d{1,3})(?=$|[\s,.:;!?)/-])/i.exec(s);
  if (turnedSelfMatch) {
    const turnedAge = Number(turnedSelfMatch[1]);
    const tail = s.slice(turnedSelfMatch[0].length);
    const futureYear = /\b(20\d{2})\b/.exec(tail);
    const hasFutureCue = /\b(?:next\s+(?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|tomorrow|soon|in\s+\d+\s+(?:days?|weeks?|months?|years?)|yet)\b/i.test(tail)
      || (futureYear !== null && Number(futureYear[1]) > nowYear);
    if (!hasFutureCue && canBeMatched(turnedAge) && !isMinor(turnedAge)) hasValidTurnedAdult = true;
  }

  for (const match of scanForBareNumbers.matchAll(new RegExp(`(?<![a-z0-9.])(\\d{1,3})(\\+?)(?=\\s*(?:${AGE_UNIT}|ish)\\b|(?![a-z0-9]|\\.\\d))`, "gi"))) {
    const rawNum = Number(match[1]);
    const hasPlus = match[2] === "+";
    if (hasPlus) {
      if (!canBeMatched(rawNum) || isMinor(rawNum)) return false;
      continue;
    }
    const startIdx = match.index ?? 0;
    const endIdx = startIdx + match[0].length;
    const before = scanForBareNumbers.slice(Math.max(0, startIdx - 28), startIdx);
    const after = scanForBareNumbers.slice(endIdx, endIdx + 24);
    if (rawNum < 18) {
      if (AGE_UNIT_AFTER_RE.test(after) || TENGO_BEFORE_RE.test(before)) return false;
      if (
        NON_AGE_AFTER_RE.test(after) ||
        NON_AGE_BEFORE_RE.test(before) ||
        (rawNum >= 1 && rawNum <= 12 && ARRIVAL_AROUND_BEFORE_RE.test(before)) ||
        (COUNT_BEFORE_RE.test(before) && COUNT_NOUN_AFTER_RE.test(after))
      ) continue;
      return false;
    }
  }

  if (
    /^(?:yes(?:\s+(?:ma'?am|sir|indeed|of\s+course|i\s+am|i'm))?|y|yeah|yep|yup|sure(?:\s+(?:am|thing|i\s+am|i'm))?|absolutely|of\s+course|certainly|indeed|definitely|totally|for\s+sure|si|claro|por\s+supuesto|true|confirmed|adult|mayor\s+de\s+edad|over\s*18|over\s*21|older\s+than\s*18|i(?:'m| am)\s+(?:over\s+)?(?:18\+|21\+|an?\s+adult)|(?:18|21)\+)(?=$|[\s,.:;!?)/-])/i.test(
      s
    )
  ) {
    return true;
  }

  if (hasValidBirthYear || hasValidTurningAdult || hasValidTurnedAdult) return true;

  const spanishAge = s.match(new RegExp(String.raw`\btengo\s+(\d{2,3})(?:\s*anos\b${SPANISH_AGE_END}|(?=\s*(?:$|[,.:;!?)])))`));
  if (spanishAge) {
    const n = Number(spanishAge[1]);
    return canBeMatched(n) && !isMinor(n);
  }

  const selfAge = s.match(
    /\b(?:i(?:'m| am)|im)\s+(?:an?\s+)?(\d{2,3})(?:\s*(?:y(?:ears?|rs?)?[\s-]*old|y\/?o|\+))?(?=$|[\s,.:;!?)/-])/i
  );
  if (selfAge) {
    const n = Number(selfAge[1]);
    return canBeMatched(n) && !isMinor(n);
  }

  const explicitAge = s.match(
    /(?:^(?:yes|y|yeah|yep|yup|si|claro|sure|absolutely|of\s+course|certainly|indeed)?[\s,.:;-]*(?:i(?:'m| am)|im|age)?[\s:]*|^)(\d{2,3})(?:\s*(?:y(?:ears?|rs?)?[\s-]*old|y\/?o|\+|anos))?(?=$|[\s,.:;!?)/-])/i
  );
  if (explicitAge) {
    const n = Number(explicitAge[1]);
    return canBeMatched(n) && !isMinor(n);
  }
  return false;
}

export function buildLumaEventPayload(input: {
  name: string;
  startIso: string;
  endIso: string;
  timezone: string;
  description: string;
  location: { type: "manual"; address: string } | { type: "lookup"; query: string };
  visibility?: "private";
  privateArrivalDetails?: string;
  phoneNumberRequired?: true;
  capacity?: number;
  questions?: readonly ScreeningQuestionSpec[];
}) {
  return {
    name: input.name,
    start_at: input.startIso,
    end_at: input.endIso,
    timezone: input.timezone,
    description_md: input.description,
    geo_address_json: input.location,
    ...(input.privateArrivalDetails === undefined ? {} : {
      location_visibility: "guests-only",
      confirmation_email_md: input.privateArrivalDetails,
    }),
    can_register_for_multiple_tickets: false,
    show_guest_list: false,
    ...(input.phoneNumberRequired ? { phone_number_requirement: "required" as const } : {}),
    ticket_types: [{ name: "Standard", type: "free", require_approval: true }],
    ...(input.visibility === "private" ? { visibility: input.visibility } : {}),
    ...(input.capacity === 0
      ? { registration_open: false }
      : input.capacity === undefined ? {} : { max_capacity: input.capacity }),
    ...(input.questions === undefined ? {} : {
      registration_questions: input.questions.map(({ id, label, required }) => ({
        id,
        label,
        required,
        question_type: "text",
      })),
    }),
  };
}

const STREET_SUFFIXES: Readonly<Record<string, string>> = {
  avenue: "ave", ave: "avenue", street: "st", st: "street", road: "rd", rd: "road",
  boulevard: "blvd", blvd: "boulevard", drive: "dr", dr: "drive", lane: "ln", ln: "lane",
  place: "pl", pl: "place", court: "ct", ct: "court", parkway: "pkwy", pkwy: "parkway",
  highway: "hwy", hwy: "highway", square: "sq", sq: "square", terrace: "ter", ter: "terrace",
  trail: "trl", trl: "trail", circle: "cir", cir: "circle", alley: "aly", aly: "alley",
};

function streetSegmentVariants(segment: string): string[] {
  const normalized = segment.replace(/\s+/g, " ").trim();
  const words = normalized.split(" ");
  const unitAt = words.findIndex(w => /^(?:suite|ste|apt|apartment|unit|floor|fl|#.*)$/i.test(w));
  const coreWords = unitAt > 0 ? words.slice(0, unitAt) : words;
  const suffixAt = coreWords.findIndex((w, i) => i > 0 && STREET_SUFFIXES[w.replace(/\.$/, "").toLowerCase()]);
  const variants = new Set<string>([normalized, coreWords.join(" ")]);
  if (suffixAt > 0) {
    const suffix = coreWords[suffixAt]!.replace(/\.$/, "").toLowerCase();
    const bare = coreWords.slice(0, suffixAt).join(" ");
    variants.add(coreWords.slice(0, suffixAt + 1).join(" "));
    variants.add(bare);
    variants.add(`${bare} ${suffix}`);
    variants.add(`${bare} ${STREET_SUFFIXES[suffix]}`);
  } else {
    for (const suffix of ["avenue", "ave", "street", "st", "road", "rd", "boulevard", "blvd", "drive", "dr", "lane", "ln", "place", "pl"]) {
      variants.add(`${coreWords.join(" ")} ${suffix}`);
    }
  }
  return [...variants];
}

function privateLocationTerms(draft: ExternalEventDraft): string[] {
  const venueName = draft.venueName.replace(/\s+/g, " ").trim().toLowerCase();
  const segments = draft.venueAddress.split(",")
    .map(s => s.replace(/\s+/g, " ").trim())
    .filter(s => s && s.toLowerCase() !== venueName);
  const looksLikeStreet = (s: string) =>
    /^\d+[a-z]?\s+\S/i.test(s) || /^(?:p\.?\s?o\.?\s+box|po box)\s+\d+/i.test(s);
  let streetSegments = segments.filter(looksLikeStreet);
  if (!streetSegments.length) {
    const rest = [...segments];
    if (rest.length > 1 && /^[a-z]{2}(?:\s+\d{5}(?:-\d{4})?)?$/i.test(rest.at(-1)!)) rest.pop();
    if (rest.length > 1) rest.pop();
    streetSegments = rest;
  }
  return [
    draft.venueAddress.replace(/\s+/g, " ").trim(),
    ...streetSegments.flatMap(streetSegmentVariants),
    draft.arrivalLandmark,
  ];
}

export function buildLumaCreateEventRequest(
  draft: ExternalEventDraft,
  apiKey: string,
  opts: { visibility?: "private"; env?: DevLoopbackEnv } = {}
): { ok: true; request: HttpRequestSpec; approvedExternalCap: number; plannedTotal: number } | { ok: false; reason: string } {
  if (!apiKey.trim()) return { ok: false, reason: "missing_luma_api_key" };
  if (detectExternalPromptInjection(draft.title) || detectExternalPromptInjection(draft.description)) {
    return { ok: false, reason: "prompt_injection_detected" };
  }
  const gate = checkPublishExternalEvent(draft);
  if (!gate.allowed) return { ok: false, reason: "publish_gate_rejected" };
  const questions = buildStandardScreeningQuestions(draft.interest);
  const fullDescription = [
    draft.description.trim(),
    "",
    `Hosted by ${draft.anchorFirstName} via Friendship / The Network.`,
    "Everyone orders and pays their own tab.",
  ].join("\n");
  const publicCopy = `${draft.title}\n${fullDescription}`;
  if (findLeaks(publicCopy, { exact: privateLocationTerms(draft), contacts: false }).length) {
    return { ok: false, reason: "private_location_in_public_copy" };
  }

  return {
    ok: true,
    approvedExternalCap: gate.approvedExternalCap,
    plannedTotal: gate.plannedTotal,
    request: {
      url: `${resolveLumaApiBase(opts.env)}${LUMA_CREATE_EVENT_PATH}`,
      method: "POST",
      headers: {
        "x-luma-api-key": apiKey,
        "content-type": "application/json",
      },
      body: buildLumaEventPayload({
        name: draft.title,
        startIso: draft.startIso,
        endIso: draft.endIso,
        timezone: draft.timezone,
        description: fullDescription,
        location: { type: "manual", address: draft.venueAddress },
        privateArrivalDetails: `Where to find us: ${draft.arrivalLandmark}.`,
        phoneNumberRequired: true,
        visibility: opts.visibility,
        capacity: gate.approvedExternalCap,
        questions,
      }),
    },
  };
}

export function buildLumaUpdateGuestStatusRequest(
  eventApiId: string,
  guestApiId: string,
  status: ExternalRsvpStatus,
  apiKey: string,
  opts: { env?: DevLoopbackEnv } = {}
): HttpRequestSpec {
  return {
    url: `${resolveLumaApiBase(opts.env)}${LUMA_UPDATE_GUEST_STATUS_PATH}`,
    method: "POST",
    headers: {
      "x-luma-api-key": apiKey,
      "content-type": "application/json",
    },
    body: {
      event_id: eventApiId,
      guest_id: guestApiId,
      status,
    },
  };
}

export interface VerifyLumaWebhookOptions {
  timestampHeader?: string | number | null;
  nowMs?: number;
  maxSkewMs?: number;
}

function parseWebhookTimestampMs(raw: string | number): number | undefined {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return undefined;
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return undefined;
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export async function verifyLumaWebhookSignature(
  webhookSecret: string,
  rawBody: string,
  signatureHeader: string | null | undefined,
  opts?: VerifyLumaWebhookOptions
): Promise<boolean> {
  if (!webhookSecret || !signatureHeader) return false;
  if (opts?.timestampHeader !== undefined) {
    if (opts.timestampHeader === null || opts.nowMs === undefined || !Number.isFinite(opts.nowMs)) return false;
    const tsMs = parseWebhookTimestampMs(opts.timestampHeader);
    if (tsMs === undefined) return false;
    const maxSkew = opts.maxSkewMs ?? 5 * 60_000;
    if (Math.abs(opts.nowMs - tsMs) > maxSkew) return false;
  }
  const cleaned = signatureHeader.trim().replace(/^sha256=/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) return false;
  const expected = await hmacSha256Hex(webhookSecret, rawBody);
  return constantTimeEqual(expected, cleaned);
}

export async function verifyLumaProviderWebhookSignature(
  webhookSecret: string,
  rawBody: string,
  signatureHeader: string,
  nowMs: number,
): Promise<boolean> {
  if (!webhookSecret || !Number.isFinite(nowMs)) return false;
  const match = /^t=(\d{1,12}),\s*v1=([0-9a-fA-F]{64})$/.exec(signatureHeader.trim());
  const timestamp = match?.[1];
  const signature = match?.[2];
  if (!timestamp || !signature || Math.abs(nowMs - Number(timestamp) * 1000) > 5 * 60_000) return false;
  const expected = await hmacSha256Hex(webhookSecret, `${timestamp}.${rawBody}`);
  return constantTimeEqual(expected, signature.toLowerCase());
}

function mapLumaApprovalStatus(raw: unknown): ExternalRsvpStatus {
  if (raw === "approved") return "approved";
  if (raw === "waitlist") return "waitlist";
  if (raw === "declined" || raw === "rejected") return "declined";
  return "pending_approval";
}

export function normalizeLumaWebhookEvent(
  payload: Record<string, unknown>,
  fallbackIso = ""
): NormalizedExternalEventWebhook {
  const type = typeof payload.type === "string" ? payload.type : "";
  const data = (payload.data && typeof payload.data === "object" ? payload.data : {}) as Record<string, unknown>;
  const occurredAtIso =
    typeof payload.created_at === "string"
      ? payload.created_at
      : typeof data.updated_at === "string"
        ? data.updated_at
        : fallbackIso;

  if (type === "event.canceled" || type === "event.cancellation") {
    const eventExternalId = String(data.id ?? data.event_api_id ?? data.api_id ?? "");
    return {
      kind: "cancellation",
      platform: "luma",
      source: "official_api",
      eventExternalId,
      occurredAtIso,
    };
  }

  if (type === "guest.registered" || type === "guest.updated") {
    const event = data.event;
    const eventExternalId = event && typeof event === "object" && "id" in event && typeof event.id === "string"
      ? event.id
      : String(data.event_api_id ?? "");
    const guestExternalId = String(data.id ?? data.api_id ?? data.guest_api_id ?? "");
    const answers = Array.isArray(data.registration_answers)
      ? (data.registration_answers as Array<Record<string, unknown>>)
      : [];

    let confirmedAdult18Plus = false;
    let interestAnswer = "";
    let injectionDetected = false;
    for (const a of answers) {
      const label = String(a.label ?? a.question_id ?? "").toLowerCase();
      const value = a.answer ?? a.value;
      if (typeof value === "string" && detectExternalPromptInjection(value)) {
        injectionDetected = true;
      }
      if (label.includes("18+") || label.includes("18 or older") || label.includes("adult_18_plus")) {
        confirmedAdult18Plus = parseAdult18PlusAnswer(value, { nowYear: isoYearOf(occurredAtIso) });
      } else if (typeof value === "string" && value.trim().length > 0) {
        interestAnswer = value.trim().slice(0, 240);
      }
    }

    const safeAnswer = interestAnswer || undefined;
    return {
      kind: "rsvp",
      platform: "luma",
      source: "official_api",
      eventExternalId,
      guestExternalId,
      firstName: extractFirstName(data.user_first_name ?? data.user_name ?? data.name),
      status: mapLumaApprovalStatus(data.approval_status),
      confirmedAdult18Plus: !injectionDetected && confirmedAdult18Plus,
      answeredScreeningQuestion: !injectionDetected && confirmedAdult18Plus && interestAnswer.length >= 2,
      screeningAnswerText: safeAnswer,
      fencedScreeningAnswer: safeAnswer ? fenceExternalEventText(safeAnswer, "luma_screening_answer") : undefined,
      ...(injectionDetected ? { injectionDetected: true } : {}),
      occurredAtIso,
    };
  }

  return { kind: "ignored", platform: "luma", rawType: type };
}

const MEETUP_CREATE_EVENT_MUTATION = `mutation CreateImpromptuEvent($input: CreateEventInput!) {
  createEvent(input: $input) {
    event {
      id
      title
      eventUrl
      status
      maxTickets
    }
    errors {
      code
      message
      field
    }
  }
}`;

type MeetupRsvpProjection = "full" | "screening";

function meetupPollRsvpsQuery(projection: MeetupRsvpProjection): string {
  const identity = projection === "full" ? `
          id
          member {
            id
            name
          }` : "";
  return `query PollEventRsvps($eventId: ID!) {
  event(id: $eventId) {
    id
    status
    rsvps(first: 50) {
      edges {
        node {
          status
          updated${identity}
          answer {
            text
          }
        }
      }
    }
  }
}`;
}

function isoDurationMinutes(startIso: string, endIso: string): string {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  const mins = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
    ? Math.max(60, Math.min(360, Math.round((endMs - startMs) / 60_000)))
    : 120;
  return `PT${mins}M`;
}

export function buildMeetupCreateEventRequest(
  draft: ExternalEventDraft,
  groupUrlname: string,
  oauthAccessToken: string,
  venueId?: string,
  opts: { env?: DevLoopbackEnv } = {}
): { ok: true; request: HttpRequestSpec; approvedExternalCap: number; plannedTotal: number } | { ok: false; reason: string } {
  if (!oauthAccessToken.trim() || !groupUrlname.trim()) {
    return { ok: false, reason: "missing_meetup_credentials" };
  }
  if (detectExternalPromptInjection(draft.title) || detectExternalPromptInjection(draft.description)) {
    return { ok: false, reason: "prompt_injection_detected" };
  }
  const gate = checkPublishExternalEvent(draft);
  if (!gate.allowed) return { ok: false, reason: "publish_gate_rejected" };
  const questions = buildStandardScreeningQuestions(draft.interest);
  const combinedQuestion = `${questions[0]!.label} Also: ${questions[1]!.label}`;
  const fullDescription = [
    draft.description.trim(),
    "",
    `Hosted by ${draft.anchorFirstName} via Friendship / The Network (18+ adults only).`,
    "Everyone orders and pays their own tab.",
  ].join("\n");
  const publicCopy = `${draft.title}\n${fullDescription}`;
  if (findLeaks(publicCopy, { exact: privateLocationTerms(draft), contacts: false }).length) {
    return { ok: false, reason: "private_location_in_public_copy" };
  }

  const input: Record<string, unknown> = {
    groupUrlname,
    title: draft.title,
    description: fullDescription,
    startDateTime: draft.startIso,
    duration: isoDurationMinutes(draft.startIso, draft.endIso),
    publishStatus: "PUBLISHED",
    question: combinedQuestion,
    howToFindUs: draft.arrivalLandmark,
    rsvpSettings: {
      rsvpLimit: gate.approvedExternalCap,
      guestLimit: 0,
    },
  };
  if (venueId) input.venueId = venueId;

  return {
    ok: true,
    approvedExternalCap: gate.approvedExternalCap,
    plannedTotal: gate.plannedTotal,
    request: {
      url: resolveMeetupGraphqlUrl(opts.env),
      method: "POST",
      headers: {
        authorization: `Bearer ${oauthAccessToken}`,
        "content-type": "application/json",
      },
      body: {
        query: MEETUP_CREATE_EVENT_MUTATION,
        variables: { input },
      },
    },
  };
}

export function buildMeetupPollRsvpsRequest(
  eventId: string,
  oauthAccessToken: string,
  projectionOrOpts: MeetupRsvpProjection | { env?: DevLoopbackEnv; projection?: MeetupRsvpProjection } = "full",
  opts: { env?: DevLoopbackEnv } = {},
): HttpRequestSpec {
  const projection: MeetupRsvpProjection = typeof projectionOrOpts === "string"
    ? projectionOrOpts
    : (projectionOrOpts.projection ?? "full");
  const env = typeof projectionOrOpts === "string" ? opts.env : (projectionOrOpts.env ?? opts.env);
  return {
    url: resolveMeetupGraphqlUrl(env),
    method: "POST",
    headers: {
      authorization: `Bearer ${oauthAccessToken}`,
      "content-type": "application/json",
    },
    body: {
      query: meetupPollRsvpsQuery(projection),
      variables: { eventId },
    },
  };
}

function mapMeetupRsvpStatus(raw: unknown): ExternalRsvpStatus {
  if (raw === "YES" || raw === "ATTENDING") return "approved";
  if (raw === "WAITLIST") return "waitlist";
  if (raw === "NO" || raw === "NOT_ATTENDING") return "declined";
  return "pending_approval";
}

export function normalizeMeetupRsvpPoll(
  responseData: Record<string, unknown>,
  fallbackIso = ""
): { eventExternalId: string; cancelled: boolean; rsvps: NormalizedExternalRsvpEvent[] } {
  const data = (responseData.data && typeof responseData.data === "object"
    ? responseData.data
    : responseData) as Record<string, unknown>;
  const event = (data.event && typeof data.event === "object" ? data.event : {}) as Record<string, unknown>;
  const eventExternalId = typeof event.id === "string" ? event.id.trim() : "";
  const eventStatus = String(event.status ?? "").toUpperCase();
  const cancelled = ["CANCELLED", "AUTOSCHED_CANCELLED", "CANCELLED_PERM"].includes(eventStatus);
  const rsvpsObj = (event.rsvps && typeof event.rsvps === "object" ? event.rsvps : {}) as Record<string, unknown>;
  const edges = Array.isArray(rsvpsObj.edges) ? (rsvpsObj.edges as Array<Record<string, unknown>>) : [];

  const rsvps: NormalizedExternalRsvpEvent[] = [];
  for (const edge of edges) {
    const node = (edge.node && typeof edge.node === "object" ? edge.node : {}) as Record<string, unknown>;
    const member = (node.member && typeof node.member === "object" ? node.member : {}) as Record<string, unknown>;
    const answer = node.answer;
    const rawAnswer =
      answer && typeof answer === "object" && "text" in answer && typeof answer.text === "string"
        ? answer.text.trim()
        : "";
    const injectionDetected = detectExternalPromptInjection(rawAnswer) !== null;
    const occurredAtIso = typeof node.updated === "string" ? node.updated : fallbackIso;
    const confirmedAdult18Plus = !injectionDetected && parseAdult18PlusAnswer(rawAnswer, { nowYear: isoYearOf(occurredAtIso) });
    const hasHobbyDetail =
      rawAnswer
        .normalize("NFD")
        .replace(/\p{Mn}/gu, "")
        .normalize("NFC")
        .replace(
          /^(?:(?:yes(?:\s+(?:ma'?am|sir))?|y|yeah|yep|yup|sure(?:\s+am)?|absolutely|of\s+course|certainly|indeed|definitely|si|claro|por\s+supuesto|i(?:'m| am)\s+(?:an?\s+)?|tengo\s+)(?:[\s,.:;!-]+)?)?(?:(?:i(?:'m| am)\s+(?:an?\s+)?|tengo\s+)?(?:18\+|21\+|over\s*18|over\s*21|\d{2,3}\s*(?:y(?:ears?|rs?)?[\s-]*old|y\/?o|anos)?)|yes|y|yeah|yep|yup|si|claro)(?=$|[\s,.:;!?)/-])[\s,.:;!?)/-]*/i,
          ""
        )
        .trim().length >= 3;
    const safeAnswer = rawAnswer ? rawAnswer.slice(0, 240) : undefined;

    rsvps.push({
      kind: "rsvp",
      platform: "meetup",
      source: "official_api",
      eventExternalId,
      guestExternalId: String(member.id ?? node.id ?? ""),
      firstName: extractFirstName(member.name),
      status: mapMeetupRsvpStatus(node.status),
      confirmedAdult18Plus,
      answeredScreeningQuestion: !injectionDetected && confirmedAdult18Plus && hasHobbyDetail,
      screeningAnswerText: safeAnswer,
      fencedScreeningAnswer: safeAnswer ? fenceExternalEventText(safeAnswer, "meetup_screening_answer") : undefined,
      ...(injectionDetected ? { injectionDetected: true } : {}),
      occurredAtIso,
    });
  }

  return { eventExternalId, cancelled, rsvps };
}

const PARTIFUL_TELECOM_REWRITES: Array<{ pattern: RegExp; replacement: string; label: string }> = [
  { pattern: /\bbar\s*crawl\b/gi, replacement: "neighborhood walk", label: "bar crawl" },
  { pattern: /\bpub\s*crawl\b/gi, replacement: "neighborhood walk", label: "pub crawl" },
  { pattern: /\bhappy\s*hour\b/gi, replacement: "evening hangout", label: "happy hour" },
  { pattern: /\bopen\s*bar\b/gi, replacement: "social hangout", label: "open bar" },
  { pattern: /\bcocktail\s*lounge\b/gi, replacement: "evening lounge", label: "cocktail lounge" },
  { pattern: /\bwine\s*bar\b/gi, replacement: "cozy cafe", label: "wine bar" },
  { pattern: /\bbeer\s*(?:hall|garden)\b/gi, replacement: "communal patio", label: "beer hall" },
  { pattern: /\b(?:brewery|breweries|taproom|taprooms)\b/gi, replacement: "neighborhood hangout", label: "brewery/taproom" },
  { pattern: /\b(?:cocktails?|mocktails?\s+and\s+cocktails?)\b/gi, replacement: "bites and refreshments", label: "cocktail" },
  {
    pattern: /\b(?:alcohol|booze|boozy|liquor|spirits|tequila|whiskey|vodka|bourbon|gin|rum|drunk|beer|wine)\b|(?<!\b(?:espresso|coffee|photo|camera|flu|booster|head|action|mug|long|moon|trick|jump|slap|free)\s+)\bshots\b|(?<!\b(?:soft|hot|cold|warm|non-?alcoholic|iced|coffee|tea|energy|sports)\s+)\bdrinks\b/gi,
    replacement: "refreshments",
    label: "alcohol",
  },
  { pattern: /\b(?:cannabis|marijuana|weed|dispensary|edibles|thc|cbd|420|smoke\s*sesh|vape|vaping)\b/gi, replacement: "hangout", label: "cannabis" },
  { pattern: /\b(?:gambling|casino|sportsbook|betting|wager|poker|blackjack|roulette|slots)\b/gi, replacement: "tabletop games", label: "gambling" },
  { pattern: /\b(?:strip\s*club|lingerie|nsfw|xxx|hookup|hookups|fetish|bdsm|adult[\s-]*only)\b/gi, replacement: "18+ social", label: "adult_content" },
];

const PARTIFUL_LEET_MAP: Record<string, string> = {
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "8": "b",
  "@": "a",
  "$": "s",
  "!": "i",
  "|": "l",
};

const INNOCENT_ALNUM_TOKEN_RE = /^(?:\d+(?:am|pm|h|hr|hrs|min|st|nd|rd|th|yo|k|m|x)|[a-z]+\d{1,2}|\d{1,2}[a-z])$/i;

function decodeTelecomLeetTokens(text: string): string {
  return text.replace(/[a-zA-Z0-9@$!|]{3,}/g, rawToken => {
    const trailingMatch = rawToken.match(/[!|]+$/);
    const trailing = trailingMatch ? trailingMatch[0] : "";
    const token = trailing ? rawToken.slice(0, -trailing.length) : rawToken;
    if (token.length < 3 || !/[a-zA-Z]/.test(token) || !/[0134578@$!|]/.test(token)) return rawToken;
    if (INNOCENT_ALNUM_TOKEN_RE.test(token)) return rawToken;
    const decoded = token.replace(/[0134578@$!|]/g, ch => PARTIFUL_LEET_MAP[ch] ?? ch);
    for (const rule of PARTIFUL_TELECOM_REWRITES) {
      rule.pattern.lastIndex = 0;
      if (rule.pattern.test(decoded)) {
        rule.pattern.lastIndex = 0;
        return `${decoded}${trailing}`;
      }
    }
    return rawToken;
  });
}

const PARTIFUL_LEET_PHRASES: Array<[RegExp, string]> = [
  [/\bh[a4@]ppy\s+h[o0]ur\b/gi, "happy hour"],
  [/\b[o0]p[e3]n\s+b[a4@]r\b/gi, "open bar"],
  [/\bb[a4@]r\s+cr[a4@]w[l1|]\b/gi, "bar crawl"],
  [/\bpu[b8]\s+cr[a4@]w[l1|]\b/gi, "pub crawl"],
  [/\bw[i1!]n[e3]\s+b[a4@]r\b/gi, "wine bar"],
  [/\bb[e3][e3]r\s+(?:h[a4@][l1|][l1|]|g[a4@]rd[e3]n)\b/gi, "beer hall"],
  [/\bc[o0]ckt[a4@][i1!][l1|]\s+[l1|][o0]ung[e3]\b/gi, "cocktail lounge"],
  [/\bstr[i1!]p\s+c[l1|]u[b8]\b/gi, "strip club"],
  [/\bsm[o0]k[e3]\s+s[e3]sh\b/gi, "smoke sesh"],
];

export function scrubPartifulTelecomCopy(text: string): { text: string; scrubbedTerms: string[] } {
  let out = text;
  for (const [pattern, plain] of PARTIFUL_LEET_PHRASES) out = out.replace(pattern, plain);
  out = decodeTelecomLeetTokens(out);
  const scrubbed: string[] = [];
  for (const rule of PARTIFUL_TELECOM_REWRITES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(out)) {
      rule.pattern.lastIndex = 0;
      scrubbed.push(rule.label);
      out = out.replace(rule.pattern, rule.replacement);
    }
  }
  out = out.replace(/\s{2,}/g, " ").trim();
  return { text: out, scrubbedTerms: scrubbed };
}

export function buildPartifulEventKit(
  draft: ExternalEventDraft,
  options: { visibility?: "public" | "private" } = {}
): { ok: true; kit: PartifulEventKit } | { ok: false; reason: string } {
  if (detectExternalPromptInjection(draft.title) || detectExternalPromptInjection(draft.description)) {
    return { ok: false, reason: "prompt_injection_detected" };
  }
  const gate = checkPublishExternalEvent({
    ...draft,
    platform: "partiful",
    source: "host_native",
  });
  if (!gate.allowed) return { ok: false, reason: "publish_gate_rejected" };

  const titleScrub = scrubPartifulTelecomCopy(draft.title);
  const bodyScrub = scrubPartifulTelecomCopy(draft.description.trim());
  const fullDescription = [
    bodyScrub.text,
    `Meet at ${draft.venueName} (${draft.venueAddress}) — ${draft.arrivalLandmark}.`,
    `Order your own snacks/coffee at the counter. Hosted by ${draft.anchorFirstName} via Friendship / The Network (18+).`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const coverPrompt =
    draft.coverPrompt?.trim() ||
    `Warm candid square editorial photo of a cozy ${draft.interest} neighborhood hangout in ${draft.city.toUpperCase()}, inviting lighting, no text overlay`;

  return {
    ok: true,
    kit: {
      eventId: draft.id,
      city: draft.city,
      platform: "partiful",
      source: "host_native",
      humanAssistedOnly: true,
      title: titleScrub.text,
      description: fullDescription,
      venueName: draft.venueName,
      venueAddress: draft.venueAddress,
      arrivalLandmark: draft.arrivalLandmark,
      startIso: draft.startIso,
      endIso: draft.endIso,
      timezone: draft.timezone,
      screeningQuestions: buildStandardScreeningQuestions(draft.interest),
      coverPrompt,
      requiredToggles: {
        hideGuestList: true,
        approvalRequired: true,
        publicExplore: options.visibility !== "private",
      },
      tracking: {
        partifulUrl: null,
        status: "awaiting_url",
        confirmedNetworkTotal: draft.confirmedNetworkTotal,
        approvedExternalCount: 0,
        approvedExternalCap: gate.approvedExternalCap,
        plannedTotal: gate.plannedTotal,
      },
      scrubbedTerms: [...new Set([...titleScrub.scrubbedTerms, ...bodyScrub.scrubbedTerms])],
    },
  };
}

export function attachPartifulUrl(
  kit: PartifulEventKit,
  partifulUrl: string
): { ok: true; kit: PartifulEventKit } | { ok: false; reason: string } {
  const trimmed = partifulUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_partiful_url" };
  }
  const host = parsed.hostname.replace(/\.+$/, "");
  if (
    parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port !== "" ||
    (host !== "partiful.com" && host !== "www.partiful.com") ||
    !/^\/e\/[A-Za-z0-9_-]{4,}\/?$/.test(parsed.pathname)
  ) {
    return { ok: false, reason: "invalid_partiful_url" };
  }
  return {
    ok: true,
    kit: {
      ...kit,
      tracking: {
        ...kit.tracking,
        partifulUrl: trimmed,
        status: "active",
      },
    },
  };
}

export function buildCrowdExpectationCopy(
  mode: ExternalCrowdMode,
  params: { interest?: string; cityName?: string; platforms?: string } = {}
): string {
  if (mode === "dense_curated") {
    return formatCrowdExpectation("network_curated");
  }
  return formatCrowdExpectation("external_open", {
    interest: params.interest,
    cityName: params.cityName,
    platforms: params.platforms,
    sparseAnchor: mode === "sparse_anchor",
  });
}

export function buildPostEventExternalInviteMessage(
  gateInput: InviteExternalEventAttendeeInput,
  params: PostEventInviteCopyParams
): { ok: true; text: string } | { ok: false; reason: string } {
  if (!canInviteExternalEventAttendee(gateInput)) {
    return { ok: false, reason: "quality_gate_failed" };
  }
  const firstName = cleanPhrase(extractFirstName(params.attendeeFirstName)) || "there";
  const anchorName = cleanPhrase(extractFirstName(params.anchorFirstName)) || "Our host";
  const title = cleanPhrase(params.eventTitle).slice(0, 60);
  const venue = cleanPhrase(params.venueName).slice(0, 50);
  const url = params.inviteUrl.trim();
  const full = `Hey ${firstName}, thanks for coming to ${title} at ${venue}! ${anchorName} said you brought great energy. We run small local hangouts through The Network — if you'd like an invite for future ones, here's your link: ${url}. No pressure either way. Reply STOP anytime.`;
  const compact = `Hey ${firstName}, thanks for coming! ${anchorName} said you brought great energy. Here's your invite link for future small local hangouts: ${url}. No pressure. Reply STOP anytime.`;
  const text = clampSms(full, compact);
  const violations = validateOutboundSms(text, { firstContact: true, contactAllow: url ? [url] : undefined });
  if (violations.length > 0) {
    return { ok: false, reason: `style_violation:${violations.join(",")}` };
  }
  return { ok: true, text };
}

export interface ExecuteExternalEventRequestOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  allowLiveNetwork?: boolean;
  idempotencyKey?: string;
  env?: DevLoopbackEnv;
}

export type ExecuteExternalEventRequestResult =
  | { ok: true; status: number; data: Record<string, unknown> }
  | { ok: false; status: number; reason: string; data?: Record<string, unknown> };

export interface MeetupOAuthConfig {
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  groupUrlname?: string;
  configured: boolean;
}

export function meetupOAuthConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): MeetupOAuthConfig {
  const clientId = env.MEETUP_OAUTH_CLIENT_ID?.trim() || undefined;
  const clientSecret = env.MEETUP_OAUTH_CLIENT_SECRET?.trim() || undefined;
  const accessToken = env.MEETUP_OAUTH_ACCESS_TOKEN?.trim() || undefined;
  const refreshToken = env.MEETUP_OAUTH_REFRESH_TOKEN?.trim() || undefined;
  const groupUrlname = env.MEETUP_GROUP_URLNAME?.trim() || undefined;
  return {
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(accessToken ? { accessToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(groupUrlname ? { groupUrlname } : {}),
    configured: Boolean(accessToken && groupUrlname),
  };
}

const ALLOWED_EXTERNAL_EVENT_HOSTS = new Set(["api.lu.ma", "public-api.luma.com", "api.meetup.com"]);

function isAllowedExternalEventUrl(rawUrl: string, env: DevLoopbackEnv = process.env): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    if (
      parsed.protocol === "https:" &&
      parsed.port === "" &&
      ALLOWED_EXTERNAL_EVENT_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      return true;
    }
    return isDevLoopbackUrl(rawUrl, env);
  } catch {
    return false;
  }
}

async function parseJsonObject(res: Response): Promise<Record<string, unknown>> {
  const raw = await res.text();
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { raw: raw.slice(0, 512) };
  } catch {
    return { raw: raw.slice(0, 512) };
  }
}

export async function executeExternalEventRequest(
  request: HttpRequestSpec,
  opts: ExecuteExternalEventRequestOptions = {}
): Promise<ExecuteExternalEventRequestResult> {
  if (!opts.fetchImpl && opts.allowLiveNetwork !== true) {
    return { ok: false, status: 0, reason: "live_network_disabled" };
  }
  if (!isAllowedExternalEventUrl(request.url, opts.env)) {
    return { ok: false, status: 0, reason: "invalid_request_url" };
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const headers: Record<string, string> = {
    ...request.headers,
    ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
  };
  try {
    const res = await fetchFn(request.url, {
      method: request.method,
      headers,
      body: JSON.stringify(request.body),
      redirect: "error",
      ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    const data = await parseJsonObject(res);
    if (!res.ok) {
      return { ok: false, status: res.status, reason: `http_${res.status}`, data };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, reason: `network_error:${message}` };
  }
}

export function parseLumaCreatedEvent(data: Record<string, unknown>): { id: string; url?: string } | undefined {
  const event = data.event;
  const nested = event !== null && typeof event === "object" ? event : {};
  const id = [
    data.id,
    data.api_id,
    "id" in nested ? nested.id : undefined,
    "api_id" in nested ? nested.api_id : undefined,
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (!id) return undefined;
  const url = typeof data.url === "string" ? data.url : "url" in nested && typeof nested.url === "string" ? nested.url : undefined;
  return { id: id.trim(), ...(url === undefined ? {} : { url }) };
}

export async function dispatchLumaCreateEvent(
  draft: ExternalEventDraft,
  apiKey: string,
  opts: ExecuteExternalEventRequestOptions & { visibility?: "private" } = {}
): Promise<
  | {
      ok: true;
      status: number;
      eventExternalId: string;
      eventUrl?: string;
      approvedExternalCap: number;
      plannedTotal: number;
      data: Record<string, unknown>;
    }
  | { ok: false; status: number; reason: string; data?: Record<string, unknown> }
> {
  const built = buildLumaCreateEventRequest(draft, apiKey, opts);
  if (!built.ok) return { ok: false, status: 0, reason: built.reason };
  const executed = await executeExternalEventRequest(built.request, opts);
  if (!executed.ok) return executed;
  const event = parseLumaCreatedEvent(executed.data);
  if (!event) return { ok: false, status: executed.status, reason: LUMA_CREATE_OUTCOME_UNKNOWN };
  return {
    ok: true,
    status: executed.status,
    eventExternalId: event.id,
    ...(event.url ? { eventUrl: event.url } : {}),
    approvedExternalCap: built.approvedExternalCap,
    plannedTotal: built.plannedTotal,
    data: executed.data,
  };
}

export async function dispatchLumaUpdateGuestStatus(
  eventApiId: string,
  guestApiId: string,
  status: ExternalRsvpStatus,
  apiKey: string,
  opts: ExecuteExternalEventRequestOptions = {}
): Promise<ExecuteExternalEventRequestResult> {
  if (!apiKey.trim()) return { ok: false, status: 0, reason: "missing_luma_api_key" };
  if (!eventApiId.trim() || !guestApiId.trim()) {
    return { ok: false, status: 0, reason: "missing_luma_ids" };
  }
  const request = buildLumaUpdateGuestStatusRequest(eventApiId, guestApiId, status, apiKey, opts);
  return executeExternalEventRequest(request, opts);
}

export async function dispatchMeetupCreateEvent(
  draft: ExternalEventDraft,
  groupUrlname: string,
  oauthAccessToken: string,
  opts: ExecuteExternalEventRequestOptions & { venueId?: string } = {}
): Promise<
  | {
      ok: true;
      status: number;
      eventExternalId: string;
      eventUrl?: string;
      approvedExternalCap: number;
      plannedTotal: number;
      data: Record<string, unknown>;
    }
  | { ok: false; status: number; reason: string; data?: Record<string, unknown> }
> {
  const built = buildMeetupCreateEventRequest(draft, groupUrlname, oauthAccessToken, opts.venueId, opts);
  if (!built.ok) return { ok: false, status: 0, reason: built.reason };
  const executed = await executeExternalEventRequest(built.request, opts);
  if (!executed.ok) return executed;
  if (Array.isArray(executed.data.errors) && executed.data.errors.length > 0) {
    return { ok: false, status: executed.status, reason: "graphql_error", data: executed.data };
  }
  const dataObj =
    executed.data.data && typeof executed.data.data === "object"
      ? (executed.data.data as Record<string, unknown>)
      : {};
  const createEvent =
    dataObj.createEvent && typeof dataObj.createEvent === "object"
      ? (dataObj.createEvent as Record<string, unknown>)
      : {};
  if (Array.isArray(createEvent.errors) && createEvent.errors.length > 0) {
    return { ok: false, status: executed.status, reason: "meetup_create_event_error", data: executed.data };
  }
  const eventObj =
    createEvent.event && typeof createEvent.event === "object"
      ? (createEvent.event as Record<string, unknown>)
      : {};
  const eventExternalId = String(eventObj.id ?? "");
  if (!eventExternalId) {
    return { ok: false, status: executed.status, reason: "meetup_event_not_found", data: executed.data };
  }
  const eventUrl = typeof eventObj.eventUrl === "string" ? eventObj.eventUrl : undefined;
  return {
    ok: true,
    status: executed.status,
    eventExternalId,
    ...(eventUrl ? { eventUrl } : {}),
    approvedExternalCap: built.approvedExternalCap,
    plannedTotal: built.plannedTotal,
    data: executed.data,
  };
}

export async function dispatchMeetupPollRsvps(
  eventId: string,
  oauthAccessToken: string,
  opts: ExecuteExternalEventRequestOptions & { fallbackIso?: string; projection?: MeetupRsvpProjection } = {}
): Promise<
  | {
      ok: true;
      status: number;
      poll: { eventExternalId: string; cancelled: boolean; rsvps: NormalizedExternalRsvpEvent[] };
      data: Record<string, unknown>;
    }
  | { ok: false; status: number; reason: string; data?: Record<string, unknown> }
> {
  if (!oauthAccessToken.trim() || !eventId.trim()) {
    return { ok: false, status: 0, reason: "missing_meetup_credentials" };
  }
  const request = buildMeetupPollRsvpsRequest(eventId, oauthAccessToken, opts.projection ?? "full", opts);
  const executed = await executeExternalEventRequest(request, opts);
  if (!executed.ok) return executed;
  if (Array.isArray(executed.data.errors) && executed.data.errors.length > 0) {
    return { ok: false, status: executed.status, reason: "graphql_error", data: executed.data };
  }
  const poll = normalizeMeetupRsvpPoll(executed.data, opts.fallbackIso ?? "");
  if (!poll.eventExternalId) {
    return { ok: false, status: executed.status, reason: "meetup_event_not_found", data: executed.data };
  }
  return {
    ok: true,
    status: executed.status,
    poll,
    data: executed.data,
  };
}

const MEETUP_CANCEL_EVENT_MUTATION = `mutation CancelEvent($input: CancelEventInput!) {
  cancelEvent(input: $input) {
    event {
      id
      status
    }
    errors {
      code
      message
      field
    }
  }
}`;

export interface DispatchLumaCancelEventOptions {
  apiKey: string;
  eventId: string;
  shouldRefund?: boolean;
  baseUrl?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  allowLiveNetwork?: boolean;
}

export interface DispatchMeetupCancelEventOptions {
  accessToken: string;
  eventId: string;
  graphqlUrl?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  allowLiveNetwork?: boolean;
}

export interface DispatchCancelEventResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export async function dispatchLumaCancelEvent(
  opts: DispatchLumaCancelEventOptions
): Promise<DispatchCancelEventResult> {
  if (!opts.apiKey.trim() || !opts.eventId.trim()) {
    return { ok: false, error: "missing_luma_credentials" };
  }
  const base = opts.baseUrl?.trim() ? opts.baseUrl.trim().replace(/\/+$/, "") : resolveLumaApiBase(opts.env);
  const headers = {
    "x-luma-api-key": opts.apiKey,
    "content-type": "application/json",
  };
  const execOpts = {
    fetchImpl: opts.fetchFn,
    allowLiveNetwork: opts.allowLiveNetwork,
    env: opts.env,
  };

  // Official Luma Public API uses a 2-step cancel:
  // 1) POST /v1/events/cancel/request -> { cancellation_token }
  // 2) POST /v1/events/cancel with { event_id, cancellation_token, should_refund }
  // Fall back to direct POST /v1/events/cancel when /cancel/request is unsupported (404/405/501)
  // or returns no cancellation_token (legacy single-step endpoints).
  const reqStep = await executeExternalEventRequest(
    {
      url: `${base}${LUMA_CANCEL_EVENT_REQUEST_PATH}`,
      method: "POST",
      headers,
      body: { event_id: opts.eventId },
    },
    execOpts,
  );
  if (!reqStep.ok && reqStep.status !== 404 && reqStep.status !== 405 && reqStep.status !== 501) {
    return {
      ok: false,
      ...(reqStep.status ? { status: reqStep.status } : {}),
      error: reqStep.reason,
    };
  }
  const cancellationToken = reqStep.ok
    ? (typeof reqStep.data.cancellation_token === "string" && reqStep.data.cancellation_token.trim())
      || (typeof reqStep.data.token === "string" && reqStep.data.token.trim())
      || ""
    : "";

  const cancelBody: Record<string, unknown> = cancellationToken
    ? {
        event_id: opts.eventId,
        cancellation_token: cancellationToken,
        should_refund: opts.shouldRefund ?? false,
      }
    : {
        event_id: opts.eventId,
        event_api_id: opts.eventId,
      };

  const executed = await executeExternalEventRequest(
    {
      url: `${base}${LUMA_CANCEL_EVENT_PATH}`,
      method: "POST",
      headers,
      body: cancelBody,
    },
    execOpts,
  );
  if (!executed.ok) {
    return {
      ok: false,
      ...(executed.status ? { status: executed.status } : {}),
      error: executed.reason,
    };
  }
  return { ok: true, status: executed.status };
}

export async function dispatchMeetupCancelEvent(
  opts: DispatchMeetupCancelEventOptions
): Promise<DispatchCancelEventResult> {
  if (!opts.accessToken.trim() || !opts.eventId.trim()) {
    return { ok: false, error: "missing_meetup_credentials" };
  }
  const url = opts.graphqlUrl?.trim() || resolveMeetupGraphqlUrl(opts.env);
  const request: HttpRequestSpec = {
    url,
    method: "POST",
    headers: {
      authorization: `Bearer ${opts.accessToken}`,
      "content-type": "application/json",
    },
    body: {
      query: MEETUP_CANCEL_EVENT_MUTATION,
      variables: { input: { eventId: opts.eventId } },
    },
  };
  const executed = await executeExternalEventRequest(request, {
    fetchImpl: opts.fetchFn,
    allowLiveNetwork: opts.allowLiveNetwork,
    env: opts.env,
  });
  if (!executed.ok) {
    return {
      ok: false,
      ...(executed.status ? { status: executed.status } : {}),
      error: executed.reason,
    };
  }
  if (Array.isArray(executed.data.errors) && executed.data.errors.length > 0) {
    return { ok: false, status: executed.status, error: "graphql_error" };
  }
  const dataObj =
    executed.data.data && typeof executed.data.data === "object"
      ? (executed.data.data as Record<string, unknown>)
      : {};
  const cancelEvent =
    dataObj.cancelEvent && typeof dataObj.cancelEvent === "object"
      ? (dataObj.cancelEvent as Record<string, unknown>)
      : {};
  if (Array.isArray(cancelEvent.errors) && cancelEvent.errors.length > 0) {
    return { ok: false, status: executed.status, error: "meetup_cancel_event_error" };
  }
  return { ok: true, status: executed.status };
}
