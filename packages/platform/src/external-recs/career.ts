import {
  getCity,
  type ExternalRecDomain,
  type ExternalRecKind,
  type ExternalRecProviderId,
  type ExternalRecommendation,
  type RawExternalCandidate,
  type SanitizedExternalQuery,
} from "@thenetwork/core";
import { readCapped } from "../body.ts";
import {
  cleanExternalSnippet,
  looksLikeCaptchaOrBlock,
  stripInlineContacts,
  type ExternalRecFetchContext,
  type ExternalRecProvider,
  type ExternalRecProviderPacing,
  type ExternalRecProviderResult,
} from "./types.ts";

const LINKEDIN_JOBS_DEFAULT_URL = "https://api.linkedin.com/v2/jobSearch";
const HN_ALGOLIA_SEARCH_URL = "https://hn.algolia.com/api/v1/search_by_date";
const APOLLO_ORG_SEARCH_URL = "https://api.apollo.io/api/v1/organizations/search";

export interface AtsBoardConfig {
  readonly system: "greenhouse" | "lever" | "ashby";
  readonly slug: string;
  readonly companyName?: string;
}

export function filterExcludedEmployers(
  items: readonly ExternalRecommendation[],
  excludedEmployers?: readonly string[],
): ExternalRecommendation[] {
  const needles = (excludedEmployers ?? [])
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length >= 2);
  if (needles.length === 0) return [...items];
  return items.filter((item) => {
    const haystack = `${item.title} ${item.summary} ${item.venue ?? ""} ${item.url}`.toLowerCase();
    return !needles.some((needle) => haystack.includes(needle));
  });
}

function buildKeywords(query: SanitizedExternalQuery): string {
  return query.publicTags
    .map((t) => t.replace(/^(?:career|skill|industry|work)[._:/-]/i, "").replace(/[_-]+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 4)
    .join(" ");
}

function cityMatchTerms(cityId: SanitizedExternalQuery["city"]): readonly string[] {
  const spec = getCity(cityId);
  if (!spec) return [cityId];
  return [...new Set([spec.id, spec.name.toLowerCase(), spec.shortName.toLowerCase(), ...spec.aliases.map((a) => a.toLowerCase())])];
}

function matchesCityOrRemote(locationText: string, cityId: SanitizedExternalQuery["city"]): boolean {
  const lower = locationText.toLowerCase();
  if (!lower) return false;
  if (/\b(?:remote|hybrid)\b/.test(lower)) return true;
  return cityMatchTerms(cityId).some((term) => term.length >= 2 && lower.includes(term));
}

async function readCappedUtf8(res: Response, maxBytes: number): Promise<string | "too_large"> {
  const bytes = await readCapped(res, maxBytes);
  if (bytes === "too_large") {
    void res.body?.cancel().catch(() => {});
    return "too_large";
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function parseAtsBoardsFromEnv(raw: string | undefined): AtsBoardConfig[] {
  if (!raw || !raw.trim()) return [];
  const out: AtsBoardConfig[] = [];
  for (const part of raw.split(",")) {
    const [sysRaw, slugRaw] = part.split(":").map((s) => s.trim());
    if (!sysRaw || !slugRaw || !/^[a-z0-9_-]{1,64}$/i.test(slugRaw)) continue;
    if (sysRaw === "greenhouse" || sysRaw === "lever" || sysRaw === "ashby") {
      out.push({ system: sysRaw, slug: slugRaw.toLowerCase() });
    }
  }
  return out;
}

export class LinkedInJobsProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "linkedin_jobs";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["business"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "official_api_opt_in",
    cacheTtlMs: 2 * 3_600_000,
    staleWhileRevalidateMs: 6 * 3_600_000,
    providerLimitPerHour: 120,
    cityLimitPerHour: 40,
    burst: 4,
    maxConcurrency: 2,
    maxResponseBytes: 256 * 1024,
    timeoutMs: 6_000,
  };

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(env.LINKEDIN_JOBS_PARTNER_TOKEN?.trim());
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const token = ctx.env.LINKEDIN_JOBS_PARTNER_TOKEN?.trim();
    if (!token) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }
    const citySpec = getCity(query.city);
    const baseUrl = ctx.env.LINKEDIN_JOBS_API_URL?.trim() || LINKEDIN_JOBS_DEFAULT_URL;
    const url = new URL(baseUrl);
    url.searchParams.set("location", citySpec?.name ?? query.city);
    const keywords = buildKeywords(query);
    if (keywords) url.searchParams.set("keywords", keywords);
    url.searchParams.set("count", String(Math.min(query.limit, 15)));

    const fetchFn = ctx.fetchImpl ?? fetch;
    const res = await fetchFn(url.toString(), {
      method: "GET",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": ctx.userAgent,
      },
      signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
    });
    const body = await readCappedUtf8(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
    if (body === "too_large") {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
    }
    if (!res.ok || looksLikeCaptchaOrBlock(res.status, body)) {
      return {
        ok: false,
        provider: this.id,
        candidates: [],
        status: res.status,
        retryAfterHeader: res.headers.get("retry-after"),
        captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, body),
        errorReason: `http_${res.status}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "invalid_json" };
    }
    const elements = Array.isArray((parsed as { elements?: unknown }).elements)
      ? ((parsed as { elements: Array<Record<string, unknown>> }).elements)
      : [];
    const candidates: RawExternalCandidate[] = [];
    for (const row of elements) {
      const rawId = String(row.id ?? row.jobPostingId ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
      const title = stripInlineContacts(cleanExternalSnippet(row.title ?? "", 120));
      const company = stripInlineContacts(cleanExternalSnippet(row.companyName ?? row.company ?? "", 80));
      const desc = stripInlineContacts(cleanExternalSnippet(row.description ?? row.snippet ?? "", 260));
      if (!rawId || !title) continue;
      candidates.push({
        id: `linkedin-job:${rawId}`,
        provider: this.id,
        kind: "ExtJobOrGig",
        domain: "business",
        title: company ? `${title} at ${company}` : title,
        summary: desc || `${title}${company ? ` at ${company}` : ""} in ${citySpec?.name ?? query.city}`,
        url: `https://www.linkedin.com/jobs/view/${rawId}`,
        ...(company ? { venue: company } : {}),
        tags: query.publicTags,
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: res.status };
  }
}

