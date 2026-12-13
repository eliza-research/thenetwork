import { createHash } from "node:crypto";
import { getCity } from "../../../packages/core/src/cities.ts";
import { MEETUP_GRAPHQL_ENDPOINT, meetupOAuthConfigFromEnv } from "../../../packages/core/src/externalEvents.ts";
import { findContactKinds } from "../../../packages/core/src/guard.ts";
import { maskPii } from "../../../packages/core/src/pii.ts";
import {
  evaluateComplianceGate,
} from "../../../packages/core/src/pacing/compliance.ts";
import {
  isDeployedEnvironment,
  isLoopbackHttpUrl,
  resolveMockBaseUrl,
  resolveRuntimeEnvironment,
} from "./compliance-runtime.ts";
import {
  listCityPacks,
  requireCityPack,
  type CityPack,
  type OpenDataConnectorSpec,
} from "./city-registry.ts";
import {
  classifyDesireAndSide,
  defaultDesireLaneForApp,
  inferDesireLanesFromText,
  type DesireLaneId,
  type DesireSide,
} from "./desire-lanes.ts";
import {
  rankProspectsWithDeficitPps,
  type SupplyDeficitSignal,
} from "./network-bridge.ts";
import type { PlatformOfferKind } from "./platform-playbooks.ts";
import { keyedContactHash, normalizeE164Phone } from "./policy.ts";
import type {
  CreateBdDealInput,
  CreateVipProspectInput,
  MarketingStore,
  UpsertHumanInput,
} from "./store.ts";
import type {
  BrandAppId,
  Clock,
  DiscoveredLead as BaseDiscoveredLead,
  HumanRole,
  OutreachChannel,
  VipProspect,
} from "./types.ts";
import { classifyVipArchetypeOrNull, inferSourceAuthority } from "./vip-engine.ts";

export type MarketingVertical = BrandAppId;
export type LeadCategory = "venue" | "event" | "creator" | "vip" | "community";
export type DiscoveryCity = string;
export type DiscoverySource =
  | "city_open_data"
  | "nyc_open_data"
  | "nys_sla"
  | "nys_sla_pending"
  | "hn"
  | "github"
  | "arxiv"
  | "reddit"
  | "youtube_rss"
  | "luma"
  | "eventbrite"
  | "partiful"
  | "meetup"
  | "apollo_search"
  | "sec_form_d"
  | "openalex"
  | "irs_990"
  | "clinical_trials"
  | "linkedin"
  | "x"
  | "instagram"
  | "tiktok"
  | "discord"
  | "yc"
  | "dating";

export type DiscoverySourceTrust = "official_api" | "public_filing" | "public_html";

export type DiscoveryClock = Clock;

export type ClockInput = DiscoveryClock | (() => number);

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type IntentSignalKind =
  | "hiring_role"
  | "seeking_role"
  | "seeking_cofounder"
  | "seeking_friends"
  | "new_in_city"
  | "hosting_event"
  | "seeking_date"
  | "freelance_gig"
  | "local_exchange"
  | "general_signal";

export interface IntentSignal {
  readonly kind: IntentSignalKind;
  readonly desireLane: DesireLaneId;
  readonly defaultAppId: BrandAppId;
  readonly side: DesireSide;
  readonly urgency: number;
  readonly suggestedOfferKind: PlatformOfferKind;
  readonly summaryPhrase: string;
}

export interface DiscoveredLead extends BaseDiscoveredLead {
  neighborhood?: string;
  source: DiscoverySource;
  sourceTrust?: DiscoverySourceTrust;
  summary: string;
  handleOrContact?: string;
  desireLane: DesireLaneId;
  desireLanes: DesireLaneId[];
  tags: string[];
  intentSignal?: IntentSignal;
  rawMeta?: Record<string, unknown>;
}

export interface DiscoverySourceError {
  source: DiscoverySource;
  url: string;
  message: string;
}

export interface DiscoveryRunResult {
  city: string;
  discoveredAt: string;
  leads: DiscoveredLead[];
  errors: DiscoverySourceError[];
  sourceCounts: Partial<Record<DiscoverySource, number>>;
}

export interface DiscoveryOptions {
  fetchImpl?: FetchLike;
  clock: ClockInput;
  city?: string;
  limitPerSource?: number;
  timeoutMs?: number;
  concurrency?: number;
  userAgent?: string;
  redditSubreddits?: readonly string[];
  youtubeChannelIds?: readonly string[];
  partifulUrls?: readonly string[];
  meetupOAuthToken?: string;
  meetupQuery?: string;
  hnQuery?: string;
  hnHiringQuery?: string;
  includeHnHiring?: boolean;
  githubQuery?: string;
  arxivQuery?: string;
  includeSources?: readonly DiscoverySource[];
  includeVipBdSources?: boolean;
  includeLead?: (lead: DiscoveredLead) => boolean;
  supplyDeficits?: readonly SupplyDeficitSignal[];
  env?: Record<string, string | undefined>;
}

export const PUBLIC_DISCOVERY_ENDPOINTS = {
  nycDohmhVenues:
    "https://data.cityofnewyork.us/resource/43nn-pn8j.json?$limit=40&$where=grade='A'&$order=inspection_date%20DESC",
  nysSlaLicenses:
    "https://data.ny.gov/resource/9s3h-dpkz.json?$limit=40&$where=upper(premisescounty)%20in%20('NEW%20YORK','KINGS')",
  nysSlaNamedPrincipals:
    "https://data.ny.gov/resource/hrvs-fxs2.json?$limit=40&$where=county_name_desc='NEW%20YORK'%20OR%20county_name_desc='KINGS'",
  hnAlgoliaBase: "https://hn.algolia.com/api/v1/search",
  hnAlgoliaByDateBase: "https://hn.algolia.com/api/v1/search_by_date",
  githubUsersBase: "https://api.github.com/search/users",
  arxivApiBase: "https://export.arxiv.org/api/query",
  redditBase: "https://www.reddit.com",
  redditOauthBase: "https://oauth.reddit.com",
  youtubeRssBase: "https://www.youtube.com/feeds/videos.xml",
  lumaNycUrl: "https://lu.ma/nyc",
  eventbriteNycUrl: "https://www.eventbrite.com/d/ny--new-york/events/",
  partifulBase: "https://partiful.com",
  meetupGraphqlEndpoint: MEETUP_GRAPHQL_ENDPOINT,
  secFormDSearchBase: "https://efts.sec.gov/LATEST/search-index",
  openAlexAuthorsBase: "https://api.openalex.org/authors",
  proPublicaNonprofitsBase: "https://projects.propublica.org/nonprofits/api/v2/search.json",
  clinicalTrialsBase: "https://clinicaltrials.gov/api/v2/studies",
} as const;

export const DEFAULT_NYC_SUBREDDITS: readonly string[] = [
  "nyc",
  "AskNYC",
  "nycmeetups",
  "startups",
];

export const DEFAULT_CITY_YOUTUBE_CHANNELS: Readonly<Record<string, readonly string[]>> = {
  nyc: ["UCnycstreetvox01", "UCnyclocalscene02"],
  sf: ["UCsfbuilderclips01"],
  la: ["UClastreetscene01"],
  boston: ["UCbostonlocalvox01"],
  austin: ["UCaustinlocalscene01"],
  chicago: ["UCchicagolocalvox01"],
  seattle: ["UCseattlelocalvox01"],
  london: ["UClondonlocalvox01"],
};

export function defaultYoutubeChannelIdsForCity(city?: string): readonly string[] {
  const code = (city ?? "nyc").trim().toLowerCase() || "nyc";
  return DEFAULT_CITY_YOUTUBE_CHANNELS[code] ?? DEFAULT_CITY_YOUTUBE_CHANNELS.nyc;
}

const DEFAULT_USER_AGENT = "thenetwork-marketing-discovery/1.0 (open-web-tier1)";
const DEFAULT_FETCH_TIMEOUT_MS = 8_000;
const DEFAULT_CONCURRENCY = 4;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LIMIT_PER_SOURCE = 50;
const MAX_SUBREDDITS_OR_CHANNELS = 10;
const UNSTRUCTURED_CONTACT_KINDS = new Set(["phone", "email", "email_spelled"]);

export interface CityDiscoveryProfile {
  readonly code: string;
  readonly displayName: string;
  readonly stateCode: string | null;
  readonly countryCode: string;
  readonly opsEmail: string;
  readonly subreddits: readonly string[];
  readonly hnQuery: string;
  readonly githubLocation: string;
  readonly lumaUrl: string;
  readonly eventbriteUrl: string;
  readonly clinicalLocation: string;
  readonly openAlexQuery: CityPack["discovery"]["openAlexQuery"];
  readonly openDataConnectors: readonly OpenDataConnectorSpec[];
  readonly neighborhoods: ReadonlyArray<{ label: string; patterns: readonly (string | RegExp)[] }>;
}

function packToDiscoveryProfile(pack: CityPack): CityDiscoveryProfile {
  return {
    code: pack.code,
    displayName: pack.label,
    stateCode: pack.stateCode,
    countryCode: pack.country,
    opsEmail: pack.opsEmail,
    subreddits: pack.discovery.subreddits,
    hnQuery: pack.discovery.hnQuery,
    githubLocation: pack.discovery.githubLocationQuery,
    lumaUrl: pack.discovery.lumaUrl,
    eventbriteUrl: pack.discovery.eventbriteUrl,
    clinicalLocation: pack.discovery.clinicalLocation,
    openAlexQuery: pack.discovery.openAlexQuery,
    openDataConnectors: pack.discovery.openDataConnectors,
    neighborhoods: pack.neighborhoodPatterns.map((entry) => ({
      label: entry.label,
      patterns: entry.patterns,
    })),
  };
}

function buildProfilesRecord(): Record<string, CityDiscoveryProfile> {
  const out: Record<string, CityDiscoveryProfile> = {};
  for (const pack of listCityPacks()) {
    out[pack.code] = packToDiscoveryProfile(pack);
  }
  return out;
}

export const CITY_DISCOVERY_PROFILES: Record<string, CityDiscoveryProfile> = buildProfilesRecord();

function resolveCityProfile(city?: string): CityDiscoveryProfile {
  const pack = requireCityPack(city && city.trim().length > 0 ? city : "nyc");
  return packToDiscoveryProfile(pack);
}

function resolveDesireTagging(
  text: string,
  vertical: MarketingVertical,
  fallbackLanes?: readonly DesireLaneId[],
): { readonly desireLane: DesireLaneId; readonly desireLanes: DesireLaneId[] } {
  const inferred = inferDesireLanesFromText(text, defaultDesireLaneForApp(vertical));
  const merged = new Set<DesireLaneId>(inferred.desireLanes);
  if (fallbackLanes) {
    for (const lane of fallbackLanes) merged.add(lane);
  }
  const desireLanes = Array.from(merged);
  return {
    desireLane: inferred.primaryDesireLane,
    desireLanes,
  };
}

const INTENT_SIGNAL_RULES: ReadonlyArray<{
  readonly kind: IntentSignalKind;
  readonly re: RegExp;
  readonly urgency: number;
  readonly offerKind: PlatformOfferKind;
  readonly phrase: string;
  readonly laneHint?: DesireLaneId;
}> = [
  {
    kind: "seeking_cofounder",
    re: /\b(?:looking\s+for\s+(?:a\s+)?(?:technical\s+|commercial\s+)?co-?founder|seeking\s+(?:a\s+)?co-?founder|co-?founder\s+wanted)\b/i,
    urgency: 0.92,
    offerKind: "cofounder_intro",
    phrase: "seeking a co-founder",
    laneHint: "cofounder_venture",
  },
  {
    kind: "hiring_role",
    re: /\b(?:who(?:'s|\s+is)\s+hiring|we(?:'re|\s+are)\s+hiring|hiring\s+(?:a\s+)?(?:founding\s+|staff\s+|senior\s+)?(?:engineer|designer|developer|pm|product)|open\s+roles?\s+(?:in|at))\b/i,
    urgency: 0.88,
    offerKind: "role_intro",
    phrase: "actively hiring local talent",
    laneHint: "money_work",
  },
  {
    kind: "seeking_role",
    re: /\b(?:who\s+wants\s+to\s+be\s+hired|seeking\s+(?:work|a\s+role|opportunities)|open\s+to\s+(?:work|new\s+roles)|just\s+got\s+laid\s+off|looking\s+for\s+(?:a\s+)?(?:engineering|software|product|design)\s+(?:job|role))\b/i,
    urgency: 0.86,
    offerKind: "role_intro",
    phrase: "open to a warm role intro",
    laneHint: "money_work",
  },
  {
    kind: "freelance_gig",
    re: /\b(?:seeking\s+freelancer|freelancer\?|available\s+for\s+(?:freelance|contract|gigs|sprints)|day\s+rate|short-term\s+(?:gig|contract|sprint)|need\s+(?:a\s+)?(?:contractor|freelancer|photographer|handyman|moving\s+help))\b/i,
    urgency: 0.84,
    offerKind: "gig_task",
    phrase: "seeking or offering a local sprint gig",
    laneHint: "peon_gigs",
  },
  {
    kind: "new_in_city",
    re: /\b(?:just\s+moved\s+to|new\s+(?:to|in)\s+(?:nyc|new\s+york|brooklyn|manhattan|sf|san\s+francisco|la|los\s+angeles|boston|austin|chicago|seattle|london|town)|recently\s+relocated)\b/i,
    urgency: 0.85,
    offerKind: "event_seat",
    phrase: "new in town looking for local people",
    laneHint: "ideal_friends",
  },
  {
    kind: "seeking_friends",
    re: /\b(?:looking\s+for\s+(?:friends|a\s+run\s+club|a\s+dinner\s+group|a\s+supper\s+club|a\s+book\s+club|climbing\s+partners?)|make\s+friends\s+in|anyone\s+want\s+to\s+(?:grab|join|hang))\b/i,
    urgency: 0.82,
    offerKind: "event_seat",
    phrase: "looking for a local friend group or club",
    laneHint: "ideal_friends",
  },
  {
    kind: "seeking_date",
    re: /\b(?:tired\s+of\s+(?:hinge|bumble|tinder|dating\s+apps)|dating\s+in\s+(?:nyc|sf|la|boston|austin|chicago|seattle|london)|looking\s+for\s+(?:a\s+)?(?:real\s+date|partner|matchmaker))\b/i,
    urgency: 0.8,
    offerKind: "peer_intro",
    phrase: "looking for real offline dates",
    laneHint: "soulmate_dating",
  },
  {
    kind: "hosting_event",
    re: /\b(?:hosting\s+(?:a\s+)?(?:dinner|salon|meetup|supper|mixer|workshop|run\s+club)|open\s+seats?\s+for|rsvp\s+for\s+our)\b/i,
    urgency: 0.78,
    offerKind: "event_seat",
    phrase: "hosting a local event or dinner",
    laneHint: "bespoke_irl_experience",
  },
  {
    kind: "local_exchange",
    re: /\b(?:spare\s+ticket|selling\s+(?:my|a)\s+(?:bike|desk|couch|camera|lens)|looking\s+for\s+(?:a\s+)?(?:roommate|sublet|studio\s+space)|tool\s+library|gear\s+share)\b/i,
    urgency: 0.76,
    offerKind: "local_drop",
    phrase: "local exchange or shared resource request",
    laneHint: "local_items_exchange",
  },
];

export function extractIntentSignal(
  text: string,
  _source: DiscoverySource,
  fallbackVertical: MarketingVertical = "ntwrk",
): IntentSignal | undefined {
  const trimmed = text.trim();
  if (trimmed.length < 8) return undefined;
  for (const rule of INTENT_SIGNAL_RULES) {
    if (rule.re.test(trimmed)) {
      const classified = classifyDesireAndSide(
        trimmed,
        rule.laneHint ?? defaultDesireLaneForApp(fallbackVertical),
      );
      return {
        kind: rule.kind,
        desireLane: rule.laneHint && classified.matchedKeywords.length === 0
          ? rule.laneHint
          : classified.primaryDesireLane,
        defaultAppId: classified.defaultAppId,
        side: classified.side,
        urgency: rule.urgency,
        suggestedOfferKind: rule.offerKind,
        summaryPhrase: rule.phrase,
      };
    }
  }
  return undefined;
}

export interface DemandDrivenDiscoveryQueries {
  readonly city: string;
  readonly priorityLanes: readonly DesireLaneId[];
  readonly hnQuery: string;
  readonly hnHiringQuery: string;
  readonly githubQuery: string;
  readonly meetupQuery: string;
  readonly redditSubreddits: readonly string[];
}

