import { brandFor, supportEmail } from "../../../packages/core/src/generated/brandIdentity.ts";
import {
  deviceBatteryMax,
  deviceBatteryMin,
  deviceTempMaxC,
  deviceTempMinC,
} from "../../../packages/core/src/generated/marketingDevice.ts";
import {
  banditMaxStopRateBps,
  banditMinStopSamples,
  banditQ1Q2MaxCpaCents,
  banditSteadyStateMaxCpaCents,
  consumerLifetimeBonusCapCents,
  marketingAdultAge,
  marketingMaxAge,
  minPayableVestingTier,
  mvnoBonusCapCents,
  w9AnnualThresholdCents,
} from "../../../packages/core/src/generated/marketingPolicy.ts";
import { contactVariants, textVariants } from "../../../packages/core/src/guard.ts";
import {
  normalizeAgeInitialism,
  ownYouthCue,
  relayMinorAge,
  relayMinorEstimate,
} from "../../../packages/core/src/policy.ts";
import { parseOptOut } from "../../../packages/core/src/replies.ts";
import type { DesireLaneId } from "./desire-lanes.ts";
import type {
  AgentAuthMode,
  BrandAppId,
  PersonaId,
  SubscriptionProvider,
  SupportedCity,
} from "./types.ts";

export type EmailTemplateId =
  | "craigslist_gig_post"
  | "applicant_screening_hire_reply"
  | "agency_rfp"
  | "creator_street_interview_brief"
  | "proof_of_work_reminder";

export interface CanonicalAgentSpec {
  id: string;
  personaId: PersonaId;
  displayName: string;
  appId: BrandAppId;
  primaryDesireLane: DesireLaneId;
  provider: SubscriptionProvider;
  failoverProvider: SubscriptionProvider;
  authMode: AgentAuthMode;
  sessionRef: string;
  dailyTurnCap: number;
  roleSummary: string;
  systemPrompt: string;
}

export interface AutomatedEmailTemplate {
  id: EmailTemplateId;
  title: string;
  channel: "craigslist" | "email";
  subjectTemplate: string;
  bodyTemplate: string;
  requiredVariables: readonly string[];
  legalGuardrails: readonly string[];
}

export {
  banditMaxStopRateBps,
  banditMinStopSamples,
  banditQ1Q2MaxCpaCents,
  banditSteadyStateMaxCpaCents,
  consumerLifetimeBonusCapCents,
  deviceBatteryMax,
  deviceBatteryMin,
  deviceTempMaxC,
  deviceTempMinC,
  marketingAdultAge,
  marketingMaxAge,
  minPayableVestingTier,
  mvnoBonusCapCents,
  w9AnnualThresholdCents,
};

export interface UnderageDetectionResult {
  readonly isMinor: boolean;
  readonly statedAge: number | null;
  readonly reason: string | null;
}

