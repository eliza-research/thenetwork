// Apollo.io Enrichment & Prospecting Engine for @thenetwork/marketing (Node 26).
//
// Design & formal safety guarantees:
// - 2-stage search -> enrich architecture:
//   Stage 1: POST /mixed_people/api_search (0 Apollo credits, 24h cached) + deterministic pre-scoring
//            into the 28 VIP archetypes from ./vip-engine.ts.
//   Stage 2: POST /people/match or /people/bulk_match (1 credit/match, 30d cached) with
//            `reveal_personal_emails: false` and `reveal_phone_number: false` hard-enforced.
// - Verified work emails only: unverified, consumer/free, or role-based addresses are rejected.
// - Strict safety gates BEFORE any credit is spent AND AFTER an email is returned:
//   1. Minor / high-school cue filter -> immediate block + contact_suppression(isMinor=true)
//   2. store.isContactSuppressed + bridge.checkContactFence (platform bans/stops/minors/external)
//   3. Dafny-backed evaluateApolloCredits (daily/monthly credit caps, billingArmed, lockdown)
//   4. Post-enrichment re-check on returned email hash + immediate cache purge on suppression
// - Deterministic dry-run mode whenever APOLLO_API_KEY is absent, MARKETING_LIVE_BILLING !== "1",
//   or forceDryRun is set: returns reproducible synthetic candidates with 0 credits & 0 HTTP calls.

import { createHash } from "node:crypto";
import { RealClock } from "../../../../packages/core/src/clock.ts";
import { parseRetryAfterHeader } from "../../../../packages/core/src/pacing/aimd.ts";
import { requireCityPack } from "../city-registry.ts";
import { isDeployedEnvironment, resolveMockBaseUrl } from "../compliance-runtime.ts";
import {
  DEFAULT_APOLLO_CENTS_PER_CREDIT,
  DEFAULT_APOLLO_DAILY_CREDIT_CAP,
  DEFAULT_APOLLO_DAILY_SEARCH_CAP,
  DEFAULT_APOLLO_MONTHLY_CREDIT_CAP,
  detectUnderageText,
  marketingAdultAge,
} from "../constants.ts";
import {
  checkContactEmailFence,
  checkLinkedHumanContactFence,
  type NetworkCoreBridge,
} from "../network-bridge.ts";
import {
  canonicalContactHashes,
  evaluateApolloCredits,
  keyedContactHash,
  normalizeLinkedinSlug,
} from "../policy.ts";
import type { MarketingStore } from "../store.ts";
import type {
  ApolloCreditUsageSummary,
  Campaign,
  Clock,
  EnrichmentCacheEntry,
  FetchFn,
  HumanPartner,
  VipProspect,
} from "../types.ts";
import {
  classifyVipArchetypeOrNull,
  getVipArchetype,
  inferSourceAuthority,
  scoreVipProspect,
  VipDiscoveryEngine,
  type VipOfferMode,
} from "../vip-engine.ts";

export const APOLLO_API_BASE = "https://api.apollo.io/api/v1";
export type ApolloExecutionMode = "dry_run" | "mock_twin" | "live_billing";
export const APOLLO_SEARCH_CACHE_TTL_MS = 24 * 60 * 60_000;
export const APOLLO_ENRICH_CACHE_TTL_MS = 30 * 24 * 60 * 60_000;
export const APOLLO_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const APOLLO_HTTP_TIMEOUT_MS = 15_000;
const APOLLO_MAX_429_RETRIES = 2;
const APOLLO_LRU_MAX_ENTRIES = 512;

const MINOR_CUE_RE =
  /\b(high\s*school(?:er)?s?|middle\s*school|under\s*18|1[0-7]\s*(?:y\/?o|yr|year[\s-]old)|teenager|minor|freshman\s+at\s+\w+\s+high|prom)\b/i;

const PERSONAL_UNDERAGE_OR_STUDENT_RE =
  /\b(under\s*18|1[0-7]\s*(?:y\/?o|yr|years?\s*old|year[\s-]old)|high\s*schooler|high\s*school\s+(?:student|freshman|sophomore|junior|senior)|middle\s*school(?:er|\s+student)?|freshman\s+at\s+\w+\s+high|teenager|minor)\b/i;

const ADULT_YOUTH_ORG_ROLE_RE =
  /\b(co-?founder|founder|ceo|cto|coo|cfo|chief\s+\w+\s+officer|executive\s+director|managing\s+(?:director|partner)|general\s+partner|vice\s+president|\bvp\b|head\s+of|principal|superintendent|teacher|professor|faculty|counselor|dean)\b/i;

const DEFINITIVE_PRE_CHARGE_HTTP_STATUSES: ReadonlySet<number> = new Set([400, 401, 402, 403, 422]);

const FREE_OR_CONSUMER_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "ymail.com",
]);

const ROLE_EMAIL_PREFIXES: ReadonlySet<string> = new Set([
  "info",
  "support",
  "sales",
  "admin",
  "hello",
  "contact",
  "noreply",
  "no-reply",
  "help",
  "team",
  "press",
  "jobs",
  "careers",
  "privacy",
  "legal",
  "billing",
]);

export interface ApolloSearchInput {
  readonly city: string;
  readonly campaignId?: string;
  readonly archetypeSlugs?: readonly string[];
  readonly titles?: readonly string[];
  readonly keywords?: readonly string[];
  readonly perPage?: number;
  readonly page?: number;
  readonly forceDryRun?: boolean;
}

export interface ApolloSearchCandidate {
  readonly apolloPersonId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly fullName: string;
  readonly title: string;
  readonly organizationName: string;
  readonly domain: string | null;
  readonly linkedinUrl: string | null;
  readonly city: string;
  readonly archetypeSlug: string | null;
  readonly prestigeScore: number;
  readonly hasEmailHint: boolean;
  readonly minorRejected: boolean;
}

export interface ApolloSearchResult {
  readonly ok: boolean;
  readonly city: string;
  readonly dryRun: boolean;
  readonly cacheHit: boolean;
  readonly creditsSpent: number;
  readonly candidates: ApolloSearchCandidate[];
  readonly filteredMinorCount: number;
  readonly blockedReason?: string;
}

export interface ApolloEnrichInput {
  readonly campaignId?: string;
  readonly city?: string;
  readonly apolloPersonId?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly organizationName?: string;
  readonly domain?: string;
  readonly linkedinUrl?: string;
  readonly email?: string;
  readonly title?: string;
  readonly headline?: string;
  readonly statedAge?: number | null;
  readonly enrichOrg?: boolean;
  readonly prestigeScore?: number;
  readonly forceDryRun?: boolean;
}

export interface ApolloEnrichedOrg {
  readonly name: string;
  readonly domain: string;
  readonly industry: string | null;
  readonly employeeCount: number | null;
  readonly city: string | null;
  readonly foundedYear: number | null;
  readonly shortDescription: string | null;
}

export interface ApolloEnrichedPerson {
  readonly apolloPersonId: string | null;
  readonly fullName: string;
  readonly title: string | null;
  readonly organizationName: string | null;
  readonly domain: string | null;
  readonly linkedinUrl: string | null;
  readonly workEmail: string | null;
  readonly emailStatus: string | null;
  readonly verifiedWorkEmail: boolean;
  readonly archetypeSlug: string | null;
  readonly city: string | null;
  readonly organization: ApolloEnrichedOrg | null;
}

export interface ApolloEnrichResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly cacheHit: boolean;
  readonly creditsSpent: number;
  readonly costCents: number;
  readonly person: ApolloEnrichedPerson | null;
  readonly contactHash: string | null;
  readonly blockedReason?: string;
}

export interface ApolloBulkEnrichResult {
  readonly results: ApolloEnrichResult[];
  readonly totalCreditsSpent: number;
  readonly totalCacheHits: number;
  readonly blockedCount: number;
}

export interface ApolloVipPipelineInput {
  readonly campaignId: string;
  readonly city?: string;
  readonly archetypeSlugs?: readonly string[];
  readonly titles?: readonly string[];
  readonly keywords?: readonly string[];
  readonly maxEnrich?: number;
  readonly minPrestigeScore?: number;
  readonly offerMode?: VipOfferMode;
  readonly bilateralPeerSummary?: string;
  readonly sharedExactProblem?: string;
  readonly forceDryRun?: boolean;
}

export interface ApolloVipPipelineCandidateResult {
  readonly prospect: VipProspect | null;
  readonly searchCandidate: ApolloSearchCandidate;
  readonly enrichResult: ApolloEnrichResult | null;
  readonly draftSubject: string | null;
  readonly draftBody: string | null;
  readonly statusReason?: "verified_work_email" | "unverified_email_fallback" | "invalid_vip_draft";
  readonly fallbackChannel?: "linkedin_connection_note" | null;
  readonly skippedReason?: string;
}

export interface ApolloVipPipelineResult {
  readonly ok: boolean;
  readonly campaignId: string;
  readonly city: string;
  readonly dryRun: boolean;
  readonly searchedCount: number;
  readonly qualifiedCount: number;
  readonly enrichedCount: number;
  readonly persistedCount: number;
  readonly creditsSpent: number;
  readonly items: ApolloVipPipelineCandidateResult[];
  readonly usage: ApolloCreditUsageSummary;
}