export function buildDiscoveryQueriesFromDeficits(
  city: string,
  deficits: readonly SupplyDeficitSignal[],
): DemandDrivenDiscoveryQueries {
  const profile = resolveCityProfile(city);
  const matching = deficits
    .filter((d) => d.city.trim().toLowerCase() === profile.code && d.unmetAdultBucket >= 5 && d.urgencyScore > 0)
    .sort((a, b) => b.urgencyScore - a.urgencyScore || b.deficitRatioBps - a.deficitRatioBps);
  const priorityLanes: DesireLaneId[] = Array.from(new Set(matching.map((d) => d.desireLane))).slice(0, 4);
  const topTags = Array.from(
    new Set(
      matching
        .flatMap((d) => d.topTags)
        .map((t) => t.trim().replace(/[_-]+/g, " "))
        .filter((t) => t.length >= 2 && t.length <= 32),
    ),
  ).slice(0, 3);
  const tagClause = topTags.join(" ");
  const hasWorkDeficit = priorityLanes.some((l) =>
    l === "money_work" || l === "cofounder_venture" || l === "peon_gigs" || l === "local_services",
  );
  const hasFriendDeficit = priorityLanes.some((l) =>
    l === "ideal_friends" || l === "sport_wellness_crew" || l === "community_classes_events" || l === "community_volunteers",
  );

  const hnQuery = tagClause ? `${profile.displayName} ${tagClause}` : profile.hnQuery;
  const hnHiringQuery = `${profile.displayName} ${hasWorkDeficit ? (tagClause || "hiring engineer") : "startup"}`.trim();
  const rawLoc = profile.githubLocation.trim();
  const baseGithub = /\blocation:/i.test(rawLoc) ? rawLoc : `location:${rawLoc}`;
  const githubQuery = topTags[0] && hasWorkDeficit
    ? `${baseGithub} ${topTags[0]} followers:>15`
    : `${baseGithub} followers:>25`;
  const meetupQuery = hasFriendDeficit
    ? `${profile.displayName} ${tagClause || "run club supper club friends"}`
    : `${profile.displayName} ${tagClause || "founders tech social"}`;

  const extraSubs = new Set<string>(profile.subreddits);
  if (hasWorkDeficit) extraSubs.add("startups");
  if (hasFriendDeficit && profile.code === "nyc") extraSubs.add("nycmeetups");

  return {
    city: profile.code,
    priorityLanes,
    hnQuery,
    hnHiringQuery,
    githubQuery,
    meetupQuery,
    redditSubreddits: Array.from(extraSubs).slice(0, MAX_SUBREDDITS_OR_CHANNELS),
  };
}

function clampLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(MAX_LIMIT_PER_SOURCE, Math.round(limit)));
}

function clampTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_FETCH_TIMEOUT_MS;
  }
  return Math.max(500, Math.min(30_000, Math.round(timeoutMs)));
}

function sanitizeHttpUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return fallback;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return fallback;
    return u.toString();
  } catch {
    return fallback;
  }
}

function readClockMs(clock: ClockInput): number {
  const ms = typeof clock === "function" ? clock() : clock.now();
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    throw new Error(`discovery clock must return a finite epoch ms, got ${String(ms)}`);
  }
  return ms;
}

export function readClockIso(clock: ClockInput): string {
  return new Date(readClockMs(clock)).toISOString();
}

function sanitizeAlgoliaQuery(query: string): string {
  return query.replace(/\bOR\b/g, " ").replace(/\s+/g, " ").trim();
}

function buildSecUserAgent(customUa: string | undefined, opsEmail: string): string {
  const cleanEmail = opsEmail.trim() || "ops@ntwrk.party";
  const raw = (customUa ?? "").replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  if (!raw) return `TheNetworkMarketing/1.0 ${cleanEmail}`;
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(raw)) return raw;
  return `${raw} ${cleanEmail}`;
}

function buildRedditDiscoveryUserAgent(
  customUa: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const envUa = env.REDDIT_USER_AGENT?.trim();
  if (envUa) return envUa;
  if (customUa && /\(by \/u\/[^)]+\)/i.test(customUa)) return customUa.trim();
  return "node:com.thenetwork.marketing:v1.0.0 (by /u/ntwrk_bot)";
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function slugPart(input: string): string {
  return input
    .toLowerCase()
    .replace(/https?:\/\//g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
}

function cleanText(input: unknown, maxLen = 280): string {
  if (typeof input !== "string") return "";
  return input
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function safeString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function scrubLeadDisplayText(text: string): string {
  return findContactKinds(text, { kinds: UNSTRUCTURED_CONTACT_KINDS }).length ? maskPii(text) : text;
}

export function detectNeighborhood(text: string, city = "nyc"): string | undefined {
  const hay = text.toLowerCase();
  const profile = resolveCityProfile(city);
  for (const entry of profile.neighborhoods) {
    if (
      entry.patterns.some((p) =>
        typeof p === "string"
          ? p.length <= 3
            ? new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(hay)
            : hay.includes(p.toLowerCase())
          : p.test(hay),
      )
    ) {
      return entry.label;
    }
  }
  return undefined;
}

export function detectNycNeighborhood(text: string): string | undefined {
  return detectNeighborhood(text, "nyc");
}

export function inferVerticalFromText(
  text: string,
  fallback: MarketingVertical = "ntwrk",
): MarketingVertical {
  const hay = text.toLowerCase();
  if (/(dating|single|hinge|bumble|tinder|matchmaker|romance|date night|cocktail bar|wine bar|speakeasy)/.test(hay)) {
    return "slop";
  }
  if (/(founder|startup|engineer|developer|ai agent|machine learning|researcher|arxiv|github|hiring|freelance|saas|vc|pitch|hackathon|builder)/.test(hay)) {
    return "peon";
  }
  if (/(friend|meetup|run club|running club|social club|supper club|community|book club|pickleball|trivia|new to |hangout)/.test(hay)) {
    return "friends";
  }
  return fallback;
}

const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(raw: string): string {
  return raw
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/g)
    .map((part) => part.startsWith("<![CDATA[")
      ? part.slice(9, -3)
      : part.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
          if (!body.startsWith("#")) return XML_NAMED_ENTITIES[body] ?? whole;
          const codePoint = body[1] === "x" || body[1] === "X"
            ? Number.parseInt(body.slice(2), 16)
            : Number.parseInt(body.slice(1), 10);
          return codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
            ? "\uFFFD"
            : String.fromCodePoint(codePoint);
        }))
    .join("")
    .trim();
}

function cleanXmlText(input: string, maxLen = 280): string {
  return input.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function extractXmlTag(block: string, tag: string): string {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1] ?? "") : "";
}

function extractXmlAttr(block: string, tag: string, attr: string): string {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedAttr = attr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${escapedTag}[^>]*\\s${escapedAttr}=["']([^"']+)["'][^>]*>`, "i");
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1] ?? "") : "";
}

function splitXmlEntries(xml: string): string[] {
  const entries: string[] = [];
  const re = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    entries.push(match[1] ?? "");
  }
  return entries;
}

async function readResponseTextBounded(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      out += decoder.decode(slice, { stream: true });
      total += slice.byteLength;
    }
    out += decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  }
  return out;
}

async function fetchText(
  fetchImpl: FetchLike,
  url: string,
  userAgent: string,
  accept: string,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  extraHeaders?: Record<string, string>,
): Promise<string> {
  const signal = AbortSignal.timeout(clampTimeout(timeoutMs));
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        "User-Agent": userAgent,
        Accept: accept,
        ...(extraHeaders ?? {}),
      },
      redirect: "error",
      signal,
    });
    if (!res.ok) throw new SourceFetchError(url, `HTTP ${res.status}`);
    return await readResponseTextBounded(res);
  } catch (error) {
    if (signal.aborted) throw new SourceFetchError(url, "Source request timed out");
    throw error;
  }
}

async function fetchJson<T>(
  fetchImpl: FetchLike,
  url: string,
  userAgent: string,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const text = await fetchText(
    fetchImpl,
    url,
    userAgent,
    extraHeaders?.Accept ?? extraHeaders?.accept ?? "application/json, text/plain;q=0.9",
    timeoutMs,
    extraHeaders,
  );
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SourceFetchError(url, "Invalid JSON response");
  }
}

class SourceFetchError extends Error {
  readonly url: string;
  constructor(url: string, message: string) {
    super(message);
    this.name = "SourceFetchError";
    this.url = url;
  }
}

function sourceErrorMessage(error: unknown): string {
  return error instanceof SourceFetchError ? error.message : "Source request failed";
}

async function mapSettledWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  const limit = Math.max(1, Math.min(12, Math.round(concurrency)));
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      try {
        const value = await worker(items[idx]);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  });

  await Promise.all(runners);
  return results;
}

function resolveOpenDataConnectorSource(connectorId: string): DiscoverySource {
  if (connectorId === "nyc-dohmh-venues" || connectorId === "nyc_open_data") {
    return "nyc_open_data";
  }
  if (connectorId === "nys-sla-active" || connectorId === "nys_sla") {
    return "nys_sla";
  }
  if (connectorId === "nys-sla-principals" || connectorId === "nys_sla_pending") {
    return "nys_sla_pending";
  }
  return "city_open_data";
}

function applyLimitTemplate(urlTemplate: string, limit: number): string {
  return urlTemplate.replace(/\{\{limit\}\}|\{limit\}/g, String(limit));
}

export function parseGenericOpenDataVenues(
  rows: readonly Record<string, unknown>[],
  connector: OpenDataConnectorSpec,
  discoveredAt: string,
  city: string,
): DiscoveredLead[] {
  const profile = resolveCityProfile(city);
  const out: DiscoveredLead[] = [];
  const fm = connector.fieldMap;
  const source = resolveOpenDataConnectorSource(connector.id);

  for (const row of rows) {
    const primaryName = cleanText(row[fm.nameField], 120);
    const fallbackName = fm.fallbackNameField ? cleanText(row[fm.fallbackNameField], 120) : "";
    const name = primaryName || fallbackName;
    if (!name) continue;

    const address = cleanText(
      fm.addressFields.map((field) => safeString(row[field])).filter(Boolean).join(" "),
      160,
    );
    const category = fm.categoryField ? cleanText(row[fm.categoryField], 80) : "";
    const principal = fm.principalField ? cleanText(row[fm.principalField], 100) : "";
    const gradeOrStatus = fm.gradeOrStatusField ? cleanText(row[fm.gradeOrStatusField], 40) : "";
    const phone = fm.phoneField ? cleanText(row[fm.phoneField], 32) : "";
    const zip = fm.zipField ? cleanText(row[fm.zipField], 20) : "";
    const boro = fm.countyOrBoroField ? cleanText(row[fm.countyOrBoroField], 40) : "";
    const rawId = safeString(row[fm.idField]).trim();

    const combined = `${name} ${principal} ${address} ${category}`;
    const neighborhood = detectNeighborhood(combined, profile.code) ?? (boro || undefined);
    const isSocialVenue = /(bar|lounge|wine|cocktail|coffee|cafe|bakery|bistro|tapas|tavern|restaurant|club)/i.test(
      `${name} ${category}`,
    );
    const vertical = inferVerticalFromText(
      combined,
      connector.kind === "liquor_licenses" || connector.kind === "liquor_principals" || isSocialVenue
        ? "slop"
        : "friends",
    );
    const desires = resolveDesireTagging(combined, vertical, connector.defaultDesireLanes);
    const keyId = rawId
      ? `${connector.id}:${rawId}`
      : `${connector.id}:${slugPart(name)}:${slugPart(zip || address)}`;

    let score = connector.kind === "liquor_principals" ? 68 : 58;
    if (gradeOrStatus === "A" || /pass/i.test(gradeOrStatus)) score += 14;
    if (isSocialVenue) score += 12;
    if (principal) score += 12;
    if (neighborhood) score += 8;

    const contactHint = principal || phone || null;
    const baseUrl = connector.urlTemplate.split("?")[0] ?? connector.urlTemplate;
    const sourceUrl = rawId
      ? `${baseUrl}?${encodeURIComponent(fm.idField)}=${encodeURIComponent(rawId)}`
      : applyLimitTemplate(connector.urlTemplate, 25);

    out.push({
      dedupeKey: `${source}:${keyId}`,
      city: profile.code,
      neighborhood,
      vertical,
      category: "venue",
      source,
      title: principal ? `${name} (Principal: ${principal})` : name,
      summary: cleanText(
        `${category || `${profile.displayName} Licensed Venue`} — ${address}${gradeOrStatus ? ` (${gradeOrStatus})` : ""}`,
      ),
      sourceUrl,
      contactHint,
      handleOrContact: contactHint ?? undefined,
      score: clampScore(score),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: [
        connector.id,
        "open-data",
        "venue",
        profile.code,
        ...(category ? [slugPart(category)] : []),
      ],
      rawMeta: {
        connectorId: connector.id,
        recordId: rawId || undefined,
        principal: principal || undefined,
        gradeOrStatus: gradeOrStatus || undefined,
        zip: zip || undefined,
      },
    });
  }

  return out;
}

export async function fetchCityOpenDataVenues(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "concurrency" | "userAgent">,
): Promise<{ leads: DiscoveredLead[]; errors: DiscoverySourceError[] }> {
  const profile = resolveCityProfile(opts.city);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const limit = clampLimit(opts.limitPerSource, 25);
  const ua = opts.userAgent ?? DEFAULT_USER_AGENT;
  const leads: DiscoveredLead[] = [];
  const errors: DiscoverySourceError[] = [];

  if (profile.openDataConnectors.length === 0) {
    return { leads, errors };
  }

  const settled = await mapSettledWithConcurrency(
    profile.openDataConnectors,
    opts.concurrency ?? DEFAULT_CONCURRENCY,
    async (connector) => {
      const url = applyLimitTemplate(connector.urlTemplate, limit);
      try {
        const rows = await fetchJson<Array<Record<string, unknown>>>(fetchImpl, url, ua, opts.timeoutMs);
        return parseGenericOpenDataVenues(
          Array.isArray(rows) ? rows : [],
          connector,
          discoveredAt,
          profile.code,
        );
      } catch (err) {
        throw new SourceFetchError(url, sourceErrorMessage(err));
      }
    },
  );

  for (let i = 0; i < settled.length; i += 1) {
    const r = settled[i];
    const connector = profile.openDataConnectors[i];
    if (r.status === "fulfilled") {
      leads.push(...r.value);
    } else {
      const reason: unknown = r.reason;
      const source = resolveOpenDataConnectorSource(connector.id);
      errors.push({
        source,
        url: reason instanceof SourceFetchError ? reason.url : connector.urlTemplate,
        message: sourceErrorMessage(reason),
      });
    }
  }

  return { leads, errors };
}

export interface DohmhVenueRow {
  camis?: string;
  dba?: string;
  boro?: string;
  building?: string;
  street?: string;
  zipcode?: string;
  cuisine_description?: string;
  grade?: string;
  phone?: string;
}

export function parseNycOpenDataVenues(
  rows: readonly DohmhVenueRow[],
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  for (const row of rows) {
    const name = cleanText(row.dba, 120);
    if (!name) continue;
    const address = cleanText(
      [row.building, row.street, row.boro, row.zipcode].filter(Boolean).join(" "),
      160,
    );
    const cuisine = cleanText(row.cuisine_description, 80);
    const combined = `${name} ${address} ${cuisine}`;
    const neighborhood =
      detectNeighborhood(combined, city) ?? (row.boro ? cleanText(row.boro, 40) : undefined);
    const isSocialVenue = /(bar|lounge|wine|cocktail|coffee|cafe|bakery|bistro|tapas|italian|mexican|japanese)/i.test(
      `${name} ${cuisine}`,
    );
    const vertical = inferVerticalFromText(combined, isSocialVenue ? "slop" : "friends");
    const desires = resolveDesireTagging(combined, vertical, ["soulmate_dating", "ideal_friends"]);
    const keyId = row.camis ? `camis:${row.camis}` : `dba:${slugPart(name)}:${slugPart(row.zipcode ?? "")}`;
    let score = 55;
    if (row.grade === "A") score += 15;
    if (isSocialVenue) score += 15;
    if (neighborhood && neighborhood !== "Manhattan" && neighborhood !== "Brooklyn") score += 10;

    const contactHint = row.phone ? cleanText(row.phone, 32) : null;
    out.push({
      dedupeKey: `nyc_open_data:${keyId}`,
      city,
      neighborhood,
      vertical,
      category: "venue",
      source: "nyc_open_data",
      title: name,
      summary: cleanText(`${cuisine || "NYC Venue"} — ${address}${row.grade ? ` (Grade ${row.grade})` : ""}`),
      sourceUrl: row.camis
        ? `https://data.cityofnewyork.us/resource/43nn-pn8j.json?camis=${encodeURIComponent(row.camis)}`
        : PUBLIC_DISCOVERY_ENDPOINTS.nycDohmhVenues,
      contactHint,
      handleOrContact: contactHint ?? undefined,
      score: clampScore(score),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["nyc-open-data", "venue", ...(cuisine ? [slugPart(cuisine)] : []), ...(row.grade ? [`grade-${row.grade.toLowerCase()}`] : [])],
      rawMeta: { camis: row.camis, boro: row.boro, zipcode: row.zipcode, grade: row.grade },
    });
  }
  return out;
}

export interface NysSlaRow {
  licensepermitid?: string;
  legacyserialnumber?: string;
  premisescounty?: string;
  dba?: string;
  legalname?: string;
  actualaddressofpremises?: string;
  zipcode?: string;
  description?: string;
  class?: string;
  license_serial_number?: string;
  dba_name?: string;
  premises_name?: string;
  actual_address_of_premises_address1?: string;
  city?: string;
  county_name_desc?: string;
  zip?: string;
  license_type_code?: string;
  method_of_operation?: string;
  principal_name?: string;
  license_status?: string;
  filing_date?: string;
}