export class PublicAtsJobsProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "public_ats";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["business"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "public_open_data",
    cacheTtlMs: 3 * 3_600_000,
    staleWhileRevalidateMs: 12 * 3_600_000,
    providerLimitPerHour: 180,
    cityLimitPerHour: 60,
    burst: 6,
    maxConcurrency: 3,
    maxResponseBytes: 512 * 1024,
    timeoutMs: 6_000,
  };

  private readonly boards: readonly AtsBoardConfig[];

  constructor(boards: readonly AtsBoardConfig[] = []) {
    this.boards = boards;
  }

  private resolveBoards(env: Record<string, string | undefined>): readonly AtsBoardConfig[] {
    if (this.boards.length > 0) return this.boards;
    return parseAtsBoardsFromEnv(env.EXTERNAL_ATS_BOARDS);
  }

  isConfigured(env: Record<string, string | undefined>): boolean {
    return this.resolveBoards(env).length > 0;
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const boards = this.resolveBoards(ctx.env);
    if (boards.length === 0) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }

    const fetchFn = ctx.fetchImpl ?? fetch;
    const candidates: RawExternalCandidate[] = [];
    let lastStatus = 200;
    for (const board of boards) {
      if (candidates.length >= query.limit) break;
      const endpoint =
        board.system === "greenhouse"
          ? `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board.slug)}/jobs`
          : board.system === "lever"
            ? `https://api.lever.co/v0/postings/${encodeURIComponent(board.slug)}?mode=json`
            : `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board.slug)}`;
      const res = await fetchFn(endpoint, {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json", "user-agent": ctx.userAgent },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
      });
      lastStatus = res.status;
      const body = await readCappedUtf8(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
      if (body === "too_large") continue;
      if (!res.ok || looksLikeCaptchaOrBlock(res.status, body)) {
        if (looksLikeCaptchaOrBlock(res.status, body)) {
          return {
            ok: false,
            provider: this.id,
            candidates: [],
            status: res.status,
            retryAfterHeader: res.headers.get("retry-after"),
            captchaOrBlockDetected: true,
            errorReason: `http_${res.status}`,
          };
        }
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        continue;
      }

      const company = board.companyName ?? board.slug;
      const rawJobs: Array<Record<string, unknown>> =
        board.system === "greenhouse"
          ? (Array.isArray((parsed as { jobs?: unknown }).jobs) ? ((parsed as { jobs: Array<Record<string, unknown>> }).jobs) : [])
          : board.system === "lever"
            ? (Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [])
            : (Array.isArray((parsed as { jobs?: unknown }).jobs) ? ((parsed as { jobs: Array<Record<string, unknown>> }).jobs) : []);

      for (const job of rawJobs) {
        const title = stripInlineContacts(cleanExternalSnippet(job.title ?? job.text ?? "", 120));
        if (!title) continue;
        const locObj = job.location as { name?: unknown } | string | undefined;
        const categories = job.categories as { location?: unknown; team?: unknown } | undefined;
        const location = cleanExternalSnippet(
          typeof locObj === "string" ? locObj : (locObj?.name ?? categories?.location ?? ""),
          100,
        );
        if (location && !matchesCityOrRemote(location, query.city)) continue;
        const rawId = String(job.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
        if (!rawId) continue;
        const canonicalUrl =
          board.system === "greenhouse"
            ? `https://boards.greenhouse.io/${encodeURIComponent(board.slug)}/jobs/${encodeURIComponent(rawId)}`
            : board.system === "lever"
              ? `https://jobs.lever.co/${encodeURIComponent(board.slug)}/${encodeURIComponent(rawId)}`
              : `https://jobs.ashbyhq.com/${encodeURIComponent(board.slug)}/${encodeURIComponent(rawId)}`;
        const summary = stripInlineContacts(
          cleanExternalSnippet(job.descriptionPlain ?? categories?.team ?? `${title} at ${company}${location ? ` (${location})` : ""}`, 240),
        );
        candidates.push({
          id: `ats:${board.system}:${board.slug}:${rawId}`,
          provider: this.id,
          kind: "ExtJobOrGig",
          domain: "business",
          title: `${title} at ${company}`,
          summary: summary || `${title} at ${company}`,
          url: canonicalUrl,
          venue: company,
          tags: query.publicTags,
          vettedAllAges: false,
          ttlMs: this.pacing.cacheTtlMs,
        });
        if (candidates.length >= query.limit) break;
      }
    }

    return { ok: true, provider: this.id, candidates, status: lastStatus };
  }
}

