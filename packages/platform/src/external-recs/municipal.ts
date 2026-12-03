import {
  DAY,
  devLoopbackUrl,
  getCity,
  HOUR,
  resolveDevLoopbackUrl,
  type City,
  type RawExternalCandidate,
  type SanitizedExternalQuery,
} from "@thenetwork/core";
import { listedEventMinimumAge } from "../../../core/src/public-event-age.ts";
import { readCapped } from "../body.ts";
import {
  cleanExternalSnippet,
  looksLikeCaptchaOrBlock,
  stripInlineContacts,
  type ExternalRecFetchContext,
  type ExternalRecProvider,
  type ExternalRecProviderResult,
} from "./types.ts";

const ONLINE_RE = /\b(?:virtual|online|webinar|zoom\s+link)\b/i;
const ALCOHOL_OR_NIGHTLIFE_RE = /\b(?:bar\s+crawl|cocktail|brewery|wine\s+tasting|beer\s+garden|21\+|18\+|adults?\s+only|burlesque|nightclub)\b/i;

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

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseMunicipalOpenDataRows(
  rows: readonly Record<string, unknown>[],
  city: City,
  nowMs: number,
  limit: number,
): RawExternalCandidate[] {
  const out: RawExternalCandidate[] = [];
  const horizonMs = nowMs + 14 * DAY;

  for (const row of rows) {
    if (out.length >= limit) break;
    const rawId = row.guid ?? row.id ?? row.event_id ?? row.objectid;
    const idPart = typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : "";
    const title = stripInlineContacts(cleanExternalSnippet(row.title ?? row.event_name ?? row.name, 140));
    if (!title) continue;

    const rawDesc = cleanExternalSnippet(row.description ?? row.summary ?? row.categories ?? "", 220);
    const venue = stripInlineContacts(
      cleanExternalSnippet(row.location ?? row.parknames ?? row.venue ?? row.site_name ?? "", 120),
    );
    const summary = stripInlineContacts(rawDesc || (venue ? `Public municipal event at ${venue}` : `Public municipal event in ${city.toUpperCase()}`));
    const combined = `${title} ${summary} ${venue}`;
    if (ONLINE_RE.test(combined)) continue;

    const startsAt = parseTimestamp(row.starttime ?? row.start_date ?? row.start_time ?? row.date);
    const endsAt = parseTimestamp(row.endtime ?? row.end_date ?? row.end_time);
    if (startsAt !== undefined && (startsAt <= nowMs || startsAt > horizonMs)) continue;

    const rawCategories = typeof row.categories === "string"
      ? row.categories.split(/[|,]/).map(s => s.trim().toLowerCase()).filter(Boolean)
      : [];
    const minAge = listedEventMinimumAge({ title, description: summary, venue, tags: rawCategories });
    const isAllAgesSafe = minAge === 0 && !ALCOHOL_OR_NIGHTLIFE_RE.test(combined) && venue.length > 0;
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
      tags: [...new Set([
        ...(isAllAgesSafe ? ["all_ages"] : []),
        "event_type:municipal_public",
        ...rawCategories.slice(0, 5),
      ])],
      vettedAllAges: isAllAgesSafe,
      ttlMs: 24 * HOUR,
    });
  }
  return out;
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
    const mockBase = devLoopbackUrl(ctx.env.MARKETING_MOCK_BASE_URL, ctx.env) ?? devLoopbackUrl(ctx.env.MOCK_SERVICES_URL, ctx.env);
    const overrideBase = resolveDevLoopbackUrl(
      ctx.env.MUNICIPAL_OPENDATA_BASE_URL,
      mockBase ? `${mockBase}/municipal` : "",
      ctx.env,
    );
    const baseUrl = overrideBase
      ? `${overrideBase}/${encodeURIComponent(query.city)}.json`
      : spec?.externalSlugs?.openDataSocrata;
    if (!baseUrl) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "missing_city_opendata_slug" };
    }
    const fetchFn = ctx.fetchImpl ?? fetch;
    const url = new URL(baseUrl);
    url.searchParams.set("$limit", String(Math.min(50, Math.max(10, query.limit * 3))));

    try {
      const res = await fetchFn(url.toString(), {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json", "user-agent": ctx.userAgent },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
      });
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
      const rows = Array.isArray(parsed)
        ? parsed.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object" && !Array.isArray(r))
        : [];
      const candidates = parseMunicipalOpenDataRows(rows, query.city, ctx.clock.now(), query.limit);
      return { ok: true, provider: this.id, candidates, status: res.status };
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