export function parseNysSlaVenues(
  rows: readonly NysSlaRow[],
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  for (const row of rows) {
    const name = cleanText(row.dba || row.dba_name || row.premises_name || row.legalname, 120);
    if (!name) continue;
    const zip = row.zipcode ?? row.zip;
    const addr = cleanText(
      [row.actualaddressofpremises ?? row.actual_address_of_premises_address1, row.city, zip].filter(Boolean).join(" "),
      160,
    );
    const licenseClass = row.class || row.license_type_code;
    const method = cleanText(row.description || row.method_of_operation || licenseClass, 80);
    const combined = `${name} ${addr} ${method}`;
    const neighborhood = detectNeighborhood(combined, city);
    const isOnPremises = !/\boff[\s-]+premises?\b/i.test(method) &&
      (licenseClass?.toUpperCase() === "OP" || /\b(op|on[\s-]+premises?|bar|tavern|lounge|restaurant|club|wine)\b/i.test(method));
    const vertical = inferVerticalFromText(combined, isOnPremises ? "slop" : "ntwrk");
    const desires = resolveDesireTagging(combined, vertical, ["soulmate_dating", "bespoke_irl_experience"]);
    const serial = row.legacyserialnumber || row.license_serial_number;
    const permit = row.licensepermitid;
    const key = serial || permit || `${slugPart(name)}:${slugPart(zip ?? "")}`;
    const sourceUrl = permit
      ? `https://data.ny.gov/resource/9s3h-dpkz.json?licensepermitid=${encodeURIComponent(permit)}`
      : serial
        ? `https://data.ny.gov/resource/9s3h-dpkz.json?legacyserialnumber=${encodeURIComponent(serial)}`
        : PUBLIC_DISCOVERY_ENDPOINTS.nysSlaLicenses;

    out.push({
      dedupeKey: `nys_sla:sla:${key}`,
      city,
      neighborhood,
      vertical,
      category: "venue",
      source: "nys_sla",
      title: name,
      summary: cleanText(`NYS SLA Licensed Venue (${method || "On-Premises"}) — ${addr}`),
      sourceUrl,
      contactHint: null,
      score: clampScore(60 + (isOnPremises ? 20 : 0) + (neighborhood ? 10 : 0)),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["nys-sla", "bar-venue", ...(licenseClass ? [slugPart(licenseClass)] : [])],
      rawMeta: { serial, county: row.premisescounty ?? row.county_name_desc, zip },
    });
  }
  return out;
}

export function parseNysSlaNamedPrincipals(
  rows: readonly NysSlaRow[],
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  for (const row of rows) {
    const name = cleanText(row.dba_name || row.premises_name, 120);
    if (!name) continue;
    const principal = cleanText(row.principal_name, 100);
    const addr = cleanText(
      [row.actual_address_of_premises_address1, row.city, row.zip].filter(Boolean).join(" "),
      160,
    );
    const status = cleanText(row.license_status, 40) || "Pending";
    const method = cleanText(row.method_of_operation || row.license_type_code, 80);
    const combined = `${name} ${principal} ${addr} ${method}`;
    const neighborhood = detectNeighborhood(combined, city);
    const vertical = inferVerticalFromText(combined, "slop");
    const desires = resolveDesireTagging(combined, vertical, ["soulmate_dating", "bespoke_irl_experience"]);
    const key = row.license_serial_number
      ? `sla_principal:${row.license_serial_number}`
      : `sla_principal:${slugPart(name)}:${slugPart(principal)}`;

    out.push({
      dedupeKey: `nys_sla_pending:${key}`,
      city,
      neighborhood,
      vertical,
      category: "venue",
      source: "nys_sla_pending",
      title: principal ? `${name} (Principal: ${principal})` : name,
      summary: cleanText(`NYS SLA ${status} Venue (${method || "On-Premises"}) — ${addr}`),
      sourceUrl: row.license_serial_number
        ? `https://data.ny.gov/resource/hrvs-fxs2.json?license_serial_number=${encodeURIComponent(row.license_serial_number)}`
        : PUBLIC_DISCOVERY_ENDPOINTS.nysSlaNamedPrincipals,
      contactHint: principal || null,
      handleOrContact: principal || undefined,
      score: clampScore(68 + (principal ? 14 : 0) + (neighborhood ? 10 : 0)),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["nys-sla", "named-principal", "bd-venue", slugPart(status) || "pending"],
      rawMeta: {
        serial: row.license_serial_number,
        principal,
        status,
        filingDate: row.filing_date,
        county: row.county_name_desc,
      },
    });
  }
  return out;
}

export async function fetchNycOpenDataVenues(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent">,
): Promise<DiscoveredLead[]> {
  const city = (opts.city ?? "nyc").trim().toLowerCase();
  if (city !== "nyc") return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const limit = clampLimit(opts.limitPerSource, 25);
  const ua = opts.userAgent ?? DEFAULT_USER_AGENT;
  const url = `https://data.cityofnewyork.us/resource/43nn-pn8j.json?$limit=${limit}&$where=grade='A'&$order=inspection_date%20DESC`;
  const rows = await fetchJson<DohmhVenueRow[]>(fetchImpl, url, ua, opts.timeoutMs);
  return parseNycOpenDataVenues(Array.isArray(rows) ? rows : [], discoveredAt, city);
}

export async function fetchNysSlaVenues(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent">,
): Promise<DiscoveredLead[]> {
  const city = (opts.city ?? "nyc").trim().toLowerCase();
  if (city !== "nyc") return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const limit = clampLimit(opts.limitPerSource, 25);
  const ua = opts.userAgent ?? DEFAULT_USER_AGENT;
  const url = new URL(PUBLIC_DISCOVERY_ENDPOINTS.nysSlaLicenses);
  url.searchParams.set("$limit", String(limit));
  const rows = await fetchJson<NysSlaRow[]>(fetchImpl, url.toString(), ua, opts.timeoutMs);
  return parseNysSlaVenues(Array.isArray(rows) ? rows : [], discoveredAt, city);
}

export async function fetchNysSlaNamedPrincipals(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent">,
): Promise<DiscoveredLead[]> {
  const city = (opts.city ?? "nyc").trim().toLowerCase();
  if (city !== "nyc") return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const limit = clampLimit(opts.limitPerSource, 25);
  const ua = opts.userAgent ?? DEFAULT_USER_AGENT;
  const url = `https://data.ny.gov/resource/hrvs-fxs2.json?$limit=${limit}&$where=county_name_desc='NEW%20YORK'%20OR%20county_name_desc='KINGS'`;
  const rows = await fetchJson<NysSlaRow[]>(fetchImpl, url, ua, opts.timeoutMs);
  return parseNysSlaNamedPrincipals(Array.isArray(rows) ? rows : [], discoveredAt, city);
}

export interface HnSearchResponse {
  hits?: Array<{
    objectID?: string;
    title?: string;
    story_title?: string;
    story_id?: number;
    url?: string;
    author?: string;
    points?: number;
    num_comments?: number;
    story_text?: string;
    comment_text?: string;
    _tags?: string[];
  }>;
}

export function parseHnStories(
  payload: HnSearchResponse,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);
  const cityToken = profile.displayName.toLowerCase();
  for (const hit of payload.hits ?? []) {
    const title = cleanText(hit.title, 180);
    if (!title) continue;
    const id = hit.objectID ?? slugPart(title);
    const points = typeof hit.points === "number" ? hit.points : 0;
    const comments = typeof hit.num_comments === "number" ? hit.num_comments : 0;
    const combined = `${title} ${cleanText(hit.story_text, 200)}`;
    const isLocal =
      combined.toLowerCase().includes(cityToken) ||
      combined.toLowerCase().includes(profile.code) ||
      detectNeighborhood(combined, profile.code) !== undefined;
    const vertical = inferVerticalFromText(combined, "peon");
    const desires = resolveDesireTagging(combined, vertical, ["cofounder_venture", "money_work"]);
    const intentSignal = extractIntentSignal(combined, "hn", vertical);
    const score =
      45 +
      Math.min(30, Math.floor(points / 5)) +
      Math.min(15, Math.floor(comments / 5)) +
      (isLocal ? 10 : 0) +
      (intentSignal ? 8 : 0);

    const hnContact = hit.author ? `hn:${hit.author}` : null;
    out.push({
      dedupeKey: `hn:${id}`,
      city: profile.code,
      neighborhood: detectNeighborhood(combined, profile.code),
      vertical,
      category: "vip",
      source: "hn",
      title,
      summary: cleanText(`HN story by ${hit.author ?? "unknown"} (${points} pts, ${comments} comments)`),
      sourceUrl: sanitizeHttpUrl(
        hit.url,
        `https://news.ycombinator.com/item?id=${encodeURIComponent(id)}`,
      ),
      contactHint: hnContact,
      handleOrContact: hnContact ?? undefined,
      score: clampScore(score),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: [
        "hacker-news",
        "builder",
        ...(isLocal ? [profile.code] : []),
        ...(intentSignal ? [`intent:${intentSignal.kind}`] : []),
      ],
      ...(intentSignal ? { intentSignal } : {}),
      rawMeta: { objectID: hit.objectID, author: hit.author, points, numComments: comments },
    });
  }
  return out;
}

export function parseHnHiringComments(
  payload: HnSearchResponse,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);
  const cityToken = profile.displayName.toLowerCase();
  for (const hit of payload.hits ?? []) {
    const rawComment = cleanText(hit.comment_text ?? hit.story_text, 600);
    if (!rawComment || rawComment.length < 20) continue;
    const storyTitle = cleanText(hit.story_title ?? hit.title, 140);
    const combined = `${storyTitle} ${rawComment}`.trim();
    const lower = combined.toLowerCase();
    const isSeekingHired = /who\s+wants\s+to\s+be\s+hired|seeking\s+work|looking\s+for\s+work/i.test(lower);
    const isFreelancer = /freelancer\?|seeking\s+freelancer|available\s+for\s+contract/i.test(lower);
    const isHiring = /who(?:'s|\s+is)\s+hiring|onsite|hybrid|full-time|founding\s+engineer|hiring/i.test(lower);
    const isLocal =
      lower.includes(cityToken) ||
      new RegExp(`(?<![a-z0-9])${profile.code}(?![a-z0-9])`, "i").test(lower) ||
      detectNeighborhood(combined, profile.code) !== undefined;
    const id = hit.objectID ?? slugPart(rawComment.slice(0, 64));
    const headline = rawComment.split(/[|\n]/)[0]?.trim().slice(0, 120) || storyTitle || `HN Hiring Post ${id}`;
    const fallbackLanes: DesireLaneId[] = isFreelancer
      ? ["peon_gigs", "money_work"]
      : ["money_work", "cofounder_venture"];
    const desires = resolveDesireTagging(combined, "peon", fallbackLanes);
    const intentSignal = extractIntentSignal(
      `${isSeekingHired ? "Who wants to be hired " : isFreelancer ? "Freelancer? " : isHiring ? "Who is hiring " : ""}${combined}`,
      "hn",
      "peon",
    );
    const hnContact = hit.author ? `hn:${hit.author}` : null;
    const score =
      62 +
      (isLocal ? 16 : 0) +
      (isHiring || isSeekingHired || isFreelancer ? 10 : 0) +
      (intentSignal ? 8 : 0);

    out.push({
      dedupeKey: `hn-hiring:${id}`,
      city: profile.code,
      neighborhood: detectNeighborhood(combined, profile.code),
      vertical: "peon",
      category: "vip",
      source: "hn",
      sourceTrust: "official_api",
      title: headline,
      summary: scrubLeadDisplayText(rawComment.slice(0, 260)),
      sourceUrl: `https://news.ycombinator.com/item?id=${encodeURIComponent(id)}`,
      contactHint: hnContact,
      handleOrContact: hnContact ?? undefined,
      score: clampScore(score),
      discoveredAt,
      desireLane: intentSignal?.desireLane ?? desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: [
        "hacker-news",
        "hn-hiring",
        ...(isSeekingHired ? ["seeking-role"] : isFreelancer ? ["freelance-gig"] : ["hiring"]),
        ...(isLocal ? [profile.code] : []),
        ...(intentSignal ? [`intent:${intentSignal.kind}`] : []),
      ],
      ...(intentSignal ? { intentSignal } : {}),
      rawMeta: {
        objectID: hit.objectID,
        storyId: hit.story_id,
        storyTitle,
        author: hit.author,
        isLocal,
      },
    });
  }
  return out;
}

export async function fetchHnHiringThreads(
  opts: Pick<
    DiscoveryOptions,
    "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent" | "hnHiringQuery"
  >,
): Promise<DiscoveredLead[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = readClockMs(opts.clock);
  const discoveredAt = new Date(nowMs).toISOString();
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 20);
  const query = sanitizeAlgoliaQuery(opts.hnHiringQuery ?? `${profile.displayName} hiring`);
  const sinceSec = Math.max(0, Math.floor((nowMs - 90 * 86_400_000) / 1000));
  const url = `${PUBLIC_DISCOVERY_ENDPOINTS.hnAlgoliaByDateBase}?query=${encodeURIComponent(query)}&tags=comment&numericFilters=${encodeURIComponent(`created_at_i>${sinceSec}`)}&hitsPerPage=${limit}`;
  const data = await fetchJson<HnSearchResponse>(
    fetchImpl,
    url,
    opts.userAgent ?? DEFAULT_USER_AGENT,
    opts.timeoutMs,
  );
  return parseHnHiringComments(data, discoveredAt, profile.code);
}

export async function fetchHnBuilders(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent" | "hnQuery">,
): Promise<DiscoveredLead[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = readClockMs(opts.clock);
  const discoveredAt = new Date(nowMs).toISOString();
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 20);
  const query = sanitizeAlgoliaQuery(opts.hnQuery ?? profile.hnQuery);
  const sinceSec = Math.max(0, Math.floor((nowMs - 180 * 86_400_000) / 1000));
  const url = `${PUBLIC_DISCOVERY_ENDPOINTS.hnAlgoliaByDateBase}?query=${encodeURIComponent(query)}&tags=story&numericFilters=${encodeURIComponent(`created_at_i>${sinceSec}`)}&hitsPerPage=${limit}`;
  const data = await fetchJson<HnSearchResponse>(
    fetchImpl,
    url,
    opts.userAgent ?? DEFAULT_USER_AGENT,
    opts.timeoutMs,
  );
  return parseHnStories(data, discoveredAt, profile.code);
}

export interface GithubUserSearchResponse {
  items?: Array<{
    id?: number;
    login?: string;
    name?: string | null;
    company?: string | null;
    html_url?: string;
    type?: string;
    score?: number;
    bio?: string | null;
    location?: string | null;
    hireable?: boolean | null;
  }>;
}

export function parseGithubUsers(
  payload: GithubUserSearchResponse,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);
  for (const item of payload.items ?? []) {
    const login = cleanText(item.login, 80);
    if (!login) continue;
    const combined = `${login} ${cleanText(item.name, 80)} ${cleanText(item.company, 80)} ${cleanText(item.bio, 180)} ${cleanText(item.location, 80)}`;
    const desires = resolveDesireTagging(combined, "peon", ["money_work", "cofounder_venture"]);
    out.push({
      dedupeKey: `github:${login.toLowerCase()}`,
      city: profile.code,
      neighborhood: detectNeighborhood(combined, profile.code),
      vertical: "peon",
      category: "vip",
      source: "github",
      title: `GitHub Builder @${login}`,
      summary: cleanText(
        item.bio || `Public ${profile.displayName} developer profile on GitHub (${item.location ?? profile.displayName})`,
      ),
      sourceUrl: sanitizeHttpUrl(
        item.html_url,
        `https://github.com/${encodeURIComponent(login)}`,
      ),
      contactHint: `github:${login}`,
      handleOrContact: `github:${login}`,
      score: clampScore(65 + Math.min(25, Math.round((item.score ?? 1) * 10))),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["github", "builder", profile.code],
      rawMeta: {
        id: item.id,
        login,
        type: item.type,
        location: item.location,
        ...(item.name ? { name: item.name } : {}),
        ...(item.company ? { company: item.company } : {}),
      },
    });
  }
  return out;
}

export async function fetchGithubNycBuilders(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent" | "githubQuery" | "env">,
): Promise<DiscoveredLead[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 20);
  const rawLoc = profile.githubLocation.trim();
  const defaultGithubQuery = /\blocation:/i.test(rawLoc)
    ? /\bfollowers:/i.test(rawLoc)
      ? rawLoc
      : `${rawLoc} followers:>25`
    : `location:${rawLoc} followers:>25`;
  const q = opts.githubQuery ?? defaultGithubQuery;
  const url = `${PUBLIC_DISCOVERY_ENDPOINTS.githubUsersBase}?q=${encodeURIComponent(q)}&per_page=${limit}`;
  const ghToken = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || "";
  const ghHeaders: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
  };
  const ua = opts.userAgent ?? DEFAULT_USER_AGENT;
  const data = await fetchJson<GithubUserSearchResponse>(
    fetchImpl,
    url,
    ua,
    opts.timeoutMs,
    ghHeaders,
  );
  const items = Array.isArray(data.items) ? data.items : [];
  const hydratedItems = await Promise.all(
    items.slice(0, limit).map(async (item) => {
      if (!item.login || item.bio || item.location) return item;
      try {
        const detail = await fetchJson<{
          name?: string | null;
          bio?: string | null;
          location?: string | null;
          company?: string | null;
          hireable?: boolean | null;
        }>(
          fetchImpl,
          `https://api.github.com/users/${encodeURIComponent(item.login)}`,
          ua,
          Math.min(opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS, 4_000),
          ghHeaders,
        );
        return {
          ...item,
          name: detail.name ?? item.name,
          bio: detail.bio ?? item.bio,
          location: detail.location ?? item.location,
          company: detail.company ?? item.company,
          hireable: detail.hireable ?? item.hireable,
        };
      } catch {
        return item;
      }
    }),
  );
  return parseGithubUsers({ items: hydratedItems }, discoveredAt, profile.code);
}

