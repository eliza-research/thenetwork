import {
  DAY,
  devLoopbackUrl,
  extractTagsDeterministic,
  getCity,
  HOUR,
  resolveDevLoopbackUrl,
  tagSubsumes,
  type City,
  type RawExternalCandidate,
  type SanitizedExternalQuery,
} from "@thenetwork/core";
import { listedEventMinimumAge } from "../../../core/src/public-event-age.ts";
import { readCapped } from "@thenetwork/core/body";
import {
  cleanExternalSnippet,
  looksLikeCaptchaOrBlock,
  stripInlineContacts,
  type ExternalRecFetchContext,
  type ExternalRecProvider,
  type ExternalRecProviderResult,
} from "./types.ts";

const MUNICIPAL_PAGE_SIZE = 1000;
const MUNICIPAL_MAX_PAGES = 20;

const ONLINE_RE = /\b(?:virtual|online|webinar|zoom\s+link)\b/i;
const ALCOHOL_OR_NIGHTLIFE_RE = /\b(?:bar\s+crawls?|cocktails?|brewer(?:y|ies)|wine\s+tastings?|beer\s+gardens?|21\+|18\+|adults?\s+only|burlesque|nightclubs?)\b/i;

const CITY_CANONICAL_FALLBACK_URL: Readonly<Record<City, string>> = {
  nyc: "https://www.nycgovparks.org/events",
  sf: "https://data.sfgov.org/",
  la: "https://data.lacity.org/",
  chicago: "https://data.cityofchicago.org/",
  miami: "https://www.miamidade.gov/",
};

function resolveMunicipalLink(rawLink: unknown, city: City): string {
  if (typeof rawLink === "string" && rawLink.trim().startsWith("https://")) {
    return rawLink.trim();
  }
  if (rawLink && typeof rawLink === "object" && "url" in rawLink && typeof rawLink.url === "string") {
    const trimmed = rawLink.url.trim();
    if (trimmed.startsWith("https://")) return trimmed;
    if (trimmed.startsWith("http://www.nycgovparks.org/") || trimmed.startsWith("http://nycgovparks.org/")) {
      return `https://www.nycgovparks.org${new URL(trimmed).pathname}`;
    }
  }
  return CITY_CANONICAL_FALLBACK_URL[city];
}

const TZ_OFFSET_FMT = new Map<string, Intl.DateTimeFormat>();
const NAIVE_SOCRATA_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)$/;

function offsetForTimeZone(timeZone: string, at: number): string {
  let fmt = TZ_OFFSET_FMT.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
    TZ_OFFSET_FMT.set(timeZone, fmt);
  }
  const value = fmt.formatToParts(at).find(part => part.type === "timeZoneName")?.value ?? "GMT+00:00";
  if (value === "GMT" || value === "UTC") return "+00:00";
  return value.slice(3);
}

