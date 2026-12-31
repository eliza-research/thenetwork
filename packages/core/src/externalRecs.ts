import { DAY, type Clock } from "./clock.ts";
import { estimateTravelMinutes, findNeighborhood, getCity } from "./cities.ts";
import { checkExchangeContraband, checkFhaCompliance } from "./exchange.ts";
import {
  detectExternalPromptInjection,
  fenceExternalEventText,
  LUMA_API_BASE,
  MEETUP_GRAPHQL_ENDPOINT,
} from "./externalEvents.ts";
import { fenceUntrusted } from "./fence.ts";
import { emptyIntentDefaultWaitDays } from "./generated/emptyIntentFollowup.ts";
import {
  externalAttributionLabel,
  externalDailyMemberCap,
  externalDefaultMinInNetwork,
  externalDefaultWaitHours,
  externalFallbackBudgetAllowed,
  externalFallbackTriggered,
  externalQuerySafe,
  externalRecAllowedForAge,
  externalRecAllowedInApp,
  externalWeeklyMemberCap,
  type AudienceCeiling,
  type ExternalRecKind,
} from "./generated/externalFallback.ts";
import { computeDensityTier } from "./generated/suggestionFlow.ts";
import { LeakGuard, textVariants } from "./guard.ts";
import { hammingDistance64, simHash64 } from "./pacing/compliance.ts";
import { canBeMatched, isMinor } from "./policy.ts";
import { listedEventMinimumAge } from "./public-event-age.ts";
import type { MemberRedLines } from "./redLines.ts";
import { directedTagAffinityPm } from "./tags/affinity.ts";
import { extractTagsDeterministic } from "./tags/extract.ts";
import {
  getTagNode,
  isKnownTagId,
  isProtectedCulturalFacet,
  TAG_FACET_TO_SPEC,
  type StructuredTagRecord,
  type TagLaneContext,
} from "./tags/ontology.ts";
import { localParts, timeZoneOf } from "./time.ts";
import {
  isCareerDomain,
  isLoveDomain,
  isFriendshipDomain,
  type AppId,
  type City,
  type DomainId,
  type MemberId,
} from "./types.ts";
import { evaluateLoveActivityAllowed } from "./venues.ts";

export {
  detectExternalPromptInjection,
  externalAttributionLabel,
  externalDailyMemberCap,
  externalDefaultMinInNetwork,
  externalDefaultWaitHours,
  externalFallbackBudgetAllowed,
  externalFallbackTriggered,
  externalQuerySafe,
  externalRecAllowedForAge,
  externalRecAllowedInApp,
  externalWeeklyMemberCap,
  fenceExternalEventText,
  fenceUntrusted,
  LUMA_API_BASE,
  MEETUP_GRAPHQL_ENDPOINT,
};
export type { AudienceCeiling, ExternalRecKind };

export type ExternalRecDomain = "love" | "friendship" | "career" | "exchange";

export type ExternalRecProviderId =
  | "municipal_opendata"
  | "meetup"
  | "luma"
  | "eventbrite"
  | "partiful_member"
  | "local_exchange_deeplink"
  | "craigslist"
  | "public_ats"
  | "indeed_mcp"
  | "adzuna"
  | "hn_hiring"
  | "hn_seeking"
  | "taskrabbit_thumbtack"
  | "rentahuman"
  | "upwork"
  | "yc_cofounder"
  | "github_talent"
  | "singles_curated"
  | "simulated";

export type ExternalRecAction =
  | "shown"
  | "clicked"
  | "liked"
  | "saved"
  | "went"
  | "dismissed"
  | "reported_scam";
export type ExternalRecFeedbackAction = ExternalRecAction;

export interface SanitizedExternalQuery {
  readonly city: City;
  readonly domain: ExternalRecDomain;
  readonly kind: ExternalRecKind;
  readonly publicTags: readonly string[];
  readonly category?: string;
  readonly audienceCeiling: AudienceCeiling;
  readonly limit: number;
}

export interface ExternalQueryBuildInput {
  readonly city: City;
  readonly domain: ExternalRecDomain;
  readonly kind: ExternalRecKind;
  readonly candidateTags: readonly string[];
  readonly category?: string;
  readonly isMinor: boolean;
  readonly limit?: number;
  readonly memberName?: string;
  readonly memberPhone?: string;
  readonly memberEmail?: string;
  readonly memberNeighborhood?: string;
  readonly privateFacts?: readonly string[];
  readonly excludedEmployers?: readonly string[];
}

export type SanitizedExternalQueryResult =
  | { readonly ok: true; readonly query: SanitizedExternalQuery }
  | { readonly ok: false; readonly reason: string };

const SAFE_CATEGORY_RE = /^[a-z0-9_-]{1,32}$/;

export function buildSanitizedExternalQuery(input: ExternalQueryBuildInput): SanitizedExternalQueryResult {
  const audienceCeiling: AudienceCeiling = input.isMinor ? "AudienceAllAges" : "AudienceAdult18";
  if (input.isMinor && input.kind !== "ExtPublicMunicipalEvent") {
    return { ok: false, reason: "minor_external_kind_disallowed" };
  }

  const publicTags: string[] = [];
  for (const raw of input.candidateTags) {
    if (!isKnownTagId(raw)) continue;
    const node = getTagNode(raw)!;
    if (node.sensitive || node.adultSubstance || isProtectedCulturalFacet(TAG_FACET_TO_SPEC[node.facet])) continue;
    if (input.isMinor && (!node.teenAllowed || !node.allAgesSafe)) continue;
    if (!publicTags.includes(node.id)) publicTags.push(node.id);
    if (publicTags.length >= 6) break;
  }

  const category = input.category && SAFE_CATEGORY_RE.test(input.category) ? input.category : undefined;
  const serialized = [input.city, input.domain, category ?? "", ...publicTags].join(" ");

  const forbidden: string[] = [
    ...(input.privateFacts ?? []),
    ...(input.excludedEmployers ?? []),
  ];
  const exact: string[] = [
    ...(input.memberName ? [input.memberName] : []),
    ...(input.memberPhone ? [input.memberPhone] : []),
    ...(input.memberEmail ? [input.memberEmail] : []),
    ...(input.memberNeighborhood ? [input.memberNeighborhood] : []),
    ...(input.excludedEmployers ?? []),
  ];

  const guard = new LeakGuard({ contacts: true, forbidden, exact });
  const leaks = guard.check(serialized);
  const safe = externalQuerySafe(
    leaks.some(l => l.startsWith("exact:")),
    leaks.some(l => l.startsWith("contact:phone")),
    leaks.some(l => l.startsWith("contact:email")),
    Boolean(input.memberNeighborhood && serialized.toLowerCase().includes(input.memberNeighborhood.toLowerCase())),
    leaks.some(l => l.startsWith("forbidden:") || l.startsWith("sensitive:")),
    Boolean(input.excludedEmployers?.some(e => e.length >= 3 && serialized.toLowerCase().includes(e.toLowerCase()))),
  );
  if (!safe || leaks.length > 0) {
    return { ok: false, reason: "external_query_pii_blocked" };
  }

  return {
    ok: true,
    query: {
      city: input.city,
      domain: input.domain,
      kind: input.kind,
      publicTags: publicTags.sort(),
      ...(category ? { category } : {}),
      audienceCeiling,
      limit: Math.max(1, Math.min(20, Math.round(input.limit ?? 5))),
    },
  };
}