export function parseArxivAtom(
  xml: string,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const profile = resolveCityProfile(city);
  const out: DiscoveredLead[] = [];
  for (const entry of splitXmlEntries(xml)) {
    const idUrl = extractXmlTag(entry, "id");
    const title = cleanXmlText(extractXmlTag(entry, "title"), 180);
    if (!title) continue;
    const summary = cleanXmlText(extractXmlTag(entry, "summary"), 240);
    const authorMatch = /<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/i.exec(entry);
    const primaryAuthor = authorMatch ? decodeXmlEntities(authorMatch[1] ?? "") : undefined;
    const paperKey = slugPart(idUrl || title);
    const isAgentPaper = /(agent|social|matching|graph|llm|multi-agent|autonomous)/i.test(`${title} ${summary}`);
    const desires = resolveDesireTagging(`${title} ${summary}`, "peon", ["cofounder_venture", "mentorship_mastery"]);

    const arxivContact = primaryAuthor ? `arxiv:${primaryAuthor}` : null;
    out.push({
      dedupeKey: `arxiv:${paperKey}`,
      city: profile.code,
      vertical: "peon",
      category: "vip",
      source: "arxiv",
      title,
      summary: summary || `arXiv research paper by ${primaryAuthor ?? "researcher"}`,
      sourceUrl: sanitizeHttpUrl(idUrl, PUBLIC_DISCOVERY_ENDPOINTS.arxivApiBase),
      contactHint: arxivContact,
      handleOrContact: arxivContact ?? undefined,
      score: clampScore(58 + (isAgentPaper ? 22 : 0) + (primaryAuthor ? 5 : 0)),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["arxiv", "researcher", ...(isAgentPaper ? ["ai-agents"] : [])],
      rawMeta: { primaryAuthor, idUrl },
    });
  }
  return out;
}

export async function fetchArxivResearchers(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent" | "arxivQuery">,
): Promise<DiscoveredLead[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 15);
  const q = opts.arxivQuery ?? "all:autonomous agents OR all:social matching";
  const url = `${PUBLIC_DISCOVERY_ENDPOINTS.arxivApiBase}?search_query=${encodeURIComponent(q)}&start=0&max_results=${limit}&sortBy=submittedDate&sortOrder=descending`;
  const xml = await fetchText(
    fetchImpl,
    url,
    opts.userAgent ?? DEFAULT_USER_AGENT,
    "application/atom+xml, text/xml",
    opts.timeoutMs,
  );
  return parseArxivAtom(xml, discoveredAt, profile.code);
}

export interface RedditListingResponse {
  data?: {
    children?: Array<{
      data?: {
        id?: string;
        subreddit?: string;
        title?: string;
        selftext?: string;
        permalink?: string;
        url?: string;
        author?: string;
        score?: number;
        num_comments?: number;
      };
    }>;
  };
}

export function parseRedditFeed(
  payload: RedditListingResponse,
  discoveredAt: string,
  city = "nyc",
  opts?: { readonly intentOnly?: boolean },
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);
  for (const child of payload.data?.children ?? []) {
    const post = child.data;
    if (!post?.title) continue;
    const title = cleanText(post.title, 180);
    const body = cleanText(post.selftext, 200);
    const sub = cleanText(post.subreddit, 40) || profile.code;
    const combined = `${sub} ${title} ${body}`;
    const postScore = typeof post.score === "number" ? post.score : 0;
    const comments = typeof post.num_comments === "number" ? post.num_comments : 0;
    const subFallback: MarketingVertical = /dating/i.test(sub)
      ? "slop"
      : /startup|founder|tech/i.test(sub)
        ? "peon"
        : /meetup|friend|social/i.test(sub)
          ? "friends"
          : "ntwrk";
    const vertical = inferVerticalFromText(combined, subFallback);
    const desires = resolveDesireTagging(combined, vertical);
    const intentSignal = extractIntentSignal(combined, "reddit", vertical);
    if (opts?.intentOnly && !intentSignal) continue;

    const fallbackUrl = `https://www.reddit.com/r/${encodeURIComponent(sub)}`;
    const permalink = post.permalink
      ? sanitizeHttpUrl(`https://www.reddit.com${post.permalink}`, fallbackUrl)
      : sanitizeHttpUrl(post.url, fallbackUrl);

    const redditContact = post.author && post.author !== "[deleted]" ? `u/${post.author}` : null;
    const intentBoost = intentSignal ? 14 : 0;
    out.push({
      dedupeKey: `reddit:${slugPart(sub)}:${post.id ?? slugPart(title)}`,
      city: profile.code,
      neighborhood: detectNeighborhood(combined, profile.code),
      vertical: intentSignal ? intentSignal.defaultAppId : vertical,
      category: /meetup|event|mixer|party/i.test(combined) ? "event" : "community",
      source: "reddit",
      title,
      summary: body || `r/${sub} discussion (${postScore} upvotes, ${comments} comments)`,
      sourceUrl: permalink,
      contactHint: redditContact,
      handleOrContact: redditContact ?? undefined,
      score: clampScore(
        50 +
          Math.min(25, Math.floor(postScore / 4)) +
          Math.min(15, Math.floor(comments / 3)) +
          intentBoost,
      ),
      discoveredAt,
      desireLane: intentSignal?.desireLane ?? desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: [
        "reddit",
        `r-${slugPart(sub)}`,
        profile.code,
        ...(intentSignal ? [`intent:${intentSignal.kind}`] : []),
      ],
      ...(intentSignal ? { intentSignal } : {}),
      rawMeta: { id: post.id, subreddit: sub, author: post.author, score: postScore, comments },
    });
  }
  return out;
}

export async function fetchRedditNycFeeds(
  opts: Pick<
    DiscoveryOptions,
    "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "concurrency" | "userAgent" | "redditSubreddits" | "env"
  >,
): Promise<{ leads: DiscoveredLead[]; errors: DiscoverySourceError[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 15);
  const subs = (opts.redditSubreddits ?? profile.subreddits)
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9_]{2,32}$/.test(s))
    .slice(0, MAX_SUBREDDITS_OR_CHANNELS);
  const redditToken = env.REDDIT_ACCESS_TOKEN?.trim() || "";
  const ua = buildRedditDiscoveryUserAgent(opts.userAgent, env);
  const extraHeaders: Record<string, string> | undefined = redditToken
    ? { Authorization: `Bearer ${redditToken}` }
    : undefined;

  const leads: DiscoveredLead[] = [];
  const errors: DiscoverySourceError[] = [];

  const settled = await mapSettledWithConcurrency(
    subs,
    opts.concurrency ?? DEFAULT_CONCURRENCY,
    async (sub) => {
      const url = redditToken
        ? `${PUBLIC_DISCOVERY_ENDPOINTS.redditOauthBase}/r/${encodeURIComponent(sub)}/new?limit=${limit}`
        : `${PUBLIC_DISCOVERY_ENDPOINTS.redditBase}/r/${encodeURIComponent(sub)}/new.json?limit=${limit}`;
      try {
        const json = await fetchJson<RedditListingResponse>(fetchImpl, url, ua, opts.timeoutMs, extraHeaders);
        return { url, items: parseRedditFeed(json, discoveredAt, profile.code) };
      } catch (err) {
        throw new SourceFetchError(url, sourceErrorMessage(err));
      }
    },
  );

  for (const r of settled) {
    if (r.status === "fulfilled") {
      leads.push(...r.value.items);
    } else {
      const reason: unknown = r.reason;
      errors.push({
        source: "reddit",
        url: reason instanceof SourceFetchError ? reason.url : PUBLIC_DISCOVERY_ENDPOINTS.redditBase,
        message: sourceErrorMessage(reason),
      });
    }
  }
  return { leads, errors };
}

export function parseYoutubeRss(
  xml: string,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const profile = resolveCityProfile(city);
  const channelTitle = cleanXmlText(extractXmlTag(xml, "title"), 100);
  const channelIdFromFeed = extractXmlTag(xml, "yt:channelId");
  const out: DiscoveredLead[] = [];

  for (const entry of splitXmlEntries(xml)) {
    const videoId = extractXmlTag(entry, "yt:videoId");
    const channelId = extractXmlTag(entry, "yt:channelId") || channelIdFromFeed;
    const title = cleanXmlText(extractXmlTag(entry, "title"), 180);
    if (!title) continue;

    const authorRaw = /<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/i.exec(entry)?.[1];
    const authorName = authorRaw === undefined
      ? channelTitle
      : cleanXmlText(decodeXmlEntities(authorRaw), 100);
    const link = sanitizeHttpUrl(
      extractXmlAttr(entry, "link", "href"),
      videoId
        ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
        : PUBLIC_DISCOVERY_ENDPOINTS.youtubeRssBase,
    );
    const description = cleanXmlText(extractXmlTag(entry, "media:description"), 220);
    const viewsRaw = extractXmlAttr(entry, "media:statistics", "views");
    const views = viewsRaw ? Number.parseInt(viewsRaw, 10) : 0;
    const combined = `${authorName} ${title} ${description}`;
    const isStreetInterview = /(street interview|vox pop|dating in|ask |sidetalk|on the street)/i.test(
      combined,
    );
    const vertical = inferVerticalFromText(combined, "slop");
    const desires = resolveDesireTagging(combined, vertical, ["creative_collab"]);
    const score = 60 + (isStreetInterview ? 25 : 0) + (views >= 5000 && views <= 150000 ? 15 : views > 0 ? 5 : 0);

    const ytContact = channelId ? `yt_channel:${channelId}` : (authorName || null);
    out.push({
      dedupeKey: `youtube_rss:${videoId || slugPart(`${channelId}-${title}`)}`,
      city: profile.code,
      neighborhood: detectNeighborhood(combined, profile.code),
      vertical,
      category: "creator",
      source: "youtube_rss",
      title: authorName ? `${authorName}: ${title}` : title,
      summary: description || `Creator video on YouTube${views > 0 ? ` (${views} views)` : ""}`,
      sourceUrl: link,
      contactHint: ytContact,
      handleOrContact: ytContact ?? undefined,
      score: clampScore(score),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["youtube-rss", "creator", ...(isStreetInterview ? ["street-interview"] : [])],
      rawMeta: { videoId, channelId, authorName, views },
    });
  }
  return out;
}

export async function fetchYoutubeChannelRss(
  channelIds: readonly string[],
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "timeoutMs" | "concurrency" | "userAgent">,
): Promise<{ leads: DiscoveredLead[]; errors: DiscoverySourceError[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const ua = opts.userAgent ?? DEFAULT_USER_AGENT;
  const validIds = channelIds
    .map((id) => id.trim())
    .filter((id) => /^[A-Za-z0-9_-]{4,64}$/.test(id))
    .slice(0, MAX_SUBREDDITS_OR_CHANNELS);

  const leads: DiscoveredLead[] = [];
  const errors: DiscoverySourceError[] = [];

  const settled = await mapSettledWithConcurrency(
    validIds,
    opts.concurrency ?? DEFAULT_CONCURRENCY,
    async (channelId) => {
      const url = `${PUBLIC_DISCOVERY_ENDPOINTS.youtubeRssBase}?channel_id=${encodeURIComponent(channelId)}`;
      try {
        const xml = await fetchText(
          fetchImpl,
          url,
          ua,
          "application/atom+xml, application/xml, text/xml",
          opts.timeoutMs,
        );
        return { url, items: parseYoutubeRss(xml, discoveredAt, profile.code) };
      } catch (err) {
        throw new SourceFetchError(url, sourceErrorMessage(err));
      }
    },
  );

  for (const r of settled) {
    if (r.status === "fulfilled") {
      leads.push(...r.value.items);
    } else {
      const reason: unknown = r.reason;
      errors.push({
        source: "youtube_rss",
        url: reason instanceof SourceFetchError ? reason.url : PUBLIC_DISCOVERY_ENDPOINTS.youtubeRssBase,
        message: sourceErrorMessage(reason),
      });
    }
  }
  return { leads, errors };
}

function extractJsonLdEvents(html: string): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const raw = (match[1] ?? "").trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const queue: unknown[] = Array.isArray(parsed) ? (parsed as unknown[]).slice() : [parsed];
      while (queue.length > 0) {
        const node = queue.shift();
        if (!node || typeof node !== "object") continue;
        const obj = node as Record<string, unknown>;
        const graph = obj["@graph"];
        if (Array.isArray(graph)) {
          for (const g of graph as unknown[]) {
            queue.push(g);
          }
        }
        const itemList = obj.itemListElement;
        if (Array.isArray(itemList)) {
          for (const el of itemList as unknown[]) {
            if (el && typeof el === "object") {
              const rec = el as Record<string, unknown>;
              const item: unknown = rec.item ?? el;
              queue.push(item);
            }
          }
        }
        const typeVal = safeString(obj["@type"]);
        if (/Event$/i.test(typeVal) && typeof obj.name === "string") {
          results.push(obj);
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks on public pages.
    }
  }
  return results;
}

export function parseLumaEvents(
  body: string,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);

  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as
        | { entries?: Array<Record<string, unknown>>; events?: Array<Record<string, unknown>> }
        | Array<Record<string, unknown>>;
      const items = Array.isArray(parsed)
        ? parsed
        : (parsed.entries ?? parsed.events ?? []);
      for (const item of items) {
        const ev = (item.event && typeof item.event === "object"
          ? item.event
          : item) as Record<string, unknown>;
        const title = cleanText(ev.name ?? ev.title, 160);
        if (!title) continue;
        const slug = cleanText(ev.url ?? ev.slug ?? ev.api_id, 120);
        const sourceUrl = /^https?:\/\//i.test(slug)
          ? sanitizeHttpUrl(slug, profile.lumaUrl)
          : slug
            ? `https://lu.ma/${encodeURIComponent(slug.replace(/^\//, ""))}`
            : profile.lumaUrl;
        const geo = cleanText(
          typeof ev.geo_address_info === "object" && ev.geo_address_info
            ? (ev.geo_address_info as Record<string, unknown>).full_address ??
              (ev.geo_address_info as Record<string, unknown>).city_state
            : ev.location,
          160,
        );
        const combined = `${title} ${geo} ${cleanText(ev.description, 160)}`;
        const host = cleanText(
          Array.isArray(item.hosts) && item.hosts[0] && typeof item.hosts[0] === "object"
            ? (item.hosts[0] as Record<string, unknown>).name
            : ev.host,
          80,
        );
        const neighborhood = detectNeighborhood(combined, profile.code);
        const vertical = inferVerticalFromText(combined, "ntwrk");
        const desires = resolveDesireTagging(combined, vertical, ["bespoke_irl_experience"]);
        const startAtStr = safeString(ev.start_at);

        const lumaContact = host || null;
        out.push({
          dedupeKey: `luma:${slugPart(slug || title)}`,
          city: profile.code,
          neighborhood,
          vertical,
          category: "event",
          source: "luma",
          title,
          summary: cleanText(`${geo || `${profile.displayName} Luma Event`}${startAtStr ? ` @ ${startAtStr}` : ""}`),
          sourceUrl,
          contactHint: lumaContact,
          handleOrContact: lumaContact ?? undefined,
          score: clampScore(72 + (neighborhood ? 12 : 0) + (host ? 6 : 0)),
          discoveredAt,
          desireLane: desires.desireLane,
          desireLanes: desires.desireLanes,
          tags: ["luma", "event", profile.code],
          rawMeta: { startAt: ev.start_at, host, location: geo },
        });
      }
      return out;
    } catch {
      // Fall through to HTML parsing.
    }
  }

  for (const ev of extractJsonLdEvents(body)) {
    const title = cleanText(ev.name, 160);
    if (!title) continue;
    const url = sanitizeHttpUrl(ev.url, profile.lumaUrl);
    const locObj = ev.location && typeof ev.location === "object"
      ? (ev.location as Record<string, unknown>)
      : undefined;
    const locText = cleanText(
      locObj?.name ??
        (typeof locObj?.address === "object" && locObj.address
          ? (locObj.address as Record<string, unknown>).streetAddress
          : locObj?.address),
      140,
    );
    const combined = `${title} ${locText} ${cleanText(ev.description, 160)}`;
    const neighborhood = detectNeighborhood(combined, profile.code);
    const vertical = inferVerticalFromText(combined, "ntwrk");
    const desires = resolveDesireTagging(combined, vertical, ["bespoke_irl_experience"]);
    const startDateStr = safeString(ev.startDate);

    out.push({
      dedupeKey: `luma:${slugPart(url !== profile.lumaUrl ? url : title)}`,
      city: profile.code,
      neighborhood,
      vertical,
      category: "event",
      source: "luma",
      title,
      summary: cleanText(`${locText || `${profile.displayName} Luma Event`}${startDateStr ? ` (${startDateStr})` : ""}`),
      sourceUrl: url,
      contactHint: null,
      score: clampScore(70 + (neighborhood ? 12 : 0)),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["luma", "event", profile.code],
      rawMeta: { startDate: ev.startDate, location: locText },
    });
  }
  return out;
}