function parseTimestamp(value: unknown, timeZone: string): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return undefined;
  const trimmed = value.trim();
  const naive = NAIVE_SOCRATA_TIMESTAMP_RE.exec(trimmed);
  if (naive) {
    const normalized = `${naive[1]}T${naive[2]}`;
    const civilAsUtc = Date.parse(`${normalized}Z`);
    if (!Number.isFinite(civilAsUtc)) return undefined;
    const offsets = new Set([offsetForTimeZone(timeZone, civilAsUtc - DAY), offsetForTimeZone(timeZone, civilAsUtc + DAY)]);
    const candidates = [...offsets]
      .map(offset => Date.parse(`${normalized}${offset}`))
      .filter(at => Number.isFinite(at) && Date.parse(`${normalized}${offsetForTimeZone(timeZone, at)}`) === at);
    if (candidates.length >= 1) return candidates[0];
    const fallback = Date.parse(`${normalized}${offsetForTimeZone(timeZone, civilAsUtc)}`);
    return Number.isFinite(fallback) ? fallback : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const TZ_CIVIL_FMT = new Map<string, Intl.DateTimeFormat>();

function socrataFloatingTimestamp(atMs: number, timeZone: string): string {
  let fmt = TZ_CIVIL_FMT.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    TZ_CIVIL_FMT.set(timeZone, fmt);
  }
  const parts = Object.fromEntries(fmt.formatToParts(atMs).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

const MUNICIPAL_TOPIC_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:sketch|sketching|drawing|painting|watercolor|art\s+workshop|art\s+class)\b/i, "art_type:visual_art"],
  [/\b(?:birding|bird\s+walk|botanical|nature\s+walk|wildlife|arboretum|park\s+tour)\b/i, "interest:outdoors"],
  [/\b(?:hike|hiking|trail\s+walk|guided\s+walk|walking\s+tour)\b/i, "interest:hiking"],
  [/\b(?:5k|10k|run\s+club|running|jogging)\b/i, "interest:running"],
  [/\b(?:yoga|pilates|tai\s+chi)\b/i, "interest:yoga"],
  [/\b(?:meditation|mindfulness)\b/i, "interest:meditation"],
  [/\b(?:chess)\b/i, "interest:chess"],
  [/\b(?:board\s+games?|tabletop)\b/i, "interest:board_games"],
  [/\b(?:book\s+club|reading|library|author\s+talk|poetry|storytelling)\b/i, "interest:books"],
  [/\b(?:concert|jazz|orchestra|symphony|music|acoustic)\b/i, "interest:music"],
  [/\b(?:volunteer|volunteering|cleanup|stewardship|park\s+care)\b/i, "interest:volunteering"],
  [/\b(?:garden|gardening|planting|compost)\b/i, "interest:gardening"],
  [/\b(?:bike|bicycle|cycling)\b/i, "interest:cycling"],
  [/\b(?:movie|film|cinema|screening)\b/i, "interest:film"],
  [/\b(?:photo|photography)\b/i, "interest:photography"],
  [/\b(?:pottery|ceramics?|clay)\b/i, "interest:ceramics"],
  [/\b(?:dance|dancing|salsa|swing)\b/i, "interest:dancing"],
];

function extractMunicipalTags(
  parts: readonly (string | undefined)[],
  rawCategories: readonly string[],
  isAllAgesSafe: boolean,
): string[] {
  const text = parts
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .join(" ");
  const out = new Set<string>();
  if (isAllAgesSafe) out.add("all_ages");
  out.add("event_type:municipal_public");
  if (text) {
    for (const rec of extractTagsDeterministic(text, { lane: "Friend", isMinor: isAllAgesSafe, maxTags: 8 }).tags) {
      if (rec.polarity !== "avoids") out.add(rec.tagId);
    }
    for (const [pattern, tagId] of MUNICIPAL_TOPIC_PATTERNS) {
      if (pattern.test(text)) out.add(tagId);
    }
  }
  for (const cat of rawCategories.slice(0, 5)) {
    out.add(cat);
  }
  return [...out];
}

