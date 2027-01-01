import {
  DAY,
  devLoopbackUrl,
  extractTagsDeterministic,
  getCity,
  resolveDevLoopbackUrl,
  resolvePublicHttpsUrl,
  tagSubsumes,
  validateExternalUrl,
  type City,
  type ExternalRecDomain,
  type ExternalRecKind,
  type ExternalRecProviderId,
  type ExternalRecommendation,
  type RawExternalCandidate,
  type SanitizedExternalQuery,
} from "@thenetwork/core";
import { readCapped } from "@thenetwork/core/body";
import {
  cleanExternalSnippet,
  looksLikeCaptchaOrBlock,
  stripInlineContacts,
  type ExternalRecFetchContext,
  type ExternalRecFetchFn,
  type ExternalRecProvider,
  type ExternalRecProviderPacing,
  type ExternalRecProviderResult,
} from "./types.ts";

const HN_ALGOLIA_SEARCH_URL = "https://hn.algolia.com/api/v1/search_by_date";
const ADZUNA_DEFAULT_BASE_URL = "https://api.adzuna.com";
const RENTAHUMAN_DEFAULT_MCP_URL = "https://rentahuman.ai/api/mcp";
const UPWORK_DEFAULT_GRAPHQL_URL = "https://api.upwork.com/graphql";
const TASKRABBIT_DEFAULT_BASE_URL = "https://partner-api.taskrabbit.com/v1";
const THUMBTACK_DEFAULT_BASE_URL = "https://pro-api.thumbtack.com/v2";

function parseMcpStreamableBody(res: Response, body: string): Record<string, unknown> | undefined {
  const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
  const trimmed = body.trim();
  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    let lastObj: Record<string, unknown> | undefined;
    let dataLines: string[] = [];
    const flush = () => {
      if (dataLines.length === 0) return;
      const joined = dataLines.join("\n").trim();
      dataLines = [];
      if (!joined || joined === "[DONE]") return;
      try {
        const parsed = JSON.parse(joined) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          lastObj = parsed as Record<string, unknown>;
        }
      } catch {
        // ignore non-JSON SSE event
      }
    };
    for (const line of body.split(/\r?\n/)) {
      if (!line.trim()) {
        flush();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    flush();
    return lastObj;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function initializeMcpSession(
  fetchFn: ExternalRecFetchFn,
  endpoint: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<string | undefined> {
  try {
    const initRes = await fetchFn(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "init-1",
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "thenetwork", version: "1.0.0" },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const sessionId = initRes.headers.get("mcp-session-id")?.trim() || undefined;
    await initRes.body?.cancel().catch(() => {});
    if (initRes.ok && sessionId) {
      await fetchFn(endpoint, {
        method: "POST",
        redirect: "error",
        headers: { ...headers, "content-type": "application/json", "mcp-session-id": sessionId },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        signal: AbortSignal.timeout(timeoutMs),
      })
        .then(r => r.body?.cancel().catch(() => {}))
        .catch(() => {});
    }
    return sessionId;
  } catch {
    return undefined;
  }
}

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
  return devLoopbackUrl(env.MOCK_SERVICES_URL, env) ?? null;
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
  return cityMatchTerms(cityId).some(
    (term) => term.length >= 2 && new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower),
  );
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

const CAREER_ROLE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:ml\s+engineer|machine\s+learning|pytorch|tensorflow|deep\s+learning|llm|ai\s+engineer)\b/i, "skill:ml_engineering"],
  [/\b(?:backend|back[- ]?end|postgres|postgresql|sql|api\s+engineer|microservices)\b/i, "skill:backend_postgres"],
  [/\b(?:frontend|front[- ]?end|react|typescript|next\.?js|javascript|web\s+engineer)\b/i, "skill:frontend_react"],
  [/\b(?:distributed\s+systems|systems\s+engineer|infrastructure|kubernetes|rust|golang|c\+\+)\b/i, "skill:systems_engineer"],
  [/\b(?:software\s+engineer|product\s+engineer|full[- ]?stack|staff\s+engineer|senior\s+engineer|swe|platform\s+engineer)\b/i, "skill:software_eng"],
  [/\b(?:founding\s+engineer)\b/i, "job_type:founding_engineer"],
  [/\b(?:engineering|engineer|developer)\b/i, "job_type:engineering"],
  [/\b(?:product\s+manager|product\s+management|group\s+pm)\b/i, "job_type:product_management"],
  [/\b(?:product\s+designer|ux\s+designer|ui\/ux|design\s+systems|figma)\b/i, "skill:design"],
  [/\b(?:operations|ops\s+lead|chief\s+of\s+staff)\b/i, "job_type:operations"],
  [/\b(?:account\s+executive|sales|gtm|go[- ]to[- ]market|business\s+development)\b/i, "job_type:sales_gtm"],
  [/\b(?:finance|controller|accountant|fp&a)\b/i, "job_type:finance"],
  [/\b(?:hardware\s+engineer|embedded|firmware|robotics)\b/i, "skill:hardware_eng"],
  [/\b(?:furniture\s+assembly|wall\s+mounting|ikea)\b/i, "service_type:furniture_assembly"],
  [/\b(?:moving|movers|packing)\b/i, "service_type:moving_help"],
  [/\b(?:electrician|electrical|lighting)\b/i, "service_type:electrical"],
  [/\b(?:plumber|plumbing)\b/i, "service_type:plumbing"],
  [/\b(?:handyman|repairs?)\b/i, "service_type:handyman"],
  [/\b(?:cleaning|housekeeping)\b/i, "service_type:house_cleaning"],
  [/\b(?:remote)\b/i, "work_mode:remote"],
  [/\b(?:hybrid)\b/i, "work_mode:hybrid"],
];