export function parseEventbriteEvents(
  body: string,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);

  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as
        | { events?: Array<Record<string, unknown>> }
        | Array<Record<string, unknown>>;
      const items = Array.isArray(parsed) ? parsed : (parsed.events ?? []);
      for (const ev of items) {
        const title = cleanText(
          typeof ev.name === "object" && ev.name
            ? (ev.name as Record<string, unknown>).text
            : ev.name ?? ev.title,
          160,
        );
        if (!title) continue;
        const url = sanitizeHttpUrl(ev.url, profile.eventbriteUrl);
        const venue = cleanText(ev.venue ?? ev.location, 140);
        const combined = `${title} ${venue} ${cleanText(ev.summary, 160)}`;
        const neighborhood = detectNeighborhood(combined, profile.code);
        const vertical = inferVerticalFromText(combined, "friends");
        const desires = resolveDesireTagging(combined, vertical, ["ideal_friends", "bespoke_irl_experience"]);
        const idStr = safeString(ev.id) || url || title;
        const startStr = safeString(ev.start);
        out.push({
          dedupeKey: `eventbrite:${slugPart(idStr)}`,
          city: profile.code,
          neighborhood,
          vertical,
          category: "event",
          source: "eventbrite",
          title,
          summary: cleanText(`${venue || `${profile.displayName} Eventbrite Event`}${startStr ? ` (${startStr})` : ""}`),
          sourceUrl: url,
          contactHint: null,
          score: clampScore(68 + (neighborhood ? 12 : 0)),
          discoveredAt,
          desireLane: desires.desireLane,
          desireLanes: desires.desireLanes,
          tags: ["eventbrite", "event", profile.code],
          rawMeta: { id: ev.id, start: ev.start, venue },
        });
      }
      return out;
    } catch {
      // Fall through to HTML JSON-LD parser.
    }
  }

  for (const ev of extractJsonLdEvents(body)) {
    const title = cleanText(ev.name, 160);
    if (!title) continue;
    const url = sanitizeHttpUrl(ev.url, profile.eventbriteUrl);
    const locObj = ev.location && typeof ev.location === "object"
      ? (ev.location as Record<string, unknown>)
      : undefined;
    const locText = cleanText(locObj?.name, 140);
    const combined = `${title} ${locText} ${cleanText(ev.description, 160)}`;
    const neighborhood = detectNeighborhood(combined, profile.code);
    const vertical = inferVerticalFromText(combined, "friends");
    const desires = resolveDesireTagging(combined, vertical, ["ideal_friends", "bespoke_irl_experience"]);
    const startDateStr = safeString(ev.startDate);
    out.push({
      dedupeKey: `eventbrite:${slugPart(url !== profile.eventbriteUrl ? url : title)}`,
      city: profile.code,
      neighborhood,
      vertical,
      category: "event",
      source: "eventbrite",
      title,
      summary: cleanText(`${locText || `${profile.displayName} Eventbrite Event`}${startDateStr ? ` (${startDateStr})` : ""}`),
      sourceUrl: url,
      contactHint: null,
      score: clampScore(66 + (neighborhood ? 12 : 0)),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["eventbrite", "event", profile.code],
      rawMeta: { startDate: ev.startDate, location: locText },
    });
  }
  return out;
}

export function normalizePartifulUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "partiful.com" && host !== "www.partiful.com") return null;
    const match = /^\/e\/([A-Za-z0-9_-]{4,64})\/?$/.exec(parsed.pathname);
    if (!match) return null;
    return `https://partiful.com/e/${match[1]}`;
  } catch {
    return null;
  }
}

export function parsePartifulEvents(
  body: string,
  sourceUrl: string,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const normalizedUrl = normalizePartifulUrl(sourceUrl) ?? PUBLIC_DISCOVERY_ENDPOINTS.partifulBase;
  const profile = resolveCityProfile(city);
  const out: DiscoveredLead[] = [];

  for (const ev of extractJsonLdEvents(body)) {
    const title = cleanText(ev.name, 160);
    if (!title) continue;
    const locObj =
      ev.location && typeof ev.location === "object"
        ? (ev.location as Record<string, unknown>)
        : undefined;
    const locText = cleanText(locObj?.name, 140);
    const organizerObj =
      ev.organizer && typeof ev.organizer === "object"
        ? (ev.organizer as Record<string, unknown>)
        : undefined;
    const host = cleanText(organizerObj?.name, 80) || null;
    const combined = `${title} ${locText} ${cleanText(ev.description, 160)}`;
    const neighborhood = detectNeighborhood(combined, profile.code);
    const vertical = inferVerticalFromText(combined, "friends");
    const desires = resolveDesireTagging(combined, vertical, ["ideal_friends", "bespoke_irl_experience"]);
    out.push({
      dedupeKey: `partiful:${slugPart(normalizedUrl)}`,
      city: profile.code,
      neighborhood,
      vertical,
      category: "event",
      source: "partiful",
      title,
      summary: cleanText(`${locText || `${profile.displayName} Partiful Event`}${host ? ` hosted by ${host}` : ""}`),
      sourceUrl: normalizedUrl,
      contactHint: host,
      handleOrContact: host ?? undefined,
      score: clampScore(74 + (neighborhood ? 10 : 0) + (host ? 6 : 0)),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["partiful", "event", profile.code],
      rawMeta: { host, location: locText, startDate: ev.startDate },
    });
  }

  if (out.length === 0) {
    const ogTitle =
      /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(body)?.[1] ??
      /<title>([\s\S]*?)<\/title>/i.exec(body)?.[1];
    const ogDesc =
      /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i.exec(body)?.[1];
    const title = cleanText(ogTitle, 160);
    if (title) {
      const desc = cleanText(ogDesc, 200);
      const combined = `${title} ${desc}`;
      const neighborhood = detectNeighborhood(combined, profile.code);
      const vertical = inferVerticalFromText(combined, "friends");
      const desires = resolveDesireTagging(combined, vertical, ["ideal_friends"]);
      out.push({
        dedupeKey: `partiful:${slugPart(normalizedUrl)}`,
        city: profile.code,
        neighborhood,
        vertical,
        category: "event",
        source: "partiful",
        title,
        summary: desc || `${profile.displayName} public Partiful event`,
        sourceUrl: normalizedUrl,
        contactHint: null,
        score: clampScore(70 + (neighborhood ? 10 : 0)),
        discoveredAt,
        desireLane: desires.desireLane,
        desireLanes: desires.desireLanes,
        tags: ["partiful", "event", profile.code],
        rawMeta: { normalizedUrl },
      });
    }
  }

  return out;
}

export async function fetchLumaNycEvents(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "timeoutMs" | "userAgent">,
): Promise<DiscoveredLead[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const body = await fetchText(
    fetchImpl,
    profile.lumaUrl,
    opts.userAgent ?? DEFAULT_USER_AGENT,
    "text/html, application/json;q=0.9",
    opts.timeoutMs,
  );
  return parseLumaEvents(body, discoveredAt, profile.code);
}

export async function fetchEventbriteNycEvents(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "timeoutMs" | "userAgent">,
): Promise<DiscoveredLead[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const body = await fetchText(
    fetchImpl,
    profile.eventbriteUrl,
    opts.userAgent ?? DEFAULT_USER_AGENT,
    "text/html, application/json;q=0.9",
    opts.timeoutMs,
  );
  return parseEventbriteEvents(body, discoveredAt, profile.code);
}

export async function fetchPartifulEvents(
  partifulUrls: readonly string[],
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "timeoutMs" | "concurrency" | "userAgent">,
): Promise<{ leads: DiscoveredLead[]; errors: DiscoverySourceError[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const ua = opts.userAgent ?? DEFAULT_USER_AGENT;
  const normalizedUrls = partifulUrls
    .map((u) => normalizePartifulUrl(u))
    .filter((u): u is string => u !== null)
    .slice(0, MAX_SUBREDDITS_OR_CHANNELS);

  const leads: DiscoveredLead[] = [];
  const errors: DiscoverySourceError[] = [];

  const settled = await mapSettledWithConcurrency(
    normalizedUrls,
    opts.concurrency ?? DEFAULT_CONCURRENCY,
    async (url) => {
      try {
        const html = await fetchText(fetchImpl, url, ua, "text/html, application/json;q=0.9", opts.timeoutMs);
        return parsePartifulEvents(html, url, discoveredAt, profile.code);
      } catch (err) {
        throw new SourceFetchError(url, sourceErrorMessage(err));
      }
    },
  );

  for (const r of settled) {
    if (r.status === "fulfilled") {
      leads.push(...r.value);
    } else {
      const reason: unknown = r.reason;
      errors.push({
        source: "partiful",
        url: reason instanceof SourceFetchError ? reason.url : PUBLIC_DISCOVERY_ENDPOINTS.partifulBase,
        message: sourceErrorMessage(reason),
      });
    }
  }
  return { leads, errors };
}

export interface SecFormDSearchResponse {
  hits?: {
    hits?: Array<{
      _id?: string;
      _source?: {
        display_names?: string[];
        entity?: string;
        ciks?: string[];
        biz_locations?: string[];
        file_date?: string;
        form?: string;
        adsh?: string;
      };
    }>;
  };
}

export function parseSecFormDFilings(
  payload: SecFormDSearchResponse,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);
  for (const hit of payload.hits?.hits ?? []) {
    const src = hit._source;
    if (!src) continue;
    const filingName = cleanText(src.display_names?.[0] ?? src.entity, 140);
    const cik = cleanText(src.ciks?.[0], 20);
    const suffix = ` (CIK ${cik})`;
    const entityName = cik && filingName.endsWith(suffix) ? filingName.slice(0, -suffix.length) : filingName;
    if (!entityName) continue;
    const loc = cleanText(src.biz_locations?.[0], 100);
    const adsh = cleanText(src.adsh ?? hit._id, 64);
    const sourceUrl = cik
      ? `https://www.sec.gov/edgar/browse/?CIK=${encodeURIComponent(cik)}`
      : PUBLIC_DISCOVERY_ENDPOINTS.secFormDSearchBase;
    const desires = resolveDesireTagging(`${entityName} ${loc}`, "peon", ["cofounder_venture", "investors_patrons"]);

    out.push({
      dedupeKey: `sec_form_d:${slugPart(adsh || entityName)}`,
      city: profile.code,
      neighborhood: detectNeighborhood(`${entityName} ${loc}`, profile.code),
      vertical: "peon",
      category: "vip",
      source: "sec_form_d",
      title: `${entityName} (SEC Form D)`,
      summary: cleanText(`Recent SEC Form D filing${loc ? ` in ${loc}` : ""}${src.file_date ? ` (${src.file_date})` : ""}`),
      sourceUrl,
      contactHint: cik ? `sec_cik:${cik}` : null,
      handleOrContact: cik ? `sec_cik:${cik}` : undefined,
      score: clampScore(82 + (loc ? 6 : 0)),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["sec-form-d", "funded-founder", "vip", profile.code],
      rawMeta: { adsh, cik, fileDate: src.file_date, location: loc },
    });
  }
  return out;
}

export async function fetchSecFormDVips(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent">,
): Promise<DiscoveredLead[]> {
  const profile = resolveCityProfile(opts.city);
  if (profile.countryCode !== "US") return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const limit = clampLimit(opts.limitPerSource, 15);
  const q = profile.stateCode ? `"${profile.displayName}" ${profile.stateCode}` : `"${profile.displayName}"`;
  const url = `${PUBLIC_DISCOVERY_ENDPOINTS.secFormDSearchBase}?forms=D&q=${encodeURIComponent(q)}&from=0&size=${limit}`;
  const data = await fetchJson<SecFormDSearchResponse>(
    fetchImpl,
    url,
    buildSecUserAgent(opts.userAgent, profile.opsEmail),
    opts.timeoutMs,
  );
  return parseSecFormDFilings(data, discoveredAt, profile.code);
}

export interface OpenAlexAuthorsResponse {
  results?: Array<{
    id?: string;
    display_name?: string;
    orcid?: string | null;
    works_count?: number;
    cited_by_count?: number;
    last_known_institutions?: Array<{
      display_name?: string;
      country_code?: string;
    }>;
  }>;
}

export function parseOpenAlexResearchers(
  payload: OpenAlexAuthorsResponse,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);
  for (const author of payload.results ?? []) {
    const name = cleanText(author.display_name, 120);
    if (!name) continue;
    const inst = cleanText(author.last_known_institutions?.[0]?.display_name, 120);
    const works = typeof author.works_count === "number" ? author.works_count : 0;
    const cites = typeof author.cited_by_count === "number" ? author.cited_by_count : 0;
    const key = slugPart(author.id ?? name);
    const contactHint = author.orcid ? cleanText(author.orcid, 80) : null;
    const desires = resolveDesireTagging(`${name} ${inst}`, "peon", ["mentorship_mastery", "cofounder_venture"]);

    out.push({
      dedupeKey: `openalex:${key}`,
      city: profile.code,
      vertical: "peon",
      category: "vip",
      source: "openalex",
      title: inst ? `${name} (${inst})` : name,
      summary: cleanText(`OpenAlex researcher (${works} works, ${cites} citations)${inst ? ` — ${inst}` : ""}`),
      sourceUrl: sanitizeHttpUrl(author.id, PUBLIC_DISCOVERY_ENDPOINTS.openAlexAuthorsBase),
      contactHint,
      handleOrContact: contactHint ?? undefined,
      score: clampScore(68 + Math.min(22, Math.floor(Math.log10(cites + 1) * 7))),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["openalex", "researcher", "vip", profile.code],
      rawMeta: { id: author.id, institution: inst, worksCount: works, citedByCount: cites },
    });
  }
  return out;
}

export async function fetchOpenAlexResearchers(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent" | "env">,
): Promise<DiscoveredLead[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 15);
  const query = profile.openAlexQuery;
  const params = new URLSearchParams({ "per-page": String(limit), sort: "cited_by_count:desc" });
  if (typeof query === "string") params.set("search", query);
  else params.set("filter", `last_known_institutions.id:${query.join("|")}`);
  const openAlexApiKey = env.OPENALEX_API_KEY?.trim();
  if (openAlexApiKey) params.set("api_key", openAlexApiKey);
  const url = `${PUBLIC_DISCOVERY_ENDPOINTS.openAlexAuthorsBase}?${params}`;
  const data = await fetchJson<OpenAlexAuthorsResponse>(
    fetchImpl,
    url,
    opts.userAgent ?? DEFAULT_USER_AGENT,
    opts.timeoutMs,
  );
  return parseOpenAlexResearchers(data, discoveredAt, profile.code);
}

export interface ProPublicaNonprofitsResponse {
  organizations?: Array<{
    ein?: number | string;
    name?: string;
    city?: string;
    state?: string;
    ntee_code?: string;
    subseccd?: number;
  }>;
}

export function parseProPublicaNonprofits(
  payload: ProPublicaNonprofitsResponse,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);
  for (const org of payload.organizations ?? []) {
    const name = cleanText(org.name, 140);
    if (!name) continue;
    const ein = safeString(org.ein).trim();
    const loc = cleanText([org.city, org.state].filter(Boolean).join(", "), 80);
    const desires = resolveDesireTagging(`${name} ${loc}`, "ntwrk", ["investors_patrons", "elite_serendipity"]);
    out.push({
      dedupeKey: `irs_990:${ein || slugPart(name)}`,
      city: profile.code,
      vertical: "ntwrk",
      category: "vip",
      source: "irs_990",
      title: name,
      summary: cleanText(`IRS 990 Foundation / Nonprofit${loc ? ` — ${loc}` : ""}${org.ntee_code ? ` (NTEE ${org.ntee_code})` : ""}`),
      sourceUrl: ein
        ? `https://projects.propublica.org/nonprofits/organizations/${encodeURIComponent(ein)}`
        : PUBLIC_DISCOVERY_ENDPOINTS.proPublicaNonprofitsBase,
      contactHint: ein ? `ein:${ein}` : null,
      handleOrContact: ein ? `ein:${ein}` : undefined,
      score: clampScore(72 + (org.ntee_code?.startsWith("A") ? 10 : 0)),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["irs-990", "foundation", "vip", profile.code],
      rawMeta: { ein, city: org.city, state: org.state, nteeCode: org.ntee_code },
    });
  }
  return out;
}

export async function fetchIrs990Foundations(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent">,
): Promise<DiscoveredLead[]> {
  const profile = resolveCityProfile(opts.city);
  if (profile.countryCode !== "US" || !profile.stateCode) return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const url = `${PUBLIC_DISCOVERY_ENDPOINTS.proPublicaNonprofitsBase}?q=${encodeURIComponent(profile.displayName)}&state%5Bid%5D=${encodeURIComponent(profile.stateCode)}`;
  const data = await fetchJson<ProPublicaNonprofitsResponse>(
    fetchImpl,
    url,
    opts.userAgent ?? DEFAULT_USER_AGENT,
    opts.timeoutMs,
  );
  const limit = clampLimit(opts.limitPerSource, 15);
  return parseProPublicaNonprofits(data, discoveredAt, profile.code).slice(0, limit);
}

export interface ClinicalTrialsResponse {
  studies?: Array<{
    protocolSection?: {
      identificationModule?: {
        nctId?: string;
        briefTitle?: string;
        organization?: { fullName?: string };
      };
      sponsorCollaboratorsModule?: {
        responsibleParty?: {
          investigatorFullName?: string;
          investigatorAffiliation?: string;
          investigatorTitle?: string;
        };
        leadSponsor?: { name?: string };
      };
      contactsLocationsModule?: {
        overallOfficials?: Array<{
          name?: string;
          affiliation?: string;
          role?: string;
        }>;
      };
    };
  }>;
}

