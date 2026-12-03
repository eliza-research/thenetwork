import {
  getCity,
  type City,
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

const HN_ALGOLIA_SEARCH_URL = "https://hn.algolia.com/api/v1/search_by_date";
const ADZUNA_DEFAULT_BASE_URL = "https://api.adzuna.com";
const TASKRABBIT_DEFAULT_BASE_URL = "https://partner-api.taskrabbit.com/v1";
const THUMBTACK_DEFAULT_BASE_URL = "https://pro-api.thumbtack.com/v2";

export interface AtsBoardConfig {
  readonly system: "greenhouse" | "lever" | "ashby";
  readonly slug: string;
  readonly companyName?: string;
  readonly cities?: readonly City[];
}

/**
 * Curated high-velocity NYC, SF, and LA startup/tech ATS boards using official keyless JSON
 * endpoints (Greenhouse, Lever, Ashby). Bounded per metro so queries stay fast and focused.
 */
export const CURATED_STARTUP_ATS_BOARDS: readonly AtsBoardConfig[] = [
  // NYC-anchored & hybrid
  { system: "ashby", slug: "ramp", companyName: "Ramp", cities: ["nyc", "sf", "miami"] },
  { system: "ashby", slug: "linear", companyName: "Linear", cities: ["nyc", "sf"] },
  { system: "ashby", slug: "claylabs", companyName: "Clay", cities: ["nyc"] },
  { system: "ashby", slug: "runwayml", companyName: "Runway", cities: ["nyc"] },
  { system: "ashby", slug: "modal", companyName: "Modal", cities: ["nyc", "sf"] },
  { system: "greenhouse", slug: "datadog", companyName: "Datadog", cities: ["nyc", "sf", "chicago"] },
  { system: "greenhouse", slug: "stripe", companyName: "Stripe", cities: ["nyc", "sf", "chicago"] },
  { system: "greenhouse", slug: "figma", companyName: "Figma", cities: ["nyc", "sf"] },
  { system: "greenhouse", slug: "vercel", companyName: "Vercel", cities: ["nyc", "sf"] },
  { system: "greenhouse", slug: "huggingface", companyName: "Hugging Face", cities: ["nyc", "sf"] },
  // SF-anchored & Bay Area
  { system: "greenhouse", slug: "anthropic", companyName: "Anthropic", cities: ["sf", "nyc"] },
  { system: "ashby", slug: "openai", companyName: "OpenAI", cities: ["sf", "nyc"] },
  { system: "ashby", slug: "notion", companyName: "Notion", cities: ["sf", "nyc"] },
  { system: "ashby", slug: "perplexity", companyName: "Perplexity", cities: ["sf", "nyc"] },
  { system: "ashby", slug: "cursor", companyName: "Cursor", cities: ["sf"] },
  { system: "greenhouse", slug: "scaleai", companyName: "Scale AI", cities: ["sf", "nyc"] },
  { system: "greenhouse", slug: "brex", companyName: "Brex", cities: ["sf", "nyc"] },
  { system: "greenhouse", slug: "mercury", companyName: "Mercury", cities: ["sf", "nyc"] },
  { system: "lever", slug: "plaid", companyName: "Plaid", cities: ["sf", "nyc"] },
  // LA-anchored & SoCal
  { system: "greenhouse", slug: "andurilindustries", companyName: "Anduril", cities: ["la"] },
  { system: "greenhouse", slug: "spacex", companyName: "SpaceX", cities: ["la"] },
  { system: "greenhouse", slug: "whatnot", companyName: "Whatnot", cities: ["la", "sf", "nyc"] },
  { system: "lever", slug: "patreon", companyName: "Patreon", cities: ["la", "sf", "nyc"] },
  { system: "ashby", slug: "vanta", companyName: "Vanta", cities: ["sf", "nyc", "la"] },
  // Chicago & Miami hubs
  { system: "greenhouse", slug: "tempus", companyName: "Tempus", cities: ["chicago"] },
  { system: "greenhouse", slug: "cameo", companyName: "Cameo", cities: ["chicago", "la"] },
  { system: "ashby", slug: "replit", companyName: "Replit", cities: ["sf", "nyc", "miami"] },
];

function resolveLoopbackMockBase(env: Record<string, string | undefined>): string | null {
  const raw = (env.MARKETING_MOCK_BASE_URL ?? env.MOCK_SERVICES_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
      return raw;
    }
  } catch {
    return null;
  }
  return null;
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

function extractAshbyCompSummary(job: Record<string, unknown>): string {
  const direct = typeof job.compensationTierSummary === "string" ? job.compensationTierSummary.trim() : "";
  if (direct) return direct;
  const comp = job.compensation && typeof job.compensation === "object"
    ? (job.compensation as Record<string, unknown>)
    : undefined;
  const nested = typeof comp?.compensationTierSummary === "string" ? comp.compensationTierSummary.trim() : "";
  return nested;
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

  private resolveBoards(env: Record<string, string | undefined>, city?: City): readonly AtsBoardConfig[] {
    if (this.boards.length > 0) return this.boards;
    const fromEnv = parseAtsBoardsFromEnv(env.EXTERNAL_ATS_BOARDS);
    if (fromEnv.length > 0) return fromEnv;
    if (env.EXTERNAL_ATS_DISABLE_CURATED === "1") return [];
    if (!city) return CURATED_STARTUP_ATS_BOARDS;
    const cityMatches = CURATED_STARTUP_ATS_BOARDS.filter(b => !b.cities || b.cities.includes(city));
    return (cityMatches.length > 0 ? cityMatches : CURATED_STARTUP_ATS_BOARDS).slice(0, 8);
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
    const boards = this.resolveBoards(ctx.env, query.city);
    if (boards.length === 0) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }

    const mockBase = resolveLoopbackMockBase(ctx.env);
    const ghBase =
      ctx.env.ATS_GREENHOUSE_BASE_URL?.trim().replace(/\/+$/, "") ||
      (mockBase ? `${mockBase}/ats/greenhouse` : "https://boards-api.greenhouse.io");
    const leverBase =
      ctx.env.ATS_LEVER_BASE_URL?.trim().replace(/\/+$/, "") ||
      (mockBase ? `${mockBase}/ats/lever` : "https://api.lever.co");
    const ashbyBase =
      ctx.env.ATS_ASHBY_BASE_URL?.trim().replace(/\/+$/, "") ||
      (mockBase ? `${mockBase}/ats/ashby` : "https://api.ashbyhq.com");

    const fetchFn = ctx.fetchImpl ?? fetch;
    const candidates: RawExternalCandidate[] = [];
    let lastStatus = 200;
    for (const board of boards) {
      if (candidates.length >= query.limit) break;
      const endpoint =
        board.system === "greenhouse"
          ? `${ghBase}/v1/boards/${encodeURIComponent(board.slug)}/jobs`
          : board.system === "lever"
            ? `${leverBase}/v0/postings/${encodeURIComponent(board.slug)}?mode=json`
            : `${ashbyBase}/posting-api/job-board/${encodeURIComponent(board.slug)}?includeCompensation=true`;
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
        const compSummary = board.system === "ashby" ? extractAshbyCompSummary(job) : "";
        const baseSummary = stripInlineContacts(
          cleanExternalSnippet(job.descriptionPlain ?? categories?.team ?? `${title} at ${company}${location ? ` (${location})` : ""}`, 200),
        );
        const summary = compSummary
          ? stripInlineContacts(cleanExternalSnippet(`${baseSummary} — ${compSummary}`, 240))
          : (baseSummary || `${title} at ${company}`);
        candidates.push({
          id: `ats:${board.system}:${board.slug}:${rawId}`,
          provider: this.id,
          kind: "ExtJobOrGig",
          domain: "business",
          title: `${title} at ${company}`,
          summary,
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

/**
 * Agentic macro job search provider combining:
 * 1. Official / Twin Indeed JSON-RPC 2.0 MCP Server (`INDEED_MCP_URL` or `${mock}/mcp/jobs`)
 * 2. Official Adzuna US Jobs REST API fallback (`ADZUNA_APP_ID` + `ADZUNA_APP_KEY`)
 * Strictly 18+ adults only, zero PII egress, streaming response caps.
 */
export class IndeedMcpJobsProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "indeed_mcp";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["business"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "official_api_opt_in",
    cacheTtlMs: 3 * 3_600_000,
    staleWhileRevalidateMs: 12 * 3_600_000,
    providerLimitPerHour: 120,
    cityLimitPerHour: 40,
    burst: 4,
    maxConcurrency: 2,
    maxResponseBytes: 512 * 1024,
    timeoutMs: 6_000,
  };

  private resolveMcpUrl(env: Record<string, string | undefined>): string | null {
    const explicit = env.INDEED_MCP_URL?.trim();
    if (explicit) return explicit;
    const mockBase = resolveLoopbackMockBase(env);
    return mockBase ? `${mockBase}/mcp/jobs` : null;
  }

  private hasAdzuna(env: Record<string, string | undefined>): boolean {
    return Boolean(env.ADZUNA_APP_ID?.trim() && env.ADZUNA_APP_KEY?.trim());
  }

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(this.resolveMcpUrl(env) || this.hasAdzuna(env));
  }

  private async fetchFromMcp(
    mcpUrl: string,
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    const citySpec = getCity(query.city);
    const keywords = buildKeywords(query);
    const fetchFn = ctx.fetchImpl ?? fetch;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": ctx.userAgent,
    };
    const token = ctx.env.INDEED_MCP_TOKEN?.trim();
    if (token) headers.authorization = `Bearer ${token}`;

    const res = await fetchFn(mcpUrl, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "search-1",
        method: "tools/call",
        params: {
          name: "search_jobs",
          arguments: {
            city: citySpec?.name ?? query.city,
            keywords: keywords || "operations",
            limit: Math.min(query.limit, 15),
          },
        },
      }),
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
        errorReason: `indeed_mcp_http_${res.status}`,
      };
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "invalid_json" };
    }

    const resultObj = parsed.result && typeof parsed.result === "object"
      ? (parsed.result as Record<string, unknown>)
      : parsed;
    let rawJobs: Array<Record<string, unknown>> = [];
    if (Array.isArray(resultObj.jobs)) {
      rawJobs = resultObj.jobs as Array<Record<string, unknown>>;
    } else if (Array.isArray(resultObj.content)) {
      for (const part of resultObj.content as Array<Record<string, unknown>>) {
        if (typeof part.text !== "string") continue;
        try {
          const inner = JSON.parse(part.text) as { jobs?: unknown } | unknown[];
          if (Array.isArray(inner)) {
            rawJobs = inner as Array<Record<string, unknown>>;
            break;
          }
          if (inner && typeof inner === "object" && Array.isArray((inner as { jobs?: unknown }).jobs)) {
            rawJobs = (inner as { jobs: Array<Record<string, unknown>> }).jobs;
            break;
          }
        } catch {
          // Ignore non-JSON text block.
        }
      }
    }

    const candidates: RawExternalCandidate[] = [];
    for (const row of rawJobs) {
      const rawId = String(row.id ?? row.jobKey ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
      const title = stripInlineContacts(cleanExternalSnippet(row.title ?? "", 120));
      const company = stripInlineContacts(cleanExternalSnippet(row.company ?? row.companyName ?? "", 80));
      const desc = stripInlineContacts(cleanExternalSnippet(row.summary ?? row.description ?? "", 220));
      const comp = stripInlineContacts(cleanExternalSnippet(row.compensation ?? row.salary ?? "", 60));
      const rawUrl = typeof row.url === "string" ? row.url.trim() : "";
      const canonicalUrl = rawUrl || (rawId ? `https://www.indeed.com/viewjob?jk=${encodeURIComponent(rawId)}` : "");
      if (!rawId || !title || !canonicalUrl) continue;
      const summary = comp
        ? `${desc || `${title}${company ? ` at ${company}` : ""}`} (${comp})`
        : (desc || `${title}${company ? ` at ${company}` : ""} in ${citySpec?.name ?? query.city}`);
      candidates.push({
        id: `indeed-mcp:${rawId}`,
        provider: this.id,
        kind: "ExtJobOrGig",
        domain: "business",
        title: company ? `${title} at ${company}` : title,
        summary: summary.slice(0, 240),
        url: canonicalUrl,
        ...(company ? { venue: company } : {}),
        tags: [...new Set([...query.publicTags, "indeed"])],
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: res.status };
  }

  private async fetchFromAdzuna(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    const appId = ctx.env.ADZUNA_APP_ID?.trim();
    const appKey = ctx.env.ADZUNA_APP_KEY?.trim();
    if (!appId || !appKey) {
      return { ok: false, provider: "adzuna", candidates: [], status: 0, errorReason: "adzuna_not_configured" };
    }
    const citySpec = getCity(query.city);
    const mockBase = resolveLoopbackMockBase(ctx.env);
    const baseUrl =
      ctx.env.ADZUNA_API_BASE_URL?.trim().replace(/\/+$/, "") ||
      (mockBase ? `${mockBase}/jobs/adzuna` : ADZUNA_DEFAULT_BASE_URL);
    const url = new URL(`${baseUrl}/v1/api/jobs/us/search/1`);
    url.searchParams.set("app_id", appId);
    url.searchParams.set("app_key", appKey);
    url.searchParams.set("where", citySpec?.name ?? query.city);
    const keywords = buildKeywords(query);
    if (keywords) url.searchParams.set("what", keywords);
    url.searchParams.set("results_per_page", String(Math.min(query.limit, 15)));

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
        errorReason: `adzuna_http_${res.status}`,
      };
    }

    let parsed: { results?: Array<Record<string, unknown>> };
    try {
      parsed = JSON.parse(body) as { results?: Array<Record<string, unknown>> };
    } catch {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "invalid_json" };
    }

    const candidates: RawExternalCandidate[] = [];
    for (const row of parsed.results ?? []) {
      const rawId = String(row.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
      const title = stripInlineContacts(cleanExternalSnippet(row.title ?? "", 120));
      const companyObj = row.company && typeof row.company === "object" ? (row.company as Record<string, unknown>) : undefined;
      const company = stripInlineContacts(cleanExternalSnippet(companyObj?.display_name ?? row.company ?? "", 80));
      const desc = stripInlineContacts(cleanExternalSnippet(row.description ?? "", 240));
      const canonicalUrl = rawId ? `https://www.adzuna.com/details/${encodeURIComponent(rawId)}` : "";
      if (!rawId || !title || !canonicalUrl) continue;
      candidates.push({
        id: `adzuna:${rawId}`,
        provider: "adzuna",
        kind: "ExtJobOrGig",
        domain: "business",
        title: company ? `${title} at ${company}` : title,
        summary: desc || `${title}${company ? ` at ${company}` : ""} in ${citySpec?.name ?? query.city}`,
        url: canonicalUrl,
        ...(company ? { venue: company } : {}),
        tags: [...new Set([...query.publicTags, "adzuna"])],
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: res.status };
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const mcpUrl = this.resolveMcpUrl(ctx.env);
    const hasAdzuna = this.hasAdzuna(ctx.env);
    if (!mcpUrl && !hasAdzuna) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }

    if (mcpUrl) {
      const mcpRes = await this.fetchFromMcp(mcpUrl, query, ctx);
      if (mcpRes.captchaOrBlockDetected) return mcpRes;
      if (mcpRes.ok && mcpRes.candidates.length > 0) return mcpRes;
      if (!hasAdzuna) return mcpRes;
    }

    return this.fetchFromAdzuna(query, ctx);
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
    const mockBase = resolveLoopbackMockBase(ctx.env);
    const baseUrl =
      ctx.env.HN_ALGOLIA_BASE_URL?.trim() ||
      (mockBase ? `${mockBase}/discovery/hn` : HN_ALGOLIA_SEARCH_URL);
    const url = new URL(baseUrl);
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

/**
 * Partner-API-backed local gigs & services provider for TaskRabbit and Thumbtack.
 * Supports configurable base URLs (`TASKRABBIT_API_BASE_URL`, `THUMBTACK_API_BASE_URL`,
 * or loopback `MARKETING_MOCK_BASE_URL`) for offline Digital Twin verification.
 */
export class TaskRabbitThumbtackGigProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "taskrabbit_thumbtack";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["business", "exchange"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig", "ExtClassifiedExchange"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "official_api_opt_in",
    cacheTtlMs: 3 * 3_600_000,
    staleWhileRevalidateMs: 12 * 3_600_000,
    providerLimitPerHour: 100,
    cityLimitPerHour: 30,
    burst: 3,
    maxConcurrency: 2,
    maxResponseBytes: 256 * 1024,
    timeoutMs: 6_000,
  };

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(
      env.TASKRABBIT_API_TOKEN?.trim() ||
      env.THUMBTACK_API_TOKEN?.trim() ||
      env.TASKRABBIT_API_BASE_URL?.trim() ||
      env.THUMBTACK_API_BASE_URL?.trim() ||
      resolveLoopbackMockBase(env),
    );
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    if (query.audienceCeiling === "AudienceAllAges") {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "local_gigs_adults_only" };
    }
    if (query.kind === "ExtClassifiedExchange" && query.category && query.category !== "services") {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }

    const mockBase = resolveLoopbackMockBase(ctx.env);
    const trToken = ctx.env.TASKRABBIT_API_TOKEN?.trim();
    const ttToken = ctx.env.THUMBTACK_API_TOKEN?.trim();
    const trBase =
      ctx.env.TASKRABBIT_API_BASE_URL?.trim().replace(/\/+$/, "") ||
      (mockBase ? `${mockBase}/exchange/taskrabbit/v1` : trToken ? TASKRABBIT_DEFAULT_BASE_URL : null);
    const ttBase =
      ctx.env.THUMBTACK_API_BASE_URL?.trim().replace(/\/+$/, "") ||
      (mockBase ? `${mockBase}/exchange/thumbtack/v1` : ttToken ? THUMBTACK_DEFAULT_BASE_URL : null);

    if (!trBase && !ttBase) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }

    const citySpec = getCity(query.city);
    const keywords = buildKeywords(query) || "handyman";
    const fetchFn = ctx.fetchImpl ?? fetch;
    const candidates: RawExternalCandidate[] = [];
    let lastStatus = 200;

    if (trBase && candidates.length < query.limit) {
      const trUrl = new URL(`${trBase}/taskers`);
      trUrl.searchParams.set("city", query.city);
      trUrl.searchParams.set("skill", keywords);
      const res = await fetchFn(trUrl.toString(), {
        method: "GET",
        redirect: "error",
        headers: {
          accept: "application/json",
          ...(trToken ? { authorization: `Bearer ${trToken}` } : {}),
          "user-agent": ctx.userAgent,
        },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
      });
      lastStatus = res.status;
      const body = await readCappedUtf8(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
      if (body !== "too_large") {
        if (looksLikeCaptchaOrBlock(res.status, body)) {
          return {
            ok: false,
            provider: this.id,
            candidates: [],
            status: res.status,
            retryAfterHeader: res.headers.get("retry-after"),
            captchaOrBlockDetected: true,
            errorReason: `taskrabbit_http_${res.status}`,
          };
        }
        if (res.ok) {
          try {
            const parsed = JSON.parse(body) as { taskers?: Array<Record<string, unknown>>; services?: Array<Record<string, unknown>> };
            for (const row of parsed.taskers ?? parsed.services ?? []) {
              const rawId = String(row.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
              const title = stripInlineContacts(cleanExternalSnippet(row.title ?? row.name ?? row.service ?? "", 120));
              const desc = stripInlineContacts(cleanExternalSnippet(row.summary ?? row.description ?? "", 220));
              const slug = String(row.slug ?? "featured-tasks").replace(/[^a-z0-9-]/gi, "");
              const hourlyCents = typeof row.hourlyRateCents === "number" && Number.isFinite(row.hourlyRateCents)
                ? Math.round(row.hourlyRateCents)
                : undefined;
              if (!rawId || !title) continue;
              candidates.push({
                id: `taskrabbit:${query.city}:${rawId}`,
                provider: this.id,
                kind: query.kind,
                domain: query.domain,
                category: query.kind === "ExtClassifiedExchange" ? "services" : "gigs",
                title,
                summary: desc || `TaskRabbit verified local service in ${citySpec?.name ?? query.city}`,
                url: `https://www.taskrabbit.com/services/${slug || "featured-tasks"}`,
                ...(hourlyCents !== undefined ? { priceCents: hourlyCents } : {}),
                tags: [...new Set([...query.publicTags, "taskrabbit", "services"])],
                vettedAllAges: false,
                ttlMs: this.pacing.cacheTtlMs,
              });
              if (candidates.length >= query.limit) break;
            }
          } catch {
            // Ignore malformed JSON.
          }
        }
      }
    }

    if (ttBase && candidates.length < query.limit) {
      const ttUrl = new URL(`${ttBase}/pros`);
      ttUrl.searchParams.set("city", query.city);
      ttUrl.searchParams.set("category", keywords);
      const res = await fetchFn(ttUrl.toString(), {
        method: "GET",
        redirect: "error",
        headers: {
          accept: "application/json",
          ...(ttToken ? { authorization: `Bearer ${ttToken}` } : {}),
          "user-agent": ctx.userAgent,
        },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
      });
      lastStatus = res.status;
      const body = await readCappedUtf8(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
      if (body !== "too_large") {
        if (looksLikeCaptchaOrBlock(res.status, body)) {
          return {
            ok: false,
            provider: this.id,
            candidates: [],
            status: res.status,
            retryAfterHeader: res.headers.get("retry-after"),
            captchaOrBlockDetected: true,
            errorReason: `thumbtack_http_${res.status}`,
          };
        }
        if (res.ok) {
          try {
            const parsed = JSON.parse(body) as { pros?: Array<Record<string, unknown>> };
            for (const row of parsed.pros ?? []) {
              const rawId = String(row.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
              const title = stripInlineContacts(cleanExternalSnippet(row.title ?? row.businessName ?? row.name ?? "", 120));
              const desc = stripInlineContacts(cleanExternalSnippet(row.summary ?? row.description ?? "", 220));
              const slug = String(row.categorySlug ?? "handyman").replace(/[^a-z0-9-]/gi, "");
              const quoteCents = typeof row.estimateCents === "number" && Number.isFinite(row.estimateCents)
                ? Math.round(row.estimateCents)
                : undefined;
              if (!rawId || !title) continue;
              candidates.push({
                id: `thumbtack:${query.city}:${rawId}`,
                provider: this.id,
                kind: query.kind,
                domain: query.domain,
                category: query.kind === "ExtClassifiedExchange" ? "services" : "gigs",
                title,
                summary: desc || `Thumbtack vetted local pro in ${citySpec?.name ?? query.city}`,
                url: `https://www.thumbtack.com/k/${slug || "handyman"}/near-me/`,
                ...(quoteCents !== undefined ? { priceCents: quoteCents } : {}),
                tags: [...new Set([...query.publicTags, "thumbtack", "services"])],
                vettedAllAges: false,
                ttlMs: this.pacing.cacheTtlMs,
              });
              if (candidates.length >= query.limit) break;
            }
          } catch {
            // Ignore malformed JSON.
          }
        }
      }
    }

    return { ok: true, provider: this.id, candidates, status: lastStatus };
  }
}

export function createCareerExternalProviders(
  opts: { readonly atsBoards?: readonly AtsBoardConfig[] } = {},
): readonly ExternalRecProvider[] {
  return [
    new PublicAtsJobsProvider(opts.atsBoards),
    new IndeedMcpJobsProvider(),
    new HnHiringProvider(),
    new TaskRabbitThumbtackGigProvider(),
  ];
}