export class HnHiringProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "hn_hiring";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["business"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "public_open_data",
    cacheTtlMs: 6 * 3_600_000,
    staleWhileRevalidateMs: 24 * 3_600_000,
    providerLimitPerHour: 120,
    cityLimitPerHour: 30,
    burst: 4,
    maxConcurrency: 2,
    maxResponseBytes: 256 * 1024,
    timeoutMs: 6_000,
  };

  isConfigured(): boolean {
    return true;
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const citySpec = getCity(query.city);
    const terms = [citySpec?.shortName ?? query.city, "hiring", buildKeywords(query)].filter(Boolean).join(" ");
    const url = new URL(HN_ALGOLIA_SEARCH_URL);
    url.searchParams.set("tags", "comment");
    url.searchParams.set("query", terms);
    url.searchParams.set("hitsPerPage", String(Math.min(query.limit, 15)));

    const fetchFn = ctx.fetchImpl ?? fetch;
    const res = await fetchFn(url.toString(), {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json", "user-agent": ctx.userAgent },
      signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
    });
    const body = await readCappedUtf8(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
    if (body === "too_large") {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
    }
    if (!res.ok || looksLikeCaptchaOrBlock(res.status, body)) {
      return {
        ok: false,
        provider: this.id,
        candidates: [],
        status: res.status,
        retryAfterHeader: res.headers.get("retry-after"),
        captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, body),
        errorReason: `http_${res.status}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "invalid_json" };
    }
    const hits = Array.isArray((parsed as { hits?: unknown }).hits)
      ? ((parsed as { hits: Array<Record<string, unknown>> }).hits)
      : [];
    const candidates: RawExternalCandidate[] = [];
    for (const hit of hits) {
      const objectId = String(hit.objectID ?? "").replace(/[^0-9]/g, "");
      const comment = stripInlineContacts(cleanExternalSnippet(hit.comment_text ?? "", 260));
      if (!objectId || !comment) continue;
      const firstLine = comment.split("|").slice(0, 2).join(" | ").slice(0, 110).trim();
      candidates.push({
        id: `hn-hiring:${objectId}`,
        provider: this.id,
        kind: "ExtJobOrGig",
        domain: "business",
        title: firstLine || `HN Who's Hiring (${citySpec?.shortName ?? query.city})`,
        summary: comment,
        url: `https://news.ycombinator.com/item?id=${objectId}`,
        tags: query.publicTags,
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: res.status };
  }
}