function scoreMunicipalCandidate(
  candidate: RawExternalCandidate,
  queryTags: readonly string[],
  nowMs: number,
): number {
  const tags = candidate.tags ?? [];
  const haystack = `${candidate.title} ${candidate.summary} ${candidate.venue ?? ""}`.toLowerCase();
  let tagScore = 0;
  for (const qTag of queryTags) {
    if (tags.includes(qTag)) {
      tagScore += 100;
      continue;
    }
    if (tags.some(t => tagSubsumes(qTag, t) || tagSubsumes(t, qTag))) {
      tagScore += 65;
      continue;
    }
    const slug = qTag.split(":").pop()!.replace(/_/g, " ").trim().toLowerCase();
    if (slug.length >= 3 && new RegExp(`\\b${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(haystack)) {
      tagScore += 45;
    }
  }
  let imminenceScore = 20;
  if (candidate.startsAt !== undefined) {
    const hoursAhead = (candidate.startsAt - nowMs) / HOUR;
    if (hoursAhead >= 12 && hoursAhead <= 168) imminenceScore = 50;
    else if (hoursAhead > 0 && hoursAhead < 12) imminenceScore = 35;
    else if (hoursAhead > 168) imminenceScore = 25;
  }
  return tagScore + imminenceScore;
}

export function parseMunicipalOpenDataRows(
  rows: readonly Record<string, unknown>[],
  city: City,
  nowMs: number,
  limit: number,
  queryTags?: readonly string[],
): RawExternalCandidate[] {
  const out: RawExternalCandidate[] = [];
  const horizonMs = nowMs + 14 * DAY;
  const shouldRank = Boolean(queryTags && queryTags.length > 0);
  const timeZone = getCity(city)?.tz ?? "America/New_York";

  for (const row of rows) {
    if (!shouldRank && out.length >= limit) break;
    const rawId = row.guid ?? row.id ?? row.event_id ?? row.objectid;
    const idPart = typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : "";
    const title = stripInlineContacts(cleanExternalSnippet(row.title ?? row.event_name ?? row.name, 140));
    if (!title) continue;

    const rawDesc =
      cleanExternalSnippet(row.description ?? "", 220) ||
      cleanExternalSnippet(row.summary ?? "", 220) ||
      cleanExternalSnippet(row.categories ?? "", 220);
    const fullDesc =
      stripInlineContacts(cleanExternalSnippet(row.description ?? "", 8192)) ||
      stripInlineContacts(cleanExternalSnippet(row.summary ?? "", 8192)) ||
      stripInlineContacts(cleanExternalSnippet(row.categories ?? "", 8192));
    const summaryText = stripInlineContacts(cleanExternalSnippet(row.summary ?? "", 8192));
    const parkNames = cleanExternalSnippet(row.parknames ?? "", 120);
    const venue = stripInlineContacts(
      cleanExternalSnippet(row.location ?? row.parknames ?? row.venue ?? row.site_name ?? "", 120),
    );
    const summary = stripInlineContacts(rawDesc || (venue ? `Public municipal event at ${venue}` : `Public municipal event in ${city.toUpperCase()}`));
    const combined = `${title} ${summary} ${venue}`;
    if (ONLINE_RE.test(combined)) continue;

    const startsAt = parseTimestamp(row.starttime ?? row.start_date ?? row.start_time ?? row.date, timeZone);
    const endsAt = parseTimestamp(row.endtime ?? row.end_date ?? row.end_time, timeZone);
    if (startsAt !== undefined && (startsAt <= nowMs || startsAt > horizonMs)) continue;

    const rawCategories = typeof row.categories === "string"
      ? row.categories.split(/[|,]/).map(s => s.trim().toLowerCase()).filter(Boolean)
      : [];
    // Safety checks read the same full text used for tagging, so an age/alcohol
    // cue past the 220-char summary cut cannot slip through as all-ages.
    const safetyText = `${title} ${fullDesc} ${summaryText} ${venue}`;
    const minAge = listedEventMinimumAge({ title, description: `${fullDesc} ${summaryText}`, venue, tags: rawCategories });
    const isAllAgesSafe = minAge === 0 && !ALCOHOL_OR_NIGHTLIFE_RE.test(safetyText) && venue.length > 0;
    const url = resolveMunicipalLink(row.link ?? row.url ?? row.event_url, city);

    const stableId = idPart || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48);
    out.push({
      id: `muni_${city}_${stableId}`,
      provider: "municipal_opendata",
      kind: "ExtPublicMunicipalEvent",
      domain: "friendship",
      title,
      summary,
      url,
      ...(venue ? { venue } : {}),
      ...(startsAt !== undefined ? { startsAt } : {}),
      ...(endsAt !== undefined && startsAt !== undefined && endsAt > startsAt ? { endsAt } : {}),
      priceCents: 0,
      tags: extractMunicipalTags([title, fullDesc, summaryText, venue, parkNames, rawCategories.join(" ")], rawCategories, isAllAgesSafe),
      vettedAllAges: isAllAgesSafe,
      ttlMs: 24 * HOUR,
    });
  }

  if (!shouldRank) return out.slice(0, limit);
  const scored = out.map((candidate, index) => ({
    candidate,
    score: scoreMunicipalCandidate(candidate, queryTags!, nowMs),
    startsAt: candidate.startsAt ?? Number.MAX_SAFE_INTEGER,
    index,
  }));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.startsAt !== b.startsAt) return a.startsAt - b.startsAt;
    return a.index - b.index;
  });
  return scored.slice(0, limit).map(item => item.candidate);
}

export class MunicipalOpenDataProvider implements ExternalRecProvider {
  readonly id = "municipal_opendata" as const;
  readonly supportedDomains = ["friendship"] as const;
  readonly supportedKinds = ["ExtPublicMunicipalEvent"] as const;
  readonly allowsMinors = true;
  readonly pacing = {
    complianceMode: "public_open_data" as const,
    cacheTtlMs: 24 * HOUR,
    staleWhileRevalidateMs: 48 * HOUR,
    providerLimitPerHour: 60,
    cityLimitPerHour: 10,
    burst: 2,
    maxConcurrency: 2,
    maxResponseBytes: 4 * 1024 * 1024,
    timeoutMs: 15_000,
  };

  isConfigured(): boolean {
    return true;
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    const spec = getCity(query.city);
    const overrideBase = resolveDevLoopbackUrl(
      ctx.env.MUNICIPAL_OPENDATA_BASE_URL,
      "",
      ctx.env,
      "/municipal",
    );
    const baseUrl = overrideBase
      ? `${overrideBase}/${encodeURIComponent(query.city)}.json`
      : spec?.externalSlugs?.openDataSocrata;
    if (!baseUrl) {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    const fetchFn = ctx.fetchImpl ?? fetch;
    const nowMs = ctx.clock.now();
    const timeZone = spec?.tz ?? "America/New_York";
    const headers: Record<string, string> = { accept: "application/json", "user-agent": ctx.userAgent };
    const appToken = ctx.env.SOCRATA_APP_TOKEN?.trim();
    if (appToken) headers["x-app-token"] = appToken;

    try {
      const signal = AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs));
      const rows: Record<string, unknown>[] = [];
      let status = 200;
      for (let page = 0; page < MUNICIPAL_MAX_PAGES; page++) {
        const url = new URL(baseUrl);
        url.searchParams.set("$select", "guid,link,title,description,location,parknames,starttime,endtime,categories");
        url.searchParams.set("$where", `starttime >= '${socrataFloatingTimestamp(nowMs, timeZone)}' OR starttime IS NULL`);
        url.searchParams.set("$order", "starttime,guid");
        url.searchParams.set("$limit", String(MUNICIPAL_PAGE_SIZE));
        url.searchParams.set("$offset", String(page * MUNICIPAL_PAGE_SIZE));
        const res = await fetchFn(url.toString(), {
          method: "GET",
          redirect: "error",
          headers,
          signal,
        });
        status = res.status;
        const rawBytes = await readCapped(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
        if (rawBytes === "too_large") {
          void res.body?.cancel().catch(() => {});
          return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
        }
        const text = new TextDecoder("utf-8").decode(rawBytes);
        if (!res.ok || looksLikeCaptchaOrBlock(res.status, text)) {
          return {
            ok: false,
            provider: this.id,
            candidates: [],
            status: res.status,
            retryAfterHeader: res.headers.get("retry-after"),
            captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, text),
            errorReason: `municipal_http_${res.status}`,
          };
        }
        const parsed: unknown = JSON.parse(text);
        const pageRows = Array.isArray(parsed) ? parsed : [];
        rows.push(...pageRows.filter(
          (r): r is Record<string, unknown> => Boolean(r) && typeof r === "object" && !Array.isArray(r),
        ));
        if (pageRows.length < MUNICIPAL_PAGE_SIZE) break;
      }
      const candidates = parseMunicipalOpenDataRows(rows, query.city, nowMs, query.limit, query.publicTags);
      return { ok: true, provider: this.id, candidates, status };
    } catch (err) {
      return {
        ok: false,
        provider: this.id,
        candidates: [],
        status: 0,
        errorReason: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