export interface ExternalRecommendation {
  readonly id: string;
  readonly provider: ExternalRecProviderId;
  readonly kind: ExternalRecKind;
  readonly domain: ExternalRecDomain;
  readonly city: City;
  readonly title: string;
  readonly summary: string;
  readonly url: string;
  readonly venue?: string;
  readonly startsAt?: number;
  readonly startsBefore?: number;
  readonly endsAt?: number;
  readonly priceCents?: number | null;
  readonly audienceCeiling: AudienceCeiling;
  readonly vettedAllAges: boolean;
  readonly tags: readonly string[];
  readonly attribution: string;
  readonly simHashHex: string;
  readonly fetchedAt: number;
  readonly expiresAt: number;
}

export interface ExternalRecFeedback {
  readonly appId: AppId;
  readonly memberId: MemberId;
  readonly recId: string;
  readonly provider: ExternalRecProviderId;
  readonly domain: ExternalRecDomain;
  readonly city: City;
  readonly tags: readonly string[];
  readonly action: ExternalRecAction;
  readonly createdAt: number;
}

export interface RawExternalCandidate {
  readonly id: string;
  readonly provider: ExternalRecProviderId;
  readonly kind: ExternalRecKind;
  readonly domain: ExternalRecDomain;
  readonly title: string;
  readonly summary: string;
  readonly url: string;
  readonly venue?: string;
  readonly startsAt?: number;
  readonly startsBefore?: number;
  readonly endsAt?: number;
  readonly priceCents?: number | null;
  readonly category?: string;
  readonly tags?: readonly string[];
  readonly vettedAllAges?: boolean;
  readonly ttlMs?: number;
}

export interface ExternalScreenOptions {
  readonly quarantinedIds?: ReadonlySet<string>;
  readonly quarantinedDomains?: ReadonlySet<string>;
  readonly recentSimHashes?: readonly bigint[];
  readonly maxHammingDistance?: number;
}

export type ExternalScreenResult =
  | { readonly ok: true; readonly rec: ExternalRecommendation; readonly simHash: bigint }
  | { readonly ok: false; readonly stage: 1 | 2 | 3 | 4 | 5; readonly reason: string };

export interface ExternalUrlRule {
  readonly host: RegExp;
  readonly pathPrefix?: RegExp;
}

