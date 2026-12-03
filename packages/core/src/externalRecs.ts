import type { Clock } from "./clock.ts";
import { checkExchangeContraband, checkFhaCompliance } from "./exchange.ts";
import {
  detectExternalPromptInjection,
  fenceExternalEventText,
  LUMA_API_BASE,
  MEETUP_GRAPHQL_ENDPOINT,
} from "./externalEvents.ts";
import { fenceUntrusted } from "./fence.ts";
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
import { LeakGuard } from "./guard.ts";
import { hammingDistance64, simHash64 } from "./pacing/compliance.ts";
import { listedEventMinimumAge } from "./public-event-age.ts";
import { getTagNode, isKnownTagId } from "./tags/ontology.ts";
import type { AppId, City, MemberId } from "./types.ts";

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

export type ExternalRecDomain = "dating" | "friendship" | "business" | "exchange";

export type ExternalRecProviderId =
  | "municipal_opendata"
  | "meetup"
  | "luma"
  | "eventbrite"
  | "partiful_member"
  | "craigslist"
  | "linkedin_jobs"
  | "public_ats"
  | "hn_hiring"
  | "apollo_org"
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
    if (node.sensitive || node.adultSubstance) continue;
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

const ALLOWED_EXTERNAL_HOSTS: readonly RegExp[] = [
  /^(?:[a-z0-9-]+\.)?craigslist\.org$/i,
  /^(?:www\.)?meetup\.com$/i,
  /^(?:www\.)?lu\.ma$/i,
  /^(?:www\.)?luma\.com$/i,
  /^(?:www\.)?eventbrite\.com$/i,
  /^(?:www\.)?partiful\.com$/i,
  /^(?:www\.)?linkedin\.com$/i,
  /^boards\.greenhouse\.io$/i,
  /^jobs\.lever\.co$/i,
  /^jobs\.ashbyhq\.com$/i,
  /^news\.ycombinator\.com$/i,
  /^data\.cityofnewyork\.us$/i,
  /^www\.nycgovparks\.org$/i,
  /^data\.sfgov\.org$/i,
  /^data\.lacity\.org$/i,
  /^data\.cityofchicago\.org$/i,
  /^(?:www\.)?miamidade\.gov$/i,
  /^example\.test$/i,
];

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
const URL_CONTROL_RE = /[\u0000-\u001f\u007f\s]/;
const URL_PHONE_SMUGGLE_RE = /(?:\+?1[-.\s()]*)?\(?\d{3}\)?[-.\s]+\d{3}[-.\s]+\d{4}|(?:phone|tel|sms|text|call|whatsapp|wa|telegram|tg)=[^&]*\d{7,}/i;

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
  const host = parsed.hostname.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return { ok: false, reason: "ip_literal_url" };
  if (SHORTENER_HOSTS.has(host)) return { ok: false, reason: "url_shortener_blocked" };
  if (quarantinedDomains?.has(host)) return { ok: false, reason: "quarantined_domain" };
  if (!ALLOWED_EXTERNAL_HOSTS.some(rx => rx.test(host))) return { ok: false, reason: "unallowlisted_host" };

  const tail = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (tail.includes("@") || tail.includes("..")) return { ok: false, reason: "contact_smuggling_url" };
  if (URL_PHONE_SMUGGLE_RE.test(tail)) return { ok: false, reason: "contact_smuggling_url" };
  const normalized = parsed.toString();
  if (!HN_ITEM_URL_RE.test(normalized) && /\d{7,}/.test(`${parsed.search}${parsed.hash}`)) {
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
  const title = raw.title.trim();
  const summary = raw.summary.trim();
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
  if (contactGuard.check(`${title} ${summary} ${raw.venue ?? ""}`).length > 0) {
    return { ok: false, stage: 1, reason: "raw_contact_in_external_copy" };
  }

  // Stage 2: Prompt injection defense (reuses externalEvents.ts)
  const combined = `${title}\n${summary}\n${raw.venue ?? ""}`;
  if (detectExternalPromptInjection(title) || detectExternalPromptInjection(summary) || (raw.venue && detectExternalPromptInjection(raw.venue))) {
    return { ok: false, stage: 2, reason: "prompt_injection" };
  }

  // Stage 3: Scam, contraband, SHAFT, and Fair Housing compliance
  if (EXTERNAL_SCAM_RE.test(combined)) {
    return { ok: false, stage: 3, reason: "scam_pattern" };
  }
  if (SHAFT_BLOCK_RE.test(combined)) {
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
  if (raw.priceCents !== undefined && raw.priceCents !== null) {
    if (!Number.isFinite(raw.priceCents) || raw.priceCents < 0) {
      return { ok: false, stage: 4, reason: "negative_price" };
    }
    if ((raw.category === "housing" || raw.category === "housing_apt" || raw.category === "housing_sublet") && raw.priceCents > 0 && raw.priceCents < HOUSING_MIN_MONTHLY_CENTS[city]) {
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
  const tags = [...new Set((raw.tags ?? []).filter(t => t.trim().length > 0))].sort();
  const minAge = listedEventMinimumAge({ title, description: summary, venue: raw.venue, tags });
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
      ...(raw.venue ? { venue: raw.venue.trim() } : {}),
      ...(raw.startsAt !== undefined ? { startsAt: raw.startsAt } : {}),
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