const MAX_EXTERNAL_GIG_PRICE_CENTS = 5_000_000;
const HN_MAX_RECENCY_MS = 45 * DAY;
const HN_HIRING_STORY_RE = /\b(?:who\s+is\s+hiring|who'?s\s+hiring|freelancer|seeking\s+freelancer)\b/i;
const HN_HIRING_COMMENT_RE = /\b(?:hiring|engineer|developer|designer|manager|remote|onsite|hybrid|full[- ]?time|salary|role|position|apply)\b/i;

function listingText(raw: unknown): string {
  return stripInlineContacts(cleanExternalSnippet(raw, 8192));
}

export function extractCareerTags(
  parts: readonly (string | undefined)[],
  fallbackTag: string,
  lane: "Hire" | "Gig" = "Hire",
): string[] {
  const text = parts
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .join(" ");
  const out = new Set<string>();
  if (text) {
    for (const rec of extractTagsDeterministic(text, { lane, isMinor: false, maxTags: 8 }).tags) {
      if (rec.polarity !== "avoids") out.add(rec.tagId);
    }
    for (const [pattern, tagId] of CAREER_ROLE_PATTERNS) {
      if (pattern.test(text)) out.add(tagId);
    }
  }
  if (out.size > 0) return [...out];
  const cleanFallback = fallbackTag.trim().toLowerCase();
  return cleanFallback ? [cleanFallback] : [];
}

function parseDollarToken(raw: string, suffix: string | undefined): number | undefined {
  const num = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return suffix === "m" ? num * 1_000_000 : suffix === "k" ? num * 1000 : num;
}

function compensationUnit(unit: string | undefined): string {
  const u = (unit ?? "").toLowerCase().replace(/\s+/g, " ");
  if (u === "hr" || u === "hourly") return "hour";
  if (u === "daily") return "day";
  if (u === "wk" || u === "weekly") return "week";
  if (/^(?:bi[- ]?weekly|(?:every )?(?:two|2) weeks)$/.test(u)) return "biweekly";
  if (u === "mo" || u === "monthly") return "month";
  if (u === "yr" || u === "yearly" || u === "annually" || u === "annum") return "year";
  return u;
}

const COMP_ADVERB = String.raw`(?:hourly|daily|weekly|bi[- ]?weekly|monthly|yearly|annually|every\s+(?:two|2)\s+weeks)`;
const COMP_UNIT_NAME = String.raw`hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month|yr|year|annum|${COMP_ADVERB}`;
const COMP_NON_USD_CODE = String.raw`CAD|AUD|SGD|NZD|HKD|MXN|BRL|TWD|ARS|CLP|COP|UYU|JMD|TTD|DOP|XCD|EUR|GBP|CHF|JPY|INR|CNY|RMB|KRW|SEK|NOK|DKK|PLN|CZK|ILS|AED|ZAR`;
const COMP_CURRENCY_CODE = String.raw`USD|${COMP_NON_USD_CODE}`;
const COMP_PREFIX_CODE = String.raw`USD?|AU|NZ|SG|HK|MX|NT|${COMP_NON_USD_CODE}`;
const COMP_LABEL = String.raw`(?<label>\b(?:salary|compensation|budget|payout|reward|pay)(?:\s*:\s*|\s+|(?=\$)))`;
const COMP_LINE_SPACE = String.raw`[^\S\r\n\u2028\u2029]`;

function compPrefixPattern(slot: "1" | "2"): string {
  const code = slot === "2" ? String.raw`${COMP_PREFIX_CODE}|CA(?!:)` : COMP_PREFIX_CODE;
  return String.raw`(?:(?<![A-Za-z])(?<p${slot}a>[A-Za-z]{1,3})\$|\b(?<p${slot}s>${code})(?::${COMP_LINE_SPACE}*|${COMP_LINE_SPACE}+)\$|\$)`;
}

function compTrailingCurrencyPattern(slot: "1" | "2", pos: "a" | "b"): string {
  return String.raw`(?:${COMP_LINE_SPACE}*\(\s*(?<c${slot}p${pos}>${COMP_CURRENCY_CODE})\s*\)|${COMP_LINE_SPACE}*(?<![A-Za-z])(?<c${slot}b${pos}>${COMP_CURRENCY_CODE})\b(?!${COMP_LINE_SPACE}*[:$]))?`;
}

function compAmountPattern(slot: "1" | "2"): string {
  const unit = String.raw`(?:(?:\s*\/\s*|\s+(?:per|an?)\s+|\s+(?=${COMP_ADVERB}\b))(?<u${slot}>${COMP_UNIT_NAME})\b)?`;
  return String.raw`\s*(?<n${slot}>[\d,]+(?:\.\d+)?)(?:\s*(?<k${slot}>[km])(?![a-z]))?${compTrailingCurrencyPattern(slot, "a")}${unit}${compTrailingCurrencyPattern(slot, "b")}`;
}

const COMP_TOKEN = new RegExp(
  String.raw`(?:${COMP_LABEL})?${compPrefixPattern("1")}${compAmountPattern("1")}(?:\s*(?:-|–|—|to)\s*(?:${compPrefixPattern("2")})?${compAmountPattern("2")})?`,
  "gi",
);

function isUsdCurrencyTag(tag: string | undefined): boolean {
  return !tag || /^usd?$/i.test(tag);
}

function monthlyCompCents(dollars: number, unit: string, impliedAnnual: boolean): number {
  if (unit === "week") return Math.round((dollars * 100 * 52) / 12);
  if (unit === "biweekly") return Math.round((dollars * 100 * 26) / 12);
  const isAnnual = unit === "year"
    || (unit !== "hour" && unit !== "day" && unit !== "month" && impliedAnnual);
  return isAnnual ? Math.round((dollars * 100) / 12) : Math.round(dollars * 100);
}

export function parseCompensationCents(text: string): number | undefined {
  if (!text.trim()) return undefined;
  let labeledMatch: RegExpExecArray | undefined;
  let rangeMatch: RegExpExecArray | undefined;
  let singleMatch: RegExpExecArray | undefined;
  for (const match of text.matchAll(COMP_TOKEN)) {
    const g = match.groups!;
    if (
      !isUsdCurrencyTag(g.p1a) || !isUsdCurrencyTag(g.p1s)
      || !isUsdCurrencyTag(g.c1pa) || !isUsdCurrencyTag(g.c1ba)
      || !isUsdCurrencyTag(g.c1pb) || !isUsdCurrencyTag(g.c1bb)
      || !isUsdCurrencyTag(g.p2a) || !isUsdCurrencyTag(g.p2s)
      || !isUsdCurrencyTag(g.c2pa) || !isUsdCurrencyTag(g.c2ba)
      || !isUsdCurrencyTag(g.c2pb) || !isUsdCurrencyTag(g.c2bb)
    ) {
      continue;
    }
    if (g.label) {
      labeledMatch ??= match;
      break;
    }
    if (g.n2) {
      rangeMatch ??= match;
    } else {
      singleMatch ??= match;
    }
  }
  const chosen = labeledMatch ?? rangeMatch ?? singleMatch;
  if (!chosen) return undefined;
  const g = chosen.groups!;
  let midpointDollars: number | undefined;
  let unit = "";
  let impliedK = false;
  if (g.n2) {
    const suffix2 = g.k2?.toLowerCase();
    const suffix1 = g.k1?.toLowerCase() ?? (suffix2 && !g.n1!.includes(",") && Number(g.n1) < 1000 ? suffix2 : undefined);
    const low = parseDollarToken(g.n1!, suffix1);
    const high = parseDollarToken(g.n2!, suffix2);
    const firstUnit = compensationUnit(g.u1);
    const secondUnit = compensationUnit(g.u2);
    if (low !== undefined && high !== undefined && high >= low && (!firstUnit || !secondUnit || firstUnit === secondUnit)) {
      midpointDollars = (low + high) / 2;
      unit = secondUnit || firstUnit;
      impliedK = Boolean(suffix1 || suffix2);
    }
  } else {
    const suffix = g.k1?.toLowerCase();
    const val = parseDollarToken(g.n1!, suffix);
    if (val !== undefined) {
      midpointDollars = val;
      unit = compensationUnit(g.u1);
      impliedK = Boolean(suffix);
    }
  }
  if (midpointDollars === undefined || midpointDollars <= 0) return undefined;
  const rawCents = monthlyCompCents(midpointDollars, unit, impliedK || midpointDollars >= 30_000);
  if (!Number.isFinite(rawCents) || rawCents <= 0 || rawCents > MAX_EXTERNAL_GIG_PRICE_CENTS) return undefined;
  return rawCents;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 100_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function extractDepartmentName(job: Record<string, unknown>, categories?: { team?: unknown; department?: unknown }): string {
  if (typeof job.department === "string" && job.department.trim()) return job.department.trim();
  if (typeof job.team === "string" && job.team.trim()) return job.team.trim();
  if (Array.isArray(job.departments) && job.departments.length > 0) {
    const first = job.departments[0] as { name?: unknown } | string | undefined;
    if (typeof first === "string" && first.trim()) return first.trim();
    if (first && typeof first === "object" && typeof first.name === "string" && first.name.trim()) return first.name.trim();
  }
  if (typeof categories?.department === "string" && categories.department.trim()) return categories.department.trim();
  if (typeof categories?.team === "string" && categories.team.trim()) return categories.team.trim();
  return "";
}

function structuredCompCents(midDollars: number, interval: string): number {
  const unit = /bi[-_ ]?week|(?:^|[^a-z0-9])(?:two|2)[-_ ]*(?:weeks?|w)(?:[^a-z]|$)/.test(interval) ? "biweekly"
    : /week|(?:^|[^a-z])1w(?:[^a-z]|$)/.test(interval) ? "week"
    : /month|(?:^|[^a-z])1m(?:[^a-z]|$)/.test(interval) ? "month"
    : /hour|(?:^|[^a-z])1h(?:[^a-z]|$)/.test(interval) ? "hour"
    : /day|(?:^|[^a-z])1d(?:[^a-z]|$)/.test(interval) ? "day"
    : /year|(?:^|[^a-z])1y(?:[^a-z]|$)/.test(interval) ? "year"
    : "";
  return monthlyCompCents(midDollars, unit, midDollars >= 30_000);
}

function extractAshbyCompCents(job: Record<string, unknown>, compSummary: string, bodyText: string): number | undefined {
  const fromSummary = parseCompensationCents(compSummary);
  if (fromSummary !== undefined) return fromSummary;
  const comp = job.compensation && typeof job.compensation === "object"
    ? (job.compensation as Record<string, unknown>)
    : undefined;
  const components = Array.isArray(comp?.summaryComponents)
    ? (comp.summaryComponents as Array<Record<string, unknown>>)
    : [];
  for (const item of components) {
    const compType = typeof item.compensationType === "string" ? item.compensationType.trim().toLowerCase() : "";
    if (compType && compType !== "salary") continue;
    const currency = typeof item.currencyCode === "string" ? item.currencyCode.trim().toUpperCase() : "";
    if (currency && currency !== "USD") continue;
    const interval = typeof item.interval === "string" ? item.interval.trim().toLowerCase() : "";
    if (interval === "none") continue;
    const minVal = typeof item.minValue === "number" && Number.isFinite(item.minValue) ? item.minValue : undefined;
    const maxVal = typeof item.maxValue === "number" && Number.isFinite(item.maxValue) ? item.maxValue : undefined;
    if (minVal === undefined && maxVal === undefined) continue;
    const mid = minVal !== undefined && maxVal !== undefined ? (minVal + maxVal) / 2 : (minVal ?? maxVal)!;
    const cents = structuredCompCents(mid, interval);
    if (cents > 0 && cents <= MAX_EXTERNAL_GIG_PRICE_CENTS) return cents;
  }
  return parseCompensationCents(bodyText);
}

function extractLeverSalaryCents(job: Record<string, unknown>, bodyText: string): number | undefined {
  const sr = job.salaryRange && typeof job.salaryRange === "object"
    ? (job.salaryRange as Record<string, unknown>)
    : undefined;
  if (sr) {
    const currency = typeof sr.currency === "string" ? sr.currency.trim().toUpperCase() : "";
    if (!currency || currency === "USD") {
      const minVal = typeof sr.min === "number" && Number.isFinite(sr.min) ? sr.min : undefined;
      const maxVal = typeof sr.max === "number" && Number.isFinite(sr.max) ? sr.max : undefined;
      if (minVal !== undefined || maxVal !== undefined) {
        const mid = minVal !== undefined && maxVal !== undefined ? (minVal + maxVal) / 2 : (minVal ?? maxVal)!;
        const interval = typeof sr.interval === "string" ? sr.interval.trim().toLowerCase() : "";
        const cents = structuredCompCents(mid, interval);
        if (cents > 0 && cents <= MAX_EXTERNAL_GIG_PRICE_CENTS) return cents;
      }
    }
  }
  return parseCompensationCents(bodyText);
}

function scoreJobTagRelevance(
  jobTags: readonly string[],
  titleText: string,
  bodyText: string,
  queryTags: readonly string[],
): number {
  if (queryTags.length === 0) return 0;
  const titleLower = titleText.toLowerCase();
  const bodyLower = bodyText.toLowerCase();
  let total = 0;
  for (const qTag of queryTags) {
    if (jobTags.includes(qTag)) {
      total += 100;
      continue;
    }
    if (jobTags.some(jTag => tagSubsumes(qTag, jTag) || tagSubsumes(jTag, qTag))) {
      total += 75;
      continue;
    }
    const slug = qTag.split(":").pop()!.replace(/_/g, " ").trim().toLowerCase();
    const tokens = slug.split(/\s+/).filter(t => t.length >= 2);
    if (slug && titleLower.includes(slug)) {
      total += 65;
    } else if (tokens.length > 0 && tokens.some(tok => tok.length >= 3 && titleLower.includes(tok))) {
      total += 55;
    } else if (slug && bodyLower.includes(slug)) {
      total += 40;
    } else if (tokens.length > 0 && tokens.some(tok => tok.length >= 3 && bodyLower.includes(tok))) {
      total += 30;
    }
  }
  return total;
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
  readonly supportedDomains: readonly ExternalRecDomain[] = ["career"];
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
    maxResponseBytes: 8 * 1024 * 1024,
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
    const ghBase = resolveDevLoopbackUrl(
      ctx.env.ATS_GREENHOUSE_BASE_URL,
      mockBase ? `${mockBase}/ats/greenhouse` : "https://boards-api.greenhouse.io",
      ctx.env,
    );
    const leverBase = resolveDevLoopbackUrl(
      ctx.env.ATS_LEVER_BASE_URL,
      mockBase ? `${mockBase}/ats/lever` : "https://api.lever.co",
      ctx.env,
    );
    const ashbyBase = resolveDevLoopbackUrl(
      ctx.env.ATS_ASHBY_BASE_URL,
      mockBase ? `${mockBase}/ats/ashby` : "https://api.ashbyhq.com",
      ctx.env,
    );

    const fetchFn = ctx.fetchImpl ?? fetch;
    const nowMs = ctx.clock.now();
    const scored: Array<{
      readonly candidate: RawExternalCandidate;
      readonly relevance: number;
      readonly postedAt: number;
      readonly order: number;
    }> = [];
    let lastStatus = 200;
    let orderCounter = 0;
    for (const board of boards) {
      const endpoint =
        board.system === "greenhouse"
          ? `${ghBase}/v1/boards/${encodeURIComponent(board.slug)}/jobs?content=true`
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
        const categories = job.categories as { location?: unknown; allLocations?: unknown; team?: unknown; department?: unknown } | undefined;
        const location = cleanExternalSnippet(
          typeof locObj === "string" ? locObj : (locObj?.name ?? categories?.location ?? ""),
          100,
        );
        const extraLocations: string[] = [];
        if (Array.isArray(categories?.allLocations)) {
          for (const loc of categories.allLocations) {
            if (typeof loc === "string" && loc.trim()) extraLocations.push(cleanExternalSnippet(loc, 100));
          }
        }
        if (Array.isArray(job.secondaryLocations)) {
          for (const sec of job.secondaryLocations) {
            if (typeof sec === "string" && sec.trim()) {
              extraLocations.push(cleanExternalSnippet(sec, 100));
            } else if (sec && typeof sec === "object" && typeof (sec as { location?: unknown }).location === "string") {
              extraLocations.push(cleanExternalSnippet((sec as { location: string }).location, 100));
            }
          }
        }
        const workplaceType = typeof job.workplaceType === "string" ? job.workplaceType.trim().toLowerCase() : "";
        const isExplicitRemote = job.isRemote === true || workplaceType === "remote";
        const allLocations = [location, ...extraLocations].filter(Boolean);
        if (!isExplicitRemote && allLocations.length > 0 && !allLocations.some(loc => matchesCityOrRemote(loc, query.city))) {
          continue;
        }
        const rawId = String(job.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
        if (!rawId) continue;
        const providerUrl =
          board.system === "greenhouse"
            ? (typeof job.absolute_url === "string" ? validateExternalUrl(job.absolute_url) : null)
            : board.system === "lever"
              ? (typeof job.hostedUrl === "string" ? validateExternalUrl(job.hostedUrl) : null)
              : (typeof job.jobUrl === "string" ? validateExternalUrl(job.jobUrl) : null);
        const canonicalUrl =
          providerUrl ??
          (board.system === "greenhouse"
            ? `https://boards.greenhouse.io/${encodeURIComponent(board.slug)}/jobs/${encodeURIComponent(rawId)}`
            : board.system === "lever"
              ? `https://jobs.lever.co/${encodeURIComponent(board.slug)}/${encodeURIComponent(rawId)}`
              : `https://jobs.ashbyhq.com/${encodeURIComponent(board.slug)}/${encodeURIComponent(rawId)}`);
        const department = extractDepartmentName(job, categories);
        const compSummary = board.system === "ashby" ? extractAshbyCompSummary(job) : "";
        const rawDescription = job.descriptionPlain ?? job.content ?? job.description ?? "";
        const descriptionText = listingText(rawDescription);
        const baseSummary = stripInlineContacts(
          cleanExternalSnippet(job.descriptionPlain ?? job.content ?? (department || `${title} at ${company}${location ? ` (${location})` : ""}`), 200),
        );
        const summary = compSummary
          ? stripInlineContacts(cleanExternalSnippet(`${baseSummary} — ${compSummary}`, 240))
          : (baseSummary || `${title} at ${company}`);
        const tags = extractCareerTags([title, department, descriptionText || baseSummary, location], board.system, "Hire");
        const relevance = scoreJobTagRelevance(tags, title, `${department} ${descriptionText || baseSummary}`, query.publicTags);
        if (query.publicTags.length > 0 && relevance <= 0) continue;
        const priceCents = board.system === "ashby"
          ? extractAshbyCompCents(job, compSummary, descriptionText)
          : board.system === "lever"
            ? extractLeverSalaryCents(job, `${compSummary} ${descriptionText}`)
            : parseCompensationCents(`${compSummary} ${descriptionText}`);
        const postedAt = parseTimestampMs(
          job.publishedAt ?? job.updated_at ?? job.first_published ?? job.updatedAt ?? job.createdAt ?? job.created_at,
        );
        const clampedPostedAt = postedAt !== undefined ? Math.min(postedAt, nowMs) : 0;
        scored.push({
          candidate: {
            id: `ats:${board.system}:${board.slug}:${rawId}`,
            provider: this.id,
            kind: "ExtJobOrGig",
            domain: "career",
            title: `${title} at ${company}`,
            summary,
            url: canonicalUrl,
            venue: company,
            ...(priceCents !== undefined ? { priceCents } : {}),
            tags,
            vettedAllAges: false,
            ttlMs: this.pacing.cacheTtlMs,
          },
          relevance,
          postedAt: clampedPostedAt,
          order: orderCounter++,
        });
      }
    }

    scored.sort((a, b) => {
      if (b.relevance !== a.relevance) return b.relevance - a.relevance;
      if (b.postedAt !== a.postedAt) return b.postedAt - a.postedAt;
      return a.order - b.order;
    });
    const candidates = scored.slice(0, query.limit).map(item => item.candidate);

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
  readonly supportedDomains: readonly ExternalRecDomain[] = ["career"];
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
    const mockBase = resolveLoopbackMockBase(env);
    const fallback = mockBase ? `${mockBase}/mcp/jobs` : "";
    return resolvePublicHttpsUrl(env.INDEED_MCP_URL, { allowDevLoopback: true, env }) || fallback || null;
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
    const timeoutMs = Math.min(ctx.timeoutMs, this.pacing.timeoutMs);
    const baseHeaders: Record<string, string> = {
      accept: "application/json, text/event-stream",
      "user-agent": ctx.userAgent,
    };
    const token = ctx.env.INDEED_MCP_TOKEN?.trim();
    if (token) baseHeaders.authorization = `Bearer ${token}`;

    const sessionId = await initializeMcpSession(fetchFn, mcpUrl, baseHeaders, timeoutMs);
    const callHeaders: Record<string, string> = {
      ...baseHeaders,
      "content-type": "application/json",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };

    const queryText = keywords || "operations";
    const locationText = citySpec?.name ?? query.city;
    const res = await fetchFn(mcpUrl, {
      method: "POST",
      redirect: "error",
      headers: callHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "search-1",
        method: "tools/call",
        params: {
          name: "search_jobs",
          arguments: {
            query: queryText,
            location: locationText,
            city: locationText,
            keywords: queryText,
            limit: Math.min(query.limit, 15),
          },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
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

    const parsed = parseMcpStreamableBody(res, body);
    if (!parsed) {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "invalid_json" };
    }
    if (parsed.error && typeof parsed.error === "object") {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "indeed_mcp_rpc_error" };
    }

    const resultObj = parsed.result && typeof parsed.result === "object"
      ? (parsed.result as Record<string, unknown>)
      : parsed;
    if (resultObj.isError === true) {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "indeed_mcp_tool_error" };
    }

    const extractJobArray = (obj: Record<string, unknown>): Array<Record<string, unknown>> | undefined => {
      if (Array.isArray(obj.results)) return obj.results as Array<Record<string, unknown>>;
      if (Array.isArray(obj.jobs)) return obj.jobs as Array<Record<string, unknown>>;
      return undefined;
    };

    let rawJobs: Array<Record<string, unknown>> = [];
    const structured = resultObj.structuredContent && typeof resultObj.structuredContent === "object" && !Array.isArray(resultObj.structuredContent)
      ? (resultObj.structuredContent as Record<string, unknown>)
      : undefined;
    if (Array.isArray(resultObj.structuredContent)) {
      rawJobs = resultObj.structuredContent as Array<Record<string, unknown>>;
    } else if (structured && extractJobArray(structured)) {
      rawJobs = extractJobArray(structured)!;
    } else if (extractJobArray(resultObj)) {
      rawJobs = extractJobArray(resultObj)!;
    } else if (Array.isArray(resultObj.content)) {
      for (const part of resultObj.content as Array<Record<string, unknown>>) {
        if (typeof part.text !== "string") continue;
        try {
          const inner = JSON.parse(part.text) as Record<string, unknown> | unknown[];
          if (Array.isArray(inner)) {
            rawJobs = inner as Array<Record<string, unknown>>;
            break;
          }
          if (inner && typeof inner === "object") {
            const found = extractJobArray(inner);
            if (found) {
              rawJobs = found;
              break;
            }
          }
        } catch {
          // Ignore non-JSON text block.
        }
      }
    }

    const candidates: RawExternalCandidate[] = [];
    for (const row of rawJobs) {
      const rawId = String(row.job_key ?? row.jobKey ?? row.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
      const title = stripInlineContacts(cleanExternalSnippet(row.title ?? "", 120));
      const company = stripInlineContacts(cleanExternalSnippet(row.company ?? row.companyName ?? "", 80));
      const desc = stripInlineContacts(cleanExternalSnippet(row.snippet ?? row.summary ?? row.description ?? "", 220));
      const fullDesc = [row.description, row.summary, row.snippet].map(listingText).join("\n");
      const comp = stripInlineContacts(cleanExternalSnippet(row.compensation ?? row.salary ?? "", 60));
      const rawUrl = typeof row.url === "string" ? validateExternalUrl(row.url.trim()) : null;
      const canonicalUrl = rawUrl ?? (rawId ? `https://www.indeed.com/viewjob?jk=${encodeURIComponent(rawId)}` : "");
      if (!rawId || !title || !canonicalUrl) continue;
      const summary = comp
        ? `${desc || `${title}${company ? ` at ${company}` : ""}`} (${comp})`
        : (desc || `${title}${company ? ` at ${company}` : ""} in ${citySpec?.name ?? query.city}`);
      const priceCents = parseCompensationCents(comp) ?? parseCompensationCents(fullDesc);
      candidates.push({
        id: `indeed-mcp:${rawId}`,
        provider: this.id,
        kind: "ExtJobOrGig",
        domain: "career",
        title: company ? `${title} at ${company}` : title,
        summary: summary.slice(0, 240),
        url: canonicalUrl,
        ...(company ? { venue: company } : {}),
        ...(priceCents !== undefined ? { priceCents } : {}),
        tags: extractCareerTags([title, fullDesc, company], "indeed", "Hire"),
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
    const baseUrl = resolveDevLoopbackUrl(
      ctx.env.ADZUNA_API_BASE_URL,
      mockBase ? `${mockBase}/jobs/adzuna` : ADZUNA_DEFAULT_BASE_URL,
      ctx.env,
    );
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
      const fullDesc = listingText(row.description);
      const redirectUrl = typeof row.redirect_url === "string" ? validateExternalUrl(row.redirect_url) : null;
      const canonicalUrl = redirectUrl ?? (rawId ? `https://www.adzuna.com/details/${encodeURIComponent(rawId)}` : "");
      if (!rawId || !title || !canonicalUrl) continue;
      const salMin = typeof row.salary_min === "number" && Number.isFinite(row.salary_min) && row.salary_min > 0 ? row.salary_min : undefined;
      const salMax = typeof row.salary_max === "number" && Number.isFinite(row.salary_max) && row.salary_max > 0 ? row.salary_max : undefined;
      const salaryIsPredicted = row.salary_is_predicted === "1" || row.salary_is_predicted === 1 || row.salary_is_predicted === true;
      let structuredPriceCents: number | undefined;
      if (!salaryIsPredicted && (salMin !== undefined || salMax !== undefined)) {
        const mid = salMin !== undefined && salMax !== undefined ? (salMin + salMax) / 2 : (salMax ?? salMin)!;
        const monthlyCents = Math.round((mid * 100) / 12);
        if (monthlyCents > 0 && monthlyCents <= MAX_EXTERNAL_GIG_PRICE_CENTS) structuredPriceCents = monthlyCents;
      }
      const priceCents = structuredPriceCents ?? parseCompensationCents(fullDesc);
      candidates.push({
        id: `adzuna:${rawId}`,
        provider: "adzuna",
        kind: "ExtJobOrGig",
        domain: "career",
        title: company ? `${title} at ${company}` : title,
        summary: desc || `${title}${company ? ` at ${company}` : ""} in ${citySpec?.name ?? query.city}`,
        url: canonicalUrl,
        ...(company ? { venue: company } : {}),
        ...(priceCents !== undefined ? { priceCents } : {}),
        tags: extractCareerTags([title, fullDesc, company], "adzuna", "Hire"),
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
  readonly supportedDomains: readonly ExternalRecDomain[] = ["career"];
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
    const cityKeywords = [citySpec?.shortName ?? query.city, buildKeywords(query)].filter(Boolean).join(" ");
    const fallbackTerms = [citySpec?.shortName ?? query.city, "hiring", buildKeywords(query)].filter(Boolean).join(" ");
    const mockBase = resolveLoopbackMockBase(ctx.env);
    const baseUrl = resolveDevLoopbackUrl(
      ctx.env.HN_ALGOLIA_BASE_URL,
      mockBase ? `${mockBase}/discovery/hn` : HN_ALGOLIA_SEARCH_URL,
      ctx.env,
    );
    const nowMs = ctx.clock.now();
    const minCreatedSec = Math.max(0, Math.floor((nowMs - HN_MAX_RECENCY_MS) / 1000));
    const fetchFn = ctx.fetchImpl ?? fetch;
    const timeoutMs = Math.min(ctx.timeoutMs, this.pacing.timeoutMs);
    const maxBytes = Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes);

    // Step 1: Locate the latest "Ask HN: Who is hiring?" story ID so we can scope comments via `story_${id}`.
    let storyId: string | undefined;
    let prefetchedCommentHits: Array<Record<string, unknown>> | undefined;
    try {
      const storyUrl = new URL(baseUrl);
      storyUrl.searchParams.set("tags", "(story,ask_hn)");
      storyUrl.searchParams.set("query", "Who is hiring");
      storyUrl.searchParams.set("numericFilters", `created_at_i>${minCreatedSec}`);
      storyUrl.searchParams.set("hitsPerPage", "5");
      const storyRes = await fetchFn(storyUrl.toString(), {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json", "user-agent": ctx.userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const storyBody = await readCappedUtf8(storyRes, maxBytes);
      if (storyBody !== "too_large" && storyRes.ok && !looksLikeCaptchaOrBlock(storyRes.status, storyBody)) {
        const storyParsed = JSON.parse(storyBody) as { hits?: Array<Record<string, unknown>> };
        const storyHits = Array.isArray(storyParsed.hits) ? storyParsed.hits : [];
        const matchedStory = storyHits.find(h => {
          const title = typeof h.title === "string" ? h.title : "";
          return !h.comment_text && HN_HIRING_STORY_RE.test(title);
        });
        if (matchedStory) {
          const id = String(matchedStory.objectID ?? "").replace(/[^0-9]/g, "");
          if (id) storyId = id;
        } else if (storyHits.some(h => typeof h.comment_text === "string")) {
          // Simple mocks that ignore `tags=(story,ask_hn)` may already return comment hits.
          prefetchedCommentHits = storyHits;
        }
      }
    } catch {
      // Fall back to direct comment search below.
    }

    let hits: Array<Record<string, unknown>> = [];
    let finalStatus = 200;
    if (prefetchedCommentHits && !storyId) {
      hits = prefetchedCommentHits;
    } else {
      const url = new URL(baseUrl);
      url.searchParams.set("tags", storyId ? `comment,story_${storyId}` : "comment");
      url.searchParams.set("query", storyId ? cityKeywords : fallbackTerms);
      url.searchParams.set("numericFilters", `created_at_i>${minCreatedSec}`);
      url.searchParams.set("hitsPerPage", String(Math.min(Math.max(query.limit * 2, 10), 25)));

      const res = await fetchFn(url.toString(), {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json", "user-agent": ctx.userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      finalStatus = res.status;
      const body = await readCappedUtf8(res, maxBytes);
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
      hits = Array.isArray((parsed as { hits?: unknown }).hits)
        ? ((parsed as { hits: Array<Record<string, unknown>> }).hits)
        : [];
    }
    const candidates: RawExternalCandidate[] = [];
    for (const hit of hits) {
      const objectId = String(hit.objectID ?? "").replace(/[^0-9]/g, "");
      const comment = stripInlineContacts(cleanExternalSnippet(hit.comment_text ?? "", 260));
      const fullComment = listingText(hit.comment_text);
      if (!objectId || !comment) continue;
      const createdAtMs = parseTimestampMs(hit.created_at_i ?? hit.created_at);
      if (createdAtMs !== undefined && (nowMs - createdAtMs > HN_MAX_RECENCY_MS || createdAtMs > nowMs + DAY)) {
        continue;
      }
      const storyTitle = typeof hit.story_title === "string" ? hit.story_title.trim() : "";
      if (storyTitle) {
        if (!HN_HIRING_STORY_RE.test(storyTitle)) continue;
      } else if (!storyId && !fullComment.includes("|") && !HN_HIRING_COMMENT_RE.test(fullComment)) {
        continue;
      }
      const firstLine = comment.split("|").slice(0, 2).join(" | ").slice(0, 110).trim();
      const priceCents = parseCompensationCents(fullComment);
      candidates.push({
        id: `hn-hiring:${objectId}`,
        provider: this.id,
        kind: "ExtJobOrGig",
        domain: "career",
        title: firstLine || `HN Who's Hiring (${citySpec?.shortName ?? query.city})`,
        summary: comment,
        url: `https://news.ycombinator.com/item?id=${objectId}`,
        ...(priceCents !== undefined ? { priceCents } : {}),
        tags: extractCareerTags([firstLine, fullComment], "hn_hiring", "Hire"),
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: finalStatus };
  }
}

/**
 * Partner-API-backed local gigs & services provider for TaskRabbit and Thumbtack.
 * Supports configurable base URLs (`TASKRABBIT_API_BASE_URL`, `THUMBTACK_API_BASE_URL`,
 * or loopback `MOCK_SERVICES_URL`) for offline Digital Twin verification.
 */
export class TaskRabbitThumbtackGigProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "taskrabbit_thumbtack";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["career", "exchange"];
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
      devLoopbackUrl(env.TASKRABBIT_API_BASE_URL, env) ||
      devLoopbackUrl(env.THUMBTACK_API_BASE_URL, env) ||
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
    const trBase = resolveDevLoopbackUrl(
      ctx.env.TASKRABBIT_API_BASE_URL,
      mockBase ? `${mockBase}/exchange/taskrabbit/v1` : trToken ? TASKRABBIT_DEFAULT_BASE_URL : "",
      ctx.env,
    ) || null;
    const ttBase = resolveDevLoopbackUrl(
      ctx.env.THUMBTACK_API_BASE_URL,
      mockBase ? `${mockBase}/exchange/thumbtack/v1` : ttToken ? THUMBTACK_DEFAULT_BASE_URL : "",
      ctx.env,
    ) || null;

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
                tags: [...new Set([...extractCareerTags([title, desc, slug], "taskrabbit", "Gig"), "services"])],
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
                tags: [...new Set([...extractCareerTags([title, desc, slug], "thumbtack", "Gig"), "services"])],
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

const HN_SEEKING_STORY_RE = /who\s+wants\s+to\s+be\s+hired/i;
const HN_SEEKING_COMMENT_RE = /\b(?:location:|remote:|technologies:|willing\s+to\s+relocate|seeking\s+work|open\s+to\s+(?:roles|work|cofounder)|freelance|available\s+for)\b/i;

/**
 * RentAHuman bounties & local task provider (MCP JSON-RPC 2.0 or REST fallback).
 * Strictly 18+ adults only, zero PII egress, capped response reads.
 */
export class RentAHumanBountiesProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "rentahuman";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["career", "exchange"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig", "ExtClassifiedExchange"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "official_api_opt_in",
    cacheTtlMs: 2 * 3_600_000,
    staleWhileRevalidateMs: 8 * 3_600_000,
    providerLimitPerHour: 100,
    cityLimitPerHour: 30,
    burst: 4,
    maxConcurrency: 2,
    maxResponseBytes: 256 * 1024,
    timeoutMs: 6_000,
  };

  private resolveEndpoint(env: Record<string, string | undefined>): string | null {
    const mockBase = resolveLoopbackMockBase(env);
    const hasKey = Boolean(env.RENTAHUMAN_API_KEY?.trim() || env.RENTAHUMAN_API_TOKEN?.trim());
    const fallback = mockBase ? `${mockBase}/ops/rentahuman/api/mcp` : hasKey ? RENTAHUMAN_DEFAULT_MCP_URL : "";
    return resolvePublicHttpsUrl(env.RENTAHUMAN_API_BASE_URL, { allowDevLoopback: true, env }) || fallback || null;
  }

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(this.resolveEndpoint(env));
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (query.audienceCeiling === "AudienceAllAges") {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const endpoint = this.resolveEndpoint(ctx.env);
    if (!endpoint) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }
    const citySpec = getCity(query.city);
    const keywords = buildKeywords(query);
    const fetchFn = ctx.fetchImpl ?? fetch;
    const timeoutMs = Math.min(ctx.timeoutMs, this.pacing.timeoutMs);
    const token = ctx.env.RENTAHUMAN_API_KEY?.trim() || ctx.env.RENTAHUMAN_API_TOKEN?.trim();
    const isMcp = /\/mcp\/?$/i.test(endpoint);
    const headers: Record<string, string> = {
      accept: isMcp ? "application/json, text/event-stream" : "application/json",
      "user-agent": ctx.userAgent,
      ...(token ? { "x-api-key": token, authorization: `Bearer ${token}` } : {}),
    };
    const sessionId = isMcp ? await initializeMcpSession(fetchFn, endpoint, headers, timeoutMs) : undefined;
    const res = isMcp
      ? await fetchFn(endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            ...headers,
            "content-type": "application/json",
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "bounties-1",
            method: "tools/call",
            params: {
              name: "list_bounties",
              arguments: {
                city: citySpec?.name ?? query.city,
                ...(keywords ? { keywords } : {}),
                limit: Math.min(query.limit, 15),
              },
            },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        })
      : await fetchFn(
          (() => {
            const clean = endpoint.replace(/\/+$/, "");
            const restUrl = clean.endsWith("/bounties")
              ? clean
              : clean.endsWith("/api")
                ? `${clean}/bounties`
                : `${clean}/api/bounties`;
            const url = new URL(restUrl);
            url.searchParams.set("city", query.city);
            if (keywords) url.searchParams.set("q", keywords);
            url.searchParams.set("limit", String(Math.min(query.limit, 15)));
            return url.toString();
          })(),
          {
            method: "GET",
            redirect: "error",
            headers,
            signal: AbortSignal.timeout(timeoutMs),
          },
        );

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
        errorReason: `rentahuman_http_${res.status}`,
      };
    }

    const parsed = parseMcpStreamableBody(res, body);
    if (!parsed) {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "invalid_json" };
    }
    if (parsed.error && typeof parsed.error === "object") {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "rentahuman_mcp_rpc_error" };
    }

    const resultObj = parsed.result && typeof parsed.result === "object"
      ? (parsed.result as Record<string, unknown>)
      : parsed;
    if (resultObj.isError === true) {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "rentahuman_mcp_tool_error" };
    }
    const extractBountyRows = (obj: Record<string, unknown>): Array<Record<string, unknown>> | undefined => {
      if (Array.isArray(obj.bounties)) return obj.bounties as Array<Record<string, unknown>>;
      if (Array.isArray(obj.tasks)) return obj.tasks as Array<Record<string, unknown>>;
      if (Array.isArray(obj.items)) return obj.items as Array<Record<string, unknown>>;
      return undefined;
    };
    let rows: Array<Record<string, unknown>> = [];
    const structured = resultObj.structuredContent && typeof resultObj.structuredContent === "object" && !Array.isArray(resultObj.structuredContent)
      ? (resultObj.structuredContent as Record<string, unknown>)
      : undefined;
    if (Array.isArray(resultObj.structuredContent)) {
      rows = resultObj.structuredContent as Array<Record<string, unknown>>;
    } else if (structured && extractBountyRows(structured)) {
      rows = extractBountyRows(structured)!;
    } else if (extractBountyRows(resultObj)) {
      rows = extractBountyRows(resultObj)!;
    } else if (Array.isArray(resultObj.content)) {
      const textItem = (resultObj.content as Array<Record<string, unknown>>).find(c => typeof c.text === "string");
      if (textItem && typeof textItem.text === "string") {
        try {
          const inner = JSON.parse(textItem.text) as Record<string, unknown> | unknown[];
          if (Array.isArray(inner)) rows = inner as Array<Record<string, unknown>>;
          else if (inner && typeof inner === "object") rows = extractBountyRows(inner) ?? [];
        } catch {
          // Ignore non-JSON MCP text content.
        }
      }
    }

    const candidates: RawExternalCandidate[] = [];
    for (const row of rows) {
      const rawId = String(row.id ?? row.bountyId ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
      const title = stripInlineContacts(cleanExternalSnippet(row.title ?? row.name ?? "", 120));
      const desc = stripInlineContacts(cleanExternalSnippet(row.summary ?? row.description ?? "", 220));
      const fullDesc = [row.description, row.summary].map(listingText).join("\n");
      const location = stripInlineContacts(cleanExternalSnippet(row.location ?? row.city ?? "", 80));
      if (!rawId || !title) continue;
      if (location && !matchesCityOrRemote(location, query.city)) continue;
      const budgetCents = typeof row.budgetCents === "number" && Number.isFinite(row.budgetCents)
        ? Math.round(row.budgetCents)
        : typeof row.rewardCents === "number" && Number.isFinite(row.rewardCents)
          ? Math.round(row.rewardCents)
          : typeof row.priceCents === "number" && Number.isFinite(row.priceCents)
            ? Math.round(row.priceCents)
            : parseCompensationCents(`${title} ${fullDesc}`);
      candidates.push({
        id: `rentahuman:${query.city}:${rawId}`,
        provider: this.id,
        kind: query.kind,
        domain: query.domain,
        category: "gigs",
        title,
        summary: desc || `Paid local task bounty in ${citySpec?.name ?? query.city} via RentAHuman.`,
        url: `https://rentahuman.ai/bounties/${rawId}`,
        ...(budgetCents !== undefined ? { priceCents: budgetCents } : {}),
        tags: [...new Set([...extractCareerTags([title, fullDesc, location], "rentahuman", "Gig"), "gig", "bounty"])],
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: res.status };
  }
}

/**
 * Upwork freelance & contract gig search provider (official partner API or Digital Twin).
 * Strictly 18+ adults only, zero PII egress, capped response reads.
 */
const UPWORK_MARKETPLACE_JOBS_QUERY = `query SearchMarketplaceJobs($filter: MarketplaceJobFilter, $sort: MarketplaceJobPostingSortAttributes) {
  marketplaceJobPostings(marketPlaceJobFilter: $filter, searchType: USER_JOBS_SEARCH, sortAttributes: $sort) {
    edges {
      node {
        id
        title
        description
        createdDateTime
        ciphertext
        amount { rawValue currency }
        hourlyBudgetMin { rawValue }
        hourlyBudgetMax { rawValue }
        skills { name }
      }
    }
  }
}`;

export class UpworkGigProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "upwork";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["career", "exchange"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig", "ExtClassifiedExchange"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "official_api_opt_in",
    cacheTtlMs: 3 * 3_600_000,
    staleWhileRevalidateMs: 12 * 3_600_000,
    providerLimitPerHour: 100,
    cityLimitPerHour: 30,
    burst: 4,
    maxConcurrency: 2,
    maxResponseBytes: 256 * 1024,
    timeoutMs: 6_000,
  };

  private resolveEndpoint(env: Record<string, string | undefined>): string | null {
    const mockBase = resolveLoopbackMockBase(env);
    const hasToken = Boolean(env.UPWORK_API_TOKEN?.trim());
    const fallback = mockBase ? `${mockBase}/exchange/upwork/jobs` : hasToken ? UPWORK_DEFAULT_GRAPHQL_URL : "";
    return resolvePublicHttpsUrl(env.UPWORK_API_BASE_URL, { allowDevLoopback: true, env }) || fallback || null;
  }

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(this.resolveEndpoint(env));
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (query.audienceCeiling === "AudienceAllAges") {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const base = this.resolveEndpoint(ctx.env);
    if (!base) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }
    const keywords = buildKeywords(query) || "freelance";
    const token = ctx.env.UPWORK_API_TOKEN?.trim();
    const tenantId = ctx.env.UPWORK_API_TENANT_ID?.trim();
    const fetchFn = ctx.fetchImpl ?? fetch;
    const timeoutMs = Math.min(ctx.timeoutMs, this.pacing.timeoutMs);

    const isGraphql = (() => {
      try {
        const parsed = new URL(base);
        return parsed.pathname.replace(/\/+$/, "").endsWith("/graphql") || parsed.hostname.toLowerCase() === "api.upwork.com";
      } catch {
        return /\/graphql\/?$/i.test(base);
      }
    })();

    const res = isGraphql
      ? await fetchFn(
          base.replace(/\/+$/, "").endsWith("/graphql") ? base.replace(/\/+$/, "") : `${base.replace(/\/+$/, "")}/graphql`,
          {
            method: "POST",
            redirect: "error",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              ...(tenantId ? { "x-upwork-api-tenantid": tenantId } : {}),
              "user-agent": ctx.userAgent,
            },
            body: JSON.stringify({
              query: UPWORK_MARKETPLACE_JOBS_QUERY,
              variables: {
                filter: {
                  searchExpression_eq: keywords,
                  pagination_eq: { first: Math.min(query.limit, 15) },
                },
                sort: { field: "RECENCY" },
              },
            }),
            signal: AbortSignal.timeout(timeoutMs),
          },
        )
      : await fetchFn(
          (() => {
            const url = new URL(base.endsWith("/jobs") ? base : `${base.replace(/\/+$/, "")}/jobs`);
            url.searchParams.set("city", query.city);
            url.searchParams.set("q", keywords);
            url.searchParams.set("limit", String(Math.min(query.limit, 15)));
            return url.toString();
          })(),
          {
            method: "GET",
            redirect: "error",
            headers: {
              accept: "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              "user-agent": ctx.userAgent,
            },
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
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
        errorReason: `upwork_http_${res.status}`,
      };
    }

    let parsed: {
      errors?: unknown[];
      data?: { marketplaceJobPostings?: { edges?: Array<{ node?: Record<string, unknown> }> } };
      jobs?: Array<Record<string, unknown>>;
      results?: Array<Record<string, unknown>>;
      items?: Array<Record<string, unknown>>;
    };
    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "invalid_json" };
    }
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "upwork_graphql_error" };
    }

    const graphqlNodes = (parsed.data?.marketplaceJobPostings?.edges ?? [])
      .map(edge => edge?.node)
      .filter((node): node is Record<string, unknown> => Boolean(node && typeof node === "object"));
    const rows = graphqlNodes.length > 0 ? graphqlNodes : (parsed.jobs ?? parsed.results ?? parsed.items ?? []);

    const parseRawMoneyCents = (money: unknown): number | undefined => {
      if (!money || typeof money !== "object") return undefined;
      const raw = Number((money as { rawValue?: unknown }).rawValue);
      if (!Number.isFinite(raw) || raw <= 0) return undefined;
      const cents = Math.round(raw * 100);
      return cents <= MAX_EXTERNAL_GIG_PRICE_CENTS ? cents : undefined;
    };

    const candidates: RawExternalCandidate[] = [];
    for (const row of rows) {
      const rawId = String(row.id ?? row.jobId ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
      const ciphertext = typeof row.ciphertext === "string" ? row.ciphertext.replace(/[^a-zA-Z0-9_~-]/g, "") : "";
      const urlSlug = ciphertext || rawId;
      const title = stripInlineContacts(cleanExternalSnippet(row.title ?? "", 120));
      const desc = stripInlineContacts(cleanExternalSnippet(row.summary ?? row.description ?? "", 220));
      const fullDesc = [row.description, row.summary].map(listingText).join("\n");
      const client = stripInlineContacts(cleanExternalSnippet(row.clientName ?? row.company ?? "", 80));
      if (!urlSlug || !title) continue;
      const priceCents = typeof row.budgetCents === "number" && Number.isFinite(row.budgetCents)
        ? Math.round(row.budgetCents)
        : typeof row.hourlyRateCents === "number" && Number.isFinite(row.hourlyRateCents)
          ? Math.round(row.hourlyRateCents)
          : parseRawMoneyCents(row.amount) ??
            parseRawMoneyCents(row.hourlyBudgetMax) ??
            parseRawMoneyCents(row.hourlyBudgetMin) ??
            parseCompensationCents(`${title} ${fullDesc}`);
      const skillNames = Array.isArray(row.skills)
        ? row.skills
            .map(s => (s && typeof s === "object" && typeof (s as { name?: unknown }).name === "string" ? (s as { name: string }).name : ""))
            .filter(Boolean)
        : [];
      candidates.push({
        id: `upwork:${rawId || urlSlug}`,
        provider: this.id,
        kind: query.kind,
        domain: query.domain,
        category: "gigs",
        title: client ? `${title} — ${client}` : title,
        summary: desc || `Paid freelance contract on Upwork.`,
        url: `https://www.upwork.com/jobs/${urlSlug}`,
        ...(client ? { venue: client } : {}),
        ...(priceCents !== undefined ? { priceCents } : {}),
        tags: [...new Set([...extractCareerTags([title, fullDesc, client, ...skillNames], "upwork", "Gig"), "gig", "freelance"])],
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: res.status };
  }
}

/**
 * YC Work at a Startup & Co-Founder Matching provider (official API / Digital Twin).
 * Strictly 18+ adults only, zero PII egress, ADEA-clean, Love-firewalled.
 */
export class YcCofounderAndStartupProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "yc_cofounder";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["career"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "official_api_opt_in",
    cacheTtlMs: 6 * 3_600_000,
    staleWhileRevalidateMs: 24 * 3_600_000,
    providerLimitPerHour: 100,
    cityLimitPerHour: 30,
    burst: 4,
    maxConcurrency: 2,
    maxResponseBytes: 512 * 1024,
    timeoutMs: 6_000,
  };

  private resolveBase(env: Record<string, string | undefined>): string | null {
    const mockBase = resolveLoopbackMockBase(env);
    const fallback = mockBase ? `${mockBase}/jobs/yc` : "";
    return resolveDevLoopbackUrl(env.YC_API_BASE_URL, fallback, env) || null;
  }

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(this.resolveBase(env));
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (query.audienceCeiling === "AudienceAllAges") {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const base = this.resolveBase(ctx.env);
    if (!base) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }

    const fetchFn = ctx.fetchImpl ?? fetch;
    const keywords = buildKeywords(query);
    const token = ctx.env.YC_API_TOKEN?.trim();
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "user-agent": ctx.userAgent,
    };
    const trimmedBase = base.replace(/\/+$/, "");
    const candidates: RawExternalCandidate[] = [];
    let lastStatus = 200;

    // 1. YC Co-Founder Matching profiles/opportunities
    const cfUrl = new URL(`${trimmedBase}/cofounders`);
    cfUrl.searchParams.set("city", query.city);
    if (keywords) cfUrl.searchParams.set("q", keywords);
    const cfRes = await fetchFn(cfUrl.toString(), {
      method: "GET",
      redirect: "error",
      headers,
      signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
    });
    lastStatus = cfRes.status;
    const cfBody = await readCappedUtf8(cfRes, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
    if (cfBody !== "too_large") {
      if (looksLikeCaptchaOrBlock(cfRes.status, cfBody)) {
        return {
          ok: false,
          provider: this.id,
          candidates: [],
          status: cfRes.status,
          retryAfterHeader: cfRes.headers.get("retry-after"),
          captchaOrBlockDetected: true,
          errorReason: `yc_cofounders_http_${cfRes.status}`,
        };
      }
      if (cfRes.ok) {
        try {
          const parsed = JSON.parse(cfBody) as { cofounders?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> };
          for (const row of parsed.cofounders ?? parsed.items ?? []) {
            const rawId = String(row.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
            const title = stripInlineContacts(cleanExternalSnippet(row.title ?? row.headline ?? row.role ?? "", 120));
            const desc = stripInlineContacts(cleanExternalSnippet(row.summary ?? row.idea ?? row.bio ?? "", 220));
            const summaryText = listingText(row.summary ?? row.idea ?? row.bio);
            const fullDesc = listingText(row.description);
            const location = stripInlineContacts(cleanExternalSnippet(row.location ?? row.city ?? "", 80));
            if (!rawId || !title) continue;
            if (location && !matchesCityOrRemote(location, query.city)) continue;
            candidates.push({
              id: `yc-cofounder:${rawId}`,
              provider: this.id,
              kind: "ExtJobOrGig",
              domain: "career",
              title,
              summary: desc || "YC Co-Founder Matching opportunity.",
              url: `https://www.ycombinator.com/cofounder-matching`,
              tags: [...new Set([...extractCareerTags([title, summaryText, fullDesc, location], "yc_cofounder", "Hire"), "cofounder", "startup"])],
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

    // 2. YC Work at a Startup roles
    if (candidates.length < query.limit) {
      const jobsUrl = new URL(`${trimmedBase}/jobs`);
      jobsUrl.searchParams.set("city", query.city);
      if (keywords) jobsUrl.searchParams.set("q", keywords);
      const jobsRes = await fetchFn(jobsUrl.toString(), {
        method: "GET",
        redirect: "error",
        headers,
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
      });
      lastStatus = jobsRes.status;
      const jobsBody = await readCappedUtf8(jobsRes, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
      if (jobsBody !== "too_large") {
        if (looksLikeCaptchaOrBlock(jobsRes.status, jobsBody)) {
          return {
            ok: false,
            provider: this.id,
            candidates: [],
            status: jobsRes.status,
            retryAfterHeader: jobsRes.headers.get("retry-after"),
            captchaOrBlockDetected: true,
            errorReason: `yc_jobs_http_${jobsRes.status}`,
          };
        }
        if (jobsRes.ok) {
          try {
            const parsed = JSON.parse(jobsBody) as { jobs?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> };
            for (const row of parsed.jobs ?? parsed.items ?? []) {
              const rawId = String(row.id ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
              const title = stripInlineContacts(cleanExternalSnippet(row.title ?? "", 120));
              const company = stripInlineContacts(cleanExternalSnippet(row.company ?? row.companyName ?? "", 80));
              const desc = stripInlineContacts(cleanExternalSnippet(row.summary ?? row.description ?? "", 220));
              const summaryText = listingText(row.summary);
              const fullDesc = listingText(row.description);
              const location = stripInlineContacts(cleanExternalSnippet(row.location ?? row.city ?? "", 80));
              if (!rawId || !title) continue;
              if (location && !matchesCityOrRemote(location, query.city)) continue;
              // Annual salaryMaxCents/salaryMinCents (e.g. $250k/yr = 25_000_000 cents) must NOT be passed
              // directly as gig priceCents (which triggers Stage 4 price_outlier_gig > $50k). Convert annual
              // salary to monthly cents only when bounded, or fall back to parseCompensationCents.
              const annualSalaryCents =
                typeof row.salaryMaxCents === "number" && Number.isFinite(row.salaryMaxCents) && row.salaryMaxCents > 0
                  ? row.salaryMaxCents
                  : typeof row.salaryMinCents === "number" && Number.isFinite(row.salaryMinCents) && row.salaryMinCents > 0
                    ? row.salaryMinCents
                    : undefined;
              const monthlyFromAnnual =
                annualSalaryCents !== undefined
                  ? Math.round(annualSalaryCents / 12)
                  : undefined;
              const priceCents =
                monthlyFromAnnual !== undefined && monthlyFromAnnual <= MAX_EXTERNAL_GIG_PRICE_CENTS
                  ? monthlyFromAnnual
                  : parseCompensationCents(`${title} ${fullDesc}\n${summaryText}`);
              candidates.push({
                id: `yc-job:${rawId}`,
                provider: this.id,
                kind: "ExtJobOrGig",
                domain: "career",
                title: company ? `${title} at ${company}` : title,
                summary: desc || `YC startup role${company ? ` at ${company}` : ""}.`,
                url: `https://www.workatastartup.com/jobs/${rawId}`,
                ...(company ? { venue: company } : {}),
                ...(priceCents !== undefined ? { priceCents } : {}),
                tags: [...new Set([...extractCareerTags([title, company, summaryText, fullDesc, location], "yc_cofounder", "Hire"), "startup"])],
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

/**
 * GitHub public opt-in talent scouting provider (`is:hireable` profiles via official GitHub API or Digital Twin).
 * Strictly 18+ adults only, zero private email harvesting, strips inline contacts.
 */
export class GithubPublicTalentProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "github_talent";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["career"];
  readonly supportedKinds: readonly ExternalRecKind[] = ["ExtJobOrGig"];
  readonly allowsMinors = false;
  readonly pacing: ExternalRecProviderPacing = {
    complianceMode: "official_api_opt_in",
    cacheTtlMs: 6 * 3_600_000,
    staleWhileRevalidateMs: 24 * 3_600_000,
    providerLimitPerHour: 60,
    cityLimitPerHour: 20,
    burst: 2,
    maxConcurrency: 2,
    maxResponseBytes: 256 * 1024,
    timeoutMs: 6_000,
  };

  private resolveBase(env: Record<string, string | undefined>): string | null {
    const mockBase = resolveLoopbackMockBase(env);
    const hasToken = Boolean(env.GITHUB_TOKEN?.trim());
    const fallback = mockBase ? `${mockBase}/discovery/github` : hasToken ? "https://api.github.com" : "";
    return resolveDevLoopbackUrl(env.GITHUB_API_BASE_URL, fallback, env) || null;
  }

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(this.resolveBase(env));
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (query.audienceCeiling === "AudienceAllAges") {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const base = this.resolveBase(ctx.env);
    if (!base) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "not_configured" };
    }
    const citySpec = getCity(query.city);
    const keywords = buildKeywords(query);
    // GitHub /search/users does not support an `is:hireable` qualifier; search by keywords + location
    // and hydrate each user via GET /users/{login} to enforce `hireable !== false` and read bio/location.
    const qParts = [
      keywords || "engineer",
      `location:"${citySpec?.shortName ?? query.city}"`,
    ].filter(Boolean);
    const trimmedBase = base.replace(/\/+$/, "");
    const searchUrl = new URL(trimmedBase.endsWith("/search/users") ? trimmedBase : `${trimmedBase}/search/users`);
    searchUrl.searchParams.set("q", qParts.join(" "));
    searchUrl.searchParams.set("per_page", String(Math.min(query.limit, 15)));

    const profileBase = trimmedBase.endsWith("/search/users")
      ? trimmedBase.slice(0, -"/search/users".length)
      : trimmedBase;

    const token = ctx.env.GITHUB_TOKEN?.trim();
    const fetchFn = ctx.fetchImpl ?? fetch;
    const timeoutMs = Math.min(ctx.timeoutMs, this.pacing.timeoutMs);
    const maxBytes = Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes);
    const ghHeaders: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "user-agent": ctx.userAgent,
    };
    const res = await fetchFn(searchUrl.toString(), {
      method: "GET",
      redirect: "error",
      headers: ghHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await readCappedUtf8(res, maxBytes);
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
        errorReason: `github_http_${res.status}`,
      };
    }

    let parsed: { items?: Array<Record<string, unknown>>; users?: Array<Record<string, unknown>> };
    try {
      parsed = JSON.parse(body) as typeof parsed;
    } catch {
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "invalid_json" };
    }

    const candidates: RawExternalCandidate[] = [];
    let hydratedCount = 0;
    const maxHydrations = Math.min(Math.max(query.limit * 2, 5), 10);
    for (const rawRow of parsed.items ?? parsed.users ?? []) {
      const login = String(rawRow.login ?? "").trim();
      if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(login)) continue;
      let row = rawRow;
      // Real GitHub /search/users returns summary records without `hireable`, `bio`, `name`, `company`, or `location`.
      // Hydrate via GET /users/{login} so the opt-in `hireable === false` guard actually executes.
      if (row.hireable === undefined && row.bio === undefined && row.name === undefined && hydratedCount < maxHydrations) {
        hydratedCount += 1;
        try {
          const profileRes = await fetchFn(`${profileBase}/users/${encodeURIComponent(login)}`, {
            method: "GET",
            redirect: "error",
            headers: ghHeaders,
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (profileRes.ok) {
            const profileBody = await readCappedUtf8(profileRes, maxBytes);
            if (profileBody !== "too_large") {
              const profileParsed = JSON.parse(profileBody) as unknown;
              if (profileParsed && typeof profileParsed === "object" && !Array.isArray(profileParsed)) {
                row = { ...row, ...(profileParsed as Record<string, unknown>) };
              }
            }
          } else {
            await profileRes.body?.cancel().catch(() => {});
          }
        } catch {
          // Keep summary row if profile hydration fails.
        }
      }
      if (row.hireable === false) continue;
      const displayName = stripInlineContacts(cleanExternalSnippet(row.name ?? login, 80));
      const bio = stripInlineContacts(cleanExternalSnippet(row.bio ?? row.summary ?? "", 220));
      const company = stripInlineContacts(cleanExternalSnippet(row.company ?? "", 80));
      const location = stripInlineContacts(cleanExternalSnippet(row.location ?? "", 80));
      candidates.push({
        id: `github:${login.toLowerCase()}`,
        provider: this.id,
        kind: "ExtJobOrGig",
        domain: "career",
        title: `${displayName} (@${login}) — Open to Work on GitHub`,
        summary: bio || `Public opt-in GitHub profile (${location || (citySpec?.name ?? query.city)}).`,
        url: `https://github.com/${login}`,
        ...(company ? { venue: company } : {}),
        tags: [...new Set([...extractCareerTags([displayName, bio, company, location], "github_talent", "Hire"), "talent", "engineering"])],
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: res.status };
  }
}

/**
 * Hacker News "Who wants to be hired?" public Algolia search provider for talent & cofounder scouting.
 * Strictly 18+ adults only, strips all inline emails/phones/handles before returning.
 */
export class HnSeekingWorkProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "hn_seeking";
  readonly supportedDomains: readonly ExternalRecDomain[] = ["career"];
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
    if (query.audienceCeiling === "AudienceAllAges") {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "live_network_disabled" };
    }
    const citySpec = getCity(query.city);
    const cityKeywords = [citySpec?.shortName ?? query.city, buildKeywords(query)].filter(Boolean).join(" ");
    const fallbackTerms = [citySpec?.shortName ?? query.city, "Who wants to be hired", buildKeywords(query)].filter(Boolean).join(" ");
    const mockBase = resolveLoopbackMockBase(ctx.env);
    const baseUrl = resolveDevLoopbackUrl(
      ctx.env.HN_ALGOLIA_BASE_URL,
      mockBase ? `${mockBase}/discovery/hn` : HN_ALGOLIA_SEARCH_URL,
      ctx.env,
    );
    const nowMs = ctx.clock.now();
    const minCreatedSec = Math.max(0, Math.floor((nowMs - HN_MAX_RECENCY_MS) / 1000));
    const fetchFn = ctx.fetchImpl ?? fetch;
    const timeoutMs = Math.min(ctx.timeoutMs, this.pacing.timeoutMs);
    const maxBytes = Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes);

    // Step 1: Locate the latest "Ask HN: Who wants to be hired?" story ID so comments are scoped via `story_${id}`
    // (HN Algolia does not index `story_title` for full-text `query` matching on comments).
    let storyId: string | undefined;
    let prefetchedCommentHits: Array<Record<string, unknown>> | undefined;
    try {
      const storyUrl = new URL(baseUrl);
      storyUrl.searchParams.set("tags", "(story,ask_hn)");
      storyUrl.searchParams.set("query", "Who wants to be hired");
      storyUrl.searchParams.set("numericFilters", `created_at_i>${minCreatedSec}`);
      storyUrl.searchParams.set("hitsPerPage", "5");
      const storyRes = await fetchFn(storyUrl.toString(), {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json", "user-agent": ctx.userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const storyBody = await readCappedUtf8(storyRes, maxBytes);
      if (storyBody !== "too_large" && storyRes.ok && !looksLikeCaptchaOrBlock(storyRes.status, storyBody)) {
        const storyParsed = JSON.parse(storyBody) as { hits?: Array<Record<string, unknown>> };
        const storyHits = Array.isArray(storyParsed.hits) ? storyParsed.hits : [];
        const matchedStory = storyHits.find(h => {
          const title = typeof h.title === "string" ? h.title : "";
          return !h.comment_text && HN_SEEKING_STORY_RE.test(title);
        });
        if (matchedStory) {
          const id = String(matchedStory.objectID ?? "").replace(/[^0-9]/g, "");
          if (id) storyId = id;
        } else if (storyHits.some(h => typeof h.comment_text === "string")) {
          prefetchedCommentHits = storyHits;
        }
      }
    } catch {
      // Fall back to direct comment search below.
    }

    let hits: Array<Record<string, unknown>> = [];
    let finalStatus = 200;
    if (prefetchedCommentHits && !storyId) {
      hits = prefetchedCommentHits;
    } else {
      const url = new URL(baseUrl);
      url.searchParams.set("tags", storyId ? `comment,story_${storyId}` : "comment");
      url.searchParams.set("query", storyId ? cityKeywords : fallbackTerms);
      url.searchParams.set("numericFilters", `created_at_i>${minCreatedSec}`);
      url.searchParams.set("hitsPerPage", String(Math.min(Math.max(query.limit * 2, 10), 25)));

      const res = await fetchFn(url.toString(), {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json", "user-agent": ctx.userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      finalStatus = res.status;
      const body = await readCappedUtf8(res, maxBytes);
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
      hits = Array.isArray((parsed as { hits?: unknown }).hits)
        ? ((parsed as { hits: Array<Record<string, unknown>> }).hits)
        : [];
    }
    const candidates: RawExternalCandidate[] = [];
    for (const hit of hits) {
      const objectId = String(hit.objectID ?? "").replace(/[^0-9]/g, "");
      const comment = stripInlineContacts(cleanExternalSnippet(hit.comment_text ?? "", 260));
      const fullComment = listingText(hit.comment_text);
      if (!objectId || !comment) continue;
      const createdAtMs = parseTimestampMs(hit.created_at_i ?? hit.created_at);
      if (createdAtMs !== undefined && (nowMs - createdAtMs > HN_MAX_RECENCY_MS || createdAtMs > nowMs + DAY)) {
        continue;
      }
      const storyTitle = typeof hit.story_title === "string" ? hit.story_title.trim() : "";
      if (storyTitle) {
        if (!HN_SEEKING_STORY_RE.test(storyTitle)) continue;
      } else if (!storyId && !HN_SEEKING_COMMENT_RE.test(fullComment)) {
        continue;
      }
      const firstLine = comment.split("|").slice(0, 2).join(" | ").slice(0, 110).trim();
      candidates.push({
        id: `hn-seeking:${objectId}`,
        provider: this.id,
        kind: "ExtJobOrGig",
        domain: "career",
        title: firstLine || `HN Who Wants to Be Hired (${citySpec?.shortName ?? query.city})`,
        summary: comment,
        url: `https://news.ycombinator.com/item?id=${objectId}`,
        tags: [...new Set([...extractCareerTags([firstLine, fullComment], "hn_seeking", "Hire"), "talent", "cofounder"])],
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }

    return { ok: true, provider: this.id, candidates, status: finalStatus };
  }
}

export function createCareerExternalProviders(
  opts: { readonly atsBoards?: readonly AtsBoardConfig[] } = {},
): readonly ExternalRecProvider[] {
  return [
    new PublicAtsJobsProvider(opts.atsBoards),
    new IndeedMcpJobsProvider(),
    new HnHiringProvider(),
    new HnSeekingWorkProvider(),
    new TaskRabbitThumbtackGigProvider(),
    new RentAHumanBountiesProvider(),
    new UpworkGigProvider(),
    new YcCofounderAndStartupProvider(),
    new GithubPublicTalentProvider(),
  ];
}