export function parseClinicalTrialsPis(
  payload: ClinicalTrialsResponse,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const out: DiscoveredLead[] = [];
  const profile = resolveCityProfile(city);
  for (const study of payload.studies ?? []) {
    const idMod = study.protocolSection?.identificationModule;
    const official = study.protocolSection?.contactsLocationsModule?.overallOfficials?.[0];
    const respParty = study.protocolSection?.sponsorCollaboratorsModule?.responsibleParty;
    const leadSponsor = study.protocolSection?.sponsorCollaboratorsModule?.leadSponsor;
    const nctId = cleanText(idMod?.nctId, 32);
    const officialName = cleanText(official?.name ?? respParty?.investigatorFullName, 100);
    const piName = findContactKinds(officialName, { kinds: UNSTRUCTURED_CONTACT_KINDS }).length ? "" : officialName;
    const title = cleanText(idMod?.briefTitle, 140);
    const org = scrubLeadDisplayText(
      cleanText(
        official?.affiliation ??
          respParty?.investigatorAffiliation ??
          idMod?.organization?.fullName ??
          leadSponsor?.name,
        120,
      ),
    );
    if (!piName && !title) continue;
    const desires = resolveDesireTagging(`${piName} ${title} ${org}`, "ntwrk", ["mentorship_mastery", "elite_serendipity"]);

    out.push({
      dedupeKey: `clinical_trials:${slugPart(nctId || `${piName}-${org}`)}`,
      city: profile.code,
      vertical: "ntwrk",
      category: "vip",
      source: "clinical_trials",
      title: piName ? `${piName}${org ? ` (${org})` : ""}` : title,
      summary: cleanText(`ClinicalTrials.gov PI${title ? ` — ${title}` : ""}${nctId ? ` (${nctId})` : ""}`),
      sourceUrl: nctId
        ? `https://clinicaltrials.gov/study/${encodeURIComponent(nctId)}`
        : PUBLIC_DISCOVERY_ENDPOINTS.clinicalTrialsBase,
      contactHint: piName || null,
      handleOrContact: piName || undefined,
      score: clampScore(74 + (piName ? 8 : 0)),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["clinical-trials", "physician-pi", "vip", profile.code],
      rawMeta: { nctId, piName, organization: org },
    });
  }
  return out;
}

export async function fetchClinicalTrialsPis(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent">,
): Promise<DiscoveredLead[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 15);
  const url = `${PUBLIC_DISCOVERY_ENDPOINTS.clinicalTrialsBase}?query.locn=${encodeURIComponent(profile.clinicalLocation)}&pageSize=${limit}`;
  const data = await fetchJson<ClinicalTrialsResponse>(
    fetchImpl,
    url,
    opts.userAgent ?? DEFAULT_USER_AGENT,
    opts.timeoutMs,
  );
  return parseClinicalTrialsPis(data, discoveredAt, profile.code);
}

function asStr(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

async function fetchOptionalJson(
  fetchImpl: FetchLike,
  url: string,
  init?: RequestInit,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(url, {
      ...init,
      headers: {
        accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) return null;
    const parsed: unknown = await res.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function fetchLinkedInPeopleLeads(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "env">,
): Promise<DiscoveredLead[]> {
  const mockBase = resolveMockBaseUrl(opts.env ?? process.env);
  if (!mockBase) return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 15);
  const data = await fetchOptionalJson(
    fetchImpl,
    `${mockBase}/social/linkedin/v2/people?city=${encodeURIComponent(profile.code)}&limit=${limit}`,
  );
  const rows = Array.isArray(data?.people)
    ? data.people
    : Array.isArray(data?.elements)
      ? data.elements
      : [];
  const out: DiscoveredLead[] = [];
  for (const raw of rows.slice(0, limit)) {
    if (!raw || typeof raw !== "object") continue;
    const p = raw as Record<string, unknown>;
    const age = typeof p.age === "number" ? p.age : 28;
    if (age < 18) continue;
    const name = cleanText(asStr(p.name ?? p.fullName));
    const handle = cleanText(asStr(p.linkedinHandle ?? p.handle ?? p.id));
    if (!name && !handle) continue;
    const role = cleanText(asStr(p.role ?? p.title, "Founder"));
    const company = cleanText(asStr(p.company ?? p.organization));
    const url =
      typeof p.linkedinUrl === "string" && p.linkedinUrl
        ? p.linkedinUrl
        : `https://www.linkedin.com/in/${encodeURIComponent(handle || slugPart(name))}`;
    const desires = resolveDesireTagging(`${role} ${company} linkedin`, "peon");
    out.push({
      dedupeKey: `linkedin:${slugPart(handle || name)}`,
      city: profile.code,
      vertical: "peon",
      category: "vip",
      source: "linkedin",
      sourceTrust: "official_api",
      title: name || handle,
      summary: cleanText(`${role}${company ? ` at ${company}` : ""} (LinkedIn)`),
      sourceUrl: url,
      contactHint: handle || name,
      handleOrContact: handle || url,
      score: clampScore(82),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["linkedin", "vip", profile.code],
      rawMeta: { ...p, linkedinUrl: url, linkedinHandle: handle },
    });
  }
  return out;
}

export async function fetchSocialCitizenLeads(
  platform: "x" | "instagram" | "tiktok" | "discord",
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "env">,
): Promise<DiscoveredLead[]> {
  const mockBase = resolveMockBaseUrl(opts.env ?? process.env);
  if (!mockBase) return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 15);
  const data = await fetchOptionalJson(
    fetchImpl,
    `${mockBase}/__control/citizens?city=${encodeURIComponent(profile.code)}`,
  );
  const citizens = Array.isArray(data?.citizens) ? data.citizens : [];
  const handleField =
    platform === "x"
      ? "xHandle"
      : platform === "instagram"
        ? "igHandle"
        : platform === "tiktok"
          ? "tiktokHandle"
          : "discordHandle";
  const out: DiscoveredLead[] = [];
  for (const raw of citizens) {
    if (out.length >= limit) break;
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const age = typeof c.age === "number" ? c.age : 25;
    if (age < 18) continue;
    const identities =
      c.identities && typeof c.identities === "object"
        ? (c.identities as Record<string, unknown>)
        : {};
    const handle = cleanText(asStr(identities[handleField]));
    if (!handle) continue;
    const name = cleanText(asStr(c.name, handle));
    const role = cleanText(asStr(c.role));
    const vertical: BrandAppId =
      platform === "discord" ? "friends" : platform === "x" ? "ntwrk" : "slop";
    const desires = resolveDesireTagging(`${role} ${platform}`, vertical);
    out.push({
      dedupeKey: `${platform}:${slugPart(handle)}`,
      city: profile.code,
      vertical,
      category: platform === "discord" ? "community" : "creator",
      source: platform,
      sourceTrust: "official_api",
      title: name,
      summary: cleanText(`${name} (@${handle.replace(/^@/, "")})${role ? ` — ${role}` : ""}`),
      sourceUrl: `https://${platform === "x" ? "x.com" : `${platform}.com`}/${encodeURIComponent(handle.replace(/^@/, ""))}`,
      contactHint: handle,
      handleOrContact: handle,
      score: clampScore(76),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: [platform, profile.code],
      rawMeta: { citizenId: c.citizenId, archetype: c.archetype, handle },
    });
  }
  return out;
}

export async function fetchYcDiscoveryLeads(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "env">,
): Promise<DiscoveredLead[]> {
  const mockBase = resolveMockBaseUrl(opts.env ?? process.env);
  if (!mockBase) return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 15);
  const [cofoundersRes, jobsRes] = await Promise.all([
    fetchOptionalJson(fetchImpl, `${mockBase}/jobs/yc/cofounders?city=${encodeURIComponent(profile.code)}`),
    fetchOptionalJson(fetchImpl, `${mockBase}/jobs/yc/jobs?city=${encodeURIComponent(profile.code)}`),
  ]);
  const cofoundersList: unknown[] = Array.isArray(cofoundersRes?.cofounders)
    ? (cofoundersRes.cofounders as unknown[])
    : Array.isArray(cofoundersRes?.profiles)
      ? (cofoundersRes.profiles as unknown[])
      : [];
  const jobsList: unknown[] = Array.isArray(jobsRes?.jobs) ? (jobsRes.jobs as unknown[]) : [];
  const items: unknown[] = [...cofoundersList, ...jobsList];
  const out: DiscoveredLead[] = [];
  for (const raw of items.slice(0, limit)) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const name = cleanText(asStr(item.name ?? item.title ?? item.company));
    if (!name) continue;
    const id = cleanText(asStr(item.id, slugPart(name)));
    const company = cleanText(asStr(item.company ?? item.startup));
    const contact = cleanText(asStr(item.email ?? item.linkedinHandle ?? item.handle, name));
    const desires = resolveDesireTagging(`${name} ${company} yc founder hiring`, "peon");
    out.push({
      dedupeKey: `yc:${slugPart(id)}`,
      city: profile.code,
      vertical: "peon",
      category: "vip",
      source: "yc",
      sourceTrust: "official_api",
      title: name,
      summary: cleanText(`YC ${company ? `${company} — ` : ""}${asStr(item.summary ?? item.role, "Founder/Hiring")}`),
      sourceUrl:
        typeof item.url === "string" && item.url
          ? item.url
          : `https://www.workatastartup.com/companies/${encodeURIComponent(slugPart(company || id))}`,
      contactHint: contact || null,
      handleOrContact: contact || undefined,
      score: clampScore(85),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["yc", "founder", "hiring", profile.code],
      rawMeta: { ...item },
    });
  }
  return out;
}

export async function fetchDatingDiscoveryLeads(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "env">,
): Promise<DiscoveredLead[]> {
  const mockBase = resolveMockBaseUrl(opts.env ?? process.env);
  if (!mockBase) return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 12);
  const apps = ["hinge", "bumble", "tinder", "bumble-bff"] as const;
  const feeds = await Promise.all(
    apps.map(async (app) => ({
      app,
      data: await fetchOptionalJson(
        fetchImpl,
        `${mockBase}/dating/${app}/v1/feed?city=${encodeURIComponent(profile.code)}&limit=${limit}`,
      ),
    })),
  );
  const out: DiscoveredLead[] = [];
  for (const { app, data } of feeds) {
    const profiles = Array.isArray(data?.profiles)
      ? data.profiles
      : Array.isArray(data?.results)
        ? data.results
        : [];
    for (const raw of profiles) {
      if (out.length >= limit) break;
      if (!raw || typeof raw !== "object") continue;
      const p = raw as Record<string, unknown>;
      const age = typeof p.age === "number" ? p.age : 26;
      if (age < 18) continue;
      const id = cleanText(asStr(p.id ?? p.profileId));
      const name = cleanText(asStr(p.firstName ?? p.name ?? p.displayName, id));
      if (!name) continue;
      const vertical: BrandAppId = app === "bumble-bff" ? "friends" : "slop";
      const desires = resolveDesireTagging(`${name} ${asStr(p.bio)} ${app}`, vertical);
      out.push({
        dedupeKey: `dating:${app}:${slugPart(id || name)}`,
        city: profile.code,
        vertical,
        category: "community",
        source: "dating",
        sourceTrust: "official_api",
        title: `${name} (${app})`,
        summary: cleanText(asStr(p.bio ?? p.prompt, `${app} profile in ${profile.code}`)),
        sourceUrl: `https://${app}.local/profile/${encodeURIComponent(id || slugPart(name))}`,
        contactHint: id || name,
        handleOrContact: id || name,
        score: clampScore(78),
        discoveredAt,
        desireLane: desires.desireLane,
        desireLanes: desires.desireLanes,
        tags: ["dating", app, profile.code],
        rawMeta: { ...p, datingApp: app },
      });
    }
  }
  return out;
}

export async function fetchApolloSearchLeads(
  opts: Pick<DiscoveryOptions, "fetchImpl" | "clock" | "city" | "limitPerSource" | "env">,
): Promise<DiscoveredLead[]> {
  const env = opts.env ?? process.env;
  const mockBase = resolveMockBaseUrl(env);
  const apiKey = env.APOLLO_API_KEY?.trim();
  if (!mockBase && !apiKey) return [];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const limit = clampLimit(opts.limitPerSource, 15);
  const url = mockBase
    ? `${mockBase}/ops/apollo/v1/mixed_people/api_search`
    : "https://api.apollo.io/api/v1/mixed_people/api_search";
  const data = await fetchOptionalJson(fetchImpl, url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey || "mock-apollo-key",
    },
    body: JSON.stringify({
      person_locations: [profile.displayName],
      per_page: limit,
      page: 1,
    }),
  });
  const people = Array.isArray(data?.people) ? data.people : [];
  const out: DiscoveredLead[] = [];
  for (const raw of people.slice(0, limit)) {
    if (!raw || typeof raw !== "object") continue;
    const p = raw as Record<string, unknown>;
    const firstName = asStr(p.first_name);
    const lastName = asStr(p.last_name) || asStr(p.last_name_obfuscated);
    const name = cleanText(
      asStr(p.name) || [firstName, lastName].filter(Boolean).join(" "),
    );
    if (!name) continue;
    const id = cleanText(asStr(p.id, slugPart(name)));
    const title = cleanText(asStr(p.title, "Executive"));
    const org =
      p.organization && typeof p.organization === "object"
        ? cleanText(asStr((p.organization as Record<string, unknown>).name))
        : cleanText(asStr(p.organization_name));
    const linkedinUrl = typeof p.linkedin_url === "string" ? p.linkedin_url : "";
    const desires = resolveDesireTagging(`${title} ${org} apollo vip`, "ntwrk");
    out.push({
      dedupeKey: `apollo_search:${slugPart(id)}`,
      city: profile.code,
      vertical: "ntwrk",
      category: "vip",
      source: "apollo_search",
      sourceTrust: "official_api",
      title: name,
      summary: cleanText(`${title}${org ? ` at ${org}` : ""} (Apollo Search)`),
      sourceUrl: linkedinUrl || `https://app.apollo.io/#/people/${encodeURIComponent(id)}`,
      contactHint: linkedinUrl || name,
      handleOrContact: linkedinUrl || id,
      score: clampScore(84),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["apollo_search", "vip", profile.code],
      rawMeta: { ...p },
    });
  }
  return out;
}

export function deduplicateAndRankLeads(leads: readonly DiscoveredLead[]): DiscoveredLead[] {
  const byKey = new Map<string, DiscoveredLead>();
  for (const lead of leads) {
    const existing = byKey.get(lead.dedupeKey);
    if (!existing || lead.score > existing.score) {
      byKey.set(lead.dedupeKey, lead);
    }
  }
  return Array.from(byKey.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.dedupeKey.localeCompare(b.dedupeKey);
  });
}

const CORE_DISCOVERY_SOURCES: readonly DiscoverySource[] = [
  "city_open_data",
  "nyc_open_data",
  "nys_sla",
  "hn",
  "github",
  "arxiv",
  "reddit",
  "youtube_rss",
  "luma",
  "eventbrite",
];

const VIP_BD_DISCOVERY_SOURCES: readonly DiscoverySource[] = [
  "city_open_data",
  "nys_sla_pending",
  "partiful",
  "sec_form_d",
  "openalex",
  "irs_990",
  "clinical_trials",
];

function hostIs(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function wrapFetchForMockDiscovery(
  baseFetch: FetchLike,
  env: Record<string, string | undefined>,
): FetchLike {
  const mockBase = resolveMockBaseUrl(env);
  if (!mockBase) return baseFetch;
  return (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (isLoopbackHttpUrl(rawUrl)) {
      return baseFetch(input, init);
    }
    let mapped: string | null = null;
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      if (hostIs(host, "hn.algolia.com")) mapped = `${mockBase}/discovery/hn${parsed.search}`;
      else if (hostIs(host, "api.github.com")) {
        mapped = parsed.pathname.startsWith("/users/")
          ? `${mockBase}/discovery/github${parsed.pathname}${parsed.search}`
          : `${mockBase}/discovery/github${parsed.search}`;
      }
      else if (hostIs(host, "arxiv.org")) mapped = `${mockBase}/discovery/arxiv${parsed.search}`;
      else if (hostIs(host, "openalex.org")) mapped = `${mockBase}/discovery/openalex${parsed.search}`;
      else if (hostIs(host, "sec.gov")) mapped = `${mockBase}/discovery/sec${parsed.search}`;
      else if (hostIs(host, "propublica.org")) mapped = `${mockBase}/discovery/propublica${parsed.search}`;
      else if (hostIs(host, "clinicaltrials.gov")) mapped = `${mockBase}/discovery/clinicaltrials${parsed.search}`;
      else if (hostIs(host, "data.cityofnewyork.us")) {
        mapped = parsed.pathname.includes("w3wp-dpdi")
          ? `${mockBase}/discovery/nyc-parks${parsed.search}`
          : `${mockBase}/discovery/nyc_open_data${parsed.search}`;
      }
      else if (hostIs(host, "data.ny.gov")) {
        mapped = parsed.pathname.includes("hrvs-fxs2")
          ? `${mockBase}/discovery/nys_sla_pending${parsed.search}`
          : `${mockBase}/discovery/nys_sla${parsed.search}`;
      }
      else if (hostIs(host, "reddit.com")) mapped = `${mockBase}/discovery/reddit${parsed.pathname}${parsed.search}`;
      else if (hostIs(host, "lu.ma") || hostIs(host, "luma.com")) mapped = `${mockBase}/discovery/luma${parsed.pathname}${parsed.search}`;
      else if (hostIs(host, "eventbrite.com") || hostIs(host, "eventbrite.co.uk")) mapped = `${mockBase}/discovery/eventbrite${parsed.pathname}${parsed.search}`;
      else if (hostIs(host, "partiful.com")) mapped = `${mockBase}/discovery/partiful${parsed.pathname}${parsed.search}`;
      else if (hostIs(host, "meetup.com")) mapped = `${mockBase}/discovery/meetup${parsed.search}`;
      else if (hostIs(host, "youtube.com")) mapped = `${mockBase}/discovery/youtube${parsed.search}`;
      else if (host.startsWith("data.") || host.includes("socrata")) {
        const extra = parsed.search ? `&${parsed.search.slice(1)}` : "";
        mapped = `${mockBase}/discovery/city_open_data?host=${encodeURIComponent(host)}${extra}`;
      }
    } catch {
      return Promise.reject(new Error(`Invalid discovery URL while MARKETING_MOCK_BASE_URL is active: ${rawUrl}`));
    }
    if (mapped) {
      return baseFetch(mapped, init);
    }
    return Promise.reject(
      new Error(`Blocked unmapped external discovery host while MARKETING_MOCK_BASE_URL is active: ${rawUrl}`),
    );
  };
}

