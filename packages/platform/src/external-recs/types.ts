import type {
  AudienceCeiling,
  City,
  Clock,
  ComplianceMode,
  ExternalRecDomain,
  ExternalRecKind,
  ExternalRecProviderId,
  ExternalRecommendation,
  RawExternalCandidate,
  SanitizedExternalQuery,
} from "@thenetwork/core";

export type ExternalRecFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ExternalRecFetchContext {
  readonly clock: Clock;
  readonly fetchImpl?: ExternalRecFetchFn;
  readonly allowLiveNetwork: boolean;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly userAgent: string;
  readonly env: Record<string, string | undefined>;
}

export interface ExternalRecProviderResult {
  readonly ok: boolean;
  readonly provider: ExternalRecProviderId;
  readonly candidates: readonly RawExternalCandidate[];
  readonly status: number;
  readonly retryAfterHeader?: string | null;
  readonly rateLimitRemaining?: number;
  readonly rateLimitLimit?: number;
  readonly captchaOrBlockDetected?: boolean;
  readonly errorReason?: string;
}

export interface ExternalRecProviderPacing {
  readonly complianceMode: ComplianceMode;
  readonly cacheTtlMs: number;
  readonly staleWhileRevalidateMs: number;
  readonly providerLimitPerHour: number;
  readonly cityLimitPerHour: number;
  readonly burst: number;
  readonly maxConcurrency: number;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
}

export interface ExternalRecProvider {
  readonly id: ExternalRecProviderId;
  readonly supportedDomains: readonly ExternalRecDomain[];
  readonly supportedKinds: readonly ExternalRecKind[];
  readonly allowsMinors: boolean;
  readonly pacing: ExternalRecProviderPacing;
  isConfigured(env: Record<string, string | undefined>): boolean;
  fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult>;
}

export interface ExternalRecQueryOptions {
  readonly appId: "ntwrk" | "love" | "career" | "friendship";
  readonly city: City;
  readonly domain: ExternalRecDomain;
  readonly kind: ExternalRecKind;
  readonly memberAge: number;
  readonly candidateTags: readonly string[];
  readonly category?: string;
  readonly limit?: number;
  readonly memberName?: string;
  readonly memberPhone?: string;
  readonly memberEmail?: string;
  readonly memberNeighborhood?: string;
  readonly privateFacts?: readonly string[];
  readonly excludedEmployers?: readonly string[];
  readonly redLines?: {
    readonly strictSober?: boolean;
    readonly nonDrinker?: boolean;
    readonly lowWalking?: boolean;
    readonly lowNoise?: boolean;
    readonly daytimeOnly?: boolean;
  };
  readonly maxBudgetCents?: number;
  readonly maxTravelMinutes?: number;
  readonly requestedWindow?: {
    readonly startMs: number;
    readonly endMs: number;
  };
  readonly freeSlots?: readonly {
    readonly weekday: number;
    readonly startHour: number;
    readonly endHour: number;
  }[];
  readonly allowStaleOnError?: boolean;
  readonly hitlSyndicatedApproved?: boolean;
}

export interface CompositeExternalRecResult {
  readonly ok: boolean;
  readonly items: readonly ExternalRecommendation[];
  readonly cacheHit: boolean;
  readonly staleServed: boolean;
  readonly providersCalled: readonly ExternalRecProviderId[];
  readonly rejectedCount: number;
  readonly blockedReason?: string;
}

export type DbAudienceCeiling = "all_ages" | "adult_18" | "adult_21";

export function toDbAudienceCeiling(a: AudienceCeiling): DbAudienceCeiling {
  if (a === "AudienceAllAges") return "all_ages";
  if (a === "AudienceAdult21") return "adult_21";
  return "adult_18";
}

export function fromDbAudienceCeiling(a: DbAudienceCeiling): AudienceCeiling {
  if (a === "all_ages") return "AudienceAllAges";
  if (a === "adult_21") return "AudienceAdult21";
  return "AudienceAdult18";
}

const CHALLENGE_MARKERS =
  /\b(?:captcha|hcaptcha|recaptcha|cf-challenge|cloudflare\s+turnstile|please\s+enable\s+js|bot\s+detection|verify\s+you\s+are\s+human|unusual\s+traffic|access\s+denied)\b/i;

export function looksLikeCaptchaOrBlock(status: number, bodySnippet: string): boolean {
  if (status === 403 || status === 429 || status === 451) return true;
  if (status === 503 && CHALLENGE_MARKERS.test(bodySnippet.slice(0, 4096))) return true;
  return CHALLENGE_MARKERS.test(bodySnippet.slice(0, 4096));
}

const SNIPPET_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

export function cleanExternalSnippet(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|amp|lt|gt|quot|apos|nbsp);/g, (whole, body: string) => {
      if (!body.startsWith("#")) return SNIPPET_NAMED_ENTITIES[body] ?? whole;
      const codePoint = body[1] === "x" || body[1] === "X"
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      return codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? "\uFFFD"
        : String.fromCodePoint(codePoint);
    })
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  // Cut on a grapheme boundary: a plain slice can end the snippet in a lone
  // surrogate or half a combined character, and members see it as-is.
  let out = "";
  for (const { segment } of graphemeSegmenter.segment(cleaned)) {
    if (out.length + segment.length > maxLen) break;
    out += segment;
  }
  return out.trimEnd();
}

export function stripInlineContacts(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\bwww\.\S+/gi, "")
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, "")
    .replace(/(?:\+?1[\s().-]?)?\(?\d{3}\)?[\s().-]?\d{3}[\s().-]?\d{4}\b/g, "")
    .replace(/(^|[^\w@])@[a-z0-9_][a-z0-9_.]{1,29}/gi, "$1 ")
    .replace(/\s+/g, " ")
    .trim();
}