export interface ApolloAdapterOptions {
  readonly store: MarketingStore;
  readonly bridge?: NetworkCoreBridge;
  readonly clock?: Clock;
  readonly fetchFn?: FetchFn;
  readonly env?: Record<string, string | undefined>;
  readonly dailyCreditCap?: number;
  readonly monthlyCreditCap?: number;
  readonly dailySearchCap?: number;
  readonly centsPerCredit?: number;
  readonly forceDryRun?: boolean;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

function configuredCreditCap(value: string | undefined, defaultCap: number): number {
  const cap = value?.trim();
  if (!cap) return defaultCap;
  const parsed = Number(cap);
  return /^\d+$/.test(cap) && Number.isSafeInteger(parsed) ? parsed : 0;
}

interface PaidApolloReceipt {
  id: string;
  credits: 0 | 1;
  campaignId: string | null;
  appId: Campaign["appId"];
  operation: "people_match" | "org_enrich";
}

type PaidApolloResponse =
  | { kind: "blocked"; reason: string }
  | { kind: "cached"; entry: EnrichmentCacheEntry }
  | { kind: "received"; record: Record<string, unknown> | null; receipt: PaidApolloReceipt };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isVerifiedWorkEmail(email: string | null | undefined, emailStatus: string | null | undefined): boolean {
  if (!email) return false;
  const trimmed = email.trim().toLowerCase();
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return false;
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  if (!domain.includes(".") || domain.length < 4) return false;
  if (FREE_OR_CONSUMER_EMAIL_DOMAINS.has(domain)) return false;
  if (ROLE_EMAIL_PREFIXES.has(local)) return false;
  if (emailStatus && emailStatus.trim().toLowerCase() !== "verified") return false;
  return true;
}

type MinorCueClassification = "none" | "org_ambiguous" | "personal_minor";

function classifyMinorCue({
  name,
  title,
  headline,
  organizationName,
  statedAge,
  isHighSchoolMinor,
}: {
  name: string;
  title?: string | null;
  headline?: string | null;
  organizationName?: string | null;
  statedAge?: number | null;
  isHighSchoolMinor?: boolean | null;
}): MinorCueClassification {
  if (statedAge !== undefined && statedAge !== null && statedAge < marketingAdultAge) {
    return "personal_minor";
  }
  if (isHighSchoolMinor === true) {
    return "personal_minor";
  }
  if (headline) {
    const { reason } = detectUnderageText(headline);
    if (reason === "policy_minor_age" || reason === "policy_minor_estimate") {
      return "personal_minor";
    }
  }
  const personalText = [name, title, headline]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
  if (PERSONAL_UNDERAGE_OR_STUDENT_RE.test(personalText)) {
    return "personal_minor";
  }
  const roleText = [title, headline]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
  const hasAdultExecutiveOrEducatorRole = ADULT_YOUTH_ORG_ROLE_RE.test(roleText);
  if (MINOR_CUE_RE.test(personalText)) {
    return hasAdultExecutiveOrEducatorRole ? "none" : "personal_minor";
  }
  if (organizationName && MINOR_CUE_RE.test(organizationName)) {
    return hasAdultExecutiveOrEducatorRole ? "none" : "org_ambiguous";
  }
  return "none";
}

async function readBoundedJson(res: Response): Promise<Record<string, unknown>> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > APOLLO_MAX_RESPONSE_BYTES) {
      throw new Error(`Apollo response exceeded ${APOLLO_MAX_RESPONSE_BYTES} byte limit`);
    }
    if (!text.trim()) return {};
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > APOLLO_MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error(`Apollo response exceeded ${APOLLO_MAX_RESPONSE_BYTES} byte limit`);
    }
    chunks.push(value);
  }
  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  const text = merged.toString("utf8");
  if (!text.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, Math.min(10_000, ms)));
  });
}

function defaultTitlesForArchetypes(archetypeSlugs?: readonly string[]): string[] {
  if (!archetypeSlugs || archetypeSlugs.length === 0) {
    return ["Founder", "Co-Founder", "General Partner", "Creative Director", "Principal Engineer"];
  }
  const map: Record<string, readonly string[]> = {
    startup_founder: ["Founder", "Co-Founder", "Chief Executive Officer"],
    vc_lp: ["General Partner", "Managing Partner", "Angel Investor"],
    ai_biotech_researcher: ["Research Scientist", "Principal Researcher", "Staff Research Engineer"],
    michelin_chef_hospitality: ["Executive Chef", "Culinary Director", "Restaurateur"],
    creative_director_tastemaker: ["Creative Director", "Editorial Director", "Head of Brand"],
    super_connector_host: ["Community Director", "Salon Host", "Head of Community"],
    senior_staff_engineer: ["Staff Software Engineer", "Principal Engineer", "Distinguished Engineer"],
    indie_maker_shipper: ["Independent Founder", "Product Builder", "Indie Maker"],
    executive_operator: ["Chief Operating Officer", "VP of Operations", "Chief of Staff"],
    music_producer_programmer: ["Music Director", "Record Producer", "Artistic Director"],
    gallery_collector: ["Gallery Director", "Curator", "Art Advisor"],
    civic_urbanist_leader: ["Urban Planner", "Civic Innovation Director", "Policy Director"],
    performance_coach_captain: ["Head Coach", "Run Club Captain", "Performance Director"],
    family_office_patron: ["Managing Director", "Chief Investment Officer", "Patron"],
    podcaster_curator: ["Podcast Host", "Executive Producer", "Newsletter Editor"],
    leading_physician: ["Attending Physician", "Chief of Surgery", "Principal Investigator"],
  };
  const out = new Set<string>();
  for (const slug of archetypeSlugs) {
    const titles = map[slug];
    if (titles) {
      for (const t of titles) out.add(t);
    } else {
      const def = getVipArchetype(slug);
      out.add(def.matchKeywords[0] ?? def.slug);
    }
  }
  return [...out].slice(0, 15);
}

interface SyntheticFixture {
  readonly firstName: string;
  readonly lastName: string;
  readonly title: string;
  readonly organizationName: string;
  readonly domain: string;
  readonly archetypeSlug: string;
}

const SYNTHETIC_FIXTURES: readonly SyntheticFixture[] = [
  {
    firstName: "Elena",
    lastName: "Vance",
    title: "Co-Founder & CTO",
    organizationName: "Helios Systems",
    domain: "heliossystems.io",
    archetypeSlug: "startup_founder",
  },
  {
    firstName: "Marcus",
    lastName: "Keller",
    title: "General Partner",
    organizationName: "Foundry Row Ventures",
    domain: "foundryrow.vc",
    archetypeSlug: "vc_lp",
  },
  {
    firstName: "Sora",
    lastName: "Takahashi",
    title: "Creative Director",
    organizationName: "Atelier Mercer",
    domain: "ateliermercer.studio",
    archetypeSlug: "creative_director_tastemaker",
  },
  {
    firstName: "Devon",
    lastName: "Okafor",
    title: "Staff Distributed Systems Engineer",
    organizationName: "Lattice Compute",
    domain: "latticecompute.dev",
    archetypeSlug: "senior_staff_engineer",
  },
  {
    firstName: "Nadia",
    lastName: "Benchekroun",
    title: "Executive Chef & Owner",
    organizationName: "Bistro Marigold",
    domain: "bistromarigold.com",
    archetypeSlug: "michelin_chef_hospitality",
  },
  {
    firstName: "Julian",
    lastName: "Reyes",
    title: "Principal AI Research Scientist",
    organizationName: "Northstar Labs",
    domain: "northstarlabs.ai",
    archetypeSlug: "ai_biotech_researcher",
  },
];

export class ApolloEnrichmentAdapter {
  private readonly store: MarketingStore;
  private readonly bridge?: NetworkCoreBridge;
  private readonly clock: Clock;
  private readonly fetchFn: FetchFn;
  private readonly env: Record<string, string | undefined>;
  private readonly dailyCreditCap: number;
  private readonly monthlyCreditCap: number;
  private readonly dailySearchCap: number;
  private readonly centsPerCredit: number;
  private readonly forceDryRun: boolean;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly memoryLru = new Map<string, EnrichmentCacheEntry>();
  private ledgerSeq = 0;

  constructor(opts: ApolloAdapterOptions) {
    this.store = opts.store;
    this.bridge = opts.bridge;
    this.clock = opts.clock ?? opts.store.clock ?? new RealClock();
    this.fetchFn = opts.fetchFn ?? fetch;
    this.env = opts.env ?? process.env;
    this.dailyCreditCap = Math.max(0, Math.round(
      opts.dailyCreditCap ?? configuredCreditCap(this.env["APOLLO_DAILY_CREDIT_CAP"], DEFAULT_APOLLO_DAILY_CREDIT_CAP),
    ));
    this.monthlyCreditCap = Math.max(0, Math.round(
      opts.monthlyCreditCap ?? configuredCreditCap(this.env["APOLLO_MONTHLY_CREDIT_CAP"], DEFAULT_APOLLO_MONTHLY_CREDIT_CAP),
    ));
    this.dailySearchCap = Math.max(1, Math.round(opts.dailySearchCap ?? DEFAULT_APOLLO_DAILY_SEARCH_CAP));
    this.centsPerCredit = Math.max(1, Math.round(opts.centsPerCredit ?? DEFAULT_APOLLO_CENTS_PER_CREDIT));
    this.forceDryRun = Boolean(opts.forceDryRun);
    this.sleepFn = opts.sleepFn ?? defaultSleep;
  }

  private resolveApiBaseUrl(): string {
    const mockBase = resolveMockBaseUrl(this.env);
    if (!mockBase) return APOLLO_API_BASE;
    const customPath = this.env["APOLLO_MOCK_PATH"]?.trim();
    if (customPath === "/apollo/api/v1" || customPath === "/ops/apollo/v1") {
      return `${mockBase}${customPath}`;
    }
    return `${mockBase}/ops/apollo/v1`;
  }

  private hasLiveCredentials(): boolean {
    if (resolveMockBaseUrl(this.env) !== null) return true;
    const key = this.env["APOLLO_API_KEY"]?.trim();
    return Boolean(key && key.length > 0 && this.env["MARKETING_LIVE_BILLING"] === "1");
  }

  getExecutionMode(forceDryRun?: boolean): ApolloExecutionMode {
    if (this.forceDryRun || forceDryRun) return "dry_run";
    if (resolveMockBaseUrl(this.env) !== null) return "mock_twin";
    const key = this.env["APOLLO_API_KEY"]?.trim();
    return key && key.length > 0 && this.env["MARKETING_LIVE_BILLING"] === "1"
      ? "live_billing"
      : "dry_run";
  }

  isLiveMode(forceDryRun?: boolean): boolean {
    return this.getExecutionMode(forceDryRun) !== "dry_run";
  }

  private lruGet(cacheKey: string, nowMs: number): EnrichmentCacheEntry | null {
    const found = this.memoryLru.get(cacheKey);
    if (!found) return null;
    const expMs = Date.parse(found.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      this.memoryLru.delete(cacheKey);
      return null;
    }
    this.memoryLru.delete(cacheKey);
    this.memoryLru.set(cacheKey, found);
    return found;
  }

  private lruSet(entry: EnrichmentCacheEntry): void {
    this.memoryLru.delete(entry.cacheKey);
    this.memoryLru.set(entry.cacheKey, entry);
    while (this.memoryLru.size > APOLLO_LRU_MAX_ENTRIES) {
      const oldest = this.memoryLru.keys().next().value;
      if (oldest === undefined) break;
      this.memoryLru.delete(oldest);
    }
  }

  private lruPurgeContactHash(contactHash: string): void {
    for (const [k, v] of this.memoryLru) {
      if (v.contactHash === contactHash) {
        this.memoryLru.delete(k);
      }
    }
  }

  private async getCached(cacheKey: string, nowMs: number): Promise<EnrichmentCacheEntry | null> {
    const mem = this.lruGet(cacheKey, nowMs);
    if (mem) return mem;
    const persisted = await this.store.getEnrichmentCache(cacheKey, nowMs);
    if (persisted) {
      this.lruSet(persisted);
      return persisted;
    }
    return null;
  }

  private async putCached(entry: EnrichmentCacheEntry): Promise<void> {
    this.lruSet(entry);
    await this.store.upsertEnrichmentCache(entry);
  }