export class ApolloOrgProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "apollo_org";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["business"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "official_api_opt_in",
    cacheTtlMs: 6 * 3_600_000,
    staleWhileRevalidateMs: 24 * 3_600_000,
    providerLimitPerHour: 60,
    cityLimitPerHour: 20,
    burst: 2,
    maxConcurrency: 1,
    maxResponseBytes: 256 * 1024,
    timeoutMs: 6_000,
  };

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(env.APOLLO_API_KEY?.trim());
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const apiKey = ctx.env.APOLLO_API_KEY?.trim();
    if (!apiKey) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }
    const citySpec = getCity(query.city);
    const payload = {
      organization_locations: [citySpec?.name ?? query.city],
      q_organization_keyword_tags: query.publicTags.slice(0, 4),
      per_page: Math.min(query.limit, 10),
      page: 1,
    };

    const fetchFn = ctx.fetchImpl ?? fetch;
    const res = await fetchFn(APOLLO_ORG_SEARCH_URL, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "user-agent": ctx.userAgent,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
    });
    const body = await readCappedUtf8(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
    if (body === "too_large") {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
    }
    if (!res.ok || looksLikeCaptchaOrBlock(res.status, body)) {
      return {
        ok: false,
        provider: this.id,
        candidates: [],
        status: res.status,
        retryAfterHeader: res.headers.get("retry-after"),
        captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, body),
        errorReason: `http_${res.status}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "invalid_json" };
    }
    const orgs = Array.isArray((parsed as { organizations?: unknown }).organizations)
      ? ((parsed as { organizations: Array<Record<string, unknown>> }).organizations)
      : [];
    const candidates: RawExternalCandidate[] = [];
    for (const org of orgs) {
      const id = String(org.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
      const name = stripInlineContacts(cleanExternalSnippet(org.name ?? "", 80));
      const linkedinRaw = typeof org.linkedin_url === "string" ? org.linkedin_url.trim() : "";
      if (!id || !name || !/^https:\/\/(?:www\.)?linkedin\.com\/company\/[a-z0-9._-]+\/?$/i.test(linkedinRaw)) {
        continue;
      }
      const industry = stripInlineContacts(cleanExternalSnippet(org.industry ?? "", 60));
      const desc = stripInlineContacts(cleanExternalSnippet(org.short_description ?? "", 180));
      candidates.push({
        id: `apollo-org:${id}`,
        provider: this.id,
        kind: "ExtJobOrGig",
        domain: "business",
        title: industry ? `${name} (${industry})` : name,
        summary: desc || `Public company profile in ${citySpec?.name ?? query.city}: ${name}`,
        url: linkedinRaw,
        venue: name,
        tags: query.publicTags,
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: res.status };
  }
}

export function createCareerExternalProviders(opts: { readonly atsBoards?: readonly AtsBoardConfig[] } = {}): readonly ExternalRecProvider[] {
  return [
    new LinkedInJobsProvider(),
    new PublicAtsJobsProvider(opts.atsBoards),
    new HnHiringProvider(),
    new ApolloOrgProvider(),
  ];
}