export async function discoverCityLeads(options: DiscoveryOptions): Promise<DiscoveryRunResult> {
  const effectiveEnv = options.env ?? process.env;
  const effectiveFetch = wrapFetchForMockDiscovery(options.fetchImpl ?? fetch, effectiveEnv);
  const profile = resolveCityProfile(options.city);
  const city = profile.code;
  const demandQueries =
    options.supplyDeficits && options.supplyDeficits.length > 0
      ? buildDiscoveryQueriesFromDeficits(city, options.supplyDeficits)
      : null;
  const opts: DiscoveryOptions = {
    ...options,
    fetchImpl: effectiveFetch,
    hnQuery: options.hnQuery ?? demandQueries?.hnQuery,
    hnHiringQuery: options.hnHiringQuery ?? demandQueries?.hnHiringQuery,
    githubQuery: options.githubQuery ?? demandQueries?.githubQuery,
    meetupQuery: options.meetupQuery ?? demandQueries?.meetupQuery,
    redditSubreddits: options.redditSubreddits ?? demandQueries?.redditSubreddits,
  };
  const discoveredAt = readClockIso(opts.clock);
  const defaultSources = opts.includeVipBdSources
    ? [...CORE_DISCOVERY_SOURCES, ...VIP_BD_DISCOVERY_SOURCES]
    : CORE_DISCOVERY_SOURCES;
  const enabled = new Set<DiscoverySource>(opts.includeSources ?? defaultSources);

  if (isDeployedEnvironment(effectiveEnv)) {
    const scrapeGate = evaluateComplianceGate({
      mode: "unauthenticated_scraping",
      env: resolveRuntimeEnvironment(effectiveEnv),
    });
    if (!scrapeGate.allowed) {
      enabled.delete("partiful");
      enabled.delete("eventbrite");
      enabled.delete("luma");
    }
  }

  interface SourceJob {
    source: DiscoverySource;
    url: string;
    run: () => Promise<{ leads: DiscoveredLead[]; errors: DiscoverySourceError[] }>;
  }

  const jobs: SourceJob[] = [];
  const addSingle = (
    source: DiscoverySource,
    url: string,
    fn: () => Promise<DiscoveredLead[]>,
  ): void => {
    if (!enabled.has(source)) return;
    jobs.push({
      source,
      url,
      run: async () => ({ leads: await fn(), errors: [] }),
    });
  };

  if (city === "nyc") {
    addSingle("nyc_open_data", PUBLIC_DISCOVERY_ENDPOINTS.nycDohmhVenues, () =>
      fetchNycOpenDataVenues({ ...opts, city }),
    );
    addSingle("nys_sla", PUBLIC_DISCOVERY_ENDPOINTS.nysSlaLicenses, () =>
      fetchNysSlaVenues({ ...opts, city }),
    );
    addSingle("nys_sla_pending", PUBLIC_DISCOVERY_ENDPOINTS.nysSlaNamedPrincipals, () =>
      fetchNysSlaNamedPrincipals({ ...opts, city }),
    );
  } else if (enabled.has("city_open_data") && profile.openDataConnectors.length > 0) {
    jobs.push({
      source: "city_open_data",
      url: profile.openDataConnectors[0]?.urlTemplate ?? "",
      run: () => fetchCityOpenDataVenues({ ...opts, city }),
    });
  }

  addSingle("hn", PUBLIC_DISCOVERY_ENDPOINTS.hnAlgoliaBase, () =>
    fetchHnBuilders({ ...opts, city }),
  );
  const shouldFetchHnHiring =
    enabled.has("hn") &&
    (Boolean(opts.includeHnHiring) ||
      Boolean(
        demandQueries?.priorityLanes.some(
          (l) => l === "money_work" || l === "cofounder_venture" || l === "peon_gigs",
        ),
      ));
  if (shouldFetchHnHiring) {
    addSingle("hn", `${PUBLIC_DISCOVERY_ENDPOINTS.hnAlgoliaBase}?tags=comment`, () =>
      fetchHnHiringThreads({ ...opts, city }),
    );
  }
  addSingle("github", PUBLIC_DISCOVERY_ENDPOINTS.githubUsersBase, () =>
    fetchGithubNycBuilders({ ...opts, city, env: effectiveEnv }),
  );
  addSingle("arxiv", PUBLIC_DISCOVERY_ENDPOINTS.arxivApiBase, () =>
    fetchArxivResearchers({ ...opts, city }),
  );
  if (enabled.has("reddit")) {
    jobs.push({
      source: "reddit",
      url: PUBLIC_DISCOVERY_ENDPOINTS.redditBase,
      run: () => fetchRedditNycFeeds({ ...opts, city, env: effectiveEnv }),
    });
  }
  const effectiveYoutubeChannels =
    opts.youtubeChannelIds && opts.youtubeChannelIds.length > 0
      ? opts.youtubeChannelIds
      : enabled.has("youtube_rss") &&
          (Boolean(opts.includeSources?.includes("youtube_rss")) ||
            Boolean(resolveMockBaseUrl(effectiveEnv)))
        ? defaultYoutubeChannelIdsForCity(city)
        : [];
  if (enabled.has("youtube_rss") && effectiveYoutubeChannels.length > 0) {
    jobs.push({
      source: "youtube_rss",
      url: PUBLIC_DISCOVERY_ENDPOINTS.youtubeRssBase,
      run: () => fetchYoutubeChannelRss(effectiveYoutubeChannels, { ...opts, city }),
    });
  }
  addSingle("luma", profile.lumaUrl, () => fetchLumaNycEvents({ ...opts, city }));
  addSingle("eventbrite", profile.eventbriteUrl, () => fetchEventbriteNycEvents({ ...opts, city }));
  if (enabled.has("partiful") && (opts.partifulUrls?.length ?? 0) > 0) {
    jobs.push({
      source: "partiful",
      url: PUBLIC_DISCOVERY_ENDPOINTS.partifulBase,
      run: () => fetchPartifulEvents(opts.partifulUrls ?? [], { ...opts, city }),
    });
  }
  if (enabled.has("meetup")) {
    const mockBase = resolveMockBaseUrl(effectiveEnv);
    const meetupOAuthToken =
      opts.meetupOAuthToken ??
      meetupOAuthConfigFromEnv(effectiveEnv).accessToken ??
      (mockBase ? "mock-meetup-token" : undefined);
    if (meetupOAuthToken?.trim()) {
      addSingle("meetup", PUBLIC_DISCOVERY_ENDPOINTS.meetupGraphqlEndpoint, () =>
        fetchMeetupOfficialEvents({ ...opts, city, meetupOAuthToken }),
      );
    }
  }
  addSingle("sec_form_d", PUBLIC_DISCOVERY_ENDPOINTS.secFormDSearchBase, () =>
    fetchSecFormDVips({ ...opts, city }),
  );
  addSingle("openalex", PUBLIC_DISCOVERY_ENDPOINTS.openAlexAuthorsBase, () =>
    fetchOpenAlexResearchers({ ...opts, city, env: effectiveEnv }),
  );
  addSingle("irs_990", PUBLIC_DISCOVERY_ENDPOINTS.proPublicaNonprofitsBase, () =>
    fetchIrs990Foundations({ ...opts, city }),
  );
  addSingle("clinical_trials", PUBLIC_DISCOVERY_ENDPOINTS.clinicalTrialsBase, () =>
    fetchClinicalTrialsPis({ ...opts, city }),
  );
  const mockBaseForDiscovery = resolveMockBaseUrl(effectiveEnv);
  if (enabled.has("linkedin") || (!opts.includeSources && Boolean(mockBaseForDiscovery))) {
    jobs.push({
      source: "linkedin",
      url: mockBaseForDiscovery ? `${mockBaseForDiscovery}/social/linkedin/v2/people` : "https://api.linkedin.com/v2/people",
      run: async () => ({ leads: await fetchLinkedInPeopleLeads({ ...opts, city, env: effectiveEnv }), errors: [] }),
    });
  }
  for (const socialSrc of ["x", "instagram", "tiktok", "discord"] as const) {
    if (enabled.has(socialSrc)) {
      jobs.push({
        source: socialSrc,
        url: mockBaseForDiscovery ? `${mockBaseForDiscovery}/__control/citizens` : `https://${socialSrc}.com`,
        run: async () => ({
          leads: await fetchSocialCitizenLeads(socialSrc, { ...opts, city, env: effectiveEnv }),
          errors: [],
        }),
      });
    }
  }
  if (enabled.has("yc") || (!opts.includeSources && Boolean(mockBaseForDiscovery))) {
    jobs.push({
      source: "yc",
      url: mockBaseForDiscovery ? `${mockBaseForDiscovery}/jobs/yc/cofounders` : "https://www.workatastartup.com",
      run: async () => ({ leads: await fetchYcDiscoveryLeads({ ...opts, city, env: effectiveEnv }), errors: [] }),
    });
  }
  if (enabled.has("dating") || (!opts.includeSources && Boolean(mockBaseForDiscovery))) {
    jobs.push({
      source: "dating",
      url: mockBaseForDiscovery ? `${mockBaseForDiscovery}/dating/hinge/v1/feed` : "https://hinge.co",
      run: async () => ({ leads: await fetchDatingDiscoveryLeads({ ...opts, city, env: effectiveEnv }), errors: [] }),
    });
  }
  if (enabled.has("apollo_search") || (!opts.includeSources && Boolean(mockBaseForDiscovery))) {
    jobs.push({
      source: "apollo_search",
      url: mockBaseForDiscovery
        ? `${mockBaseForDiscovery}/ops/apollo/v1/mixed_people/api_search`
        : "https://api.apollo.io/api/v1/mixed_people/api_search",
      run: async () => ({ leads: await fetchApolloSearchLeads({ ...opts, city, env: effectiveEnv }), errors: [] }),
    });
  }

  const collected: DiscoveredLead[] = [];
  const errors: DiscoverySourceError[] = [];

  const settled = await mapSettledWithConcurrency(
    jobs,
    options.concurrency ?? DEFAULT_CONCURRENCY,
    (job) => job.run(),
  );

  for (let i = 0; i < settled.length; i += 1) {
    const res = settled[i];
    const job = jobs[i];
    if (res.status === "fulfilled") {
      collected.push(...res.value.leads);
      errors.push(...res.value.errors);
    } else {
      errors.push({
        source: job.source,
        url: job.url,
        message: sourceErrorMessage(res.reason),
      });
    }
  }

  const limit = opts.limitPerSource === undefined ? undefined : clampLimit(opts.limitPerSource, MAX_LIMIT_PER_SOURCE);
  const sourceCounts: Partial<Record<DiscoverySource, number>> = {};
  let rankedLeads = deduplicateAndRankLeads(collected);
  if (opts.supplyDeficits && opts.supplyDeficits.length > 0) {
    const ppsResults = rankProspectsWithDeficitPps(
      rankedLeads,
      opts.supplyDeficits,
      (lead, deficit) => ({
        appId: lead.vertical,
        city: lead.city,
        ageConfirmed18Plus: true,
        sourceAuthority:
          lead.sourceTrust === "public_filing"
            ? 0.9
            : lead.sourceTrust === "official_api"
              ? 0.8
              : 0.65,
        profileCompleteness: Math.max(0.4, Math.min(1, lead.score / 100)),
        intentSpecificity: lead.intentSignal ? lead.intentSignal.urgency : 0.6,
        localityMatch: lead.neighborhood ? 0.95 : 0.8,
        replyLikelihood: lead.intentSignal ? 0.72 : 0.52,
        ...(deficit
          ? {
              supplyGap: {
                unmetRequests: Math.max(5, deficit.unmetAdultBucket),
                activeSupply: Math.max(1, deficit.activeAdultBucket),
                medianWaitWeeks: deficit.urgencyScore >= 0.7 ? 2.5 : 1.2,
              },
            }
          : {}),
      }),
      (lead) => ({ city: lead.city, appId: lead.vertical, desireLane: lead.desireLane }),
    );
    const ppsByKey = new Map<string, number>();
    for (const item of ppsResults) {
      ppsByKey.set(item.prospect.dedupeKey, item.pps.pps);
    }
    const matchingDeficitKeys = new Set<string>(
      opts.supplyDeficits
        .filter((d) => d.unmetAdultBucket >= 5 && d.urgencyScore > 0)
        .flatMap((d) => [
          `${d.city.trim().toLowerCase()}:${d.desireLane.trim().toLowerCase()}`,
          `${d.city.trim().toLowerCase()}:${d.appId}`,
        ]),
    );
    rankedLeads = rankedLeads
      .map((lead) => {
        const pps = ppsByKey.get(lead.dedupeKey);
        if (pps === undefined) return lead;
        const cityLower = lead.city.trim().toLowerCase();
        const hasMatchingDeficit =
          matchingDeficitKeys.has(`${cityLower}:${lead.desireLane.trim().toLowerCase()}`) ||
          matchingDeficitKeys.has(`${cityLower}:${lead.vertical}`);
        const boostedScore = hasMatchingDeficit
          ? Math.max(lead.score, clampScore(Math.round(lead.score * 0.65 + pps * 35)))
          : lead.score;
        return {
          ...lead,
          score: boostedScore,
          rawMeta: { ...(lead.rawMeta ?? {}), deficitPps: Number(pps.toFixed(4)) },
        };
      })
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.dedupeKey.localeCompare(b.dedupeKey);
      });
  }
  const leads = rankedLeads
    .filter(lead => {
      if (opts.includeLead && !opts.includeLead(lead)) return false;
      const count = sourceCounts[lead.source] ?? 0;
      if (limit !== undefined && count >= limit) return false;
      sourceCounts[lead.source] = count + 1;
      return true;
    })
    .map(lead => ({
      ...lead,
      title: scrubLeadDisplayText(lead.title),
      summary: scrubLeadDisplayText(lead.summary),
    }));

  return {
    city,
    discoveredAt,
    leads,
    errors,
    sourceCounts,
  };
}

export function discoverNycLeads(options: DiscoveryOptions): Promise<DiscoveryRunResult> {
  return discoverCityLeads(options);
}

export function discoverVipAndBdLeads(
  options: Omit<DiscoveryOptions, "includeVipBdSources">,
): Promise<DiscoveryRunResult> {
  return discoverCityLeads({
    ...options,
    includeSources: options.includeSources ?? VIP_BD_DISCOVERY_SOURCES,
    includeVipBdSources: true,
  });
}

export interface MeetupGraphqlEdgeNode {
  readonly id: string;
  readonly title: string;
  readonly eventUrl: string;
  readonly dateTime?: string | null;
  readonly description?: string;
  readonly rsvps?: { readonly totalCount: number };
  readonly group?: { readonly name?: string; readonly urlname?: string } | null;
  readonly venue?: { readonly name?: string } | null;
}