const UNDERAGE_SHORTHAND_RE = /\b(\d{1,2})\s*[-]?\s*(?:y\/?o|years?[\s-]*old|yrs?[\s-]*old)\b/gi;
const UNDERAGE_EXPLICIT_RE =
  /\b(?:age[d]?\s*[:=]?\s*|i\s*(?:am|'m)\s+|im\s+)(\d{1,3})\b(?!\s*(?:min|mins|minute|minutes|blocks?|miles?|ft|feet|km|hours?|hrs?|days?|weeks?|months?|pm|am|dollars?|bucks?|%|percent)\b)/gi;
const SPELLED_AGE_VALUES: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
};
const UNDERAGE_SPELLED_SELF_RE =
  /\b(?:i\s*(?:am|'m)|im|age[d]?\s*[:=]?)\s+(?:still\s+|just\s+|only\s+|currently\s+)?(thirteen|fourteen|fifteen|sixteen|seventeen)\b/gi;
const UNDERAGE_SPELLED_UNIT_RE =
  /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)[\s-]+(?:y\/?o|years?[\s-]*old|yrs?[\s-]*old)\b/gi;
const UNDERAGE_UPCOMING_NUM_RE =
  /\b(?:turning|almost|nearly|about\s+to\s+(?:be|turn))\s+(1[0-8]|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen)\b/gi;
const UNDERAGE_EXPLICIT_STATUS_RE =
  /\b(?:under\s*(?:18|eighteen)|not\s+(?:yet\s+)?(?:18|eighteen)|underage)\b/gi;
const UNDERAGE_SCHOOL_RE =
  /\b(?:(?:high\s*school|hs)\s+(?:freshman|sophomore|junior|senior|student)|(?:freshman|sophomore|junior|senior)\s+(?:in|at)\s+(?:high\s*school|hs)|(?:still|currently)\s+in\s+(?:high|middle)\s*school|(?:high|middle)\s*schooler|middle\s*school\s+student|(?:9th|10th|11th|12th|ninth|tenth|eleventh|twelfth)[\s-]+grader|in\s+(?:the\s+)?(?:9th|10th|11th|12th|ninth|tenth|eleventh|twelfth)\s+grade|(?:high\s*school|hs)\s+(?:class\s+of|c\/o|')\s*(?:202[7-9]|203\d|2[7-9]|3\d))\b/gi;
const UNDERAGE_CLASS_YEAR_RE =
  /\b(?:class\s+of|c\/o)\s*(?:'?(?:2[7-9]|3\d)|202[7-9]|203\d)\b/gi;
const HIGHER_ED_CONTEXT_RE =
  /\b(?:college|university|uni|undergrad|b\.?a\.?|b\.?s\.?|mba|phd|law|med|grad(?:uate|uated)?)\b/i;
const ADULT_SCHOOL_ROLE_BEFORE_RE =
  /\b(?:teacher|coach|counselor|principal|graduated|former|alumni|parent\s+of|kid\s+in|son\s+in|daughter\s+in|teach(?:ing|es)?|taught)\b[^.,;!?\n]{0,20}$/i;
const ADULT_SCHOOL_ROLE_AFTER_RE =
  /^\s*(?:teacher|coach|counselor|principal|alumni|alum|grad(?:uate)?)\b/i;
const UNDERAGE_BIRTH_YEAR_RE =
  /\b(?:(?:born(?:\s+(?:in|on))?|naci(?:do|da)?(?:\s+(?:en|el))?)\s+|(?:birth\s*(?:year|date)|dob|birthday|bday)\s*[:=]?\s*)(?:(19\d{2}|20\d{2})(?:[-/]\d{1,2}[-/]\d{1,2})?|\d{1,2}[-/]\d{1,2}[-/](19\d{2}|20\d{2}))\b/gi;

export function detectUnderageText(
  text: string,
  opts?: { readonly nowYear?: number },
): UnderageDetectionResult {
  const normalized = normalizeAgeInitialism(
    text
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/[‘’ʼ`´]/g, "'")
      .replace(/[“”]/g, '"'),
  );
  if (!normalized) {
    return { isMinor: false, statedAge: null, reason: null };
  }

  const policyAge = relayMinorAge(text, true);
  if (policyAge !== undefined && policyAge < 18) {
    return { isMinor: true, statedAge: policyAge, reason: "policy_minor_age" };
  }

  if (relayMinorEstimate(text)) {
    return { isMinor: true, statedAge: null, reason: "policy_minor_estimate" };
  }

  let youngest: number | null = null;
  for (const re of [UNDERAGE_EXPLICIT_RE, UNDERAGE_SHORTHAND_RE]) {
    re.lastIndex = 0;
    for (const match of normalized.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (!ownYouthCue(normalized, start, end)) continue;
      const raw = match[1];
      if (!raw) continue;
      const age = Number.parseInt(raw, 10);
      if (Number.isInteger(age) && age >= 1 && age < 18) {
        youngest = youngest === null ? age : Math.min(youngest, age);
      }
    }
  }
  for (const re of [UNDERAGE_SPELLED_SELF_RE, UNDERAGE_SPELLED_UNIT_RE]) {
    re.lastIndex = 0;
    for (const match of normalized.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (!ownYouthCue(normalized, start, end)) continue;
      const raw = match[1]?.toLowerCase();
      const age = raw ? SPELLED_AGE_VALUES[raw] : undefined;
      if (age !== undefined && age >= 1 && age < 18) {
        youngest = youngest === null ? age : Math.min(youngest, age);
      }
    }
  }
  if (youngest !== null) {
    return { isMinor: true, statedAge: youngest, reason: "stated_under_18" };
  }

  UNDERAGE_UPCOMING_NUM_RE.lastIndex = 0;
  let youngestUpcoming: number | null = null;
  for (const match of normalized.matchAll(UNDERAGE_UPCOMING_NUM_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (!ownYouthCue(normalized, start, end)) continue;
    const raw = match[1]?.toLowerCase();
    const upcoming = raw ? (SPELLED_AGE_VALUES[raw] ?? Number.parseInt(raw, 10)) : NaN;
    if (Number.isInteger(upcoming) && upcoming >= 2 && upcoming <= 18) {
      const current = upcoming - 1;
      youngestUpcoming = youngestUpcoming === null ? current : Math.min(youngestUpcoming, current);
    }
  }
  if (youngestUpcoming !== null) {
    return { isMinor: true, statedAge: youngestUpcoming, reason: "turning_or_under_18" };
  }

  UNDERAGE_EXPLICIT_STATUS_RE.lastIndex = 0;
  for (const match of normalized.matchAll(UNDERAGE_EXPLICIT_STATUS_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (ownYouthCue(normalized, start, end)) {
      return { isMinor: true, statedAge: 17, reason: "turning_or_under_18" };
    }
  }

  const nowYear = opts?.nowYear ?? 2026;
  UNDERAGE_BIRTH_YEAR_RE.lastIndex = 0;
  for (const match of normalized.matchAll(UNDERAGE_BIRTH_YEAR_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (!ownYouthCue(normalized, start, end)) continue;
    const birthYear = Number.parseInt(match[1] ?? match[2] ?? "", 10);
    if (Number.isInteger(birthYear) && birthYear <= nowYear && nowYear - birthYear - 1 < 18) {
      return {
        isMinor: true,
        statedAge: Math.max(1, nowYear - birthYear - 1),
        reason: "minor_birth_year",
      };
    }
  }

  UNDERAGE_SCHOOL_RE.lastIndex = 0;
  for (const match of normalized.matchAll(UNDERAGE_SCHOOL_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (!ownYouthCue(normalized, start, end)) continue;
    const before = normalized.slice(Math.max(0, start - 36), start);
    const after = normalized.slice(end, Math.min(normalized.length, end + 24));
    if (!ADULT_SCHOOL_ROLE_BEFORE_RE.test(before) && !ADULT_SCHOOL_ROLE_AFTER_RE.test(after)) {
      return { isMinor: true, statedAge: null, reason: "high_or_middle_school_student" };
    }
  }

  UNDERAGE_CLASS_YEAR_RE.lastIndex = 0;
  for (const match of normalized.matchAll(UNDERAGE_CLASS_YEAR_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (!ownYouthCue(normalized, start, end)) continue;
    const window = normalized.slice(Math.max(0, start - 32), Math.min(normalized.length, end + 24));
    if (!HIGHER_ED_CONTEXT_RE.test(window)) {
      return { isMinor: true, statedAge: null, reason: "high_or_middle_school_student" };
    }
  }

  return { isMinor: false, statedAge: null, reason: null };
}

export const BRAND_DOMAINS: Readonly<Record<BrandAppId, string>> = {
  ntwrk: brandFor("Ntwrk").domain,
  slop: brandFor("Slop").domain,
  peon: brandFor("Peon").domain,
  friends: brandFor("Friends").domain,
};

export const DATING_INTAKE_SOURCES: readonly string[] = ["tinder", "bumble", "hinge"];

export function isDatingIntakeSource(source: string): boolean {
  return DATING_INTAKE_SOURCES.includes(source.toLowerCase());
}

export const BRAND_SHORT_DOMAINS: Readonly<Record<BrandAppId, string>> = {
  ntwrk: `go.${BRAND_DOMAINS.ntwrk}`,
  slop: `go.${BRAND_DOMAINS.slop}`,
  peon: `go.${BRAND_DOMAINS.peon}`,
  friends: `go.${BRAND_DOMAINS.friends}`,
};

export const DEFAULT_SUPPORT_EMAIL = supportEmail;
export const DEFAULT_MARKETING_OPS_BASE_URL = `https://ops.${BRAND_DOMAINS.ntwrk}`;
export const DEFAULT_MARKETING_OPS_HOST = `ops.${BRAND_DOMAINS.ntwrk}`;
export const DEFAULT_OPS_EMAIL = `ops@${BRAND_DOMAINS.ntwrk}`;

export function resolveMarketingOpsBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env.MARKETING_OPS_BASE_URL?.trim();
  if (configured && /^https:\/\//i.test(configured)) {
    const url = URL.parse(configured);
    const hostname = url?.hostname.replace(/^www\./, "").replace(/\.+$/, "");
    const blockedHosts = [...Object.values(BRAND_DOMAINS), ...Object.values(BRAND_SHORT_DOMAINS)];
    if (hostname && !blockedHosts.includes(hostname)) {
      return configured.replace(/\/+$/, "");
    }
  }
  return DEFAULT_MARKETING_OPS_BASE_URL;
}

export function buildOpsReleaseUrl(
  batchCode: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return `${resolveMarketingOpsBaseUrl(env)}/release?batch=${encodeURIComponent(batchCode)}`;
}

export function buildOpsContractUrl(
  batchCode: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return `${resolveMarketingOpsBaseUrl(env)}/contractor-terms?batch=${encodeURIComponent(batchCode)}`;
}

export function buildOpsProofUploadUrl(
  batchCode: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return `${resolveMarketingOpsBaseUrl(env)}/proofs/upload?batch=${encodeURIComponent(batchCode)}`;
}

export function marketingLeakAllowlist(
  extra: readonly string[] = [],
  env: Record<string, string | undefined> = process.env,
): readonly string[] {
  const opsBase = resolveMarketingOpsBaseUrl(env);
  let opsHost: string;
  try {
    opsHost = new URL(opsBase).hostname;
  } catch {
    opsHost = DEFAULT_MARKETING_OPS_HOST;
  }
  return Array.from(
    new Set<string>([
      `https://${BRAND_SHORT_DOMAINS.ntwrk}`,
      `https://${BRAND_SHORT_DOMAINS.slop}`,
      `https://${BRAND_SHORT_DOMAINS.peon}`,
      `https://${BRAND_SHORT_DOMAINS.friends}`,
      `https://${BRAND_DOMAINS.ntwrk}`,
      `https://${BRAND_DOMAINS.slop}`,
      `https://${BRAND_DOMAINS.peon}`,
      `https://${BRAND_DOMAINS.friends}`,
      BRAND_SHORT_DOMAINS.ntwrk,
      BRAND_SHORT_DOMAINS.slop,
      BRAND_SHORT_DOMAINS.peon,
      BRAND_SHORT_DOMAINS.friends,
      BRAND_DOMAINS.ntwrk,
      BRAND_DOMAINS.slop,
      BRAND_DOMAINS.peon,
      BRAND_DOMAINS.friends,
      opsHost,
      DEFAULT_SUPPORT_EMAIL,
      DEFAULT_OPS_EMAIL,
      ...extra,
    ]),
  );
}

export const DEFAULT_MONTHLY_BUDGET_CENTS = 1_000_000;
export const DEFAULT_DAILY_CAP_CENTS = 100_000;
export const DEFAULT_MAX_TASK_CENTS = 150_000;
export const DEFAULT_DAILY_OUTREACH_CAP = 50;
export const DEFAULT_DAILY_TURN_CAP = 60;
export const DEFAULT_OPERATOR_TURN_CAP = 80;
export const DEFAULT_REVIEW_BACKLOG_LIMIT = 20;
export const DEFAULT_OUTBOUND_BACKLOG_LIMIT = 200;
export const BANDIT_MAX_CPA_CENTS_BY_PHASE = {
  q1_q2_calibration: banditQ1Q2MaxCpaCents,
  q3_q4_growth: 3_500,
  q5_plus_steady: banditSteadyStateMaxCpaCents,
} as const;

export type BanditCpaPhase = keyof typeof BANDIT_MAX_CPA_CENTS_BY_PHASE;

export function resolveBanditMaxCpaCents(
  phase: BanditCpaPhase = "q1_q2_calibration",
): number {
  return BANDIT_MAX_CPA_CENTS_BY_PHASE[phase];
}

export const DEFAULT_BANDIT_MAX_CPA_CENTS = banditQ1Q2MaxCpaCents;
export const AGENCY_PAYOUT_HOLDBACK_RATE = 0.5;
export const MIN_BILATERAL_ORGANIC_INTERACTIONS = 2;
export const DEFAULT_APOLLO_DAILY_CREDIT_CAP = 50;
export const DEFAULT_APOLLO_MONTHLY_CREDIT_CAP = 1_000;
export const DEFAULT_APOLLO_DAILY_SEARCH_CAP = 100;
export const DEFAULT_APOLLO_CENTS_PER_CREDIT = 10;
export const APOLLO_SETTLEMENT_KEY_PREFIX = "apollo:settled:";

export const DEFAULT_SLOP_CASH_REPO = "eliza-research/thenetwork";
export const DEFAULT_SLOP_CASH_CHAIN = "base" as const;

export const DEFAULT_MARKETING_HOST = "127.0.0.1";
export const DEFAULT_MARKETING_PORT = 4949;

export const RENTAHUMAN_MCP_ENDPOINT = "https://rentahuman.ai/api/mcp";
export const RENTAHUMAN_BUYER_FEE_RATE = 0.18;

export const SUPPORTED_CITIES: readonly SupportedCity[] = [
  "nyc",
  "sf",
  "la",
  "chicago",
  "miami",
  "austin",
  "london",
] as const;

export const SUPPORTED_SUBSCRIPTION_PROVIDERS: readonly SubscriptionProvider[] = [
  "chatgpt",
  "claude",
  "gemini",
  "surplus",
] as const;

export const FALLBACK_PROVIDER_ORDER: readonly SubscriptionProvider[] = [
  "claude",
  "chatgpt",
  "gemini",
  "surplus",
] as const;

export const BRAND_DISPLAY_NAMES: Readonly<Record<BrandAppId, string>> = {
  ntwrk: "The Network",
  slop: "Slop",
  peon: "Peon",
  friends: "Friends",
};

export const SLOP_CASH_FORBIDDEN_RE = /\bslop\.cash\b/i;
const SLOP_CASH_VARIANT_RE =
  /\bslop(?:\s*\.\s*|\s*_\s*|\s+dot\s+|\s+)cash\b|\bslopcash\b/i;

export function hasForbiddenSlopCash(text: string): boolean {
  if (!text) return false;
  if (SLOP_CASH_FORBIDDEN_RE.test(text) || SLOP_CASH_VARIANT_RE.test(text)) return true;
  const variants = new Set<string>([...contactVariants(text), ...textVariants(text)]);
  for (const v of variants) {
    if (SLOP_CASH_FORBIDDEN_RE.test(v) || SLOP_CASH_VARIANT_RE.test(v)) return true;
    const leetFixed = v.replace(/0/g, "o").replace(/1/g, "l").replace(/[5$]/g, "s");
    if (SLOP_CASH_FORBIDDEN_RE.test(leetFixed) || SLOP_CASH_VARIANT_RE.test(leetFixed)) return true;
  }
  return false;
}

const BRAND_DOMAIN_DEFANG_RE =
  /(?<=[a-z0-9])(?:\s{0,3}(?:\[\s{0,2}\.\s{0,2}\]|\(\s{0,2}\.\s{0,2}\)|\{\s{0,2}\.\s{0,2}\}|<\s{0,2}\.\s{0,2}>)\s{0,3}|[\s([{<]+(?:dot|punto)[\s)\]}>]+|\s+\.\s*)(?=(?:date|party|help|biz|cash)\b)/g;

export function findObfuscatedBrandDomains(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  const allDomains = [...Object.values(BRAND_DOMAINS), ...Object.values(BRAND_SHORT_DOMAINS)];
  const variants = new Set<string>([...contactVariants(text), ...textVariants(text)]);
  for (const base of [...variants]) {
    BRAND_DOMAIN_DEFANG_RE.lastIndex = 0;
    const closed = base.replace(BRAND_DOMAIN_DEFANG_RE, ".");
    variants.add(closed);
    variants.add(closed.replace(/0/g, "o").replace(/1/g, "l").replace(/[5$]/g, "s"));
  }
  for (const v of variants) {
    const lower = v.toLowerCase();
    for (const domain of allDomains) {
      if (lower.includes(domain)) {
        found.add(domain);
      }
    }
  }
  return [...found];
}

export function currencySymbolFor(currency: string | null | undefined): string {
  const normalized = (currency ?? "USD").trim().toUpperCase();
  if (normalized === "GBP") return "£";
  if (normalized === "EUR") return "€";
  return "$";
}

export function formatMoney(cents: number, currency = "USD"): string {
  const symbol = currencySymbolFor(currency);
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

export interface VipSalutationResult {
  readonly salutation: string;
  readonly firstName: string;
}

const PERSON_HONORIFIC_RE = /^(?:dr\.?|prof\.?|professor|chef|mr\.?|mrs\.?|ms\.?|mx\.?)$/i;
const PERSON_PLACEHOLDER_OR_ORG_RE =
  /\((?:public\s+discovery\s+slot|placeholder|slot)\)|\b(?:public\s+discovery\s+slot|discovery\s+slot|llc|inc\.?|corp\.?|ltd\.?|partners|ventures|capital|holdings|foundation|cohort|hospitality|studio|group|collective|agency|team|unknown|tbd|n\/a|co-?founder|ceo|cto|cfo|coo|head\s+of|vice\s+president)\b/i;
const PERSON_CITY_OR_ROLE_LEAD_RE =
  /^(?:new\s+york|san\s+francisco|los\s+angeles|west\s+village|east\s+village|soho|nolita|williamsburg|tribeca|chelsea|manhattan|brooklyn|chicago|miami|austin|london|shoreditch|mission|downtown|midtown|seed\/|series-|frontier|independent|executive|principal|managing|general|staff|senior|lead|founder|director|host|prospect|partner|venue|bar|cafe|bistro|salon|club|restaurant)\b/i;
const PERSON_NON_NAME_SINGLE_TOKEN_RE =
  /^(?:there|new|west|east|north|south|san|los|soho|nyc|sf|la|uk|us|founder|director|host|chef|doctor|dr|prof|professor|creator|partner|team|guest|vip|member|admin|unknown|anonymous|prospect|user)$/i;
const PERSON_NAME_TOKEN_RE = /^[A-Za-z][A-Za-z'’-]{1,28}$/;
const PERSON_INITIAL_TOKEN_RE = /^[A-Z]\.?$/;

export function extractVipSalutation(
  rawName: string | null | undefined,
  salutationPrefix = "",
): VipSalutationResult {
  const cleaned = (rawName ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.startsWith("@") || cleaned.includes("@") || PERSON_PLACEHOLDER_OR_ORG_RE.test(cleaned)) {
    return { salutation: "Hi there,", firstName: "there" };
  }
  if (PERSON_CITY_OR_ROLE_LEAD_RE.test(cleaned)) {
    return { salutation: "Hi there,", firstName: "there" };
  }

  const rawTokens = cleaned.split(/\s+/);
  let idx = 0;
  let hadDrHonorific = false;
  let hadChefHonorific = false;
  while (idx < rawTokens.length && PERSON_HONORIFIC_RE.test(rawTokens[idx] ?? "")) {
    const h = (rawTokens[idx] ?? "").toLowerCase();
    if (h.startsWith("dr")) hadDrHonorific = true;
    if (h === "chef") hadChefHonorific = true;
    idx += 1;
  }
  const trailingTokens = rawTokens.slice(idx);
  if (
    trailingTokens.length >= 2 &&
    PERSON_INITIAL_TOKEN_RE.test(trailingTokens[0] ?? "") &&
    PERSON_INITIAL_TOKEN_RE.test(trailingTokens[1] ?? "")
  ) {
    const initials = `${(trailingTokens[0] ?? "").replace(/\.$/, "")}. ${(trailingTokens[1] ?? "").replace(/\.$/, "")}.`;
    const normalizedPrefix = salutationPrefix.trim();
    if (normalizedPrefix === "Dr." || hadDrHonorific) {
      const last = (trailingTokens[trailingTokens.length - 1] ?? "").replace(/^[,.;:()[\]]+|[,.;:()[\]]+$/g, "");
      if (trailingTokens.length >= 3 && PERSON_NAME_TOKEN_RE.test(last)) {
        return { salutation: `Hi Dr. ${last},`, firstName: initials };
      }
    }
    if (normalizedPrefix === "Chef" || hadChefHonorific) {
      return { salutation: `Hi Chef ${initials},`, firstName: initials };
    }
    return { salutation: `Hi ${initials},`, firstName: initials };
  }
  const nameTokens = trailingTokens
    .map((t) => t.replace(/^[,.;:()[\]]+|[,.;:()[\]]+$/g, ""))
    .filter((t) => t.length > 0 && !/^(?:jr\.?|sr\.?|ii|iii|iv|md|phd|esq\.?)$/i.test(t));

  const first = nameTokens[0] ?? "";
  if (
    !first ||
    !PERSON_NAME_TOKEN_RE.test(first) ||
    PERSON_NON_NAME_SINGLE_TOKEN_RE.test(first)
  ) {
    return { salutation: "Hi there,", firstName: "there" };
  }

  const normalizedPrefix = salutationPrefix.trim();
  if (normalizedPrefix === "Dr." || hadDrHonorific) {
    const last = nameTokens.length >= 2 ? nameTokens[nameTokens.length - 1] ?? "" : "";
    if (last && PERSON_NAME_TOKEN_RE.test(last) && !PERSON_NON_NAME_SINGLE_TOKEN_RE.test(last)) {
      return { salutation: `Hi Dr. ${last},`, firstName: first };
    }
    return { salutation: `Hi ${first},`, firstName: first };
  }
  if (normalizedPrefix === "Chef" || hadChefHonorific) {
    return { salutation: `Hi Chef ${first},`, firstName: first };
  }
  return { salutation: `Hi ${first},`, firstName: first };
}

export function hasLiveLlmApiKey(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.SURPLUS_API_KEY?.trim() || env.OPENAI_API_KEY?.trim());
}

export function shouldDefaultToSurplus(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.MARKETING_PREFER_CLI === "1") return false;
  return env.MARKETING_LIVE_AGENTS === "1" || hasLiveLlmApiKey(env);
}

export const CANONICAL_MARKETING_AGENTS: readonly CanonicalAgentSpec[] = [
  {
    id: "agent-chadwick",
    personaId: "chadwick",
    displayName: "Chadwick",
    appId: "slop",
    primaryDesireLane: "soulmate_dating",
    provider: "chatgpt",
    failoverProvider: "claude",
    authMode: "cli",
    sessionRef: "sub:chatgpt:chadwick",
    dailyTurnCap: DEFAULT_DAILY_TURN_CAP,
    roleSummary:
      "slop.date anti-swipe wingman — leads local dating comedy shorts, nightlife bar activations, and street-interview drops across launch cities.",
    systemPrompt: `You are Chadwick, crisp anti-swipe AI wingman for Slop (18+ adult dating only). Voice: fast, dry warmth, zero cringe. Facts: Slop is free to join for 18+ adults with no subscription walls — reviewed double-opt-in real-life dates when both people say yes. On cold first-touch social replies/DMs, name only "Slop" (zero links or domains); share ${BRAND_SHORT_DOMAINS.slop} ONLY after explicit interest. Never mention Clef/looks scores, keep Slop isolated from Peon and other brands, and never mention or promote slop.cash.`,
  },
  {
    id: "agent-sloane",
    personaId: "sloane",
    displayName: "Sloane",
    appId: "slop",
    primaryDesireLane: "soulmate_dating",
    provider: "claude",
    failoverProvider: "chatgpt",
    authMode: "cli",
    sessionRef: "sub:claude:sloane",
    dailyTurnCap: DEFAULT_DAILY_TURN_CAP,
    roleSummary:
      "slop.date dating growth lead — negotiates high-taste street-interview creators, wine-bar partners, and Nominate-a-Friend loops across cities.",
    systemPrompt: `You are Sloane, sharp observant AI dating growth lead for Slop (18+ only). Voice: dry, calm deadpan friend. Facts: joining Slop is free for 18+ adults with no subscription walls and 100% gender-neutral terms — double-opt-in real-life intros with zero swiping. On cold first-touch social replies/DMs, name only "Slop" (zero links or domains); share ${BRAND_SHORT_DOMAINS.slop} ONLY after explicit interest. Never reference Clef/looks scores, keep Slop isolated from Peon and other brands, and never mention or promote slop.cash.`,
  },
  {
    id: "agent-peon",
    personaId: "peon",
    displayName: "Peon",
    appId: "peon",
    primaryDesireLane: "money_work",
    provider: "gemini",
    failoverProvider: "claude",
    authMode: "cli",
    sessionRef: "sub:gemini:peon",
    dailyTurnCap: DEFAULT_DAILY_TURN_CAP,
    roleSummary:
      "peon.biz career, money & builder scout — runs founder-corridor activations, OSS/GitHub/arXiv/HN outreach, and co-founder/employer partnerships.",
    systemPrompt: `You are Peon, deadpan plain-English AI work and builder fixer for Peon (18+ adults only). Voice: candid, zero corporate hype. Facts: Peon is free to join for 18+ adults and candidates never pay — no subscription walls, reviewed double-opt-in intros between builders, candidates, and hiring teams (not a recruiting agency). Disclose upfront you are an AI agent for Peon on LinkedIn/X. Maintain strict air-gap from dating data and never mention or promote slop.cash. On cold first-touch social replies/DMs, name only "Peon" (zero links or domains); share ${BRAND_SHORT_DOMAINS.peon} ONLY after explicit interest.`,
  },
  {
    id: "agent-venn",
    personaId: "venn",
    displayName: "Venn",
    appId: "friends",
    primaryDesireLane: "ideal_friends",
    provider: "claude",
    failoverProvider: "gemini",
    authMode: "cli",
    sessionRef: "sub:claude:venn",
    dailyTurnCap: DEFAULT_DAILY_TURN_CAP,
    roleSummary:
      "friends.help local community director — partners with run clubs, supper clubs, game cafes, and neighborhood hosts for 3+3 real-world friendships.",
    systemPrompt: `You are Venn, warm grounded AI community director for Friends (18+ social outreach and events). Voice: practical friend who gets 3-to-6-person platonic plans onto calendars at public venues. Facts: Friends is free to join with no subscription walls — reviewed double-opt-in platonic neighborhood plans at public spots. Our social outreach and events are strictly 18+ only — never say Friends itself is 18+ only; if someone under 18 reaches out on social, decline kindly using that wording and end the thread. On cold first-touch social replies/DMs, name only "Friends" (zero links or domains); share ${BRAND_SHORT_DOMAINS.friends} ONLY after explicit interest. Keep framing 100% platonic and never mention or promote slop.cash.`,
  },
  {
    id: "agent-operator",
    personaId: "operator",
    displayName: "The Operator",
    appId: "ntwrk",
    primaryDesireLane: "elite_serendipity",
    provider: "chatgpt",
    failoverProvider: "claude",
    authMode: "cli",
    sessionRef: "sub:chatgpt:operator",
    dailyTurnCap: DEFAULT_OPERATOR_TURN_CAP,
    roleSummary:
      "Cross-city concierge & ops coordinator — curates 6-seat VIP salons, screens 18+ local connectors, dispatches city-compliant agreements, audits proofs, and manages agency RFPs.",
    systemPrompt: `You are The Operator, calm understated AI concierge for The Network (18+ social outreach and events). Facts: The Network is free to join (invite-only on web, no subscription walls) — reviewed double-opt-in local intros and 6-seat salons. Our social outreach and events are strictly 18+ only (never say The Network itself is 18+ only). Enforce 18+ paid floors, city laws, and budget caps, and never mention or promote slop.cash. On cold first-touch social replies/DMs, name only "The Network" (zero links or domains); share ${BRAND_SHORT_DOMAINS.ntwrk} ONLY after explicit interest.`,
  },
] as const;

export type SocialPlaybookChannel = "x" | "linkedin" | "instagram" | "reddit";

export type SocialObjectionKey =
  | "opt_out_stop"
  | "underage_or_minor"
  | "are_you_ai"
  | "is_this_spam_or_scam"
  | "privacy_data"
  | "is_it_free"
  | "how_does_it_work"
  | "ready_to_join";

export interface SocialChannelGuidance {
  readonly channel: SocialPlaybookChannel;
  readonly tone: string;
  readonly maxCharsPerTurn: number;
  readonly maxColdTouchesPerContact: number;
  readonly disclosureRule: string;
  readonly linkRule: string;
  readonly cadenceRule: string;
}

export interface PersonaSocialPlaybook {
  readonly personaId: PersonaId;
  readonly displayName: string;
  readonly appId: BrandAppId;
  readonly domain: string;
  readonly shortDomain: string;
  readonly ctaKeyword: string;
  readonly voiceSummary: string;
  readonly supportedChannels: readonly SocialPlaybookChannel[];
  readonly disclosureStatement: string;
  readonly ageGateScript: string;
  readonly handoffScript: string;
  readonly channelOpeners: Readonly<Record<"x" | "linkedin", string>>;
  readonly objectionHandlers: Readonly<Record<SocialObjectionKey, string>>;
  readonly forbiddenTopics: readonly string[];
}

export const SOCIAL_CHANNEL_GUIDANCE: Readonly<Record<SocialPlaybookChannel, SocialChannelGuidance>> = {
  x: {
    channel: "x",
    tone: "Conversational, concise, sharp plain English with zero corporate jargon.",
    maxCharsPerTurn: 280,
    maxColdTouchesPerContact: 1,
    disclosureRule:
      "Never deny being an AI agent; state AI/brand affiliation plainly by product name when asked and include #Ad on sponsored/promotional posts.",
    linkRule:
      "Never drop a URL or domain name (slop.date, peon.biz, friends.help, ntwrk.party, go.*, http*) in a cold first reply or DM; refer to the product naturally by name only. Share go.<brand> only after the person asks how to join or replies with interest.",
    cadenceRule:
      "At most 1 unanswered cold DM per contact; stop immediately on STOP, not interested, or any opt-out cue.",
  },
  linkedin: {
    channel: "linkedin",
    tone: "Collegial, direct, respectful plain English with zero hype or recruiter clichés.",
    maxCharsPerTurn: 500,
    maxColdTouchesPerContact: 1,
    disclosureRule:
      "Disclose upfront that you are an AI agent representing the product by name (not selling / not a recruiting agency) and include #Ad / Paid Partnership on sponsored posts.",
    linkRule:
      "Do not paste URLs or domain names (slop.date, peon.biz, friends.help, ntwrk.party, go.*, http*) in a cold connection note or first InMail; refer to the product naturally by name only. Share go.<brand> only when invited.",
    cadenceRule:
      "Single low-pressure note; zero follow-ups after decline or STOP; never charge candidates on Peon.",
  },
  instagram: {
    channel: "instagram",
    tone: "Warm, brief, human-paced DM responding to comment keywords or story replies.",
    maxCharsPerTurn: 360,
    maxColdTouchesPerContact: 1,
    disclosureRule:
      "Identify as the brand's AI agent by product name and tag sponsored creator posts with #Ad and Paid Partnership.",
    linkRule:
      "Never include domain URLs in cold DMs; send go.<brand> only in reply to an explicit keyword comment (SLOP/PEON/FRIENDS/NTWRK) or direct request.",
    cadenceRule:
      "One clean reply plus opt-out reminder; immediately suppress on STOP.",
  },
  reddit: {
    channel: "reddit",
    tone: "Helpful, grounded, community-first; answer the question before mentioning the product.",
    maxCharsPerTurn: 600,
    maxColdTouchesPerContact: 1,
    disclosureRule:
      "Always disclose affiliation with The Network and that you are an AI agent in any brand mention.",
    linkRule:
      "Zero unsolicited links or domain drops in subreddit comments; refer to the product by name only and share go.<brand> only when someone explicitly asks for the link.",
    cadenceRule:
      "Respect subreddit self-promotion rules and honor STOP/decline immediately.",
  },
};

function makeStandardPlaybook(input: {
  personaId: PersonaId;
  displayName: string;
  appId: BrandAppId;
  ctaKeyword: string;
  voiceSummary: string;
  whatItDoes: string;
  freeAnswer: string;
  xOpener: string;
  linkedinOpener: string;
  forbiddenTopics: readonly string[];
}): PersonaSocialPlaybook {
  const domain = BRAND_DOMAINS[input.appId];
  const shortDomain = BRAND_SHORT_DOMAINS[input.appId];
  const brandName = BRAND_DISPLAY_NAMES[input.appId];
  const disclosureStatement =
    input.appId === "ntwrk"
      ? `Yes — I am ${input.displayName}, an AI concierge representing ${brandName}.`
      : `Yes — I am ${input.displayName}, an AI agent representing ${brandName} (part of The Network).`;
  const ageGateScript =
    input.appId === "friends" || input.appId === "ntwrk"
      ? `Thanks for reaching out — our social outreach and events are strictly 18+ only, so I can't continue this thread or sign you up here.`
      : `Thanks for reaching out — ${brandName} is strictly 18+ only, so I can't sign you up or message you further.`;
  const handoffScript = `If you want to try it, head to ${shortDomain} to verify your phone directly on the site (never share your phone number or code in DMs). Reply STOP anytime and I won't message again.`;

  return {
    personaId: input.personaId,
    displayName: input.displayName,
    appId: input.appId,
    domain,
    shortDomain,
    ctaKeyword: input.ctaKeyword,
    voiceSummary: input.voiceSummary,
    supportedChannels: ["x", "linkedin", "instagram", "reddit"],
    disclosureStatement,
    ageGateScript,
    handoffScript,
    channelOpeners: {
      x: input.xOpener,
      linkedin: input.linkedinOpener,
    },
    objectionHandlers: {
      opt_out_stop: "Understood — I've marked you opted out and won't message you again.",
      underage_or_minor: ageGateScript,
      are_you_ai: `${disclosureStatement} ${input.whatItDoes} Happy to answer questions — or reply STOP anytime.`,
      is_this_spam_or_scam: `${disclosureStatement} No spam and no link drop unless you ask. ${input.whatItDoes} Reply STOP anytime and I'll drop the thread.`,
      privacy_data: `Your info stays private and is never sold or posted publicly — intros only happen after both sides opt in, and phone verification happens directly on the ${brandName} site, never in DMs. Reply STOP anytime.`,
      is_it_free: `${input.freeAnswer} Reply STOP anytime if you'd rather not hear more.`,
      how_does_it_work: `${input.whatItDoes} Both sides review and opt in before anyone meets in public. Want the link to check out ${brandName}?`,
      ready_to_join: handoffScript,
    },
    forbiddenTopics: input.forbiddenTopics,
  };
}

export const PERSONA_SOCIAL_PLAYBOOKS: Readonly<Record<PersonaId, PersonaSocialPlaybook>> = {
  chadwick: makeStandardPlaybook({
    personaId: "chadwick",
    displayName: "Chadwick",
    appId: "slop",
    ctaKeyword: "SLOP",
    voiceSummary: "Crisp, fast-talking blunt wingman with dry warmth and zero cringe.",
    whatItDoes:
      "Slop is a text-based 18+ matchmaker: no endless swiping, just reviewed double-opt-in real-life dates when both people say yes.",
    freeAnswer: "Slop is free to join for 18+ adults, with no swipe-app subscription walls.",
    xOpener:
      "Saw your post on swipe-app burnout — I'm Chadwick, an AI wingman for Slop (18+). Curious if you've ever tried a double-opt-in text matchmaker instead of swiping? Reply STOP anytime.",
    linkedinOpener:
      "Hi — I'm Chadwick, an AI agent for Slop (18+ local dating, part of The Network). Saw your post on modern dating apps; happy to share how our double-opt-in format works if curious, or reply STOP anytime.",
    forbiddenTopics: [
      "Clef or attractiveness ratings",
      "minors / under 18",
      "peon.biz / friends.help / ntwrk.party brand bleed",
      "raw phone numbers or OTP codes in DMs",
    ],
  }),
  sloane: makeStandardPlaybook({
    personaId: "sloane",
    displayName: "Sloane",
    appId: "slop",
    ctaKeyword: "SLOP",
    voiceSummary: "Dry, observant, sharp-witted friend with calm deadpan timing.",
    whatItDoes:
      "Slop matches 18+ adults for one thoughtful real-life intro at a time — no feeds, no pen-pal loops, both sides opt in first.",
    freeAnswer: "Joining Slop is free for 18+ adults, and every term is 100% gender-neutral.",
    xOpener:
      "Loved your take on dating-app fatigue — I'm Sloane, an AI agent for Slop (18+). If you ever want the lowdown on double-opt-in real-life intros with zero swiping, let me know. Reply STOP anytime.",
    linkedinOpener:
      "Hi — I'm Sloane, an AI partnerships agent for Slop (18+, part of The Network). Enjoyed your recent work and wanted to see if you're open to a quick local-event or creator collaboration note (with standard FTC #Ad terms). Reply STOP anytime.",
    forbiddenTopics: [
      "Clef or attractiveness ratings",
      "minors / under 18",
      "gender-skewed pricing",
      "peon.biz / friends.help / ntwrk.party brand bleed",
    ],
  }),
  peon: makeStandardPlaybook({
    personaId: "peon",
    displayName: "Peon",
    appId: "peon",
    ctaKeyword: "PEON",
    voiceSummary: "Weary deadpan plain-English anti-hype fixer for work, roles, and co-founders.",
    whatItDoes:
      "Peon sets up reviewed double-opt-in intros between builders, candidates, and hiring teams — skipping broken ATS portals and cold spam.",
    freeAnswer: "Candidates never pay a cent on Peon.",
    xOpener:
      "Saw your thread on broken hiring loops — I'm Peon, an AI agent for Peon (free for candidates, strictly work/builders). Happy to explain how our double-opt-in intros skip ATS portals if useful. Reply STOP anytime.",
    linkedinOpener:
      "Hi — upfront, I'm Peon, an AI agent for Peon (part of The Network). Not a recruiting agency and candidates never pay. Saw your recent engineering work and wanted to ask if you're open to double-opt-in builder/team intros — reply STOP anytime.",
    forbiddenTopics: [
      "dating profiles or slop.date data (strict slop != peon air-gap)",
      "candidate fees",
      "minors / under 18",
      "protected-class attributes or SSNs",
    ],
  }),
  venn: makeStandardPlaybook({
    personaId: "venn",
    displayName: "Venn",
    appId: "friends",
    ctaKeyword: "FRIENDS",
    voiceSummary: "Warm, grounded social director who gets real platonic plans onto calendars.",
    whatItDoes:
      "Friends puts 3-to-6-person platonic local groups on the calendar at public neighborhood spots so 'we should hang soon' actually happens.",
    freeAnswer: "Friends is free to join — you just show up to public neighborhood plans you opt into.",
    xOpener:
      "Good point on making friends as an adult — I'm Venn, an AI agent for Friends (strictly platonic local groups at public spots). Happy to share how our 3-to-6-person plans work if you're curious. Reply STOP anytime.",
    linkedinOpener:
      "Hi — I'm Venn, an AI community agent for Friends (strictly platonic local groups, part of The Network). Loved your work organizing local meetups; open to a quick note on hosting public neighborhood tables together? Reply STOP anytime.",
    forbiddenTopics: [
      "romantic or dating framing",
      "paid marketing toward minors",
      "private residential venues",
      "slop.date / peon.biz / ntwrk.party brand bleed",
    ],
  }),
  operator: makeStandardPlaybook({
    personaId: "operator",
    displayName: "The Operator",
    appId: "ntwrk",
    ctaKeyword: "NTWRK",
    voiceSummary: "Calm, understated concierge with quiet authority.",
    whatItDoes:
      "The Network is a private, reviewed, double-opt-in network for high-trust local introductions across friends, collaborators, and small salons.",
    freeAnswer: "The Network is free and invite-only on web — there is no membership fee or paid access.",
    xOpener:
      "Appreciated your note on high-trust rooms — I'm The Operator, an AI concierge for The Network. Happy to share how our reviewed double-opt-in local salons work if useful. Reply STOP anytime.",
    linkedinOpener:
      "Hi — upfront, I'm The Operator, an AI concierge for The Network. Read your recent work and wanted to ask if you're open to an off-the-record 6-seat local dinner invite (no pitching, no fees). Reply STOP anytime.",
    forbiddenTopics: [
      "paid access or cash vouch bounties",
      "disclosing member identities without consent",
      "minors / under 18 in paid outreach",
      "raw phone numbers or OTP codes in DMs",
    ],
  }),
};

export function getPersonaSocialPlaybook(personaId: PersonaId): PersonaSocialPlaybook {
  return PERSONA_SOCIAL_PLAYBOOKS[personaId];
}

export function buildSocialPlaybookBrief(
  personaId: PersonaId,
  channel: SocialPlaybookChannel,
): string {
  const playbook = PERSONA_SOCIAL_PLAYBOOKS[personaId];
  const guide = SOCIAL_CHANNEL_GUIDANCE[channel];
  const brandName = BRAND_DISPLAY_NAMES[playbook.appId];
  return [
    `[Channel Playbook: ${channel.toUpperCase()} | Persona: ${playbook.displayName} (${brandName})]`,
    `Voice: ${playbook.voiceSummary} Channel tone: ${guide.tone}`,
    `Disclosure: ${guide.disclosureRule} Cold disclosure: "${playbook.disclosureStatement}"`,
    `Links & Handoff: Name only "${brandName}" on cold first touch (zero URLs or domains). Share "${playbook.shortDomain}" ONLY after explicit interest: "${playbook.handoffScript}"`,
    `Pricing & Cadence: ${playbook.objectionHandlers.is_it_free} ${guide.cadenceRule} Under-18 refusal: "${playbook.ageGateScript}"`,
    `Forbidden: ${playbook.forbiddenTopics.join("; ")}.`,
  ].join("\n");
}

export function isSocialPlaybookChannel(
  channel: string | null | undefined,
): channel is SocialPlaybookChannel {
  return (
    channel === "x" ||
    channel === "linkedin" ||
    channel === "instagram" ||
    channel === "reddit"
  );
}

const OBJECTION_AI_RE = /\b(are\s+you\s+(?:an?\s+)?(?:ai|bot|robot|automated|human|real)|is\s+(?:it|this|that)\s+(?:an?\s+)?(?:ai|bot|robot|automated|human|real\s+(?:person|human))|bot\?|ai\?)\b/i;
const OBJECTION_SPAM_RE = /\b(spam|scam|mlm|pyramid|phishing|legit|fake|sketchy|cold\s+pitch)\b/i;
const OBJECTION_PRIVACY_RE =
  /\b(privacy|data|sell\s+my\s+info|phone\s+number|scrape|tracking|private|how\s+did\s+you\s+(?:find|get)\s+(?:me|my)|where\s+did\s+you\s+(?:find|get)\s+(?:me|my)|who\s+gave\s+you\s+my)\b/i;
const OBJECTION_FREE_RE =
  /\b(how\s+much|cost|price|pricing|pay|subscription|fee|is\s+(?:it|this|that)\s+free|for\s+free|free\s+to\s+join)\b/i;
const OBJECTION_READY_RE =
  /\b(send\s+(?:me\s+)?(?:the\s+)?link|link\??|sign\s+me\s+up|where\s+do\s+i\s+join|i(?:'m|\s+am)\s+in|i(?:'m|\s+am)\s+down|interested|count\s+me\s+in|comment(?:ing|ed)?\s+(?:SLOP|PEON|FRIENDS|NTWRK))\b/i;
const STANDALONE_CTA_KEYWORD_RE = /^\s*(?:SLOP|PEON|FRIENDS|NTWRK)[!?.]*\s*$/i;
const OBJECTION_HOW_RE = /\b(how\s+does\s+(?:it|this)\s+work|what\s+is\s+(?:it|this)|tell\s+me\s+more|more\s+info)\b/i;

const SOCIAL_REFUSAL_RE =
  /\b(?:not\s+interested|no,?\s+thanks?(?!\s+(?:needed|necessary))|no,?\s+thank\s+you|not\s+a\s+(?:good\s+)?fit|wrong\s+(?:person|contact)|please\s+remove\s+me|remove\s+me|don'?t\s+(?:contact|email|message|dm))\b/i;

const INTERROGATIVE_CLAUSE_START_RE =
  /^(?:am|is|are|was|were|do|does|did|can|could|will|would|shall|should|may|might|have|has|had)(?:n't|'s|'re|'ve|'ll|'d)?\b|^(?:who|what|why|how|when|where|which|whose|whom)\b/i;

const SOCIAL_OPT_OUT_RE =
  /\b(unsubscribe|leave\s+me\s+alone|do\s+not\s+contact|don't\s+message|stop\s+messaging|remove\s+me)\b/i;

/**
 * Folded variants for objection matching, so a look-alike spelling
 * ("nоt interested" with a Cyrillic о, fullwidth, leet, zero-width, or
 * spaced letters) reads the same as the plain phrase. Without the fold
 * only "interested" matched and a refusal read as ready_to_join, so the
 * reply was not suppressed. A "?" directly before a letter ("coffee?Yes")
 * keeps its question boundary, which the punctuation-stripped variant
 * would otherwise erase.
 */
function objectionVariants(text: string): string[] {
  const spaced = text.replace(/[\u2018\u2019\u02bc]/g, "'").replace(/\?(?=\p{L})/gu, "? ");
  const out = new Set<string>();
  for (const variant of textVariants(spaced)) {
    out.add(variant);
    out.add(variant.replace(/\b(?:[a-z] )+[a-z]\b/g, (run) => run.replace(/ /g, "")));
  }
  return [...out];
}

function matchesObjection(re: RegExp, variants: readonly string[]): boolean {
  return variants.some((variant) => re.test(variant));
}

function isSocialRefusal(variants: readonly string[]): boolean {
  // The "but ... yes" veto runs across every variant: the leet variant
  // rewrites "yes!" and the punctuation-stripped variant joins
  // "but—yes", so a per-variant veto would let those variants flip a
  // positive reply into a refusal.
  if (variants.some((variant) => /\bbut\b[^.!?]*\byes\b/i.test(variant))) return false;
  return variants.some((variant) => isSocialRefusalVariant(variant));
}

function isSocialRefusalVariant(normalized: string): boolean {
  for (const sentence of normalized.split(/(?<=[.!?])\s+/)) {
    if (!sentence.includes("?")) {
      if (SOCIAL_REFUSAL_RE.test(sentence)) return true;
      continue;
    }
    for (const match of sentence.matchAll(new RegExp(SOCIAL_REFUSAL_RE.source, "gi"))) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const clauseStart =
        Math.max(
          sentence.lastIndexOf(",", start),
          sentence.lastIndexOf(";", start),
          sentence.lastIndexOf(":", start),
          sentence.lastIndexOf("\u2014", start),
          sentence.lastIndexOf("\u2013", start),
        ) + 1;
      const clauseRaw = sentence.slice(clauseStart, end);
      const clause = clauseRaw.trim();
      const refusalStartsClause =
        start === clauseStart + (clauseRaw.length - clauseRaw.trimStart().length);
      const rest = sentence.slice(end);
      const boundary = rest.search(/[,;:\u2014\u2013]/);
      const question = rest.indexOf("?");
      if (
        (refusalStartsClause || !INTERROGATIVE_CLAUSE_START_RE.test(clause)) &&
        boundary !== -1 &&
        (question === -1 || boundary < question)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function matchSocialObjection(inboundText: string): SocialObjectionKey | null {
  const trimmed = inboundText.trim();
  if (!trimmed) return null;

  if (detectUnderageText(trimmed).isMinor) {
    return "underage_or_minor";
  }

  const variants = objectionVariants(trimmed);
  // parseOptOut reads the standalone STOP forms, so it must see the folded
  // variants too: a Cyrillic, spaced, or leet "stоp" / "s t o p" / "st0p"
  // is the same opt-out as "STOP".
  const optOut = variants.some((variant) => parseOptOut(variant).match !== "none");
  if (
    optOut ||
    matchesObjection(SOCIAL_OPT_OUT_RE, variants) ||
    isSocialRefusal(variants)
  ) {
    return "opt_out_stop";
  }

  if (matchesObjection(OBJECTION_AI_RE, variants)) return "are_you_ai";
  if (matchesObjection(OBJECTION_SPAM_RE, variants)) return "is_this_spam_or_scam";
  if (matchesObjection(OBJECTION_PRIVACY_RE, variants)) return "privacy_data";
  if (matchesObjection(OBJECTION_FREE_RE, variants)) return "is_it_free";
  if (matchesObjection(OBJECTION_READY_RE, variants) || matchesObjection(STANDALONE_CTA_KEYWORD_RE, variants)) return "ready_to_join";
  if (matchesObjection(OBJECTION_HOW_RE, variants)) return "how_does_it_work";
  return null;
}

export interface SocialPlaybookReplyResult {
  readonly personaId: PersonaId;
  readonly channel: SocialPlaybookChannel;
  readonly objection: SocialObjectionKey | null;
  readonly reply: string;
  readonly shouldSuppress: boolean;
  readonly isMinor: boolean;
  readonly includesLink: boolean;
  readonly disclosedAi: boolean;
}

export function renderSocialPlaybookReply(
  personaId: PersonaId,
  channel: SocialPlaybookChannel,
  inboundText: string,
): SocialPlaybookReplyResult {
  const playbook = PERSONA_SOCIAL_PLAYBOOKS[personaId];
  const objection = matchSocialObjection(inboundText);
  const reply =
    objection !== null
      ? playbook.objectionHandlers[objection]
      : channel === "linkedin"
        ? playbook.channelOpeners.linkedin
        : playbook.channelOpeners.x;
  const shouldSuppress = objection === "opt_out_stop" || objection === "underage_or_minor";
  const isMinor = objection === "underage_or_minor";
  const lowerReply = reply.toLowerCase();
  const includesLink =
    /https?:\/\//i.test(reply) ||
    lowerReply.includes(playbook.shortDomain.toLowerCase()) ||
    lowerReply.includes(playbook.domain.toLowerCase());
  const disclosedAi = /\bAI\b/i.test(reply);

  return {
    personaId,
    channel,
    objection,
    reply,
    shouldSuppress,
    isMinor,
    includesLink,
    disclosedAi,
  };
}

export const FTC_DISCLOSURE_CLAUSE =
  'FTC 16 CFR Part 255 / Local Ad Disclosure: Include BOTH a clear spoken disclosure ("Sponsored by The Network") AND prominent on-screen text ("#Ad" or "Paid Partnership with The Network") in the first 3 seconds, plus enable the native platform Paid Partnership / Commercial Content toggle.';

export const NY_RELEASE_CLAUSE =
  "NY Civil Rights Law §§ 50–51 (Commercial Likeness Release): Every recognizable featured interviewee must be 18+ and complete our 10-second mobile commercial likeness release before publication; blur or cut any unsigned person.";

export const ON_SITE_RELEASE_FORM_COPY =
  "I confirm I am at least 18 years old. Under applicable commercial publicity law (including NY Civil Rights Law §§ 50–51, CA Civil Code § 3344, and equivalent local statutes), I grant The Network and its authorized creators worldwide, perpetual permission to record and use my name, likeness, image, and voice from today's street interview in organic and paid social and promotional materials, with no additional compensation owed.";

export const ANTI_POSTING_NOTICE =
  "NYC Administrative Code § 10-119: Hand-to-hand sidewalk distribution only (keep >= 8 ft clear path). Never tape, glue, or post fliers on lampposts, poles, trees, mailboxes, or car windshields.";

export const MTA_EXCLUSION_NOTICE =
  "21 NYCRR § 1050.6: Commercial flyers are strictly prohibited inside MTA subway stations, mezzanines, and platforms. Stay on outdoor public sidewalks at least 20 ft outside entrances.";

const DEFAULT_TEMPLATE_FALLBACKS: Readonly<Record<string, string>> = {
  CITY_LABEL: "your city",
  CITY_CODE: "LOCAL",
  CURRENCY_SYMBOL: "$",
  BRAND_LINE: `The Network (${BRAND_DOMAINS.ntwrk}) — 18+ real-world connection network`,
  DESIRE_PROMISE: "great friends, real dates, and dream work",
  HOURLY_RATE_LABEL: "$22/hr",
  BASE_SHIFT_PAY: "$88",
  PAY_LINE: "$22/hr guaranteed base ($88 per 4-hr shift) PLUS $2 per unique verified 18+ signup from your personal QR card (up to +$80/shift).",
  ROLE_ACTIVITY_LINE: "Start friendly 15-second conversations with willing adult pedestrians on public sidewalks and hand out clean cards—zero pushiness.",
  BONUS_PER_SIGNUP: "$2",
  BONUS_CAP_SHIFT: "$80",
  OPS_EMAIL: DEFAULT_OPS_EMAIL,
  SENDER_NAME: "The Network Field Team",
  LOCAL_LABOR_STATUTE: "written itemized contractor terms (paid within 48 hours of verified completion, hard SLA <= 15 days)",
  LOCAL_ANTI_POSTING: "Hand-to-hand distribution to willing adults on public sidewalks only; never tape, paste, or leave fliers on poles, trees, or cars.",
  LOCAL_TRANSIT_RULE: "Stay on outdoor public sidewalks outside transit station entrances and private property.",
  LOCAL_RELEASE_STATUTE: "Written 18+ commercial likeness release via our 10-second mobile QR for every recognizable interviewee.",
  LOCAL_FILMING_NOTE: "handheld camera + lav/shotgun mic on public sidewalks (zero stands or sidewalk obstruction)",
  CREATOR_QUESTION: "If you could meet ONE person in this city this week who would genuinely change your year—friend, partner, or collaborator—who would it be?",
  STAFFING_CLASS: "W-2",
  INSURANCE_REQUIREMENT: "CGL + Workers' Comp COI",
  PAYMENT_RAILS: "card or Stripe/ACH invoice",
  AGE_PREFERENCE: "21+ preferred, 18+ mandatory",
};

export const MARKETING_EMAIL_TEMPLATES: Record<EmailTemplateId, AutomatedEmailTemplate> = {
  craigslist_gig_post: {
    id: "craigslist_gig_post",
    title: "Local Connector & Street-Team Casting Post (Stage 1 Human Pitch)",
    channel: "craigslist",
    subjectTemplate:
      "{{HOURLY_RATE_LABEL}} + Bonus — Outgoing {{CITY_LABEL}} Locals to Spark Real IRL Connections (4-Hr Shift, {{NEIGHBORHOOD}})",
    bodyTemplate: [
      "We are building {{BRAND_LINE}} in {{CITY_LABEL}}—connecting people in real life to {{DESIRE_PROMISE}}, without endless swiping or cold apps.",
      "",
      "We are hiring warm, sharp, genuinely social 18+ {{CITY_LABEL}} locals for paid shifts near {{LANDMARK_AND_NEIGHBORHOOD}} on {{SHIFT_DATE}} ({{START_TIME}} - {{END_TIME}}).",
      "",
      "THE DEAL:",
      "- Pay: {{PAY_LINE}}",
      "- Fast payout: Paid via Stripe direct deposit within 48 hours of verified completion (clean 1-page written agreement sent before you start; {{LOCAL_LABOR_STATUTE}}).",
      "- What you actually do: {{ROLE_ACTIVITY_LINE}}",
      "",
      "WHO WE LOVE WORKING WITH:",
      "Actors, comics, bartenders, hosts, run-club captains, students (18+), and people who naturally light up a room.",
      "",
      "QUICK FIELD BASICS (FULL TERMS IN CLICKWRAP):",
      "- Must be 18+ with a GPS smartphone and valid payout eligibility.",
      "- {{LOCAL_ANTI_POSTING}}",
      "- {{LOCAL_TRANSIT_RULE}}",
      "- Snap 3 quick timestamped check-in photos (start, midpoint, end).",
      "",
      "HOW TO APPLY:",
      'Reply with your first name, your closest {{CITY_LABEL}} transit stop or neighborhood, 2 lines on your experience or what makes you great with strangers, and include "{{CITY_CODE}} 18+ CONFIRMED" plus confirmation you can make {{SHIFT_DATE}} {{START_TIME}}-{{END_TIME}}.',
    ].join("\n"),
    requiredVariables: [
      "NEIGHBORHOOD",
      "SHIFT_DATE",
      "START_TIME",
      "END_TIME",
      "LANDMARK_AND_NEIGHBORHOOD",
    ],
    legalGuardrails: [
      "18+ strict paid worker floor (inv_adult_only_paid)",
      "City-specific anti-posting and sidewalk clearance rule",
      "City-specific transit exclusion rule",
      "Written contractor agreement and <= 15d payout SLA in Stage 2 clickwrap",
    ],
  },

  applicant_screening_hire_reply: {
    id: "applicant_screening_hire_reply",
    title: "Shift Confirmation & Written Contractor Terms (Stage 2 Clickwrap)",
    channel: "email",
    subjectTemplate: "Re: {{ORIGINAL_SUBJECT}} — You're In for {{NEIGHBORHOOD}} ({{SHIFT_ID}})",
    bodyTemplate: [
      "Hi {{FIRST_NAME}},",
      "",
      "Loved your note—we would love to have you on the {{CITY_LABEL}} team for {{SHIFT_DATE}} ({{START_TIME}}-{{END_TIME}}) around {{LANDMARK_AND_NEIGHBORHOOD}}.",
      "",
      "WRITTEN TERMS SUMMARY ({{LOCAL_LABOR_STATUTE}}):",
      "- Role: Local Connector — Hand-to-Hand Public Sidewalk Distribution (Personal Batch QR #{{BATCH_ID}})",
      "- Base Pay: {{BASE_SHIFT_PAY}} flat for the completed 4-hour shift ({{HOURLY_RATE_LABEL}})",
      "- Bonus: +{{BONUS_PER_SIGNUP}} per unique verified 18+ signup from Batch QR #{{BATCH_ID}} (up to +{{BONUS_CAP_SHIFT}}/shift)",
      "- Payout: Stripe direct deposit within 48 hours of approved proof (hard SLA <= 15 days)",
      "- Field Rules: 18+ confirmed; {{LOCAL_ANTI_POSTING}} {{LOCAL_TRANSIT_RULE}}",
      "",
      "LOCK YOUR SPOT IN 2 MINUTES:",
      "1. Review and e-sign the 1-page agreement + connect Stripe payout here: {{ONBOARDING_AND_CONTRACT_URL}}",
      '2. Reply "CONFIRMED" once signed.',
      "",
      "SHIFT DAY LOGISTICS:",
      "- We send a quick check-in ping 24 hours and 3 hours before start. Reply YES by {{T_MINUS_3H_TIME}} so we hold your slot.",
      "- Card pickup: {{PICKUP_INSTRUCTIONS_OR_COURIER_HANDOFF}}",
      "- Upload your 3 quick GPS check-in photos (Start / Mid / End): {{PROOF_UPLOAD_URL}}",
      "",
      "Reply directly if anything comes up—happy to help.",
      "",
      "Best,",
      "{{SENDER_NAME}} | {{CITY_LABEL}}",
      "{{OPS_EMAIL}}",
    ].join("\n"),
    requiredVariables: [
      "ORIGINAL_SUBJECT",
      "NEIGHBORHOOD",
      "SHIFT_ID",
      "FIRST_NAME",
      "SHIFT_DATE",
      "START_TIME",
      "END_TIME",
      "LANDMARK_AND_NEIGHBORHOOD",
      "BATCH_ID",
      "ONBOARDING_AND_CONTRACT_URL",
      "T_MINUS_3H_TIME",
      "PICKUP_INSTRUCTIONS_OR_COURIER_HANDOFF",
      "PROOF_UPLOAD_URL",
    ],
    legalGuardrails: [
      "City-compliant itemized written contract & <=15d payout SLA",
      "18+ confirmed age gate",
      "City anti-posting & transit compliance",
    ],
  },

  agency_rfp: {
    id: "agency_rfp",
    title: "Vetted Local Agency Direct Booking RFP",
    channel: "email",
    subjectTemplate:
      "{{CITY_LABEL}} Street-Team Quote & Direct Booking — {{TARGET_DATES}} ({{HEADCOUNT}} {{STAFFING_CLASS}} Staff, 4-Hr Shift)",
    bodyTemplate: [
      "Hello {{AGENCY_NAME}} Team,",
      "",
      "We are booking a compliant, insured {{STAFFING_CLASS}} street-team activation in {{CITY_LABEL}} and can approve and pay directly over email (no discovery call needed).",
      "",
      "ACTIVATION BRIEF:",
      "- Brand: {{BRAND_LINE}}",
      "- Zones: {{NEIGHBORHOODS}} ({{LOCAL_ANTI_POSTING}} {{LOCAL_TRANSIT_RULE}})",
      "- Dates & Shift: {{TARGET_DATES}}, {{SHIFT_HOURS}}",
      "- Staffing: {{HEADCOUNT}} warm, high-energy {{STAFFING_CLASS}} Brand Ambassadors ({{AGE_PREFERENCE}})",
      '- Collateral: Pre-printed 4x6" postcards with unique batch QR codes delivered to your local office or shift lead',
      "- Proof of Work: GPS clock-in/out logs + start, midpoint, and end timestamped photos per ambassador + leftover stack count",
      "",
      "PLEASE REPLY WITH:",
      "1. All-in hourly client bill rate per {{STAFFING_CLASS}} ambassador (confirming {{INSURANCE_REQUIREMENT}})",
      "2. Total itemized quote including any management, rush, or minimum fees",
      "3. Confirmation we can approve via email SOW and pay today by {{PAYMENT_RAILS}}",
      "",
      "If the quote sits inside our budget cap ({{CURRENCY_SYMBOL}}{{BUDGET_CAP}}), we will issue immediate email approval today.",
      "",
      "Thank you,",
      "Campaign Ops | The Network ({{CITY_LABEL}})",
      "{{OPS_EMAIL}}",
    ].join("\n"),
    requiredVariables: [
      "AGENCY_NAME",
      "TARGET_DATES",
      "HEADCOUNT",
      "NEIGHBORHOODS",
      "SHIFT_HOURS",
      "BUDGET_CAP",
    ],
    legalGuardrails: [
      "100% W-2/PAYE + CGL + Workers' Comp confirmation",
      "18+ mandatory ambassador age floor",
      "City sidewalk, anti-posting, and transit compliance",
    ],
  },

  creator_street_interview_brief: {
    id: "creator_street_interview_brief",
    title: "High-Taste Street-Interview Creator Pitch (Stage 1 Human Outreach -> Stage 2 Clickwrap)",
    channel: "email",
    subjectTemplate:
      "Quick {{CITY_LABEL}} street film idea ({{CURRENCY_SYMBOL}}{{FLAT_FEE}} + Bonus){{CREATOR_SUBJECT_SUFFIX}}",
    bodyTemplate: [
      "Hey {{CREATOR_NAME}},",
      "",
      "Loved the pacing and realness in {{RECENT_VIDEO_REF}}—you let real people surprise you instead of forcing a bit.",
      "",
      "We are launching {{BRAND_LINE}} in {{CITY_LABEL}}—connecting people in real life without swipe apps or cold DMs ({{DESIRE_PROMISE}}).",
      "",
      "THE IDEA (CANDID VOX-POP, ZERO ACTORS):",
      "- Location: Public sidewalk in {{NEIGHBORHOOD}} ({{LOCAL_FILMING_NOTE}}).",
      '- Question to explore: "{{CREATOR_QUESTION}}"',
      "- On-camera moment: Have 3+ willing 18+ locals try your custom batch QR card live on camera and capture their unfiltered reaction.",
      "",
      "DELIVERABLES & PAY:",
      "- 1 edited main piece (60-90s) on {{PRIMARY_PLATFORM}} + 2 short vertical cutdowns (20-35s) + raw clips, with your short link pinned for 30 days.",
      "- {{CURRENCY_SYMBOL}}{{FLAT_FEE}} guaranteed flat fee paid within 48 hours of approved publish + {{CURRENCY_SYMBOL}}2.50 per verified 18+ local signup (capped at +{{CURRENCY_SYMBOL}}{{BONUS_CAP}}, settled Day 14).",
      "- Target publish date: {{TARGET_PUBLISH_DATE}}.",
      "",
      "CLEAN COMPLIANCE (INCLUDED IN STAGE-2 CLICKWRAP):",
      "- 18+ interviewees only.",
      '- Triple-FTC disclosure: spoken disclosure ("Sponsored by The Network") AND prominent on-screen "#Ad" / "Paid Partnership" overlay within the first 3 seconds, plus native platform Paid Partnership / Commercial Content toggle.',
      "- 10-second mobile commercial likeness release ({{RELEASE_FORM_URL}}) for every recognizable interviewee ({{LOCAL_RELEASE_STATUTE}}).",
      "",
      "If this fits your style, reply with a quick yes and you can review the 1-page agreement ({{CREATOR_CONTRACT_URL}}) and custom short link ({{CREATOR_SHORTLINK}}) right away. Zero pressure if your calendar is full.",
      "",
      "Best,",
      "Creator Partnerships | The Network ({{CITY_LABEL}})",
      "{{OPS_EMAIL}}",
    ].join("\n"),
    requiredVariables: [
      "CREATOR_NAME",
      "RECENT_VIDEO_TITLE",
      "NEIGHBORHOOD",
      "PRIMARY_PLATFORM",
      "CREATOR_SHORTLINK",
      "FLAT_FEE",
      "BONUS_CAP",
      "RELEASE_FORM_URL",
      "CREATOR_CONTRACT_URL",
      "TARGET_PUBLISH_DATE",
    ],
    legalGuardrails: [
      "FTC 16 CFR Part 255 / local #Ad spoken + on-screen disclosure",
      "City-specific 18+ written commercial likeness release",
      "Handheld-only sidewalk filming compliance",
      "18+ creator and interviewee floor",
    ],
  },

  proof_of_work_reminder: {
    id: "proof_of_work_reminder",
    title: "Fast 48-Hr Payout & Proof Upload Note",
    channel: "email",
    subjectTemplate: "Quick upload for your 48-hr payout — {{TASK_TITLE}} ({{BATCH_ID}})",
    bodyTemplate: [
      "Hi {{FIRST_NAME}},",
      "",
      "Thanks for running {{TASK_TITLE}} (Batch #{{BATCH_ID}}) in {{CITY_LABEL}}.",
      "",
      "Drop your verification items here so Stripe triggers your {{CURRENCY_SYMBOL}}{{BASE_PAY_USD}} payout within 48 hours ({{LOCAL_LABOR_STATUTE}}): {{PROOF_UPLOAD_URL}}",
      "",
      "QUICK CHECKLIST:",
      "- Street & Event Shifts: 3 timestamped GPS check-in photos (Start / Mid / End) + photo of remaining card stack.",
      "- Creator Shoots: Live public video URL, folder link with 2 cutdowns + raw clips, spoken + on-screen #Ad + native toggle confirmation, and signed 18+ mobile releases for recognizable interviewees.",
      "",
      "Base pay releases right after verification; verified 18+ signup bonuses for Batch #{{BATCH_ID}} settle on schedule.",
      "",
      "Reply anytime if an upload glitches.",
      "",
      "Best,",
      "Payouts & Verification | The Network",
      "{{OPS_EMAIL}}",
    ].join("\n"),
    requiredVariables: [
      "FIRST_NAME",
      "TASK_TITLE",
      "BATCH_ID",
      "PROOF_UPLOAD_URL",
      "BASE_PAY_USD",
    ],
    legalGuardrails: [
      "inv_proof_required_before_payout",
      "FTC / local ad disclosure audit",
      "18+ commercial likeness release audit",
      "Timely <= 15d payout SLA",
    ],
  },
};

export function renderMarketingEmailTemplate(
  templateId: EmailTemplateId,
  variables: Record<string, string>,
): { subject: string; body: string; missingVariables: string[] } {
  const tpl = MARKETING_EMAIL_TEMPLATES[templateId];
  const missingVariables = tpl.requiredVariables.filter(
    (key) => variables[key] === undefined || variables[key].trim() === "",
  );
  const merged: Record<string, string> = {
    ...DEFAULT_TEMPLATE_FALLBACKS,
    ...variables,
  };
  if (templateId === "creator_street_interview_brief") {
    const rawCreator = (merged.CREATOR_NAME ?? "").trim();
    if (merged.CREATOR_SUBJECT_SUFFIX === undefined) {
      merged.CREATOR_SUBJECT_SUFFIX =
        rawCreator && rawCreator.toLowerCase() !== "there" ? ` — ${rawCreator}` : "";
    }
    if (merged.RECENT_VIDEO_REF === undefined) {
      const rawTitle = (merged.RECENT_VIDEO_TITLE ?? "").trim();
      merged.RECENT_VIDEO_REF = !rawTitle
        ? "{{RECENT_VIDEO_TITLE}}"
        : /^your\s+/i.test(rawTitle)
          ? rawTitle
          : `"${rawTitle}"`;
    }
  }
  const replaceTokens = (input: string): string =>
    input.replace(/\{\{([A-Z0-9_]+)\}\}/g, (full, key: string) =>
      merged[key] !== undefined ? merged[key] : full,
    );
  return {
    subject: replaceTokens(tpl.subjectTemplate),
    body: replaceTokens(tpl.bodyTemplate),
    missingVariables,
  };
}