  private async requestApollo(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
    retries = APOLLO_MAX_429_RETRIES,
  ): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
    const mockBase = resolveMockBaseUrl(this.env);
    const apiKey = this.env["APOLLO_API_KEY"]?.trim() || (mockBase ? "mock-apollo-key" : "");
    const url = `${this.resolveApiBaseUrl()}${path}`;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const res = await this.fetchFn(url, {
        method,
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
          "cache-control": "no-cache",
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(APOLLO_HTTP_TIMEOUT_MS),
      });
      if (res.status === 429 && attempt < retries) {
        const retryAfterMs = parseRetryAfterHeader(res.headers?.get?.("retry-after"), this.clock.now());
        const delayMs = retryAfterMs !== undefined ? Math.min(10_000, retryAfterMs) : 1_000 * (attempt + 1);
        await this.sleepFn(delayMs);
        continue;
      }
      const json = await readBoundedJson(res);
      return { ok: res.ok, status: res.status, json };
    }

    return { ok: false, status: 429, json: { error: "apollo_rate_limited" } };
  }

  private async requestPaidApollo(input: {
    operation: "people_match" | "org_enrich";
    cacheKey: string;
    campaignId: string | null;
    appId: Campaign["appId"];
    method: "GET" | "POST";
    path: string;
    body?: Record<string, unknown>;
  }): Promise<PaidApolloResponse> {
    const held = await this.store.holdApolloCredit({
      campaignId: input.campaignId,
      operation: input.operation,
      lookupKey: input.cacheKey,
      costCents: this.centsPerCredit,
      dailyCreditCap: this.dailyCreditCap,
      monthlyCreditCap: this.monthlyCreditCap,
      allowUnarmedMockTwin: this.isUnarmedMockTwinAllowed(),
    });
    if (held.kind !== "held") return held;
    let response: Awaited<ReturnType<ApolloEnrichmentAdapter["requestApollo"]>>;
    try {
      response = await this.requestApollo(input.method, input.path, input.body, 0);
    } catch {
      return { kind: "blocked", reason: "apollo_credit_receipt_unverified" };
    }
    if (!response.ok) {
      const details = response.json.error_details;
      if (response.status === 429 && details && typeof details === "object" && "code" in details &&
        (details.code === "USAGE.RATE_LIMIT.API_RATE_LIMIT_EXCEEDED" ||
          details.code === "USAGE.RATE_LIMIT.PLATFORM_RATE_LIMIT")) {
        await this.store.settleApolloCredit(held.id, 0);
        return { kind: "blocked", reason: "apollo_rate_limited" };
      }
      const endpoint = input.operation === "people_match" ? "match" : "org";
      return { kind: "blocked", reason: `apollo:${endpoint}:credit_pending_http_${response.status}` };
    }
    const record = response.json[input.operation === "people_match" ? "person" : "organization"];
    if (record !== null && (!record || typeof record !== "object" || Array.isArray(record))) {
      return { kind: "blocked", reason: "apollo_credit_receipt_unverified" };
    }
    return {
      kind: "received",
      record: record as Record<string, unknown> | null,
      receipt: {
        id: held.id, credits: record === null ? 0 : 1, campaignId: input.campaignId,
        appId: input.appId, operation: input.operation,
      },
    };
  }

  private async commitPaidApollo(receipt: PaidApolloReceipt, cache?: EnrichmentCacheEntry): Promise<void> {
    const appId = receipt.appId === "all" ? "ntwrk" : receipt.appId;
    await this.store.settleApolloCredit(receipt.id, receipt.credits, cache, appId);
    if (cache) this.lruSet(cache);
    if (receipt.credits && this.bridge) {
      if (this.store.getSql() && this.bridge.projectPendingApolloCosts) {
        await this.bridge.projectPendingApolloCosts(receipt.id).catch(() => {});
        return;
      }
      await this.bridge.recordOperationalCost({
        id: `mkt-apollo-${receipt.id}`,
        kind: "other",
        provider: "apollo",
        appId,
        quantity: receipt.credits,
        unitCostUsd: this.centsPerCredit / 100,
        costUsd: this.centsPerCredit / 100,
        estimated: true,
        detail: { campaignId: receipt.campaignId, operation: receipt.operation },
      });
    }
  }

  async getCreditUsage(): Promise<
    ApolloCreditUsageSummary & {
      readonly dailyCreditCap: number;
      readonly monthlyCreditCap: number;
      readonly dailySearchCap: number;
      readonly liveConfigured: boolean;
      readonly liveBillingEnabled: boolean;
    }
  > {
    const usage = await this.store.getApolloCreditUsage(this.clock.now());
    return {
      ...usage,
      dailyCreditCap: this.dailyCreditCap,
      monthlyCreditCap: this.monthlyCreditCap,
      dailySearchCap: this.dailySearchCap,
      liveConfigured: Boolean(this.env["APOLLO_API_KEY"]?.trim() || resolveMockBaseUrl(this.env)),
      liveBillingEnabled: this.env["MARKETING_LIVE_BILLING"] === "1" || resolveMockBaseUrl(this.env) !== null,
    };
  }

  private isUnarmedMockTwinAllowed(): boolean {
    return (
      resolveMockBaseUrl(this.env) !== null &&
      this.env["MARKETING_LIVE_BILLING"] !== "1" &&
      !isDeployedEnvironment(this.env)
    );
  }

  private creditGate(
    campaign: Campaign | null,
    usage: ApolloCreditUsageSummary,
    requestedCredits: number,
    live: boolean,
  ) {
    const held = Math.max(0, usage.creditsHeld ?? 0);
    return evaluateApolloCredits({
      creditsUsedToday: usage.creditsUsedToday + (requestedCredits > 0 ? held : 0),
      requestedCredits,
      dailyCreditCap: this.dailyCreditCap,
      creditsUsedMonth: usage.creditsUsedMonth + (requestedCredits > 0 ? held : 0),
      monthlyCreditCap: this.monthlyCreditCap,
      billingArmed: !live || this.isUnarmedMockTwinAllowed() || (campaign?.billingArmed ?? true),
      lockdown: campaign?.riskDial === "lockdown" || campaign?.status === "paused",
      isSuppressed: false,
      isKnownMinor: false,
    });
  }

  async searchPeople(input: ApolloSearchInput): Promise<ApolloSearchResult> {
    const nowMs = this.clock.now();
    const pack = requireCityPack(input.city);
    const city = pack.code;
    const perPage = Math.max(1, Math.min(25, Math.round(input.perPage ?? 10)));
    const page = Math.max(1, Math.min(20, Math.round(input.page ?? 1)));
    const titles =
      input.titles && input.titles.length > 0
        ? [...input.titles]
        : defaultTitlesForArchetypes(input.archetypeSlugs);
    const keywords = input.keywords ? [...input.keywords] : [];
    const live = this.isLiveMode(input.forceDryRun);
    const campaign = input.campaignId ? await this.store.getCampaign(input.campaignId) : null;
    const usage = await this.store.getApolloCreditUsage(nowMs);
    const creditGate = this.creditGate(campaign, usage, 0, live);
    if (!creditGate.allowed) {
      return {
        ok: false, city, dryRun: !live, cacheHit: false, creditsSpent: 0,
        candidates: [], filteredMinorCount: 0, blockedReason: creditGate.reason ?? "apollo_credits_blocked",
      };
    }

    const cacheKey = `apollo:search:${live ? "live" : "dry"}:${sha256Hex(
      JSON.stringify({
        city,
        archetypeSlugs: input.archetypeSlugs ?? [],
        titles,
        keywords,
        perPage,
        page,
      }),
    )}`;

    const cached = await this.getCached(cacheKey, nowMs);
    if (cached) {
      const rawCandidates = Array.isArray(cached.payload["candidates"])
        ? (cached.payload["candidates"] as ApolloSearchCandidate[])
        : [];
      const candidates: ApolloSearchCandidate[] = [];
      let extraMinorFiltered = 0;
      for (const candidate of rawCandidates) {
        const candidateHash =
          keyedContactHash("handle", candidate.apolloPersonId, this.env) ??
          sha256Hex(`apollo:${candidate.apolloPersonId}`);
        const safetyBlock = await this.inspectContactSafety({
          primaryHash: candidateHash,
          linkedinUrls: [candidate.linkedinUrl],
        });
        if (safetyBlock) {
          if (safetyBlock.isMinor) extraMinorFiltered += 1;
          continue;
        }
        candidates.push(candidate);
      }
      await this.store.recordApolloCredit({
        campaignId: input.campaignId ?? null,
        operation: "people_search",
        credits: 0,
        costCents: 0,
        cacheHit: true,
        dryRun: !live,
        idempotencyKey: `apollo:search:hit:${cacheKey}:${nowMs}:${++this.ledgerSeq}`,
      });
      return {
        ok: true,
        city,
        dryRun: !live,
        cacheHit: true,
        creditsSpent: 0,
        candidates,
        filteredMinorCount: Number(cached.payload["filteredMinorCount"] ?? 0) + extraMinorFiltered,
      };
    }

    if (usage.searchCallsToday >= this.dailySearchCap) {
      return {
        ok: false,
        city,
        dryRun: !live,
        cacheHit: false,
        creditsSpent: 0,
        candidates: [],
        filteredMinorCount: 0,
        blockedReason: "apollo_daily_search_cap_reached",
      };
    }

    let rawPeople: Array<Record<string, unknown>>;

    if (!live) {
      const requestedSlugs =
        input.archetypeSlugs && input.archetypeSlugs.length > 0
          ? new Set(input.archetypeSlugs)
          : null;
      const pool = requestedSlugs
        ? SYNTHETIC_FIXTURES.filter((f) => requestedSlugs.has(f.archetypeSlug))
        : SYNTHETIC_FIXTURES;
      const chosen = pool.length > 0 ? pool : SYNTHETIC_FIXTURES;
      rawPeople = chosen.slice(0, perPage).map((f, idx) => ({
        id: `dry-${city}-${f.archetypeSlug}-${idx + 1}`,
        first_name: f.firstName,
        last_name: f.lastName,
        title: f.title,
        organization: { name: f.organizationName, primary_domain: f.domain },
        linkedin_url: `https://www.linkedin.com/in/${f.firstName.toLowerCase()}-${f.lastName.toLowerCase()}-${city}`,
        city: pack.label,
        has_email: true,
      }));
    } else {
      const personLocations = city === "nyc" ? ["New York", "Brooklyn"] : [pack.label];
      const res = await this.requestApollo("POST", "/mixed_people/api_search", {
        person_titles: titles,
        person_locations: personLocations,
        q_keywords: keywords.length > 0 ? keywords.join(" ") : undefined,
        per_page: perPage,
        page,
      });
      if (!res.ok) {
        return {
          ok: false,
          city,
          dryRun: false,
          cacheHit: false,
          creditsSpent: 0,
          candidates: [],
          filteredMinorCount: 0,
          blockedReason: `apollo_search_http_${res.status}`,
        };
      }
      rawPeople = Array.isArray(res.json["people"])
        ? (res.json["people"] as Array<Record<string, unknown>>)
        : [];
    }

    const candidates: ApolloSearchCandidate[] = [];
    let filteredMinorCount = 0;

    for (const p of rawPeople) {
      const firstName = typeof p["first_name"] === "string" ? p["first_name"].trim() : "";
      const lastName =
        typeof p["last_name"] === "string" && p["last_name"].trim().length > 0
          ? p["last_name"].trim()
          : typeof p["last_name_obfuscated"] === "string"
            ? p["last_name_obfuscated"].trim()
            : "";
      const fullName =
        `${firstName} ${lastName}`.trim() ||
        (typeof p["name"] === "string" ? p["name"].trim() : "") ||
        firstName;
      if (!fullName) continue;
      const title = typeof p["title"] === "string" ? p["title"].trim() : "";
      const headline = typeof p["headline"] === "string" ? p["headline"].trim() : "";
      const orgObj =
        p["organization"] && typeof p["organization"] === "object"
          ? (p["organization"] as Record<string, unknown>)
          : null;
      const organizationName =
        typeof orgObj?.["name"] === "string"
          ? orgObj["name"].trim()
          : typeof p["organization_name"] === "string"
            ? p["organization_name"].trim()
            : "";
      let domain =
        typeof orgObj?.["primary_domain"] === "string" && orgObj["primary_domain"].trim().length > 0
          ? orgObj["primary_domain"].trim().toLowerCase()
          : null;
      if (!domain && typeof orgObj?.["website_url"] === "string" && orgObj["website_url"].trim().length > 0) {
        try {
          domain = new URL(orgObj["website_url"].trim()).hostname.replace(/^www\./i, "").toLowerCase();
        } catch {
          domain = null;
        }
      }
      const linkedinUrl =
        typeof p["linkedin_url"] === "string" && p["linkedin_url"].trim().length > 0
          ? p["linkedin_url"].trim()
          : null;
      const apolloPersonId =
        typeof p["id"] === "string" && p["id"].trim().length > 0
          ? p["id"].trim()
          : sha256Hex(`${fullName}:${domain ?? (organizationName || city)}:${title}`).slice(0, 16);
      const rawSearchEmail =
        typeof p["email"] === "string" && p["email"].includes("@")
          ? p["email"].trim().toLowerCase()
          : null;
      const personIdHash =
        keyedContactHash("handle", apolloPersonId, this.env) ?? sha256Hex(`apollo:${apolloPersonId}`);

      const minorCue = classifyMinorCue({
        name: fullName,
        title,
        headline,
        organizationName,
        isHighSchoolMinor: p["is_high_school_minor"] === true,
      });
      if (minorCue !== "none") {
        if (minorCue === "personal_minor") {
          const minorHashes = new Set<string>([
            personIdHash,
            ...(linkedinUrl ? canonicalContactHashes("handle", linkedinUrl, this.env, "linkedin") : []),
            ...(rawSearchEmail ? canonicalContactHashes("email", rawSearchEmail, this.env) : []),
          ]);
          for (const h of minorHashes) {
            await this.store.recordContactSuppression({
              contactHash: h,
              reason: "apollo_minor_cue_blocked",
              sourceChannel: "apollo",
              isMinor: true,
            });
          }
          await this.purgeContactCaches(minorHashes);
        }
        filteredMinorCount += 1;
        continue;
      }

      const searchSafetyBlock = await this.inspectContactSafety({
        primaryHash: personIdHash,
        emails: [rawSearchEmail],
        linkedinUrls: [linkedinUrl],
      });
      if (searchSafetyBlock) {
        if (searchSafetyBlock.isMinor) filteredMinorCount += 1;
        continue;
      }

      const archetypeSpec = classifyVipArchetypeOrNull(
        `${title} ${headline} ${organizationName} ${keywords.join(" ")}`,
      );
      const archetypeSlug = archetypeSpec?.slug ?? null;
      const prestigeScore = scoreVipProspect({
        archetypeSlug: archetypeSlug ?? "startup_founder",
        bioOrSummary: `${fullName} ${title} ${headline} ${organizationName}`,
        primarySourceAuthority: inferSourceAuthority("apollo_search"),
        recentWithin18Months: true,
        inTargetCity: true,
        proofOfWorkHook: `${title} at ${organizationName}`.trim(),
      }).score;

      const hasEmailHint =
        typeof p["has_email"] === "boolean" ? p["has_email"] : Boolean(p["email"] ?? true);
      candidates.push({
        apolloPersonId,
        firstName,
        lastName,
        fullName,
        title,
        organizationName,
        domain,
        linkedinUrl,
        city,
        archetypeSlug,
        prestigeScore,
        hasEmailHint,
        minorRejected: false,
      });
    }

    candidates.sort((a, b) => b.prestigeScore - a.prestigeScore || a.fullName.localeCompare(b.fullName));

    await this.putCached({
      cacheKey,
      provider: "apollo",
      operation: "people_search",
      contactHash: null,
      payload: { candidates, filteredMinorCount },
      verifiedEmail: false,
      creditsSpent: 0,
      fetchedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + APOLLO_SEARCH_CACHE_TTL_MS).toISOString(),
    });
    await this.store.recordApolloCredit({
      campaignId: input.campaignId ?? null,
      operation: "people_search",
      credits: 0,
      costCents: 0,
      cacheHit: false,
      dryRun: !live,
      idempotencyKey: `apollo:search:${cacheKey}:${nowMs}:${++this.ledgerSeq}`,
    });

    return {
      ok: true,
      city,
      dryRun: !live,
      cacheHit: false,
      creditsSpent: 0,
      candidates,
      filteredMinorCount,
    };
  }

  async enrichOrganization(
    domain: string,
    opts: { readonly campaignId?: string; readonly forceDryRun?: boolean } = {},
  ): Promise<ApolloEnrichedOrg | null> {
    return (await this.lookupOrganization(domain, opts)).organization;
  }

  private async lookupOrganization(
    domain: string,
    opts: { readonly campaignId?: string; readonly forceDryRun?: boolean },
  ): Promise<{ organization: ApolloEnrichedOrg | null; credits: 0 | 1; cacheHit: boolean }> {
    const noResult = { organization: null, credits: 0, cacheHit: false } as const;
    const cleanDomain = domain.trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0] ?? "";
    if (!cleanDomain || !cleanDomain.includes(".")) return noResult;

    const nowMs = this.clock.now();
    const live = this.isLiveMode(opts.forceDryRun);
    const cacheKey = `apollo:org:${live ? "live" : "dry"}:${cleanDomain}`;
    const campaign = opts.campaignId ? await this.store.getCampaign(opts.campaignId) : null;
    const allowed = this.creditGate(campaign, await this.store.getApolloCreditUsage(nowMs), 0, live);
    if (!allowed.allowed) return noResult;
    const cached = await this.getCached(cacheKey, nowMs);
    if (cached) {
      return { organization: cached.payload as unknown as ApolloEnrichedOrg, credits: 0, cacheHit: true };
    }

    let receipt: PaidApolloReceipt | undefined;
    let org: ApolloEnrichedOrg;
    if (!live) {
      org = {
        name: cleanDomain.split(".")[0]?.replace(/[-_]/g, " ").toUpperCase() || cleanDomain,
        domain: cleanDomain,
        industry: "Technology",
        employeeCount: 42,
        city: "New York",
        foundedYear: 2021,
        shortDescription: `Synthetic dry-run organization profile for ${cleanDomain}`,
      };
    } else {
      const result = await this.requestPaidApollo({
        operation: "org_enrich", cacheKey, campaignId: opts.campaignId ?? null,
        appId: campaign?.appId ?? "ntwrk", method: "GET",
        path: `/organizations/enrich?domain=${encodeURIComponent(cleanDomain)}`,
      });
      if (result.kind === "blocked") return noResult;
      if (result.kind === "cached") {
        return { organization: result.entry.payload as unknown as ApolloEnrichedOrg, credits: 0, cacheHit: true };
      }
      receipt = result.receipt;
      if (!result.record) {
        await this.commitPaidApollo(receipt);
        return noResult;
      }
      const o = result.record;
      org = {
        name: typeof o["name"] === "string" ? o["name"] : cleanDomain,
        domain: cleanDomain,
        industry: typeof o["industry"] === "string" ? o["industry"] : null,
        employeeCount: typeof o["estimated_num_employees"] === "number" ? o["estimated_num_employees"] : null,
        city: typeof o["city"] === "string" ? o["city"] : null,
        foundedYear: typeof o["founded_year"] === "number" ? o["founded_year"] : null,
        shortDescription: typeof o["short_description"] === "string" ? o["short_description"].slice(0, 400) : null,
      };
    }

    const credits = receipt?.credits ?? 0;
    const cache: EnrichmentCacheEntry = {
      cacheKey,
      provider: "apollo",
      operation: "org_enrich",
      contactHash: null,
      payload: org as unknown as Record<string, unknown>,
      verifiedEmail: false,
      creditsSpent: credits,
      fetchedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + APOLLO_ENRICH_CACHE_TTL_MS).toISOString(),
    };
    if (receipt) await this.commitPaidApollo(receipt, cache);
    else await this.putCached(cache);
    if (!live) {
      await this.store.recordApolloCredit({
        campaignId: opts.campaignId ?? null,
        operation: "org_enrich",
        credits: 0,
        costCents: 0,
        cacheHit: false,
        dryRun: true,
        idempotencyKey: `apollo:org:${cleanDomain}:${nowMs}:${++this.ledgerSeq}`,
      });
    }
    return { organization: org, credits, cacheHit: false };
  }

  private async purgeContactCaches(hashes: Iterable<string>, cacheKey?: string): Promise<void> {
    if (cacheKey) this.memoryLru.delete(cacheKey);
    for (const h of new Set(hashes)) {
      if (!h) continue;
      this.lruPurgeContactHash(h);
      await this.store.purgeEnrichmentCacheByContactHash(h);
    }
  }

  private mapSqlHumanRow(row: Record<string, unknown>): {
    human: HumanPartner;
    phoneHash: string | null;
    platformPhoneHash: string | null;
  } {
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
        createdAt: toIsoOrNull(row["created_at"]) ?? new Date(this.clock.now()).toISOString(),
      },
      phoneHash: typeof row["phone_hash"] === "string" && row["phone_hash"].length > 0 ? row["phone_hash"] : null,
      platformPhoneHash:
        typeof row["platform_phone_hash"] === "string" && row["platform_phone_hash"].length > 0
          ? row["platform_phone_hash"]
          : null,
    };
  }

  private async findHumansMatchingEmails(normalizedEmails: ReadonlySet<string>): Promise<
    Array<{
      human: HumanPartner;
      phoneHash?: string | null;
      platformPhoneHash?: string | null;
    }>
  > {
    if (normalizedEmails.size === 0) return [];
    const emailList = [...normalizedEmails];
    const sql = this.store.getSql();
    if (sql) {
      const rows = await sql<Record<string, unknown>[]>`
        select *
        from marketing.humans
        where contact_email is not null
          and rtrim(lower(btrim(contact_email)), '.') = any(${emailList}::text[])
      `;
      return rows.map((row) => this.mapSqlHumanRow(row));
    }

    if (this.store.hasKnownContactEmails) {
      const probe = [...emailList, ...emailList.map((e) => `${e}.`)];
      const known = await this.store.hasKnownContactEmails(probe);
      if (known.size === 0) return [];
    }

    const matchedById = new Map<string, { human: HumanPartner }>();
    const pageSize = 500;
    for (let offset = 0; ; offset += pageSize) {
      const page = await this.store.listHumans({ limit: pageSize, offset });
      for (const human of page) {
        const clean = human.contactEmail?.trim().toLowerCase().replace(/\.$/, "");
        if (clean && normalizedEmails.has(clean)) {
          matchedById.set(human.id, { human });
        }
      }
      if (page.length < pageSize) break;
    }
    return [...matchedById.values()];
  }

  private async inspectContactSafety(input: {
    primaryHash: string;
    extraHashes?: readonly (string | null | undefined)[];
    emails?: readonly (string | null | undefined)[];
    linkedinUrls?: readonly (string | null | undefined)[];
    cacheKey?: string;
  }): Promise<{ blockedReason: string; isMinor: boolean } | null> {
    const normalizedEmails = new Set<string>();
    for (const rawEmail of input.emails ?? []) {
      const clean = rawEmail?.trim().toLowerCase().replace(/\.$/, "");
      if (clean && clean.includes("@") && !/\s/.test(clean)) {
        normalizedEmails.add(clean);
      }
    }
    const linkedinUrls = [
      ...new Set(
        (input.linkedinUrls ?? [])
          .map((u) => u?.trim())
          .filter((u): u is string => Boolean(u)),
      ),
    ];

    const hashSet = new Set<string>([input.primaryHash]);
    for (const extra of input.extraHashes ?? []) {
      if (extra) hashSet.add(extra);
    }
    for (const email of normalizedEmails) {
      for (const h of canonicalContactHashes("email", email, this.env)) {
        hashSet.add(h);
      }
    }
    for (const li of linkedinUrls) {
      for (const h of canonicalContactHashes("handle", li, this.env, "linkedin")) {
        hashSet.add(h);
      }
    }

    const [hmacHumans, emailHumanMatches] = await Promise.all([
      Promise.all([...hashSet].map((h) => this.store.getHumanByHmac(h))),
      this.findHumansMatchingEmails(normalizedEmails),
    ]);
    const humansById = new Map<string, HumanPartner>();
    const preloadedPhonesById = new Map<
      string,
      { phoneHash: string | null; platformPhoneHash: string | null }
    >();
    for (const human of hmacHumans) {
      if (human) humansById.set(human.id, human);
    }
    for (const entry of emailHumanMatches) {
      humansById.set(entry.human.id, entry.human);
      if (entry.phoneHash !== undefined || entry.platformPhoneHash !== undefined) {
        preloadedPhonesById.set(entry.human.id, {
          phoneHash: entry.phoneHash ?? null,
          platformPhoneHash: entry.platformPhoneHash ?? null,
        });
      }
    }
    const matchedHumans = [...humansById.values()];
    const phoneHashes = new Set<string>();
    for (const human of matchedHumans) {
      if (human.handleOrEmailHmac) hashSet.add(human.handleOrEmailHmac);
      const preloaded = preloadedPhonesById.get(human.id);
      const [phoneHash, platformPhoneHash] = preloaded
        ? [preloaded.phoneHash, preloaded.platformPhoneHash]
        : await Promise.all([
            this.store.getHumanPhoneHash?.(human.id) ?? Promise.resolve(null),
            this.store.getHumanPlatformPhoneHash(human.id),
          ]);
      if (phoneHash) {
        hashSet.add(phoneHash);
        phoneHashes.add(phoneHash);
      }
      if (platformPhoneHash) {
        hashSet.add(platformPhoneHash);
        phoneHashes.add(platformPhoneHash);
      }
    }

    const suppressionRows = await Promise.all(
      [...hashSet].map((h) => this.store.isContactSuppressed(h)),
    );
    const suppressions = suppressionRows.filter(
      (row): row is NonNullable<typeof row> => row !== null,
    );
    const humanMinor = matchedHumans.some(
      (h) => h.lowestAge !== null && h.lowestAge < marketingAdultAge,
    );
    if (suppressions.some((s) => s.isMinor) || humanMinor) {
      await this.purgeContactCaches(hashSet, input.cacheKey);
      return { blockedReason: "apollo_minor_suppressed", isMinor: true };
    }

    const phoneSuppressedFlags = await Promise.all(
      [...phoneHashes].map((ph) => this.store.isPhoneHashSuppressed?.(ph) ?? Promise.resolve(false)),
    );
    if (
      suppressions.length > 0 ||
      matchedHumans.some((h) => h.stopped || h.banned) ||
      phoneSuppressedFlags.some(Boolean)
    ) {
      await this.purgeContactCaches(hashSet, input.cacheKey);
      return { blockedReason: "apollo_contact_suppressed", isMinor: false };
    }

    if (this.bridge) {
      const checkedFenceHashes = new Set<string>();
      const linkedinHandleHashes = new Set<string>();
      for (const li of linkedinUrls) {
        for (const h of canonicalContactHashes("handle", li, this.env, "linkedin")) {
          linkedinHandleHashes.add(h);
        }
      }
      for (const email of normalizedEmails) {
        const emailHash = keyedContactHash("email", email, this.env) ?? input.primaryHash;
        checkedFenceHashes.add(emailHash);
        const verdict = await checkContactEmailFence(this.bridge, this.store, emailHash, email);
        if (!verdict.allowed) {
          await this.purgeContactCaches(hashSet, input.cacheKey);
          return {
            blockedReason: verdict.reason ?? "contact_fence_blocked",
            isMinor: Boolean(verdict.knownMinor),
          };
        }
      }
      for (const candidateHash of [input.primaryHash, ...(input.extraHashes ?? [])]) {
        if (!candidateHash || checkedFenceHashes.has(candidateHash) || linkedinHandleHashes.has(candidateHash)) {
          continue;
        }
        checkedFenceHashes.add(candidateHash);
        const verdict = await checkContactEmailFence(this.bridge, this.store, candidateHash, null);
        if (!verdict.allowed) {
          await this.purgeContactCaches(hashSet, input.cacheKey);
          return {
            blockedReason: verdict.reason ?? "contact_fence_blocked",
            isMinor: Boolean(verdict.knownMinor),
          };
        }
      }

      for (const human of matchedHumans) {
        const verdict = await checkLinkedHumanContactFence(this.bridge, this.store, human);
        if (!verdict.allowed) {
          await this.purgeContactCaches(hashSet, input.cacheKey);
          return {
            blockedReason: verdict.reason ?? "contact_fence_blocked",
            isMinor: Boolean(verdict.knownMinor),
          };
        }
      }

      for (const li of linkedinUrls) {
        const slug = normalizeLinkedinSlug(li);
        for (const handleHash of canonicalContactHashes("handle", li, this.env, "linkedin")) {
          const verdict = await this.bridge.checkContactFence({
            ...(slug ? { handle: slug } : {}),
            handleHash,
          });
          if (!verdict.allowed) {
            await this.purgeContactCaches(hashSet, input.cacheKey);
            return {
              blockedReason: verdict.reason ?? "contact_fence_blocked",
              isMinor: Boolean(verdict.knownMinor),
            };
          }
        }
      }
    }

    return null;
  }

  async enrichPerson(input: ApolloEnrichInput): Promise<ApolloEnrichResult> {
    const nowMs = this.clock.now();
    const live = this.isLiveMode(input.forceDryRun);
    const lookupIdentifier =
      input.email?.trim().toLowerCase() ||
      input.linkedinUrl?.trim().toLowerCase() ||
      input.apolloPersonId?.trim() ||
      `${(input.firstName ?? "").trim().toLowerCase()}|${(input.lastName ?? "").trim().toLowerCase()}|${(input.domain ?? input.organizationName ?? "").trim().toLowerCase()}`;

    const preContactHash =
      (input.email
        ? keyedContactHash("email", input.email, this.env)
        : keyedContactHash("handle", lookupIdentifier, this.env)) ??
      sha256Hex(`apollo:${lookupIdentifier}`);
    const preCandidateHashes = Array.from(
      new Set<string>([
        preContactHash,
        ...(input.linkedinUrl
          ? canonicalContactHashes("handle", input.linkedinUrl, this.env, "linkedin")
          : []),
      ]),
    );

    const preMinorCue = classifyMinorCue({
      ...input,
      name: `${input.firstName ?? ""} ${input.lastName ?? ""}`.trim(),
    });
    if (preMinorCue !== "none") {
      if (preMinorCue === "personal_minor") {
        for (const h of preCandidateHashes) {
          await this.store.recordContactSuppression({
            contactHash: h,
            reason: "apollo_minor_cue_blocked",
            sourceChannel: "apollo",
            isMinor: true,
          });
        }
      }
      await this.purgeContactCaches(preCandidateHashes);
      return {
        ok: false,
        dryRun: !live,
        cacheHit: false,
        creditsSpent: 0,
        costCents: 0,
        person: null,
        contactHash: preContactHash,
        blockedReason: "apollo_minor_blocked",
      };
    }

    const preSafetyBlock = await this.inspectContactSafety({
      primaryHash: preContactHash,
      extraHashes: preCandidateHashes,
      emails: [input.email],
      linkedinUrls: [input.linkedinUrl],
    });
    if (preSafetyBlock) {
      return {
        ok: false,
        dryRun: !live,
        cacheHit: false,
        creditsSpent: 0,
        costCents: 0,
        person: null,
        contactHash: preContactHash,
        blockedReason: preSafetyBlock.blockedReason,
      };
    }

    const cacheKey = `apollo:match:${live ? "live" : "dry"}:${sha256Hex(lookupIdentifier)}`;
    const cached = await this.getCached(cacheKey, nowMs);
    const campaign = input.campaignId ? await this.store.getCampaign(input.campaignId) : null;
    const usage = await this.store.getApolloCreditUsage(nowMs);
    const creditGate = this.creditGate(campaign, usage, 0, live);
    if (!creditGate.allowed) {
      return {
        ok: false,
        dryRun: !live,
        cacheHit: false,
        creditsSpent: 0,
        costCents: 0,
        person: null,
        contactHash: preContactHash,
        blockedReason: creditGate.reason ?? "apollo_credits_blocked",
      };
    }
    const cachedResult = async (cached: EnrichmentCacheEntry): Promise<ApolloEnrichResult> => {
      const person = cached.payload["person"] as ApolloEnrichedPerson | null;
      const cachedHash = cached.contactHash ?? preContactHash;
      const cachedSafetyBlock = await this.inspectContactSafety({
        primaryHash: cachedHash,
        extraHashes: [cached.contactHash, ...preCandidateHashes],
        emails: [person?.workEmail, input.email],
        linkedinUrls: [person?.linkedinUrl, input.linkedinUrl],
        cacheKey: cached.cacheKey,
      });
      if (cachedSafetyBlock) {
        return {
          ok: false,
          dryRun: !live,
          cacheHit: true,
          creditsSpent: 0,
          costCents: 0,
          person: null,
          contactHash: cachedHash,
          blockedReason: cachedSafetyBlock.blockedReason,
        };
      }
      await this.store.recordApolloCredit({
        campaignId: input.campaignId ?? null,
        operation: "people_match",
        credits: 0,
        costCents: 0,
        cacheHit: true,
        dryRun: !live,
        idempotencyKey: `apollo:match:hit:${cacheKey}:${nowMs}:${++this.ledgerSeq}`,
      });
      const organization = input.enrichOrg && person?.domain && !person.organization
        ? await this.lookupOrganization(person.domain, input)
        : null;
      return {
        ok: true,
        dryRun: !live,
        cacheHit: organization?.cacheHit ?? true,
        creditsSpent: organization?.credits ?? 0,
        costCents: (organization?.credits ?? 0) * this.centsPerCredit,
        person: person && organization?.organization ? { ...person, organization: organization.organization } : person,
        contactHash: cachedHash,
      };
    };
    if (cached) return cachedResult(cached);

    let rawPerson: Record<string, unknown> | null;
    let receipt: PaidApolloReceipt | undefined;
    if (!live) {
      const first = input.firstName?.trim() || "Elena";
      const last = input.lastName?.trim() || "Vance";
      const domain =
        input.domain?.trim().toLowerCase() ||
        `${(input.organizationName ?? "heliossystems").toLowerCase().replace(/[^a-z0-9]+/g, "")}.io`;
      const workEmail = input.email?.trim().toLowerCase() || `${first.toLowerCase()}.${last.toLowerCase()}@${domain}`;
      rawPerson = {
        id: input.apolloPersonId ?? `dry-match-${sha256Hex(lookupIdentifier).slice(0, 12)}`,
        first_name: first,
        last_name: last,
        name: `${first} ${last}`.trim(),
        title: input.title ?? "Co-Founder",
        headline: input.headline ?? input.title ?? "Co-Founder",
        organization: { name: input.organizationName ?? "Helios Systems", primary_domain: domain },
        linkedin_url: input.linkedinUrl ?? `https://www.linkedin.com/in/${first.toLowerCase()}-${last.toLowerCase()}`,
        email: workEmail,
        email_status: "verified",
        city: input.city ?? "nyc",
      };
      await this.store.recordApolloCredit({
        campaignId: input.campaignId ?? null,
        operation: "people_match",
        credits: 0,
        costCents: 0,
        cacheHit: false,
        dryRun: true,
        idempotencyKey: `apollo:match:${cacheKey}:${nowMs}:${++this.ledgerSeq}`,
      });
    } else {
      const result = await this.requestPaidApollo({
        operation: "people_match", cacheKey, campaignId: input.campaignId ?? null,
        appId: campaign?.appId ?? "ntwrk", method: "POST",
        path: "/people/match",
        body: {
          id: input.apolloPersonId,
          first_name: input.firstName,
          last_name: input.lastName,
          organization_name: input.organizationName,
          domain: input.domain,
          linkedin_url: input.linkedinUrl,
          email: input.email,
          reveal_personal_emails: false,
          reveal_phone_number: false,
          run_waterfall_email: false,
          run_waterfall_phone: false,
        },
      });
      if (result.kind === "blocked") {
        return {
          ok: false,
          dryRun: false,
          cacheHit: false,
          creditsSpent: 0,
          costCents: 0,
          person: null,
          contactHash: preContactHash,
          blockedReason: result.reason,
        };
      }
      if (result.kind === "cached") return cachedResult(result.entry);
      rawPerson = result.record;
      receipt = result.receipt;
    }

    const creditsSpent = receipt?.credits ?? 0;
    const costCents = creditsSpent * this.centsPerCredit;

    if (!rawPerson) {
      if (receipt) await this.commitPaidApollo(receipt);
      return {
        ok: true,
        dryRun: !live,
        cacheHit: false,
        creditsSpent,
        costCents,
        person: null,
        contactHash: preContactHash,
      };
    }

    const fullName =
      (typeof rawPerson["name"] === "string" && rawPerson["name"].trim()) ||
      `${typeof rawPerson["first_name"] === "string" ? rawPerson["first_name"] : ""} ${typeof rawPerson["last_name"] === "string" ? rawPerson["last_name"] : ""}`.trim();
    const title = typeof rawPerson["title"] === "string" ? rawPerson["title"].trim() : null;
    const headline = typeof rawPerson["headline"] === "string" ? rawPerson["headline"].trim() : null;
    const orgObj =
      rawPerson["organization"] && typeof rawPerson["organization"] === "object"
        ? (rawPerson["organization"] as Record<string, unknown>)
        : null;
    const organizationName =
      typeof orgObj?.["name"] === "string"
        ? orgObj["name"].trim()
        : typeof rawPerson["organization_name"] === "string"
          ? rawPerson["organization_name"].trim()
          : input.organizationName ?? null;
    const domain =
      typeof orgObj?.["primary_domain"] === "string"
        ? orgObj["primary_domain"].trim().toLowerCase()
        : input.domain?.trim().toLowerCase() ?? null;
    const linkedinUrl =
      typeof rawPerson["linkedin_url"] === "string" ? rawPerson["linkedin_url"].trim() : input.linkedinUrl ?? null;

    const rawEmail = typeof rawPerson["email"] === "string" ? rawPerson["email"].trim().toLowerCase() : null;
    const emailStatus = typeof rawPerson["email_status"] === "string" ? rawPerson["email_status"].trim().toLowerCase() : null;
    const verifiedWorkEmail = isVerifiedWorkEmail(rawEmail, emailStatus);
    const workEmail = verifiedWorkEmail ? rawEmail : null;
    const finalContactHash =
      (workEmail ? keyedContactHash("email", workEmail, this.env) : null) ?? preContactHash;

    const postMinorCue = classifyMinorCue({
      name: fullName,
      title,
      headline,
      organizationName,
      isHighSchoolMinor: rawPerson["is_high_school_minor"] === true,
    });
    if (postMinorCue !== "none") {
      const minorHashes = Array.from(
        new Set<string>([
          finalContactHash,
          ...preCandidateHashes,
          ...(linkedinUrl ? canonicalContactHashes("handle", linkedinUrl, this.env, "linkedin") : []),
          ...(rawEmail ? canonicalContactHashes("email", rawEmail, this.env) : []),
        ]),
      );
      if (postMinorCue === "personal_minor") {
        for (const h of minorHashes) {
          await this.store.recordContactSuppression({
            contactHash: h,
            reason: "apollo_post_enrich_minor_cue",
            sourceChannel: "apollo",
            isMinor: true,
          });
        }
      }
      await this.purgeContactCaches(minorHashes, cacheKey);
      if (receipt) await this.commitPaidApollo(receipt);
      return {
        ok: false,
        dryRun: !live,
        cacheHit: false,
        creditsSpent,
        costCents,
        person: null,
        contactHash: finalContactHash,
        blockedReason: "apollo_minor_blocked",
      };
    }

    const postSafetyBlock = await this.inspectContactSafety({
      primaryHash: finalContactHash,
      extraHashes: preCandidateHashes,
      emails: [workEmail, rawEmail, input.email],
      linkedinUrls: [linkedinUrl, input.linkedinUrl],
      cacheKey,
    });
    if (postSafetyBlock) {
      if (receipt) await this.commitPaidApollo(receipt);
      return {
        ok: false,
        dryRun: !live,
        cacheHit: false,
        creditsSpent,
        costCents,
        person: null,
        contactHash: finalContactHash,
        blockedReason: postSafetyBlock.blockedReason,
      };
    }

    const organizationLookup = input.enrichOrg && domain
      ? await this.lookupOrganization(domain, input)
      : null;
    const organization = organizationLookup?.organization ?? null;
    const creditsTotal = creditsSpent + (organizationLookup?.credits ?? 0);

    const archetypeSlug =
      classifyVipArchetypeOrNull(
        `${title ?? ""} ${headline ?? ""} ${organizationName ?? ""} ${organization?.industry ?? ""}`,
      )?.slug ?? null;

    const person: ApolloEnrichedPerson = {
      apolloPersonId: typeof rawPerson["id"] === "string" ? rawPerson["id"] : input.apolloPersonId ?? null,
      fullName,
      title,
      organizationName,
      domain,
      linkedinUrl,
      workEmail,
      emailStatus,
      verifiedWorkEmail,
      archetypeSlug,
      city: typeof rawPerson["city"] === "string" ? rawPerson["city"] : input.city ?? null,
      organization,
    };

    const cache: EnrichmentCacheEntry = {
      cacheKey,
      provider: "apollo",
      operation: "people_match",
      contactHash: finalContactHash,
      payload: { person },
      verifiedEmail: verifiedWorkEmail,
      creditsSpent,
      fetchedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + APOLLO_ENRICH_CACHE_TTL_MS).toISOString(),
    };
    if (receipt) await this.commitPaidApollo(receipt, cache);
    else await this.putCached(cache);

    return {
      ok: true,
      dryRun: !live,
      cacheHit: false,
      creditsSpent: creditsTotal,
      costCents: creditsTotal * this.centsPerCredit,
      person,
      contactHash: finalContactHash,
    };
  }

  async bulkEnrichPeople(inputs: readonly ApolloEnrichInput[]): Promise<ApolloBulkEnrichResult> {
    const batch = inputs.slice(0, 10);
    if (batch.length === 0) {
      return { results: [], totalCreditsSpent: 0, totalCacheHits: 0, blockedCount: 0 };
    }

    const firstLive = batch.every((item) => this.isLiveMode(item.forceDryRun));
    if (firstLive && batch.length > 1) {
      const bulkRes = await this.tryBulkMatchEndpoint(batch);
      if (bulkRes) return bulkRes;
    }

    const results: ApolloEnrichResult[] = [];
    let totalCreditsSpent = 0;
    let totalCacheHits = 0;
    let blockedCount = 0;

    for (const item of batch) {
      const res = await this.enrichPerson(item);
      results.push(res);
      totalCreditsSpent += res.creditsSpent;
      if (res.cacheHit) totalCacheHits += 1;
      if (!res.ok) blockedCount += 1;
    }

    return { results, totalCreditsSpent, totalCacheHits, blockedCount };
  }

  private async tryBulkMatchEndpoint(
    batch: readonly ApolloEnrichInput[],
  ): Promise<ApolloBulkEnrichResult | null> {
    const nowMs = this.clock.now();
    const results: Array<ApolloEnrichResult | null> = Array.from(
      { length: batch.length },
      () => null,
    );
    const pendingIndices: number[] = [];
    const pendingDetails: Array<Record<string, unknown>> = [];
    const pendingMeta: Array<{
      item: ApolloEnrichInput;
      holdId: string;
      appId: Campaign["appId"];
      preContactHash: string;
      preCandidateHashes: string[];
      cacheKey: string;
    }> = [];
    const prevalidatedCandidates: Array<{
      index: number;
      item: ApolloEnrichInput;
      preContactHash: string;
      preCandidateHashes: string[];
      cacheKey: string;
    }> = [];
    let totalCreditsSpent = 0;
    let totalCacheHits = 0;
    let blockedCount = 0;

    // Phase 1: run all pre-flight safety and cache checks BEFORE acquiring any credit holds
    // so an early safety block or pre-flight error never strands partial holds.
    for (let i = 0; i < batch.length; i += 1) {
      const item = batch[i];
      if (!item) continue;
      const lookupIdentifier =
        item.email?.trim().toLowerCase() ||
        item.linkedinUrl?.trim().toLowerCase() ||
        item.apolloPersonId?.trim() ||
        `${(item.firstName ?? "").trim().toLowerCase()}|${(item.lastName ?? "").trim().toLowerCase()}|${(item.domain ?? item.organizationName ?? "").trim().toLowerCase()}`;
      const preContactHash =
        (item.email
          ? keyedContactHash("email", item.email, this.env)
          : keyedContactHash("handle", lookupIdentifier, this.env)) ??
        sha256Hex(`apollo:${lookupIdentifier}`);
      const preCandidateHashes = Array.from(
        new Set<string>([
          preContactHash,
          ...(item.linkedinUrl
            ? canonicalContactHashes("handle", item.linkedinUrl, this.env, "linkedin")
            : []),
        ]),
      );

      const preMinorCue = classifyMinorCue({
        ...item,
        name: `${item.firstName ?? ""} ${item.lastName ?? ""}`.trim(),
      });
      if (preMinorCue !== "none") {
        if (preMinorCue === "personal_minor") {
          for (const h of preCandidateHashes) {
            await this.store.recordContactSuppression({
              contactHash: h,
              reason: "apollo_minor_cue_blocked",
              sourceChannel: "apollo",
              isMinor: true,
            });
          }
        }
        await this.purgeContactCaches(preCandidateHashes);
        results[i] = {
          ok: false,
          dryRun: false,
          cacheHit: false,
          creditsSpent: 0,
          costCents: 0,
          person: null,
          contactHash: preContactHash,
          blockedReason: "apollo_minor_blocked",
        };
        blockedCount += 1;
        continue;
      }

      const preSafetyBlock = await this.inspectContactSafety({
        primaryHash: preContactHash,
        extraHashes: preCandidateHashes,
        emails: [item.email],
        linkedinUrls: [item.linkedinUrl],
      });
      if (preSafetyBlock) {
        results[i] = {
          ok: false,
          dryRun: false,
          cacheHit: false,
          creditsSpent: 0,
          costCents: 0,
          person: null,
          contactHash: preContactHash,
          blockedReason: preSafetyBlock.blockedReason,
        };
        blockedCount += 1;
        continue;
      }

      const cacheKey = `apollo:match:live:${sha256Hex(lookupIdentifier)}`;
      const cached = await this.getCached(cacheKey, nowMs);
      if (cached) {
        const res = await this.enrichPerson(item);
        results[i] = res;
        totalCreditsSpent += res.creditsSpent;
        if (res.cacheHit) totalCacheHits += 1;
        if (!res.ok) blockedCount += 1;
        continue;
      }

      prevalidatedCandidates.push({
        index: i,
        item,
        preContactHash,
        preCandidateHashes,
        cacheKey,
      });
    }

    // Phase 2: acquire per-item holds with rollback if an unexpected pre-dispatch store error occurs.
    try {
      for (const candidate of prevalidatedCandidates) {
        const { index: i, item, preContactHash, preCandidateHashes, cacheKey } = candidate;
        const itemCampaign = item.campaignId ? await this.store.getCampaign(item.campaignId) : null;
        const held = await this.store.holdApolloCredit({
          campaignId: item.campaignId ?? null,
          operation: "people_match",
          lookupKey: cacheKey,
          costCents: this.centsPerCredit,
          dailyCreditCap: this.dailyCreditCap,
          monthlyCreditCap: this.monthlyCreditCap,
          allowUnarmedMockTwin: this.isUnarmedMockTwinAllowed(),
        });
        if (held.kind === "cached") {
          const res = await this.enrichPerson(item);
          results[i] = res;
          totalCreditsSpent += res.creditsSpent;
          if (res.cacheHit) totalCacheHits += 1;
          if (!res.ok) blockedCount += 1;
          continue;
        }
        if (held.kind === "blocked") {
          results[i] = {
            ok: false,
            dryRun: false,
            cacheHit: false,
            creditsSpent: 0,
            costCents: 0,
            person: null,
            contactHash: preContactHash,
            blockedReason: held.reason,
          };
          blockedCount += 1;
          continue;
        }

        pendingIndices.push(i);
        pendingDetails.push({
          ...(item.apolloPersonId ? { id: item.apolloPersonId } : {}),
          ...(item.firstName ? { first_name: item.firstName } : {}),
          ...(item.lastName ? { last_name: item.lastName } : {}),
          ...(item.organizationName ? { organization_name: item.organizationName } : {}),
          ...(item.domain ? { domain: item.domain } : {}),
          ...(item.linkedinUrl ? { linkedin_url: item.linkedinUrl } : {}),
          ...(item.email ? { email: item.email } : {}),
        });
        pendingMeta.push({
          item,
          holdId: held.id,
          appId: itemCampaign?.appId ?? "ntwrk",
          preContactHash,
          preCandidateHashes,
          cacheKey,
        });
      }
    } catch (error) {
      await Promise.allSettled(
        pendingMeta.map((meta) => this.store.settleApolloCredit(meta.holdId, 0)),
      );
      throw error;
    }

    if (pendingIndices.length === 0) {
      return {
        results: results.filter((r): r is ApolloEnrichResult => r !== null),
        totalCreditsSpent,
        totalCacheHits,
        blockedCount,
      };
    }

    const releaseAllPendingHolds = async (): Promise<void> => {
      for (const meta of pendingMeta) {
        await this.store.settleApolloCredit(meta.holdId, 0);
      }
    };

    // Per LT-MKT-11 fail-closed receipt accounting (matching requestPaidApollo), post-dispatch
    // uncertain outcomes (network timeout/throw, 5xx upstream error, or malformed 200 without
    // `matches`) intentionally retain rows in `apollo_credit_holds`: retries on the same
    // lookup_key dedupe as `apollo_enrichment_pending` and count toward `creditsHeld` against
    // daily/monthly caps across restarts until reconciled via `store.settleApolloCredit(holdId, 0 | 1)`.
    // Definitive pre-charge rejections (400/401/402/403/404/405/422/429) call `releaseAllPendingHolds()`
    // before returning so uncharged requests never leak holds.
    const failPendingBatch = (reason: string): ApolloBulkEnrichResult => {
      for (let idx = 0; idx < pendingIndices.length; idx += 1) {
        const pos = pendingIndices[idx];
        const meta = pendingMeta[idx];
        if (pos === undefined || !meta) continue;
        results[pos] = {
          ok: false,
          dryRun: false,
          cacheHit: false,
          creditsSpent: 0,
          costCents: 0,
          person: null,
          contactHash: meta.preContactHash,
          blockedReason: reason,
        };
        blockedCount += 1;
      }
      return {
        results: results.filter((r): r is ApolloEnrichResult => r !== null),
        totalCreditsSpent,
        totalCacheHits,
        blockedCount,
      };
    };

    let response: Awaited<ReturnType<ApolloEnrichmentAdapter["requestApollo"]>>;
    try {
      response = await this.requestApollo(
        "POST",
        "/people/bulk_match?reveal_personal_emails=false&reveal_phone_number=false",
        {
          details: pendingDetails,
          reveal_personal_emails: false,
          reveal_phone_number: false,
        },
        0,
      );
    } catch {
      return failPendingBatch("apollo_credit_receipt_unverified");
    }

    if (!response.ok) {
      if (response.status === 404 || response.status === 405) {
        await releaseAllPendingHolds();
        return null;
      }
      if (response.status === 429) {
        await releaseAllPendingHolds();
        return failPendingBatch("apollo_rate_limited");
      }
      if (DEFINITIVE_PRE_CHARGE_HTTP_STATUSES.has(response.status)) {
        await releaseAllPendingHolds();
        return failPendingBatch(`apollo:bulk_match:rejected_http_${response.status}`);
      }
      return failPendingBatch(`apollo:bulk_match:credit_pending_http_${response.status}`);
    }

    const matches = Array.isArray(response.json["matches"])
      ? (response.json["matches"] as Array<Record<string, unknown> | null>)
      : null;
    if (!matches) return failPendingBatch("apollo_credit_receipt_unverified");

    for (let idx = 0; idx < pendingIndices.length; idx += 1) {
      const pos = pendingIndices[idx];
      const meta = pendingMeta[idx];
      if (pos === undefined || !meta) continue;
      const rawPerson = matches[idx] ?? null;
      if (!rawPerson || typeof rawPerson !== "object") {
        await this.commitPaidApollo({
          id: meta.holdId,
          credits: 0,
          campaignId: meta.item.campaignId ?? null,
          appId: meta.appId,
          operation: "people_match",
        });
        results[pos] = {
          ok: false,
          dryRun: false,
          cacheHit: false,
          creditsSpent: 0,
          costCents: 0,
          person: null,
          contactHash: meta.preContactHash,
          blockedReason: "apollo_not_found",
        };
        blockedCount += 1;
        continue;
      }

      const receipt: PaidApolloReceipt = {
        id: meta.holdId,
        credits: 1,
        campaignId: meta.item.campaignId ?? null,
        appId: meta.appId,
        operation: "people_match",
      };

      const fullName =
        (typeof rawPerson["name"] === "string" && rawPerson["name"].trim()) ||
        `${typeof rawPerson["first_name"] === "string" ? rawPerson["first_name"] : meta.item.firstName ?? ""} ${typeof rawPerson["last_name"] === "string" ? rawPerson["last_name"] : meta.item.lastName ?? ""}`.trim() ||
        "Unknown";
      const title = typeof rawPerson["title"] === "string" ? rawPerson["title"].trim() : meta.item.title ?? null;
      const headline = typeof rawPerson["headline"] === "string" ? rawPerson["headline"].trim() : meta.item.headline ?? null;
      const rawOrg = rawPerson["organization"] && typeof rawPerson["organization"] === "object"
        ? (rawPerson["organization"] as Record<string, unknown>)
        : null;
      const organizationName =
        (typeof rawOrg?.["name"] === "string" ? rawOrg["name"].trim() : null) ??
        (typeof rawPerson["organization_name"] === "string" ? rawPerson["organization_name"].trim() : null) ??
        meta.item.organizationName ??
        null;
      const domain =
        (typeof rawOrg?.["primary_domain"] === "string" ? rawOrg["primary_domain"].trim().toLowerCase() : null) ??
        (typeof rawPerson["domain"] === "string" ? rawPerson["domain"].trim().toLowerCase() : null) ??
        meta.item.domain?.trim().toLowerCase() ??
        null;
      const linkedinUrl =
        typeof rawPerson["linkedin_url"] === "string" ? rawPerson["linkedin_url"].trim() : meta.item.linkedinUrl ?? null;
      const rawEmail = typeof rawPerson["email"] === "string" ? rawPerson["email"].trim().toLowerCase() : null;
      const emailStatus = typeof rawPerson["email_status"] === "string" ? rawPerson["email_status"].trim().toLowerCase() : null;
      const verifiedWorkEmail = isVerifiedWorkEmail(rawEmail, emailStatus);
      const workEmail = verifiedWorkEmail ? rawEmail : null;
      const finalContactHash =
        (workEmail ? keyedContactHash("email", workEmail, this.env) : null) ?? meta.preContactHash;

      totalCreditsSpent += 1;

      const bulkPostMinorCue = classifyMinorCue({
        name: fullName,
        title,
        headline,
        organizationName,
        isHighSchoolMinor: rawPerson["is_high_school_minor"] === true,
      });
      if (bulkPostMinorCue !== "none") {
        const minorHashes = Array.from(
          new Set<string>([
            finalContactHash,
            ...meta.preCandidateHashes,
            ...(linkedinUrl ? canonicalContactHashes("handle", linkedinUrl, this.env, "linkedin") : []),
            ...(rawEmail ? canonicalContactHashes("email", rawEmail, this.env) : []),
          ]),
        );
        if (bulkPostMinorCue === "personal_minor") {
          for (const h of minorHashes) {
            await this.store.recordContactSuppression({
              contactHash: h,
              reason: "apollo_post_enrich_minor_cue",
              sourceChannel: "apollo",
              isMinor: true,
            });
          }
        }
        await this.purgeContactCaches(minorHashes, meta.cacheKey);
        await this.commitPaidApollo(receipt);
        results[pos] = {
          ok: false,
          dryRun: false,
          cacheHit: false,
          creditsSpent: 1,
          costCents: this.centsPerCredit,
          person: null,
          contactHash: finalContactHash,
          blockedReason: "apollo_minor_blocked",
        };
        blockedCount += 1;
        continue;
      }

      const postSafetyBlock = await this.inspectContactSafety({
        primaryHash: finalContactHash,
        extraHashes: meta.preCandidateHashes,
        emails: [workEmail, rawEmail, meta.item.email],
        linkedinUrls: [linkedinUrl, meta.item.linkedinUrl],
        cacheKey: meta.cacheKey,
      });
      if (postSafetyBlock) {
        await this.commitPaidApollo(receipt);
        results[pos] = {
          ok: false,
          dryRun: false,
          cacheHit: false,
          creditsSpent: 1,
          costCents: this.centsPerCredit,
          person: null,
          contactHash: finalContactHash,
          blockedReason: postSafetyBlock.blockedReason,
        };
        blockedCount += 1;
        continue;
      }

      const archetypeSlug =
        classifyVipArchetypeOrNull(`${title ?? ""} ${headline ?? ""} ${organizationName ?? ""}`)?.slug ?? null;
      const person: ApolloEnrichedPerson = {
        apolloPersonId: typeof rawPerson["id"] === "string" ? rawPerson["id"] : meta.item.apolloPersonId ?? null,
        fullName,
        title,
        organizationName,
        domain,
        linkedinUrl,
        workEmail,
        emailStatus,
        verifiedWorkEmail,
        archetypeSlug,
        city: typeof rawPerson["city"] === "string" ? rawPerson["city"] : meta.item.city ?? null,
        organization: null,
      };
      const cache: EnrichmentCacheEntry = {
        cacheKey: meta.cacheKey,
        provider: "apollo",
        operation: "people_match",
        contactHash: finalContactHash,
        payload: { person },
        verifiedEmail: verifiedWorkEmail,
        creditsSpent: 1,
        fetchedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + APOLLO_ENRICH_CACHE_TTL_MS).toISOString(),
      };
      await this.commitPaidApollo(receipt, cache);
      results[pos] = {
        ok: true,
        dryRun: false,
        cacheHit: false,
        creditsSpent: 1,
        costCents: this.centsPerCredit,
        person,
        contactHash: finalContactHash,
      };
    }

    return {
      results: results.filter((r): r is ApolloEnrichResult => r !== null),
      totalCreditsSpent,
      totalCacheHits,
      blockedCount,
    };
  }

  async runApolloVipPipeline(input: ApolloVipPipelineInput): Promise<ApolloVipPipelineResult> {
    const campaign = await this.store.getCampaign(input.campaignId);
    if (!campaign) {
      throw new Error(`Campaign not found: ${input.campaignId}`);
    }
    const city = input.city ?? campaign.city;
    const maxEnrich = Math.max(0, Math.min(25, Math.round(input.maxEnrich ?? 5)));
    const minPrestigeScore = Math.max(0, Math.min(100, Math.round(input.minPrestigeScore ?? 65)));
    const live = this.isLiveMode(input.forceDryRun);

    const search = await this.searchPeople({
      city,
      campaignId: campaign.id,
      archetypeSlugs: input.archetypeSlugs,
      titles: input.titles,
      keywords: input.keywords,
      perPage: Math.min(25, Math.max(10, maxEnrich * 2)),
      forceDryRun: input.forceDryRun,
    });

    const qualified = search.candidates.filter((c) => c.prestigeScore >= minPrestigeScore);
    const items: ApolloVipPipelineCandidateResult[] = [];
    let enrichedCount = 0;
    let persistedCount = 0;
    let creditsSpent = search.creditsSpent;

    const vipEngine = new VipDiscoveryEngine({ clock: this.clock });

    for (const candidate of qualified) {
      if (enrichedCount >= maxEnrich) {
        items.push({
          prospect: null,
          searchCandidate: candidate,
          enrichResult: null,
          draftSubject: null,
          draftBody: null,
          skippedReason: "max_enrich_cap_reached",
        });
        continue;
      }

      const enrichResult = await this.enrichPerson({
        campaignId: campaign.id,
        city,
        apolloPersonId: candidate.apolloPersonId,
        firstName: candidate.firstName,
        lastName: candidate.lastName,
        organizationName: candidate.organizationName,
        domain: candidate.domain ?? undefined,
        linkedinUrl: candidate.linkedinUrl ?? undefined,
        title: candidate.title,
        prestigeScore: candidate.prestigeScore,
        forceDryRun: input.forceDryRun,
      });
      creditsSpent += enrichResult.creditsSpent;

      if (!enrichResult.ok || !enrichResult.person) {
        items.push({
          prospect: null,
          searchCandidate: candidate,
          enrichResult,
          draftSubject: null,
          draftBody: null,
          skippedReason: enrichResult.blockedReason ?? "enrichment_no_match",
        });
        continue;
      }

      enrichedCount += 1;
      const archetypeSlug =
        enrichResult.person.archetypeSlug ?? candidate.archetypeSlug ?? "startup_founder";
      const publicProof = `${enrichResult.person.title ?? candidate.title} at ${enrichResult.person.organizationName ?? candidate.organizationName}`;
      const firstName = enrichResult.person.fullName.split(/\s+/)[0] ?? enrichResult.person.fullName;
      const draft = vipEngine.buildAndValidateVipInvite({
        firstName,
        archetypeSlug,
        city,
        proofOfWork1Line: publicProof,
        senderName: "The Operator",
        offerMode: input.offerMode,
        bilateralPeerSummary: input.bilateralPeerSummary,
        sharedExactProblem: input.sharedExactProblem,
      });

      const validDraft = draft.valid;
      const verifiedEmail = enrichResult.person.verifiedWorkEmail && Boolean(enrichResult.person.workEmail);
      const prospect = await this.store.createVipProspect({
        campaignId: campaign.id,
        city,
        name: enrichResult.person.fullName,
        archetype: archetypeSlug,
        organization: enrichResult.person.organizationName,
        publicSource: "apollo_enrichment",
        sourceUrl: enrichResult.person.linkedinUrl,
        prestigeScore: candidate.prestigeScore,
        contactEmail: verifiedEmail ? enrichResult.person.workEmail : null,
        inviteDraft: validDraft ? draft.body : null,
        status: validDraft && verifiedEmail ? "drafted" : "discovered",
      });
      persistedCount += 1;

      const statusReason = !validDraft
        ? "invalid_vip_draft"
        : verifiedEmail
          ? "verified_work_email"
          : "unverified_email_fallback";
      const fallbackChannel =
        !verifiedEmail && enrichResult.person.linkedinUrl ? "linkedin_connection_note" : null;

      items.push({
        prospect,
        searchCandidate: candidate,
        enrichResult,
        draftSubject: validDraft ? draft.subject : null,
        draftBody: validDraft ? draft.body : null,
        statusReason,
        fallbackChannel,
        ...(!validDraft
          ? { skippedReason: `invalid_vip_draft:${draft.errors.join(",")}` }
          : !verifiedEmail
            ? { skippedReason: "unverified_email_fallback" }
            : {}),
      });
    }

    const usage = await this.store.getApolloCreditUsage(this.clock.now());
    return {
      ok: search.ok,
      campaignId: campaign.id,
      city,
      dryRun: !live,
      searchedCount: search.candidates.length,
      qualifiedCount: qualified.length,
      enrichedCount,
      persistedCount,
      creditsSpent,
      items,
      usage,
    };
  }
}

export function createApolloEnrichmentAdapter(
  opts: ApolloAdapterOptions,
): ApolloEnrichmentAdapter {
  return new ApolloEnrichmentAdapter(opts);
}