export interface MeetupGraphqlResponse {
  readonly data: {
    readonly eventSearch: {
      readonly edges: ReadonlyArray<{ readonly node: MeetupGraphqlEdgeNode }>;
    };
  };
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function meetupDisplayText(input: unknown, limit = 280): string {
  return scrubLeadDisplayText(cleanText(input, MAX_RESPONSE_BYTES)).slice(0, limit);
}

export function parseMeetupGraphqlEvents(
  payload: unknown,
  discoveredAt: string,
  city = "nyc",
): DiscoveredLead[] {
  const endpoint = PUBLIC_DISCOVERY_ENDPOINTS.meetupGraphqlEndpoint;
  const invalidResponse = () => new SourceFetchError(endpoint, "Invalid Meetup GraphQL response");
  if (!isJsonRecord(payload)) throw invalidResponse();
  if (payload.errors !== undefined) {
    if (!Array.isArray(payload.errors)) throw invalidResponse();
    if (payload.errors.length > 0) throw new SourceFetchError(endpoint, "Meetup GraphQL request failed");
  }
  if (!isJsonRecord(payload.data) || !isJsonRecord(payload.data.eventSearch) ||
    !Array.isArray(payload.data.eventSearch.edges)) throw invalidResponse();

  const profile = resolveCityProfile(city);
  const out: DiscoveredLead[] = [];

  const edges: unknown[] = payload.data.eventSearch.edges;
  for (const edge of edges) {
    if (!isJsonRecord(edge) || !isJsonRecord(edge.node)) throw invalidResponse();
    const ev = edge.node;
    if (typeof ev.id !== "string" || !ev.id.trim() ||
      typeof ev.title !== "string" || typeof ev.eventUrl !== "string") throw invalidResponse();
    const title = meetupDisplayText(ev.title);
    if (!title) continue;
    const group = isJsonRecord(ev.group) ? ev.group : undefined;
    const groupName = meetupDisplayText(group?.name);
    const groupHandle = cleanText(group?.urlname, MAX_RESPONSE_BYTES);
    const venueName = meetupDisplayText(isJsonRecord(ev.venue) ? ev.venue.name : undefined);
    const summaryText = [groupName, venueName, meetupDisplayText(ev.description, 200)]
      .filter(Boolean)
      .join(" — ");
    const combined = `${title} ${summaryText}`;
    const vertical = inferVerticalFromText(combined, "friends");
    const desires = resolveDesireTagging(combined, vertical);
    const intentSignal = extractIntentSignal(combined, "meetup", vertical);
    const count = isJsonRecord(ev.rsvps) ? ev.rsvps.totalCount : undefined;
    const going = typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : 0;
    const dateTime = typeof ev.dateTime === "string" && Number.isFinite(Date.parse(ev.dateTime)) ? ev.dateTime : null;
    out.push({
      dedupeKey: `meetup:${profile.code}:${ev.id}`,
      source: "meetup",
      sourceTrust: "official_api",
      category: "event",
      vertical,
      city: profile.code,
      title,
      summary: summaryText || `Meetup event in ${profile.displayName}`,
      sourceUrl: sanitizeHttpUrl(ev.eventUrl, endpoint),
      contactHint: groupName || null,
      handleOrContact: groupHandle && groupHandle.length <= 280 &&
        !findContactKinds(groupHandle, { kinds: UNSTRUCTURED_CONTACT_KINDS }).length
        ? groupHandle : undefined,
      score: clampScore(68 + Math.min(20, Math.floor(going / 3))),
      discoveredAt,
      desireLane: desires.desireLane,
      desireLanes: desires.desireLanes,
      tags: ["meetup", "official-api", "event", profile.code, ...(intentSignal ? [`intent:${intentSignal.kind}`] : [])],
      ...(intentSignal ? { intentSignal } : {}),
      rawMeta: { meetupEventId: ev.id, dateTime, going, groupName, venueName },
    });
  }
  return out;
}

export async function fetchMeetupOfficialEvents(
  opts: Pick<
    DiscoveryOptions,
    "fetchImpl" | "clock" | "city" | "limitPerSource" | "timeoutMs" | "userAgent" | "meetupOAuthToken" | "meetupQuery"
  >,
): Promise<DiscoveredLead[]> {
  const token = opts.meetupOAuthToken?.trim();
  if (!token) return [];
  const endpoint = PUBLIC_DISCOVERY_ENDPOINTS.meetupGraphqlEndpoint;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const discoveredAt = readClockIso(opts.clock);
  const profile = resolveCityProfile(opts.city);
  const center = requireCityPack(profile.code).discovery.meetupSearchCenter ?? getCity(profile.code)?.center;
  if (!center) throw new SourceFetchError(endpoint, "Meetup search requires configured city coordinates");
  const limit = clampLimit(opts.limitPerSource, 15);
  const queryText = opts.meetupQuery?.trim() || `${profile.displayName} founders tech social`;

  const gqlQuery = `
    query SearchEvents($filter: EventSearchFilter!, $first: Int!) {
      eventSearch(filter: $filter, first: $first) {
        edges {
          node {
            id
            title
            eventUrl
            dateTime
            description
            rsvps(first: 1, filter: { rsvpStatus: YES }) { totalCount }
            group { name urlname }
            venue { name }
          }
        }
      }
    }
  `;

  const signal = AbortSignal.timeout(clampTimeout(opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS));
  let text: string;
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT,
      },
      body: JSON.stringify({
        query: gqlQuery,
        variables: {
          filter: {
            query: queryText, lat: center.lat, lon: center.lng, city: profile.displayName,
            state: profile.stateCode, country: profile.countryCode,
          },
          first: limit,
        },
      }),
      redirect: "error",
      signal,
    });
    if (!res.ok) throw new SourceFetchError(endpoint, `HTTP ${res.status}`);
    text = await readResponseTextBounded(res, MAX_RESPONSE_BYTES + 1);
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
      throw new SourceFetchError(endpoint, "Meetup GraphQL response exceeded the byte limit");
    }
  } catch (error) {
    if (signal.aborted) throw new SourceFetchError(endpoint, "Source request timed out");
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SourceFetchError(endpoint, "Invalid JSON response");
  }
  return parseMeetupGraphqlEvents(parsed, discoveredAt, profile.code);
}

export type LeadConversionTarget = "bd" | "vip" | "human";

export interface ExtractedLeadContact {
  readonly contactEmail: string | null;
  readonly businessPhone: string | null;
  readonly handle: string | null;
  readonly organization: string | null;
  readonly cleanName: string;
}

const LEAD_EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const SYNTHETIC_HANDLE_PREFIX_RE = /^(?:hn|github|arxiv|sec_cik|ein|yt_channel|u\/):?/i;

export function extractLeadContactParts(
  lead: Pick<DiscoveredLead, "title" | "contactHint"> & {
    readonly summary?: string;
    readonly handleOrContact?: string;
    readonly rawMeta?: Record<string, unknown>;
  },
): ExtractedLeadContact {
  const hint = (lead.contactHint ?? lead.handleOrContact ?? "").trim();
  const meta = lead.rawMeta ?? {};
  const emailMatch = LEAD_EMAIL_RE.exec(hint) ?? LEAD_EMAIL_RE.exec(lead.summary ?? "");
  const contactEmail = emailMatch ? emailMatch[0].toLowerCase() : null;

  const normalizedPhone =
    !contactEmail && hint && !SYNTHETIC_HANDLE_PREFIX_RE.test(hint)
      ? normalizeE164Phone(hint)
      : null;

  let handle: string | null = null;
  if (!contactEmail && !normalizedPhone && hint) {
    if (SYNTHETIC_HANDLE_PREFIX_RE.test(hint) || hint.startsWith("@")) {
      handle = hint;
    }
  }

  const metaOrg = [
    meta.organization,
    meta.institution,
    meta.groupName,
    meta.venueName,
    meta.principal,
    meta.host,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0);

  let organization: string | null = metaOrg ? metaOrg.trim().slice(0, 140) : null;
  if (!organization) {
    const paren = /\(([^()]{2,80})\)\s*$/.exec(lead.title.trim());
    if (paren?.[1] && !/^SEC Form D$/i.test(paren[1].trim()) && !/^Principal:/i.test(paren[1].trim())) {
      organization = paren[1].trim();
    } else if (
      hint &&
      !contactEmail &&
      !normalizedPhone &&
      !SYNTHETIC_HANDLE_PREFIX_RE.test(hint) &&
      !hint.startsWith("http")
    ) {
      organization = hint.slice(0, 140);
    }
  }

  const cleanName = lead.title
    .replace(/\s*\(Principal:[^)]+\)\s*$/i, "")
    .replace(/\s*\(SEC Form D\)\s*$/i, "")
    .trim()
    .slice(0, 180) || lead.title.slice(0, 180);

  return {
    contactEmail,
    businessPhone: normalizedPhone,
    handle,
    organization,
    cleanName,
  };
}

export type ConvertDiscoveredLeadResult =
  | { readonly target: "bd"; readonly input: CreateBdDealInput }
  | { readonly target: "vip"; readonly input: CreateVipProspectInput }
  | { readonly target: "human"; readonly input: UpsertHumanInput };

function mapLeadSourceToOutreachChannel(source: string): OutreachChannel {
  const s = source.trim().toLowerCase();
  if (s === "reddit") return "reddit";
  if (s === "youtube_rss") return "youtube";
  if (s === "luma") return "luma";
  if (s === "eventbrite") return "eventbrite";
  if (s === "partiful") return "partiful";
  if (s === "meetup") return "meetup";
  if (s === "nyc_open_data" || s === "city_open_data" || s === "nys_sla" || s === "nys_sla_pending") {
    return "venue";
  }
  return "email";
}

function mapLeadCategoryToHumanRole(category: DiscoveredLead["category"]): HumanRole {
  if (category === "venue") return "venue";
  if (category === "creator") return "creator";
  if (category === "vip") return "vip";
  return "applicant";
}

export function convertDiscoveredLeadToEntityInput(
  lead: BaseDiscoveredLead & Partial<Pick<DiscoveredLead, "summary" | "neighborhood" | "desireLane" | "tags" | "handleOrContact" | "rawMeta">>,
  target: "bd",
  opts: { readonly campaignId: string; readonly city?: string; readonly env?: Record<string, string | undefined> },
): { readonly target: "bd"; readonly input: CreateBdDealInput };
export function convertDiscoveredLeadToEntityInput(
  lead: BaseDiscoveredLead & Partial<Pick<DiscoveredLead, "summary" | "neighborhood" | "desireLane" | "tags" | "handleOrContact" | "rawMeta">>,
  target: "vip",
  opts: { readonly campaignId: string; readonly city?: string; readonly env?: Record<string, string | undefined> },
): { readonly target: "vip"; readonly input: CreateVipProspectInput };
export function convertDiscoveredLeadToEntityInput(
  lead: BaseDiscoveredLead & Partial<Pick<DiscoveredLead, "summary" | "neighborhood" | "desireLane" | "tags" | "handleOrContact" | "rawMeta">>,
  target: "human",
  opts: { readonly campaignId: string; readonly city?: string; readonly env?: Record<string, string | undefined> },
): { readonly target: "human"; readonly input: UpsertHumanInput };
export function convertDiscoveredLeadToEntityInput(
  lead: BaseDiscoveredLead & Partial<Pick<DiscoveredLead, "summary" | "neighborhood" | "desireLane" | "tags" | "handleOrContact" | "rawMeta">>,
  target: LeadConversionTarget,
  opts: { readonly campaignId: string; readonly city?: string; readonly env?: Record<string, string | undefined> },
): ConvertDiscoveredLeadResult;
export function convertDiscoveredLeadToEntityInput(
  lead: BaseDiscoveredLead & Partial<Pick<DiscoveredLead, "summary" | "neighborhood" | "desireLane" | "tags" | "handleOrContact" | "rawMeta">>,
  target: LeadConversionTarget,
  opts: { readonly campaignId: string; readonly city?: string; readonly env?: Record<string, string | undefined> },
): ConvertDiscoveredLeadResult {
  const city = (opts.city ?? lead.city ?? "nyc").trim().toLowerCase() || "nyc";
  const parts = extractLeadContactParts(lead);
  const summary = lead.summary?.trim() ?? "";
  const desireLane = lead.desireLane ?? defaultDesireLaneForApp(lead.vertical);

  if (target === "bd") {
    const notesParts = [
      `source:${lead.source}`,
      lead.neighborhood ? `neighborhood:${lead.neighborhood}` : null,
      summary || null,
      lead.sourceUrl ? `url:${lead.sourceUrl}` : null,
    ].filter((x): x is string => Boolean(x));
    return {
      target: "bd",
      input: {
        campaignId: opts.campaignId,
        city,
        desireLane,
        venueName: parts.cleanName,
        vertical: lead.vertical,
        contactEmail: parts.contactEmail,
        businessPhone: parts.businessPhone,
        stage: "prospect",
        offeredCents: 0,
        phoneCallbackVerified: false,
        notes: notesParts.join(" | ").slice(0, 2000),
      },
    };
  }

  if (target === "vip") {
    const tagText = Array.isArray(lead.tags) ? lead.tags.join(" ") : "";
    const archetype =
      classifyVipArchetypeOrNull(`${lead.title} ${summary} ${tagText}`)?.slug ?? "startup_founder";
    const authority = inferSourceAuthority(lead.source);
    return {
      target: "vip",
      input: {
        campaignId: opts.campaignId,
        city,
        desireLane,
        name: parts.cleanName,
        archetype,
        organization: parts.organization,
        publicSource: `${lead.source}:${authority}`,
        sourceUrl: lead.sourceUrl || null,
        prestigeScore: clampScore(lead.score),
        contactEmail: parts.contactEmail,
        status: "discovered",
      },
    };
  }

  const env = opts.env ?? process.env;
  const hashKind = parts.contactEmail ? "email" : parts.businessPhone ? "phone" : "handle";
  const hashValue =
    parts.contactEmail ??
    parts.businessPhone ??
    parts.handle ??
    lead.dedupeKey ??
    `${lead.source}:${parts.cleanName}`;
  const handleOrEmailHmac =
    keyedContactHash(hashKind, hashValue, env) ??
    createHash("sha256").update(`${hashKind}:${hashValue}`).digest("hex");

  return {
    target: "human",
    input: {
      handleOrEmailHmac,
      contactEmail: parts.contactEmail,
      displayLabel: parts.cleanName,
      channel: parts.contactEmail ? "email" : mapLeadSourceToOutreachChannel(lead.source),
      role: mapLeadCategoryToHumanRole(lead.category),
      city,
      lowestAge: null,
      stopped: false,
      banned: false,
    },
  };
}

export interface PersistDiscoveredVipsResult {
  readonly persisted: VipProspect[];
  readonly skippedCount: number;
}

export async function persistDiscoveredVips(
  store: MarketingStore,
  campaignId: string,
  result: DiscoveryRunResult,
  opts: { readonly minScore?: number; readonly limit?: number } = {},
): Promise<PersistDiscoveredVipsResult> {
  const minScore = opts.minScore ?? 65;
  const limit = Math.max(1, Math.min(50, opts.limit ?? 20));
  const existing = await store.listVipProspects({ campaignId, limit: 500 });
  const existingNameKeys = new Set<string>(
    existing.map((v) => `${v.city.trim().toLowerCase()}:${v.name.trim().toLowerCase()}`),
  );
  const existingSourceUrls = new Set<string>(
    existing
      .map((v) => v.sourceUrl?.trim().toLowerCase())
      .filter((u): u is string => Boolean(u)),
  );
  const vipLeads = result.leads
    .filter((lead) => lead.category === "vip" && lead.score >= minScore)
    .slice(0, limit);

  const persisted: VipProspect[] = [];

  for (const lead of vipLeads) {
    const converted = convertDiscoveredLeadToEntityInput(lead, "vip", { campaignId });
    const nameKey = `${(converted.input.city ?? lead.city).trim().toLowerCase()}:${converted.input.name.trim().toLowerCase()}`;
    const urlKey = converted.input.sourceUrl?.trim().toLowerCase() ?? "";
    if (existingNameKeys.has(nameKey) || (urlKey && existingSourceUrls.has(urlKey))) {
      continue;
    }
    const created = await store.createVipProspect(converted.input);
    existingNameKeys.add(nameKey);
    if (urlKey) existingSourceUrls.add(urlKey);
    persisted.push(created);
  }
  const skippedCount = result.leads.filter((l) => l.category === "vip").length - persisted.length;
  return { persisted, skippedCount: Math.max(0, skippedCount) };
}

export interface WeeklyCityDropItem {
  readonly appId: BrandAppId;
  readonly desireLane: string;
  readonly headline: string;
  readonly anonymizedDemandBucket: number;
  readonly topThemes: readonly string[];
}

export interface WeeklyCityDropDigest {
  readonly city: string;
  readonly cityLabel: string;
  readonly generatedAt: string;
  readonly kAnonymityFloor: 5;
  readonly items: readonly WeeklyCityDropItem[];
  readonly publicVenueCount: number;
  readonly publicEventCount: number;
  readonly digestText: string;
}

export function buildWeeklyCityDropDigest(
  city: string,
  deficits: readonly SupplyDeficitSignal[],
  leads: readonly DiscoveredLead[] = [],
  opts: { readonly generatedAt?: string } = {},
): WeeklyCityDropDigest {
  const profile = resolveCityProfile(city);
  const eligibleDeficits = deficits
    .filter((d) => d.city.trim().toLowerCase() === profile.code && d.unmetAdultBucket >= 5 && d.urgencyScore > 0)
    .sort((a, b) => b.urgencyScore - a.urgencyScore || b.unmetAdultBucket - a.unmetAdultBucket)
    .slice(0, 6);

  const items: WeeklyCityDropItem[] = eligibleDeficits.map((d) => {
    const themes = d.topTags
      .map((t) => maskPii(t.trim().replace(/[_-]+/g, " ")))
      .filter((t) => t.length >= 2 && !/slop\.cash/i.test(t))
      .slice(0, 3);
    const laneLabel = d.desireLane.replace(/[_-]+/g, " ");
    const themeClause = themes.length > 0 ? ` (${themes.join(", ")})` : "";
    const headline = scrubLeadDisplayText(
      `${d.unmetAdultBucket}+ adults in ${profile.displayName} seeking ${laneLabel}${themeClause}`,
    );
    return {
      appId: d.appId,
      desireLane: d.desireLane,
      headline,
      anonymizedDemandBucket: d.unmetAdultBucket,
      topThemes: themes,
    };
  });

  const cityLeads = leads.filter((l) => l.city.trim().toLowerCase() === profile.code);
  const publicVenueCount = cityLeads.filter((l) => l.category === "venue").length;
  const publicEventCount = cityLeads.filter((l) => l.category === "event").length;

  const lines = [
    `${profile.displayName} Weekly Local Drop (18+ verified adults, k>=5 anonymized demand):`,
    ...items.map((item) => `- ${item.headline}`),
  ];
  if (items.length === 0) {
    lines.push(`- Gathering k>=5 anonymized local demand buckets for ${profile.displayName}.`);
  }
  if (publicEventCount > 0 || publicVenueCount > 0) {
    lines.push(
      `Local public discovery snapshot: ${publicEventCount} public events, ${publicVenueCount} venues indexed.`,
    );
  }

  return {
    city: profile.code,
    cityLabel: profile.displayName,
    generatedAt: opts.generatedAt ?? "",
    kAnonymityFloor: 5,
    items,
    publicVenueCount,
    publicEventCount,
    digestText: scrubLeadDisplayText(lines.join("\n")),
  };
}