export const ALLOWED_EXTERNAL_RULES: readonly ExternalUrlRule[] = [
  // Local Exchange & Pareto Craigslist Alternatives (strictly path-locked)
  {
    host: /^(?:(?:www|m)\.)?facebook\.com$/i,
    pathPrefix: /^\/marketplace(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?streeteasy\.com$/i,
    pathPrefix: /^\/(?:for-rent|rental|building|search)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?zillow\.com$/i,
    pathPrefix: /^\/(?:homes|apartments|homedetails|b|rentals|new-york-ny|san-francisco-ca|los-angeles-ca|chicago-il|miami-fl)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?hotpads\.com$/i,
    pathPrefix: /^\/[a-z0-9-]+(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?spareroom\.com$/i,
    pathPrefix: /^\/(?:rooms-for-rent|flatshare|roommate|newyork|sanfrancisco|losangeles|chicago|miami)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?offerup\.com$/i,
    pathPrefix: /^\/(?:search|explore|item)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?peerspace\.com$/i,
    pathPrefix: /^\/(?:s|pages\/listings|venues)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?taskrabbit\.com$/i,
    pathPrefix: /^\/(?:services|m|locations)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?thumbtack\.com$/i,
    pathPrefix: /^\/(?:k|ny|ca|il|fl|instant-results)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?leasebreak\.com$/i,
    pathPrefix: /^\/(?:short-term-rental-details|listings|search)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?listingsproject\.com$/i,
    pathPrefix: /^\/(?:real-estate|newsletter|listings)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?furnishedfinder\.com$/i,
    pathPrefix: /^\/(?:housing|property)(?:\/|$)/i,
  },
  {
    host: /^(?:[a-z0-9-]+\.)?craigslist\.org$/i,
    pathPrefix: /^\/(?:search\/(?:apa|roo|sub|sss|zip|bik|fua|ela|bbb|ggg|cpg|crg|evg|jjj|sof|eve)(?:\/|$)|(?:[a-z]{3}\/)?(?:apa|roo|sub|sss|zip|bik|fua|ela|bbb|ggg|cpg|crg|evg|jjj|sof|eve)\/(?:d\/|[0-9]+\.html))/i,
  },
  // Events & Community (no user profile paths)
  {
    host: /^(?:www\.)?meetup\.com$/i,
    pathPrefix: /^\/(?:find(?:\/|$)|(?!(?:members|pro|login|register)(?:\/|$))[a-z0-9_-]+\/events(?:\/|$))/i,
  },
  {
    host: /^(?:www\.)?(?:lu\.ma|luma\.com)$/i,
    pathPrefix: /^\/(?!(?:u|user|signin|login)(?:\/|$))[a-z0-9][a-z0-9_-]*(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?eventbrite\.com$/i,
    pathPrefix: /^\/(?:e|d|o)\/[a-z0-9_-]+/i,
  },
  {
    host: /^(?:www\.)?partiful\.com$/i,
    pathPrefix: /^\/e\/[a-z0-9_-]+(?:\/|$)/i,
  },
  // Jobs, Direct ATS, Agentic Job Boards & Cofounder Matching (no bare personal profiles)
  {
    host: /^(?:boards|job-boards)\.greenhouse\.io$/i,
    pathPrefix: /^\/[a-z0-9_-]+\/jobs\/[a-z0-9_-]+/i,
  },
  {
    host: /^jobs\.lever\.co$/i,
    pathPrefix: /^\/[a-z0-9_-]+\/[a-z0-9_-]+/i,
  },
  {
    host: /^jobs\.ashbyhq\.com$/i,
    pathPrefix: /^\/[a-z0-9_-]+\/[a-z0-9_-]+/i,
  },
  {
    host: /^(?:www\.)?indeed\.com$/i,
    pathPrefix: /^\/(?:viewjob|rc\/clk|jobs|q-)/i,
  },
  {
    host: /^(?:www\.)?adzuna\.com$/i,
    pathPrefix: /^\/(?:details|land\/ad|jobs)\//i,
  },
  {
    host: /^news\.ycombinator\.com$/i,
    pathPrefix: /^\/item$/i,
  },
  {
    host: /^(?:www\.)?workatastartup\.com$/i,
    pathPrefix: /^\/(?:jobs|companies)\//i,
  },
  {
    host: /^(?:www\.)?ycombinator\.com$/i,
    pathPrefix: /^\/cofounder-matching(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?linkedin\.com$/i,
    pathPrefix: /^\/jobs\/view\/[a-z0-9_-]+(?:\/|$)/i,
  },
  // Gig, Bounty, Freelance & Public Opt-In Talent Discovery (path-locked, no auth/settings)
  {
    host: /^(?:www\.)?rentahuman\.ai$/i,
    pathPrefix: /^\/(?:bounties|tasks|gigs|jobs)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?upwork\.com$/i,
    pathPrefix: /^\/(?:nx\/search\/jobs|jobs|freelance-jobs)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?contra\.com$/i,
    pathPrefix: /^\/(?:discover|opportunities|projects)(?:\/|$)/i,
  },
  {
    host: /^(?:www\.)?github\.com$/i,
    pathPrefix: /^\/(?!(?:login|signup|settings|sessions|account|password_reset|orgs\/[^/]+\/settings)(?:\/|$))[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)?(?:\/|$)/i,
  },
  // Venue Reservation Deep-Links Only (zero scraping)
  {
    host: /^(?:www\.)?resy\.com$/i,
    pathPrefix: /^\/cities\/[a-z0-9-]+\/[a-z0-9_-]+/i,
  },
  {
    host: /^(?:www\.)?opentable\.com$/i,
    pathPrefix: /^\/(?:r|restaurant\/profile)\/[a-z0-9_-]+/i,
  },
  // Municipal Open Data (ONLY minor 13-17 external source)
  { host: /^data\.cityofnewyork\.us$/i },
  { host: /^www\.nycgovparks\.org$/i },
  { host: /^data\.sfgov\.org$/i },
  { host: /^data\.lacity\.org$/i },
  { host: /^data\.cityofchicago\.org$/i },
  { host: /^(?:www\.)?miamidade\.gov$/i },
  // Hermetic Test Fixture Host
  { host: /^example\.test$/i },
];

export const ALLOWED_EXTERNAL_HOSTS: readonly RegExp[] = ALLOWED_EXTERNAL_RULES.map(r => r.host);

const SHORTENER_HOSTS = new Set([
  "bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "rb.gy", "is.gd", "shorturl.at",
]);

const EXTERNAL_SCAM_RE = /\b(?:wire\s+transfer|western\s+union|moneygram|whatsapp\s+me|text\s+me\s+on\s+telegram|telegram\s*@|send\s+(?:a\s+)?deposit\s+(?:first|now|via\s+(?:zelle|venmo|cashapp|crypto))|upfront\s+(?:fee|deposit)\s+required|mlm|pyramid\s+scheme|make\s+\$\d{4,}\s+a\s+(?:day|week)\s+from\s+home|cash\s+flipping|crypto\s+doubling|urgent\s+cash\s+only\s+keys?\s+mailed)\b/i;

const SHAFT_BLOCK_RE = /\b(?:escort|erotic|porn|xxx|strip\s+club|firearms?\s+show|gun\s+sale|tobacco\s+lounge|cigar\s+lounge|vape\s+shop\s+promo|white\s+supremac|neo[- ]?nazi)\b/i;

const HOUSING_MIN_MONTHLY_CENTS: Readonly<Record<City, number>> = {
  nyc: 50_000,
  sf: 50_000,
  la: 45_000,
  chicago: 35_000,
  miami: 40_000,
};

const MAX_GIG_PRICE_CENTS = 5_000_000;
const MAX_ITEM_PRICE_CENTS = 2_500_000;
const DEFAULT_REC_TTL_MS = 6 * 3600 * 1000;

const HN_ITEM_URL_RE = /^https:\/\/news\.ycombinator\.com\/item\?id=\d{1,12}$/;
const ADZUNA_LAND_URL_RE = /^https:\/\/(?:www\.)?adzuna\.com\/land\/ad\/\d+/i;
const URL_CONTROL_RE = /[\u0000-\u001f\u007f\s]/;
const URL_PHONE_SMUGGLE_RE = /(?:\+?1[-.\s()]*)?\(?\d{3}\)?[-.\s]+\d{3}[-.\s]+\d{4}|(?:phone|tel|sms|text|call|whatsapp|wa|telegram|tg)=[^&]*\d{7,}/i;

const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;

function fullyDecodeUrlPart(raw: string): string | null {
  let cur = raw;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(cur);
      if (next === cur) break;
      cur = next;
    } catch {
      return null;
    }
  }
  return cur;
}

/** A quarantined domain covers its subdomains too: quarantining meetup.com must also stop www.meetup.com. */
export function isQuarantinedHost(host: string, quarantinedDomains?: ReadonlySet<string>): boolean {
  if (!quarantinedDomains) return false;
  const cleanHost = host.trim().toLowerCase().replace(/\.$/, "");
  for (const domain of quarantinedDomains) {
    const cleanDomain = domain.trim().toLowerCase().replace(/^\./, "").replace(/\.$/, "");
    if (cleanDomain && (cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`))) return true;
  }
  return false;
}

function checkExternalUrl(
  rawUrl: string,
  quarantinedDomains?: ReadonlySet<string>,
): { ok: true; url: string; host: string } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || URL_CONTROL_RE.test(trimmed)) return { ok: false, reason: "invalid_url" };
  if (/(?:^|[/?#\\])\.\.(?:[/?#\\]|$)/.test(trimmed)) return { ok: false, reason: "path_traversal_blocked" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (parsed.protocol !== "https:") return { ok: false, reason: "non_https_url" };
  if (parsed.username || parsed.password) return { ok: false, reason: "url_credentials_blocked" };
  if (parsed.port !== "") return { ok: false, reason: "non_default_port_blocked" };
  if (ENCODED_TRAVERSAL_RE.test(parsed.pathname)) return { ok: false, reason: "path_traversal_blocked" };
  const decodedPath = fullyDecodeUrlPart(parsed.pathname);
  if (decodedPath === null) return { ok: false, reason: "invalid_url" };
  if (decodedPath.includes("..") || decodedPath.includes("\\")) return { ok: false, reason: "path_traversal_blocked" };
  const host = parsed.hostname.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return { ok: false, reason: "ip_literal_url" };
  if (SHORTENER_HOSTS.has(host)) return { ok: false, reason: "url_shortener_blocked" };
  if (isQuarantinedHost(host, quarantinedDomains)) return { ok: false, reason: "quarantined_domain" };
  const hostRules = ALLOWED_EXTERNAL_RULES.filter(rule => rule.host.test(host));
  if (hostRules.length === 0) return { ok: false, reason: "unallowlisted_host" };
  if (!hostRules.some(rule => !rule.pathPrefix || (rule.pathPrefix.test(parsed.pathname) && rule.pathPrefix.test(decodedPath)))) {
    return { ok: false, reason: "unallowlisted_path" };
  }

  const tail = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  const decodedTail = fullyDecodeUrlPart(tail);
  if (decodedTail === null) return { ok: false, reason: "contact_smuggling_url" };
  for (const variant of [tail, decodedTail]) {
    if (variant.includes("@") || variant.includes("..")) return { ok: false, reason: "contact_smuggling_url" };
    if (URL_PHONE_SMUGGLE_RE.test(variant)) return { ok: false, reason: "contact_smuggling_url" };
  }
  const normalized = parsed.toString();
  const rawQueryHash = `${parsed.search}${parsed.hash}`;
  const decodedQueryHash = fullyDecodeUrlPart(rawQueryHash);
  if (decodedQueryHash === null) return { ok: false, reason: "contact_smuggling_url" };
  if (!HN_ITEM_URL_RE.test(normalized) && !ADZUNA_LAND_URL_RE.test(normalized) && (/\d{7,}/.test(rawQueryHash) || /\d{7,}/.test(decodedQueryHash))) {
    return { ok: false, reason: "contact_smuggling_url" };
  }
  return { ok: true, url: normalized, host };
}

export function validateExternalUrl(raw: string, quarantinedDomains?: ReadonlySet<string>): string | null {
  const res = checkExternalUrl(raw, quarantinedDomains);
  return res.ok ? res.url : null;
}

export function screenExternalRecommendation(
  raw: RawExternalCandidate,
  city: City,
  clock: Clock,
  opts: ExternalScreenOptions = {},
): ExternalScreenResult {
  const now = clock.now();
  const title = raw.title.replace(/\s+/g, " ").trim();
  const summary = raw.summary.replace(/\s+/g, " ").trim();
  const venue = raw.venue?.replace(/\s+/g, " ").trim();
  if (!raw.id.trim() || !title) {
    return { ok: false, stage: 1, reason: "empty_candidate" };
  }
  if (opts.quarantinedIds?.has(raw.id)) {
    return { ok: false, stage: 1, reason: "quarantined_id" };
  }

  // Stage 1: URL allowlist, quarantine & raw contact leak scrub
  const urlCheck = checkExternalUrl(raw.url, opts.quarantinedDomains);
  if (!urlCheck.ok) {
    return { ok: false, stage: 1, reason: urlCheck.reason };
  }
  const contactGuard = new LeakGuard({ contacts: true });
  if (contactGuard.check(`${title} ${summary} ${venue ?? ""}`).length > 0) {
    return { ok: false, stage: 1, reason: "raw_contact_in_external_copy" };
  }

  // Stage 2: Prompt injection defense (reuses externalEvents.ts)
  const combined = `${title}\n${summary}\n${venue ?? ""}`;
  if (detectExternalPromptInjection(title) || detectExternalPromptInjection(summary) || (venue && detectExternalPromptInjection(venue))) {
    return { ok: false, stage: 2, reason: "prompt_injection" };
  }

  // Stage 3: Scam, contraband, SHAFT, and Fair Housing compliance
  const folded = textVariants(combined);
  if (folded.some(v => EXTERNAL_SCAM_RE.test(v))) {
    return { ok: false, stage: 3, reason: "scam_pattern" };
  }
  if (folded.some(v => SHAFT_BLOCK_RE.test(v))) {
    return { ok: false, stage: 3, reason: "shaft_blocked" };
  }
  const contraband = checkExchangeContraband(combined);
  if (!contraband.ok) {
    return { ok: false, stage: 3, reason: `contraband:${contraband.reasons[0]}` };
  }
  if (raw.category === "housing" || raw.category === "housing_apt" || raw.category === "housing_sublet" || raw.category === "housing_roommate_search") {
    const subCat = raw.category === "housing_roommate_search" ? "housing_roommate_search" : "housing_apt";
    const fha = checkFhaCompliance(combined, subCat);
    if (!fha.ok) {
      return { ok: false, stage: 3, reason: `fha_violation:${fha.violations[0]}` };
    }
  }

  // Stage 4: City x category price-outlier validation
  if ((raw.category === "housing" || raw.category === "housing_apt" || raw.category === "housing_sublet") && raw.provider !== "local_exchange_deeplink" && (raw.priceCents === undefined || raw.priceCents === null)) {
    return { ok: false, stage: 4, reason: "unpriced_housing" };
  }
  if (raw.priceCents !== undefined && raw.priceCents !== null) {
    if (!Number.isFinite(raw.priceCents) || raw.priceCents < 0) {
      return { ok: false, stage: 4, reason: "negative_price" };
    }
    if ((raw.category === "housing" || raw.category === "housing_apt" || raw.category === "housing_sublet") && raw.priceCents < HOUSING_MIN_MONTHLY_CENTS[city]) {
      return { ok: false, stage: 4, reason: "price_outlier_scam" };
    }
    if (raw.kind === "ExtJobOrGig" && raw.priceCents > MAX_GIG_PRICE_CENTS) {
      return { ok: false, stage: 4, reason: "price_outlier_gig" };
    }
    if (raw.category === "items" && raw.priceCents > MAX_ITEM_PRICE_CENTS) {
      return { ok: false, stage: 4, reason: "price_outlier_item" };
    }
  }

  // Stage 5: Age/audience ceiling & SimHash64 near-duplicate filter
  const tags = [...new Set((raw.tags ?? []).map(t => t.trim().toLowerCase()).filter(t => t.length > 0))].sort();
  const minAge = listedEventMinimumAge({ title: raw.title, description: raw.summary, venue: raw.venue, tags });
  const vettedAllAges = raw.kind === "ExtPublicMunicipalEvent" && raw.vettedAllAges === true && minAge === 0;
  const audienceCeiling: AudienceCeiling =
    minAge >= 21 ? "AudienceAdult21"
    : vettedAllAges ? "AudienceAllAges"
    : "AudienceAdult18";

  const hash = simHash64(`${city}|${title}|${summary}`);
  const maxHamming = opts.maxHammingDistance ?? 3;
  for (const prev of opts.recentSimHashes ?? []) {
    if (hammingDistance64(prev, hash) <= maxHamming) {
      return { ok: false, stage: 5, reason: "near_duplicate_simhash" };
    }
  }

  const ttlMs = Math.max(60_000, raw.ttlMs ?? DEFAULT_REC_TTL_MS);
  return {
    ok: true,
    simHash: hash,
    rec: {
      id: raw.id.trim(),
      provider: raw.provider,
      kind: raw.kind,
      domain: raw.domain,
      city,
      title,
      summary,
      url: urlCheck.url,
      ...(venue ? { venue } : {}),
      ...(raw.startsAt !== undefined ? { startsAt: raw.startsAt } : {}),
      ...(raw.startsBefore !== undefined ? { startsBefore: raw.startsBefore } : {}),
      ...(raw.endsAt !== undefined ? { endsAt: raw.endsAt } : {}),
      ...(raw.priceCents !== undefined ? { priceCents: raw.priceCents } : {}),
      audienceCeiling,
      vettedAllAges,
      tags,
      attribution: externalAttributionLabel,
      simHashHex: hash.toString(16).padStart(16, "0"),
      fetchedAt: now,
      expiresAt: now + ttlMs,
    },
  };
}

export interface ExternalRecRankContext {
  readonly city: City;
  readonly age: number;
  readonly isMinor?: boolean;
  readonly appId?: AppId;
  readonly domain?: ExternalRecDomain;
  readonly tags?: readonly string[];
  readonly structuredTags?: readonly StructuredTagRecord[];
  readonly neighborhood?: string;
  readonly maxTravelMinutes?: number;
  readonly maxBudgetCents?: number;
  readonly freeSlots?: readonly string[];
  /** Structured local slots using ISO weekday (0=Mon .. 6=Sun, matching localParts().weekday). */
  readonly structuredFreeSlots?: readonly {
    readonly weekday: number;
    readonly startHour: number;
    readonly endHour: number;
  }[];
  readonly requestedWindow?: { readonly start: number; readonly end: number };
  readonly preferredGroupSize?: number;
  readonly redLines?: Partial<MemberRedLines>;
  readonly excludedRecIds?: ReadonlySet<string>;
  readonly feedbackHistory?: readonly Pick<ExternalRecFeedback, "recId" | "action" | "createdAt">[];
  readonly providerDiversityPenalty?: number;
  readonly allowNoStartTimeEvents?: boolean;
  readonly allowExpired?: boolean;
  readonly limit?: number;
}

export interface RankedExternalRecComponents {
  readonly tagAffinity: number;
  readonly scheduleOverlap: number;
  readonly proximity: number;
  readonly freshness: number;
  readonly priceAndGroupFit: number;
}

export interface RankedExternalRec {
  readonly rec: ExternalRecommendation & { readonly groupSize?: number };
  readonly score: number;
  readonly components: RankedExternalRecComponents;
}

const PROVIDER_TAGS: ReadonlySet<string> = new Set([
  "municipal_opendata", "meetup", "luma", "eventbrite", "partiful_member",
  "local_exchange_deeplink", "craigslist", "public_ats", "indeed_mcp",
  "adzuna", "hn_hiring", "hn_seeking", "taskrabbit_thumbtack", "rentahuman",
  "upwork", "yc_cofounder", "github_talent", "singles_curated", "simulated",
]);

const REC_ALCOHOL_RE = /\b(?:bar\s*crawl|wine\s*bar|cocktail|brewery|taproom|happy\s*hour|pub\s*crawl|beer\s*tasting|whiskey|vodka|spirits|drinks\s+mixer|open\s+bar)\b/i;
const REC_HIKE_RE = /\b(?:hike|hiking|trail\s*run|rock\s*climbing|bouldering|long\s*walk|trekking|backpacking)\b/i;
const REC_LOUD_RE = /\b(?:live\s*music|concert|comedy\s*(?:club|show)|nightclub|club\s*night|dj\s*set|rave|stand[- ]?up\s+comedy)\b/i;

const REC_SLOT_DAYS: Readonly<Record<string, readonly number[]>> = {
  sun: [0], sunday: [0],
  mon: [1], monday: [1],
  tue: [2], tues: [2], tuesday: [2],
  wed: [3], wednesday: [3],
  thu: [4], thur: [4], thurs: [4], thursday: [4],
  fri: [5], friday: [5],
  sat: [6], saturday: [6],
  weekday: [1, 2, 3, 4, 5], weekdays: [1, 2, 3, 4, 5],
  weekend: [0, 6], weekends: [0, 6],
};

const REC_SLOT_PARTS: Readonly<Record<string, readonly number[]>> = {
  am: [0], morning: [0],
  pm: [1], afternoon: [1],
  day: [0, 1], daytime: [0, 1],
  eve: [2], evening: [2], night: [2],
  any: [0, 1, 2], all: [0, 1, 2],
};

function parseRecSlotMask(slots: readonly string[]): number {
  let mask = 0;
  for (const raw of slots) {
    let token = raw.trim().toLowerCase();
    for (const prefix of ["friendship:free:", "love:free:", "free:", "slot:"]) {
      if (token.startsWith(prefix)) {
        token = token.slice(prefix.length);
        break;
      }
    }
    const parts = token.split(/[\s_:,-]+/).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const days = REC_SLOT_DAYS[parts[i]!];
      if (!days) continue;
      const nextPart = parts[i + 1] ? REC_SLOT_PARTS[parts[i + 1]!] : undefined;
      const dayParts = nextPart ?? [0, 1, 2];
      for (const d of days) for (const p of dayParts) mask |= 1 << (d * 3 + p);
      if (nextPart) i++;
    }
  }
  return mask;
}

function inferRecActivityKind(rec: ExternalRecommendation): string {
  const text = `${rec.title} ${rec.summary} ${rec.venue ?? ""} ${rec.tags.join(" ")}`;
  if (REC_ALCOHOL_RE.test(text)) return "drinks";
  if (REC_HIKE_RE.test(text)) return "hike";
  if (REC_LOUD_RE.test(text)) return "live_music";
  return "general";
}

function recTagLane(domain: ExternalRecDomain): TagLaneContext {
  if (domain === "love") return "Love";
  if (domain === "career") return "Hire";
  if (domain === "exchange") return "Exchange";
  return "Friend";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveRecNeighborhood(city: City, rec: ExternalRecommendation): string | undefined {
  if (rec.venue) {
    const direct = findNeighborhood(city, rec.venue);
    if (direct) return direct.name;
  }
  const spec = getCity(city);
  if (!spec) return undefined;
  const hay = `${rec.venue ?? ""} ${rec.title} ${rec.summary}`.toLowerCase();
  // Longest match wins, as in findNeighborhood: "mission" must not shadow "mission bay".
  // Whole-word match only, as in findNeighborhood: a neighborhood name inside another
  // word ("mission" in "admission") is not a location mention.
  let best: string | undefined;
  let bestLen = 0;
  for (const n of spec.neighborhoods) {
    for (const cand of [n.name, ...n.aliases.filter(a => a.length >= 4)]) {
      const needle = cand.toLowerCase();
      if (needle.length > bestLen && new RegExp(`\\b${escapeRegExp(needle)}\\b`).test(hay)) {
        best = n.name;
        bestLen = needle.length;
      }
    }
  }
  return best;
}

function isEventRecKind(kind: ExternalRecKind): boolean {
  return kind === "ExtPublicEvent" || kind === "ExtPublicMunicipalEvent" || kind === "ExtLoveSingles";
}

export function rankExternalRecs(
  candidates: readonly (ExternalRecommendation & { readonly groupSize?: number })[],
  memberCtx: ExternalRecRankContext,
  nowMs: number,
): RankedExternalRec[] {
  const minor = memberCtx.isMinor === true || isMinor(memberCtx.age);
  const dedup = new Set<string>(memberCtx.excludedRecIds ?? []);
  for (const fb of memberCtx.feedbackHistory ?? []) {
    if (fb.action === "dismissed" || fb.action === "reported_scam" || fb.action === "went") {
      dedup.add(fb.recId);
    } else if (fb.action === "shown" && nowMs - fb.createdAt < 14 * DAY) {
      dedup.add(fb.recId);
    }
  }

  const memberRawTags = (memberCtx.tags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean);
  const memberTagSet = new Set(memberRawTags);
  const memberSlotMask = memberCtx.freeSlots?.length ? parseRecSlotMask(memberCtx.freeSlots) : 0;
  const memberHood = memberCtx.neighborhood ? findNeighborhood(memberCtx.city, memberCtx.neighborhood) : undefined;
  const rl = memberCtx.redLines;
  const hasAnyRedLines = Boolean(
    rl?.strictSober || rl?.nonDrinker || rl?.lowWalking || rl?.lowNoiseRequired || rl?.daytimeOnly
  );
  const tz = timeZoneOf(memberCtx.city);

  const memberStructuredByLane = new Map<TagLaneContext, readonly StructuredTagRecord[]>();
  const getMemberStructured = (lane: TagLaneContext): readonly StructuredTagRecord[] => {
    const existing = memberStructuredByLane.get(lane);
    if (existing) return existing;
    if (memberCtx.structuredTags && memberCtx.structuredTags.length > 0) {
      memberStructuredByLane.set(lane, memberCtx.structuredTags);
      return memberCtx.structuredTags;
    }
    const extracted = memberRawTags.length > 0
      ? extractTagsDeterministic(memberRawTags.join(", "), { lane, isMinor: minor }).tags
      : [];
    memberStructuredByLane.set(lane, extracted);
    return extracted;
  };

  const scored: RankedExternalRec[] = [];
  for (const rec of candidates) {
    if (rec.city !== memberCtx.city) continue;
    if (!memberCtx.allowExpired && rec.expiresAt <= nowMs) continue;
    if (dedup.has(rec.id)) continue;
    if (isEventRecKind(rec.kind) || rec.startsAt !== undefined) {
      if (rec.startsAt === undefined) {
        if (!memberCtx.allowNoStartTimeEvents || (rec.startsBefore !== undefined && rec.startsBefore <= nowMs)) continue;
      } else if (rec.startsAt <= nowMs) {
        continue;
      }
    }
    if (!externalRecAllowedForAge(rec.kind, rec.audienceCeiling, rec.vettedAllAges, memberCtx.age)) continue;
    if (memberCtx.appId && !externalRecAllowedInApp(memberCtx.appId, rec.kind)) continue;
    if (rec.kind !== "ExtJobOrGig" && memberCtx.maxBudgetCents !== undefined && rec.priceCents !== undefined && rec.priceCents !== null && rec.priceCents > memberCtx.maxBudgetCents) {
      continue;
    }
    if (hasAnyRedLines) {
      const localHour = rec.startsAt !== undefined ? localParts(rec.startsAt, tz).hour : 14;
      const isAfterDark = rec.startsAt !== undefined ? (localHour >= 19 || localHour < 6) : false;
      const actKind = inferRecActivityKind(rec);
      const allowed = evaluateLoveActivityAllowed(
        actKind,
        Boolean(rl?.strictSober),
        Boolean(rl?.nonDrinker),
        Boolean(rl?.lowWalking),
        Boolean(rl?.lowNoiseRequired),
        Boolean(rl?.daytimeOnly),
        isAfterDark,
      );
      if (!allowed) continue;
    }

    const lane = recTagLane(rec.domain);
    const extractedRec = extractTagsDeterministic(`${rec.title} ${rec.summary} ${rec.venue ?? ""}`, { lane, isMinor: minor }).tags;
    const memberStruct = getMemberStructured(lane);
    const recCleanTags = new Set<string>();
    for (const st of extractedRec) {
      recCleanTags.add(st.tagId.toLowerCase());
      const colon = st.tagId.indexOf(":");
      if (colon >= 0) recCleanTags.add(st.tagId.slice(colon + 1).toLowerCase());
    }
    for (const rawTag of rec.tags) {
      const low = rawTag.trim().toLowerCase();
      if (!low || PROVIDER_TAGS.has(low)) continue;
      const textHay = `${rec.title} ${rec.summary} ${rec.venue ?? ""}`.toLowerCase();
      const slug = low.includes(":") ? low.slice(low.indexOf(":") + 1) : low;
      if (textHay.includes(slug.replace(/_/g, " ")) || textHay.includes(slug) || isKnownTagId(low)) {
        recCleanTags.add(low);
        recCleanTags.add(slug);
      }
    }

    let tagAffinity = 500;
    if (memberStruct.length > 0 && extractedRec.length > 0) {
      const ontoPm = directedTagAffinityPm(memberStruct, extractedRec, undefined, lane).scorePm;
      let lexMatches = 0;
      for (const mt of memberTagSet) {
        const slug = mt.includes(":") ? mt.slice(mt.indexOf(":") + 1) : mt;
        if (recCleanTags.has(mt) || recCleanTags.has(slug)) lexMatches++;
      }
      const lexPm = memberTagSet.size > 0 ? Math.round((1000 * lexMatches) / memberTagSet.size) : 0;
      tagAffinity = Math.max(0, Math.min(1000, Math.max(ontoPm, Math.round(0.6 * ontoPm + 0.4 * lexPm))));
    } else if (memberTagSet.size > 0) {
      let matches = 0;
      const textHay = `${rec.title} ${rec.summary} ${rec.venue ?? ""}`.toLowerCase();
      for (const mt of memberTagSet) {
        const slug = mt.includes(":") ? mt.slice(mt.indexOf(":") + 1) : mt;
        if (recCleanTags.has(mt) || recCleanTags.has(slug) || textHay.includes(slug.replace(/_/g, " "))) matches++;
      }
      tagAffinity = Math.round((1000 * matches) / memberTagSet.size);
    }

    let scheduleOverlap = 500;
    if (rec.startsAt !== undefined) {
      const lp = localParts(rec.startsAt, tz);
      const jsDay = (lp.weekday + 1) % 7;
      const dayPart = lp.hour < 12 ? 0 : lp.hour < 17 ? 1 : 2;
      const bit = 1 << (jsDay * 3 + dayPart);
      const dayMask = 7 << (jsDay * 3);
      const win = memberCtx.requestedWindow;
      if (win) {
        const inWin = rec.startsAt >= win.start && rec.startsAt <= win.end;
        if (inWin) scheduleOverlap = 1000;
        else if (memberSlotMask !== 0 && (memberSlotMask & bit) !== 0) scheduleOverlap = 750;
        else if (memberCtx.structuredFreeSlots?.some(s => s.weekday === lp.weekday && lp.hour >= s.startHour && lp.hour < s.endHour)) scheduleOverlap = 750;
        else scheduleOverlap = 100;
      } else if (memberCtx.structuredFreeSlots && memberCtx.structuredFreeSlots.length > 0) {
        const matches = memberCtx.structuredFreeSlots.some(
          s => s.weekday === lp.weekday && lp.hour >= s.startHour && lp.hour < s.endHour,
        );
        const sameDay = memberCtx.structuredFreeSlots.some(s => s.weekday === lp.weekday);
        scheduleOverlap = matches ? 1000 : sameDay ? 600 : 100;
      } else if (memberSlotMask !== 0) {
        if ((memberSlotMask & bit) !== 0) scheduleOverlap = 1000;
        else if ((memberSlotMask & dayMask) !== 0) scheduleOverlap = 600;
        else scheduleOverlap = 100;
      }
    }

    let proximity = 500;
    if (memberCtx.neighborhood) {
      const candHoodName = resolveRecNeighborhood(rec.city, rec);
      if (memberHood && candHoodName) {
        const minutes = estimateTravelMinutes(rec.city, memberHood.name, candHoodName);
        const maxMin = Math.max(10, memberCtx.maxTravelMinutes ?? 45);
        proximity = minutes <= 10
          ? 1000
          : Math.max(0, Math.min(1000, Math.round(1000 * (1 - minutes / (maxMin * 1.5)))));
      } else if (rec.venue && rec.venue.toLowerCase().includes(memberCtx.neighborhood.trim().toLowerCase())) {
        proximity = 1000;
      }
    }

    let freshness = 500;
    if (rec.startsAt !== undefined) {
      const leadDays = (rec.startsAt - nowMs) / DAY;
      if (leadDays >= 1 && leadDays <= 7) freshness = 1000;
      else if (leadDays > 0 && leadDays < 1) freshness = 750;
      else if (leadDays > 7 && leadDays <= 14) freshness = Math.round(1000 - ((leadDays - 7) / 7) * 400);
      else freshness = 400;
    } else {
      const ageDays = Math.max(0, (nowMs - rec.fetchedAt) / DAY);
      freshness = ageDays <= 14 ? Math.round(1000 * (1 - ageDays / 28)) : 250;
    }

    let priceScore = 750;
    if (rec.priceCents === 0 || rec.priceCents === null) {
      priceScore = 1000;
    } else if (rec.priceCents !== undefined) {
      if (memberCtx.maxBudgetCents !== undefined && memberCtx.maxBudgetCents > 0) {
        priceScore = Math.max(200, Math.min(1000, 1000 - Math.round((500 * rec.priceCents) / memberCtx.maxBudgetCents)));
      } else {
        priceScore = rec.priceCents <= 2000 ? 900 : rec.priceCents <= 5000 ? 700 : 450;
      }
    }
    let priceAndGroupFit = priceScore;
    if (memberCtx.preferredGroupSize !== undefined && rec.groupSize !== undefined && rec.groupSize > 0) {
      const diff = Math.abs(memberCtx.preferredGroupSize - rec.groupSize);
      const groupFit = Math.max(200, 1000 - diff * 120);
      priceAndGroupFit = Math.round(0.7 * priceScore + 0.3 * groupFit);
    }

    const totalScore = Math.max(
      0,
      Math.min(
        1000,
        Math.round(
          0.3 * tagAffinity
          + 0.2 * scheduleOverlap
          + 0.2 * proximity
          + 0.15 * freshness
          + 0.15 * priceAndGroupFit
        ),
      ),
    );

    scored.push({
      rec,
      score: totalScore,
      components: {
        tagAffinity,
        scheduleOverlap,
        proximity,
        freshness,
        priceAndGroupFit,
      },
    });
  }

  const remaining = [...scored];
  const ordered: RankedExternalRec[] = [];
  const seenProviders = new Map<ExternalRecProviderId, number>();
  const maxOut = memberCtx.limit !== undefined ? Math.max(0, Math.floor(memberCtx.limit)) : remaining.length;

  const diversityPenalty = memberCtx.providerDiversityPenalty ?? 40;
  while (remaining.length > 0 && ordered.length < maxOut) {
    let bestIdx = 0;
    let bestEff = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i]!;
      const eff = item.score - (seenProviders.get(item.rec.provider) ?? 0) * diversityPenalty;
      const curBest = remaining[bestIdx]!;
      if (
        eff > bestEff
        || (eff === bestEff && item.score > curBest.score)
        || (eff === bestEff && item.score === curBest.score && item.rec.id < curBest.rec.id)
      ) {
        bestEff = eff;
        bestIdx = i;
      }
    }
    const chosen = remaining.splice(bestIdx, 1)[0]!;
    seenProviders.set(chosen.rec.provider, (seenProviders.get(chosen.rec.provider) ?? 0) + 1);
    ordered.push(chosen);
  }

  return ordered;
}

export type OpportunityRouteKind =
  | "in_network"
  | "clarifying_ask"
  | "hybrid_external_event"
  | "external_prospect_warm_invite"
  | "external_recs_concierge"
  | "honest_wait";

export interface OpportunityRouteInput {
  readonly app: AppId | DomainId;
  readonly lane?: string;
  readonly age: number;
  readonly isMinor?: boolean;
  readonly qualifiedLocalCount: number;
  readonly potentialLocalCount?: number;
  readonly bestInNetworkScore: number;
  readonly inNetworkEligible?: boolean;
  readonly utilityFloor?: number;
  readonly strongThreshold?: number;
  readonly waitHours: number;
  readonly emptyWaitDays?: number;
  readonly directConciergeRequest?: boolean;
  readonly missingCriticalFacts?: boolean;
  readonly canAskClarifying?: boolean;
  readonly canPublishExternalEvent?: boolean;
  readonly anchorOptIn?: boolean;
  readonly supplyGapPocketCount?: number;
  readonly externalSourcingEligible?: boolean;
  readonly bestExternalProspectScore?: number;
  readonly externalRecAllowed?: boolean;
  readonly bestExternalRecScore?: number;
  readonly externalRecFloor?: number;
}

export interface OpportunityRouteDecision {
  readonly route: OpportunityRouteKind;
  readonly expectedUtility: number;
  readonly densityTier: "sparse" | "medium" | "dense";
  readonly strongThreshold: number;
  readonly utilityFloor: number;
  readonly proactiveExternalSunset: boolean;
  readonly reason: string;
}

function defaultStrongThresholdFor(app: AppId | DomainId, lane?: string): number {
  const normLane = lane?.trim().toLowerCase() ?? "";
  if (normLane === "friend" || normLane === "gig" || normLane === "exchange") return 450;
  if (normLane === "love" || normLane === "hire" || normLane === "cofounder" || normLane === "intro" || normLane === "mentor" || normLane === "invest") return 550;
  if (isFriendshipDomain(app)) return 450;
  return 550;
}

function defaultUtilityFloorFor(app: AppId | DomainId, lane?: string): number {
  const normLane = lane?.trim().toLowerCase() ?? "";
  if (normLane === "friend") return 150;
  if (normLane === "love" || normLane === "intro" || normLane === "mentor") return 350;
  if (normLane === "hire" || normLane === "cofounder" || normLane === "invest") return 400;
  if (normLane === "gig") return 300;
  if (normLane === "exchange") return 250;
  if (isFriendshipDomain(app)) return 150;
  if (isCareerDomain(app)) return 400;
  return 350;
}

export function evaluateOpportunityRoute(input: OpportunityRouteInput): OpportunityRouteDecision {
  const clamp1000 = (n: number) => Math.max(0, Math.min(1000, Math.round(Number.isFinite(n) ? n : 0)));
  const minor = input.isMinor === true || isMinor(input.age);
  const adult = !minor && canBeMatched(input.age);
  const isLove = isLoveDomain(input.app) || input.lane?.toLowerCase() === "love";
  const isFriendship = isFriendshipDomain(input.app) || input.lane?.toLowerCase() === "friend";
  const isNtwrk = input.app === "ntwrk";
  const isCareer = isCareerDomain(input.app);
  const appKind = isLove ? "love" : isFriendship ? "friendship" : isCareer ? "career" : "ntwrk";

  const nQ = Math.max(0, Math.floor(input.qualifiedLocalCount));
  const densityTier = computeDensityTier(appKind, nQ) as "sparse" | "medium" | "dense";
  const strongThreshold = clamp1000(input.strongThreshold ?? defaultStrongThresholdFor(input.app, input.lane));
  const utilityFloor = clamp1000(input.utilityFloor ?? defaultUtilityFloorFor(input.app, input.lane));
  const uIn = input.inNetworkEligible === false ? 0 : clamp1000(input.bestInNetworkScore);
  const uExt = clamp1000(input.bestExternalRecScore ?? 0);
  const uProspect = clamp1000(input.bestExternalProspectScore ?? 0);
  const extFloor = clamp1000(input.externalRecFloor ?? 300);
  const waitHours = Math.max(0, Number.isFinite(input.waitHours) ? input.waitHours : 0);
  const proactiveExternalSunset = densityTier === "dense" && uIn >= utilityFloor;

  const decide = (route: OpportunityRouteKind, expectedUtility: number, reason: string): OpportunityRouteDecision => ({
    route,
    expectedUtility: clamp1000(expectedUtility),
    densityTier,
    strongThreshold,
    utilityFloor,
    proactiveExternalSunset,
    reason,
  });

  if (input.directConciergeRequest && input.externalRecAllowed !== false && uExt >= extFloor) {
    return decide("external_recs_concierge", uExt, "direct_concierge_request");
  }

  if (uIn >= strongThreshold) {
    return decide("in_network", uIn, "strong_in_network_match");
  }
  if (densityTier === "dense" && uIn >= utilityFloor) {
    return decide("in_network", uIn, "dense_market_in_network_priority");
  }

  const potentialCount = Math.max(nQ, Math.floor(input.potentialLocalCount ?? nQ));
  if (adult && input.canAskClarifying === true && input.missingCriticalFacts === true && potentialCount > 0) {
    return decide("clarifying_ask", Math.max(uIn, utilityFloor), "clarify_before_external");
  }

  const hybridAllowedApp = isFriendship || isNtwrk;
  const hybridPocketTrigger = (nQ >= 1 && nQ < 6) || (input.supplyGapPocketCount ?? 0) >= 5;
  if (
    adult
    && hybridAllowedApp
    && input.canPublishExternalEvent === true
    && input.anchorOptIn === true
    && hybridPocketTrigger
    && !(densityTier === "dense" && uIn >= 450)
  ) {
    return decide("hybrid_external_event", Math.max(uIn, 500), "sparse_medium_hybrid_event");
  }

  const prospectAllowedApp = (isLove || isFriendship) && !isCareer;
  const prospectDenseSunset = (isLove ? nQ >= 3 : nQ >= 6) && uIn >= strongThreshold;
  const prospectWaitThreshold = nQ === 0 ? 24 : 72;
  if (
    adult
    && prospectAllowedApp
    && !prospectDenseSunset
    && input.externalSourcingEligible === true
    && uProspect >= 500
    && waitHours >= prospectWaitThreshold
  ) {
    return decide("external_prospect_warm_invite", uProspect, nQ === 0 ? "cold_start_prospect_sourcing" : "weak_supply_prospect_sourcing");
  }

  if (input.externalRecAllowed !== false && !proactiveExternalSunset && uExt >= extFloor) {
    if (nQ === 0 && waitHours >= 24) {
      return decide("external_recs_concierge", uExt, "day1_cold_start_external_recs");
    }
    const margin = densityTier === "sparse" ? 150 : 300;
    if (uIn < strongThreshold && uExt >= uIn + margin && waitHours >= 48) {
      return decide("external_recs_concierge", uExt, "external_recs_margin_win");
    }
  }

  if (uIn >= utilityFloor) {
    return decide("in_network", uIn, "in_network_above_floor");
  }

  const emptyWaitHours = (input.emptyWaitDays ?? emptyIntentDefaultWaitDays) * 24;
  return decide("honest_wait", 0, waitHours >= emptyWaitHours ? "empty_intent_followup_ready" : "awaiting_supply");
}
