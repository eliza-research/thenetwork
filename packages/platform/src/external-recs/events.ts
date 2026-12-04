import {
  dateActivityAllowed,
  devLoopbackUrl,
  getCity,
  HOUR,
  LUMA_API_BASE,
  MEETUP_GRAPHQL_ENDPOINT,
  resolveDevLoopbackUrl,
  type City,
  type ExternalRecProviderId,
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
  type ExternalRecProviderResult,
} from "./types.ts";

const PARTIFUL_MEMBER_URL_RE = /^https:\/\/(?:www\.)?partiful\.com\/e\/([A-Za-z0-9_-]{4,64})\/?$/;

function resolveLoopbackMockBase(env: Record<string, string | undefined>): string | null {
  return devLoopbackUrl(env.MARKETING_MOCK_BASE_URL, env) ?? devLoopbackUrl(env.MOCK_SERVICES_URL, env) ?? null;
}

export function normalizeVerifiedPartifulUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const match = PARTIFUL_MEMBER_URL_RE.exec(trimmed);
  return match ? `https://partiful.com/e/${match[1]}` : null;
}

export function extractJsonLdEvents(html: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const raw = (match[1] ?? "").trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      const queue: unknown[] = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (queue.length > 0) {
        const node = queue.shift();
        if (!node || typeof node !== "object") continue;
        const obj = node as Record<string, unknown>;
        if (Array.isArray(obj["@graph"])) queue.push(...obj["@graph"]);
        if (Array.isArray(obj.itemListElement)) {
          for (const el of obj.itemListElement) {
            if (el && typeof el === "object") {
              const rec = el as Record<string, unknown>;
              queue.push(rec.item ?? el);
            }
          }
        }
        const t = typeof obj["@type"] === "string" ? obj["@type"] : "";
        if (/Event$/i.test(t) && typeof obj.name === "string") {
          out.push(obj);
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }
  return out;
}

function parseIsoMs(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : undefined;
}

function extractLocationName(location: unknown): string {
  if (typeof location === "string") return location;
  if (!location || typeof location !== "object") return "";
  const obj = location as Record<string, unknown>;
  if (typeof obj.name === "string" && obj.name.trim()) return obj.name;
  const addr = obj.address;
  if (typeof addr === "string") return addr;
  if (addr && typeof addr === "object") {
    const a = addr as Record<string, unknown>;
    return [a.streetAddress, a.addressLocality, a.addressRegion]
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      .join(", ");
  }
  return "";
}

function cityMatchesAddress(addressText: string, city: City): boolean {
  const lower = addressText.trim().toLowerCase();
  if (!lower) return true;
  const spec = getCity(city);
  if (!spec) return true;
  const terms = [...new Set([spec.id, spec.name.toLowerCase(), spec.shortName.toLowerCase(), ...spec.aliases.map(a => a.toLowerCase())])];
  return terms.some(term => term.length >= 2 && lower.includes(term));
}

const MEETUP_SEARCH_QUERY = `query SearchPublicEvents($query: String!, $first: Int!) {
  keywordSearch(filter: { query: $query, source: EVENTS }, input: { first: $first }) {
    edges {
      node {
        result {
          ... on Event {
            id
            title
            eventUrl
            dateTime
            description
            venue { name city }
          }
        }
      }
    }
  }
}`;

export class MeetupEventsProvider implements ExternalRecProvider {
  readonly id = "meetup" as const;
  readonly supportedDomains = ["friendship", "dating"] as const;
  readonly supportedKinds = ["ExtPublicEvent", "ExtDatingSingles"] as const;
  readonly allowsMinors = false;
  readonly pacing = {
    complianceMode: "official_api_opt_in" as const,
    cacheTtlMs: 6 * HOUR,
    staleWhileRevalidateMs: 12 * HOUR,
    providerLimitPerHour: 120,
    cityLimitPerHour: 20,
    burst: 3,
    maxConcurrency: 2,
    maxResponseBytes: 2 * 1024 * 1024,
    timeoutMs: 8_000,
  };

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(
      env.MEETUP_OAUTH_ACCESS_TOKEN?.trim() ||
      devLoopbackUrl(env.MEETUP_GRAPHQL_URL, env) ||
      resolveLoopbackMockBase(env),
    );
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    const token = ctx.env.MEETUP_OAUTH_ACCESS_TOKEN?.trim();
    const mockBase = resolveLoopbackMockBase(ctx.env);
    const hasLoopbackOverride = Boolean(devLoopbackUrl(ctx.env.MEETUP_GRAPHQL_URL, ctx.env) || mockBase);
    if (!token && !ctx.fetchImpl && !hasLoopbackOverride) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "missing_meetup_token" };
    }
    const spec = getCity(query.city);
    const tagWords = query.publicTags.map(t => t.split(":").pop()!.replace(/_/g, " ")).slice(0, 3);
    const searchStr = [
      spec?.name ?? query.city,
      query.kind === "ExtDatingSingles" ? "singles mixer" : "",
      ...tagWords,
    ].filter(Boolean).join(" ");

    const defaultEndpoint = mockBase ? `${mockBase}/events/meetup/gql-ext` : MEETUP_GRAPHQL_ENDPOINT;
    const endpoint = resolveDevLoopbackUrl(ctx.env.MEETUP_GRAPHQL_URL, defaultEndpoint, ctx.env);
    const fetchFn = ctx.fetchImpl ?? fetch;
    try {
      const res = await fetchFn(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token || "test-token"}`,
          "user-agent": ctx.userAgent,
        },
        body: JSON.stringify({
          query: MEETUP_SEARCH_QUERY,
          variables: { query: searchStr, first: Math.min(20, query.limit * 2) },
        }),
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
      });
      const bytes = await readCapped(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
      if (bytes === "too_large") {
        void res.body?.cancel().catch(() => {});
        return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
      }
      const text = new TextDecoder("utf-8").decode(bytes);
      if (!res.ok || looksLikeCaptchaOrBlock(res.status, text)) {
        return {
          ok: false,
          provider: this.id,
          candidates: [],
          status: res.status,
          retryAfterHeader: res.headers.get("retry-after"),
          captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, text),
          errorReason: `meetup_http_${res.status}`,
        };
      }
      const parsed = JSON.parse(text) as {
        data?: { keywordSearch?: { edges?: Array<{ node?: { result?: Record<string, unknown> } }> } };
      };
      const edges = parsed.data?.keywordSearch?.edges ?? [];
      const candidates: RawExternalCandidate[] = [];
      for (const edge of edges) {
        const ev = edge.node?.result;
        if (!ev) continue;
        const title = stripInlineContacts(cleanExternalSnippet(ev.title, 140));
        const url = typeof ev.eventUrl === "string" ? ev.eventUrl.trim() : "";
        if (!title || !url) continue;
        const venueObj = ev.venue && typeof ev.venue === "object" ? (ev.venue as Record<string, unknown>) : undefined;
        const venue = stripInlineContacts(cleanExternalSnippet(venueObj?.name, 100));
        const summary = stripInlineContacts(cleanExternalSnippet(ev.description, 220)) || `Meetup event in ${spec?.name ?? query.city}`;
        const idPart = typeof ev.id === "string" ? ev.id : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
        candidates.push({
          id: `meetup_${query.city}_${idPart}`,
          provider: this.id,
          kind: query.kind === "ExtDatingSingles" ? "ExtDatingSingles" : "ExtPublicEvent",
          domain: query.kind === "ExtDatingSingles" ? "dating" : "friendship",
          title,
          summary,
          url,
          ...(venue ? { venue } : {}),
          ...(parseIsoMs(ev.dateTime) !== undefined ? { startsAt: parseIsoMs(ev.dateTime) } : {}),
          tags: [...new Set([...query.publicTags, "meetup"])],
          vettedAllAges: false,
          ttlMs: this.pacing.cacheTtlMs,
        });
      }
      return { ok: true, provider: this.id, candidates, status: res.status };
    } catch (err) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: err instanceof Error ? err.message : String(err) };
    }
  }
}

export function parseLumaPublicCityHtml(
  html: string,
  city: City,
  query: SanitizedExternalQuery,
  ttlMs: number,
): RawExternalCandidate[] {
  const spec = getCity(city);
  const ldEvents = extractJsonLdEvents(html);
  const candidates: RawExternalCandidate[] = [];
  for (const ev of ldEvents) {
    const title = stripInlineContacts(cleanExternalSnippet(ev.name, 140));
    const rawUrl = typeof ev.url === "string" ? ev.url.trim() : "";
    const canonical = rawUrl.startsWith("https://")
      ? rawUrl
      : rawUrl
        ? `https://lu.ma/${rawUrl.replace(/^\/+/, "")}`
        : "";
    if (!title || !canonical) continue;
    const venue = stripInlineContacts(cleanExternalSnippet(extractLocationName(ev.location), 100));
    const summary =
      stripInlineContacts(cleanExternalSnippet(ev.description, 220)) ||
      `Public Luma event in ${spec?.name ?? city}`;
    const slugTail = canonical.split("/").filter(Boolean).pop() ?? title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
    candidates.push({
      id: `luma_pub_${city}_${slugTail.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40)}`,
      provider: "luma",
      kind: query.kind === "ExtDatingSingles" ? "ExtDatingSingles" : "ExtPublicEvent",
      domain: query.kind === "ExtDatingSingles" ? "dating" : "friendship",
      title,
      summary,
      url: canonical,
      ...(venue ? { venue } : {}),
      ...(parseIsoMs(ev.startDate) !== undefined ? { startsAt: parseIsoMs(ev.startDate) } : {}),
      ...(parseIsoMs(ev.endDate) !== undefined ? { endsAt: parseIsoMs(ev.endDate) } : {}),
      tags: [...new Set([...query.publicTags, "luma"])],
      vettedAllAges: false,
      ttlMs,
    });
    if (candidates.length >= query.limit) break;
  }
  return candidates;
}

/**
 * Luma events provider with two cleanly separated modes:
 * 1. Official Luma Public API (`GET /v1/calendar/list-events` — strictly scoped to owned/partner
 *    calendars via `LUMA_API_KEY` + optional `LUMA_CALENDAR_IDS`, NEVER passing `?city=`).
 * 2. Public city JSON-LD discovery (`GET https://lu.ma/{citySlug}`) for broader metro events.
 */
export class LumaEventsProvider implements ExternalRecProvider {
  readonly id = "luma" as const;
  readonly supportedDomains = ["friendship", "dating"] as const;
  readonly supportedKinds = ["ExtPublicEvent", "ExtDatingSingles"] as const;
  readonly allowsMinors = false;
  readonly pacing = {
    complianceMode: "official_api_opt_in" as const,
    cacheTtlMs: 6 * HOUR,
    staleWhileRevalidateMs: 12 * HOUR,
    providerLimitPerHour: 100,
    cityLimitPerHour: 15,
    burst: 3,
    maxConcurrency: 2,
    maxResponseBytes: 2 * 1024 * 1024,
    timeoutMs: 8_000,
  };

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(
      env.LUMA_API_KEY?.trim() ||
      env.LUMA_PUBLIC_CITY_DISCOVERY === "1" ||
      devLoopbackUrl(env.LUMA_WEB_BASE_URL, env) ||
      resolveLoopbackMockBase(env),
    );
  }

  private async fetchOwnedCalendarEvents(
    apiKey: string,
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    const spec = getCity(query.city);
    const mockBase = resolveLoopbackMockBase(ctx.env);
    const defaultApiBase = mockBase ? `${mockBase}/events/luma` : LUMA_API_BASE;
    const apiBase = resolveDevLoopbackUrl(ctx.env.LUMA_API_BASE_URL, defaultApiBase, ctx.env);
    const calendarIds = (ctx.env.LUMA_CALENDAR_IDS ?? "")
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    const targets = calendarIds.length > 0 ? calendarIds.slice(0, 4) : [undefined];
    const fetchFn = ctx.fetchImpl ?? fetch;
    const candidates: RawExternalCandidate[] = [];
    let lastStatus = 200;

    for (const calId of targets) {
      if (candidates.length >= query.limit) break;
      const params = new URLSearchParams({ pagination_limit: String(Math.min(20, query.limit * 2)) });
      if (calId) params.set("calendar_api_id", calId);
      const url = `${apiBase}/v1/calendar/list-events?${params.toString()}`;
      const res = await fetchFn(url, {
        method: "GET",
        redirect: "error",
        headers: {
          "x-luma-api-key": apiKey,
          accept: "application/json",
          "user-agent": ctx.userAgent,
        },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
      });
      lastStatus = res.status;
      const bytes = await readCapped(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
      if (bytes === "too_large") {
        void res.body?.cancel().catch(() => {});
        return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
      }
      const text = new TextDecoder("utf-8").decode(bytes);
      if (!res.ok || looksLikeCaptchaOrBlock(res.status, text)) {
        return {
          ok: false,
          provider: this.id,
          candidates: [],
          status: res.status,
          retryAfterHeader: res.headers.get("retry-after"),
          captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, text),
          errorReason: `luma_http_${res.status}`,
        };
      }
      const parsed = JSON.parse(text) as { entries?: Array<Record<string, unknown>>; events?: Array<Record<string, unknown>> };
      const rows = parsed.entries ?? parsed.events ?? [];
      for (const row of rows) {
        const ev = (row.event && typeof row.event === "object" ? row.event : row) as Record<string, unknown>;
        const title = stripInlineContacts(cleanExternalSnippet(ev.name ?? ev.title, 140));
        const rawUrl = typeof ev.url === "string" ? ev.url.trim() : "";
        const canonical = rawUrl.startsWith("https://") ? rawUrl : rawUrl ? `https://lu.ma/${rawUrl.replace(/^\/+/, "")}` : "";
        if (!title || !canonical) continue;
        const geo = ev.geo_address_info && typeof ev.geo_address_info === "object"
          ? (ev.geo_address_info as Record<string, unknown>)
          : undefined;
        const cityField = [geo?.city, geo?.city_state, geo?.full_address].filter((v): v is string => typeof v === "string").join(" ");
        if (cityField && !cityMatchesAddress(cityField, query.city)) continue;
        const venue = stripInlineContacts(cleanExternalSnippet(geo?.full_address ?? geo?.city_state ?? ev.location, 100));
        const summary = stripInlineContacts(cleanExternalSnippet(ev.description, 220)) || `Luma calendar event in ${spec?.name ?? query.city}`;
        const idPart = typeof ev.api_id === "string" ? ev.api_id : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
        candidates.push({
          id: `luma_${query.city}_${idPart}`,
          provider: this.id,
          kind: query.kind === "ExtDatingSingles" ? "ExtDatingSingles" : "ExtPublicEvent",
          domain: query.kind === "ExtDatingSingles" ? "dating" : "friendship",
          title,
          summary,
          url: canonical,
          ...(venue ? { venue } : {}),
          ...(parseIsoMs(ev.start_at) !== undefined ? { startsAt: parseIsoMs(ev.start_at) } : {}),
          ...(parseIsoMs(ev.end_at) !== undefined ? { endsAt: parseIsoMs(ev.end_at) } : {}),
          tags: [...new Set([...query.publicTags, "luma"])],
          vettedAllAges: false,
          ttlMs: this.pacing.cacheTtlMs,
        });
        if (candidates.length >= query.limit) break;
      }
    }

    return { ok: true, provider: this.id, candidates, status: lastStatus };
  }

  private async fetchPublicCityJsonLd(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    const spec = getCity(query.city);
    const slug = spec?.externalSlugs?.luma ?? query.city;
    const mockBase = resolveLoopbackMockBase(ctx.env);
    const defaultWebBase = mockBase ? `${mockBase}/web/luma` : "https://lu.ma";
    const webBase = resolveDevLoopbackUrl(ctx.env.LUMA_WEB_BASE_URL, defaultWebBase, ctx.env);
    const url = `${webBase}/${encodeURIComponent(slug)}`;
    const fetchFn = ctx.fetchImpl ?? fetch;

    const res = await fetchFn(url, {
      method: "GET",
      redirect: "error",
      headers: {
        accept: "text/html, application/json;q=0.9",
        "user-agent": ctx.userAgent,
      },
      signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
    });
    const bytes = await readCapped(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
    if (bytes === "too_large") {
      void res.body?.cancel().catch(() => {});
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
    }
    const html = new TextDecoder("utf-8").decode(bytes);
    if (!res.ok || looksLikeCaptchaOrBlock(res.status, html)) {
      return {
        ok: false,
        provider: this.id,
        candidates: [],
        status: res.status,
        retryAfterHeader: res.headers.get("retry-after"),
        captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, html),
        errorReason: `luma_city_http_${res.status}`,
      };
    }
    const candidates = parseLumaPublicCityHtml(html, query.city, query, this.pacing.cacheTtlMs);
    return { ok: true, provider: this.id, candidates, status: res.status };
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    const apiKey = ctx.env.LUMA_API_KEY?.trim();
    const publicEnabled =
      ctx.env.LUMA_PUBLIC_CITY_DISCOVERY === "1" ||
      Boolean(devLoopbackUrl(ctx.env.LUMA_WEB_BASE_URL, ctx.env)) ||
      !apiKey;

    try {
      const merged: RawExternalCandidate[] = [];
      let lastStatus = 200;
      if (apiKey) {
        const owned = await this.fetchOwnedCalendarEvents(apiKey, query, ctx);
        if (owned.captchaOrBlockDetected) return owned;
        if (owned.ok) {
          merged.push(...owned.candidates);
          lastStatus = owned.status;
        } else if (!publicEnabled) {
          return owned;
        }
      }
      if (publicEnabled && merged.length < query.limit) {
        const pub = await this.fetchPublicCityJsonLd(query, ctx);
        if (pub.captchaOrBlockDetected) return pub;
        if (pub.ok) {
          merged.push(...pub.candidates);
          lastStatus = pub.status;
        } else if (merged.length === 0) {
          return pub;
        }
      }
      return { ok: true, provider: this.id, candidates: merged.slice(0, query.limit), status: lastStatus };
    } catch (err) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: err instanceof Error ? err.message : String(err) };
    }
  }
}

export function parseEventbriteCityJsonLd(
  html: string,
  city: City,
  query: SanitizedExternalQuery,
  ttlMs: number,
): RawExternalCandidate[] {
  const spec = getCity(city);
  const ldEvents = extractJsonLdEvents(html);
  const candidates: RawExternalCandidate[] = [];
  for (const ev of ldEvents) {
    const title = stripInlineContacts(cleanExternalSnippet(ev.name, 140));
    const evUrl = typeof ev.url === "string" ? ev.url.trim() : "";
    if (!title || !evUrl) continue;
    const venue = stripInlineContacts(cleanExternalSnippet(extractLocationName(ev.location), 100));
    const summary =
      stripInlineContacts(cleanExternalSnippet(ev.description, 220)) ||
      `Eventbrite listing in ${spec?.name ?? city}`;
    const idTail = evUrl.split("/").filter(Boolean).pop() ?? title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
    candidates.push({
      id: `eb_${city}_${idTail.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48)}`,
      provider: "eventbrite",
      kind: query.kind === "ExtDatingSingles" ? "ExtDatingSingles" : "ExtPublicEvent",
      domain: query.kind === "ExtDatingSingles" ? "dating" : "friendship",
      title,
      summary,
      url: evUrl,
      ...(venue ? { venue } : {}),
      ...(parseIsoMs(ev.startDate) !== undefined ? { startsAt: parseIsoMs(ev.startDate) } : {}),
      ...(parseIsoMs(ev.endDate) !== undefined ? { endsAt: parseIsoMs(ev.endDate) } : {}),
      tags: [...new Set([...query.publicTags, "eventbrite"])],
      vettedAllAges: false,
      ttlMs,
    });
    if (candidates.length >= query.limit) break;
  }
  return candidates;
}

/**
 * Eventbrite events provider — NEVER uses the permanently deprecated `/v3/events/search/` endpoint.
 * Supports:
 * 1. Official host-owned Organization v3 API (`GET /v3/organizations/{orgId}/events/?status=live&expand=venue`)
 *    when `EVENTBRITE_API_TOKEN` + `EVENTBRITE_ORG_ID` are set.
 * 2. Public city directory JSON-LD discovery (`GET https://www.eventbrite.com/d/{citySlug}/events/`).
 */
export class EventbriteEventsProvider implements ExternalRecProvider {
  readonly id = "eventbrite" as const;
  readonly supportedDomains = ["friendship", "dating"] as const;
  readonly supportedKinds = ["ExtPublicEvent", "ExtDatingSingles"] as const;
  readonly allowsMinors = false;
  readonly pacing = {
    complianceMode: "official_api_opt_in" as const,
    cacheTtlMs: 6 * HOUR,
    staleWhileRevalidateMs: 12 * HOUR,
    providerLimitPerHour: 100,
    cityLimitPerHour: 15,
    burst: 3,
    maxConcurrency: 2,
    maxResponseBytes: 2 * 1024 * 1024,
    timeoutMs: 8_000,
  };

  isConfigured(env: Record<string, string | undefined>): boolean {
    return Boolean(
      (env.EVENTBRITE_API_TOKEN?.trim() && env.EVENTBRITE_ORG_ID?.trim()) ||
      env.EVENTBRITE_PUBLIC_CITY_DISCOVERY === "1" ||
      devLoopbackUrl(env.EVENTBRITE_WEB_BASE_URL, env) ||
      resolveLoopbackMockBase(env),
    );
  }

  private async fetchOwnedOrgEvents(
    token: string,
    orgId: string,
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    const spec = getCity(query.city);
    const mockBase = resolveLoopbackMockBase(ctx.env);
    const defaultApiBase = mockBase ? `${mockBase}/events/eventbrite` : "https://www.eventbriteapi.com";
    const apiBase = resolveDevLoopbackUrl(ctx.env.EVENTBRITE_API_BASE_URL, defaultApiBase, ctx.env);
    const url = `${apiBase}/v3/organizations/${encodeURIComponent(orgId)}/events/?status=live&expand=venue`;
    const fetchFn = ctx.fetchImpl ?? fetch;

    const res = await fetchFn(url, {
      method: "GET",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": ctx.userAgent,
      },
      signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
    });
    const bytes = await readCapped(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
    if (bytes === "too_large") {
      void res.body?.cancel().catch(() => {});
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
    }
    const text = new TextDecoder("utf-8").decode(bytes);
    if (!res.ok || looksLikeCaptchaOrBlock(res.status, text)) {
      return {
        ok: false,
        provider: this.id,
        candidates: [],
        status: res.status,
        retryAfterHeader: res.headers.get("retry-after"),
        captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, text),
        errorReason: `eventbrite_org_http_${res.status}`,
      };
    }
    const parsed = JSON.parse(text) as { events?: Array<Record<string, unknown>> };
    const candidates: RawExternalCandidate[] = [];
    for (const ev of parsed.events ?? []) {
      const nameObj = ev.name && typeof ev.name === "object" ? (ev.name as Record<string, unknown>) : undefined;
      const title = stripInlineContacts(cleanExternalSnippet(nameObj?.text ?? ev.name ?? ev.title, 140));
      const evUrl = typeof ev.url === "string" ? ev.url.trim() : "";
      if (!title || !evUrl) continue;
      const venueObj = ev.venue && typeof ev.venue === "object" ? (ev.venue as Record<string, unknown>) : undefined;
      const venueAddr = venueObj?.address && typeof venueObj.address === "object"
        ? (venueObj.address as Record<string, unknown>)
        : undefined;
      const venueCityText = [venueAddr?.city, venueAddr?.localized_address_display, venueObj?.name]
        .filter((v): v is string => typeof v === "string")
        .join(" ");
      if (venueCityText && !cityMatchesAddress(venueCityText, query.city)) continue;
      const venue = stripInlineContacts(cleanExternalSnippet(venueObj?.name, 100));
      const descObj = ev.description && typeof ev.description === "object" ? (ev.description as Record<string, unknown>) : undefined;
      const startObj = ev.start && typeof ev.start === "object" ? (ev.start as Record<string, unknown>) : undefined;
      const endObj = ev.end && typeof ev.end === "object" ? (ev.end as Record<string, unknown>) : undefined;
      const summary = stripInlineContacts(cleanExternalSnippet(ev.summary ?? descObj?.text ?? "", 220)) || `Eventbrite listing in ${spec?.name ?? query.city}`;
      const idPart = typeof ev.id === "string" ? ev.id : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
      candidates.push({
        id: `eb_org_${query.city}_${idPart}`,
        provider: this.id,
        kind: query.kind === "ExtDatingSingles" ? "ExtDatingSingles" : "ExtPublicEvent",
        domain: query.kind === "ExtDatingSingles" ? "dating" : "friendship",
        title,
        summary,
        url: evUrl,
        ...(venue ? { venue } : {}),
        ...(parseIsoMs(startObj?.utc ?? ev.start) !== undefined ? { startsAt: parseIsoMs(startObj?.utc ?? ev.start) } : {}),
        ...(parseIsoMs(endObj?.utc ?? ev.end) !== undefined ? { endsAt: parseIsoMs(endObj?.utc ?? ev.end) } : {}),
        tags: [...new Set([...query.publicTags, "eventbrite"])],
        vettedAllAges: false,
        ttlMs: this.pacing.cacheTtlMs,
      });
      if (candidates.length >= query.limit) break;
    }
    return { ok: true, provider: this.id, candidates, status: res.status };
  }

  private async fetchCityJsonLdEvents(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    const spec = getCity(query.city);
    const ebSlug = spec?.externalSlugs?.eventbrite ?? "ny--new-york";
    const mockBase = resolveLoopbackMockBase(ctx.env);
    const defaultWebBase = mockBase ? `${mockBase}/web/eventbrite` : "https://www.eventbrite.com";
    const webBase = resolveDevLoopbackUrl(ctx.env.EVENTBRITE_WEB_BASE_URL, defaultWebBase, ctx.env);
    const kindPath = query.kind === "ExtDatingSingles" ? "singles" : "events";
    const url = `${webBase}/d/${encodeURIComponent(ebSlug)}/${kindPath}/`;
    const fetchFn = ctx.fetchImpl ?? fetch;

    const res = await fetchFn(url, {
      method: "GET",
      redirect: "error",
      headers: {
        accept: "text/html, application/xhtml+xml;q=0.9",
        "user-agent": ctx.userAgent,
      },
      signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
    });
    const bytes = await readCapped(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
    if (bytes === "too_large") {
      void res.body?.cancel().catch(() => {});
      return { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
    }
    const html = new TextDecoder("utf-8").decode(bytes);
    if (!res.ok || looksLikeCaptchaOrBlock(res.status, html)) {
      return {
        ok: false,
        provider: this.id,
        candidates: [],
        status: res.status,
        retryAfterHeader: res.headers.get("retry-after"),
        captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, html),
        errorReason: `eventbrite_city_http_${res.status}`,
      };
    }
    const candidates = parseEventbriteCityJsonLd(html, query.city, query, this.pacing.cacheTtlMs);
    return { ok: true, provider: this.id, candidates, status: res.status };
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    const token = ctx.env.EVENTBRITE_API_TOKEN?.trim();
    const orgId = ctx.env.EVENTBRITE_ORG_ID?.trim();
    const publicEnabled =
      ctx.env.EVENTBRITE_PUBLIC_CITY_DISCOVERY === "1" ||
      Boolean(devLoopbackUrl(ctx.env.EVENTBRITE_WEB_BASE_URL, ctx.env)) ||
      !(token && orgId);

    try {
      const merged: RawExternalCandidate[] = [];
      let lastStatus = 200;
      if (token && orgId) {
        const owned = await this.fetchOwnedOrgEvents(token, orgId, query, ctx);
        if (owned.captchaOrBlockDetected) return owned;
        if (owned.ok) {
          merged.push(...owned.candidates);
          lastStatus = owned.status;
        } else if (!publicEnabled) {
          return owned;
        }
      }
      if (publicEnabled && merged.length < query.limit) {
        const pub = await this.fetchCityJsonLdEvents(query, ctx);
        if (pub.captchaOrBlockDetected) return pub;
        if (pub.ok) {
          merged.push(...pub.candidates);
          lastStatus = pub.status;
        } else if (merged.length === 0) {
          return pub;
        }
      }
      return { ok: true, provider: this.id, candidates: merged.slice(0, query.limit), status: lastStatus };
    } catch (err) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: err instanceof Error ? err.message : String(err) };
    }
  }
}

export class PartifulMemberEventsProvider implements ExternalRecProvider {
  readonly id = "partiful_member" as const;
  readonly supportedDomains = ["friendship"] as const;
  readonly supportedKinds = ["ExtPublicEvent"] as const;
  readonly allowsMinors = false;
  readonly pacing = {
    complianceMode: "official_api_opt_in" as const,
    cacheTtlMs: 4 * HOUR,
    staleWhileRevalidateMs: 8 * HOUR,
    providerLimitPerHour: 30,
    cityLimitPerHour: 10,
    burst: 2,
    maxConcurrency: 1,
    maxResponseBytes: 1024 * 1024,
    timeoutMs: 8_000,
  };

  private readonly submittedUrlsByCity: Readonly<Partial<Record<City, readonly string[]>>>;

  constructor(opts: { submittedUrlsByCity?: Partial<Record<City, readonly string[]>> } = {}) {
    this.submittedUrlsByCity = opts.submittedUrlsByCity ?? {};
  }

  isConfigured(): boolean {
    return Object.values(this.submittedUrlsByCity).some(list => (list?.length ?? 0) > 0);
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    const rawUrls = this.submittedUrlsByCity[query.city] ?? [];
    const verified = rawUrls
      .map(normalizeVerifiedPartifulUrl)
      .filter((u): u is string => u !== null)
      .slice(0, Math.min(5, query.limit));
    if (verified.length === 0) {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }

    const mockBase = resolveLoopbackMockBase(ctx.env);
    const defaultPartifulBase = mockBase ? `${mockBase}/web/partiful` : "https://partiful.com";
    const partifulBase = resolveDevLoopbackUrl(ctx.env.PARTIFUL_WEB_BASE_URL, defaultPartifulBase, ctx.env);
    const fetchFn = ctx.fetchImpl ?? fetch;
    const candidates: RawExternalCandidate[] = [];
    for (const url of verified) {
      const slugForFetch = url.split("/e/")[1] ?? "";
      const fetchUrl = partifulBase === "https://partiful.com"
        ? url
        : `${partifulBase}/e/${encodeURIComponent(slugForFetch)}`;
      try {
        const res = await fetchFn(fetchUrl, {
          method: "GET",
          redirect: "error",
          headers: { accept: "text/html, application/json;q=0.9", "user-agent": ctx.userAgent },
          signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, this.pacing.timeoutMs)),
        });
        const bytes = await readCapped(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
        if (bytes === "too_large") {
          void res.body?.cancel().catch(() => {});
          continue;
        }
        const html = new TextDecoder("utf-8").decode(bytes);
        if (!res.ok || looksLikeCaptchaOrBlock(res.status, html)) {
          return {
            ok: false,
            provider: this.id,
            candidates,
            status: res.status,
            retryAfterHeader: res.headers.get("retry-after"),
            captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, html),
            errorReason: `partiful_http_${res.status}`,
          };
        }
        const ld = extractJsonLdEvents(html)[0];
        const title = stripInlineContacts(
          cleanExternalSnippet(
            ld?.name ??
              /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ??
              /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1],
            140,
          ),
        );
        if (!title) continue;
        const summary = stripInlineContacts(
          cleanExternalSnippet(
            ld?.description ??
              /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ??
              "",
            220,
          ),
        ) || `Member-submitted public Partiful event in ${getCity(query.city)?.shortName ?? query.city}`;
        const slugId = url.split("/e/")[1] ?? title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32);
        candidates.push({
          id: `partiful_${query.city}_${slugId}`,
          provider: this.id,
          kind: "ExtPublicEvent",
          domain: "friendship",
          title,
          summary,
          url,
          ...(parseIsoMs(ld?.startDate) !== undefined ? { startsAt: parseIsoMs(ld?.startDate) } : {}),
          tags: [...new Set([...query.publicTags, "partiful"])],
          vettedAllAges: false,
          ttlMs: this.pacing.cacheTtlMs,
        });
      } catch (err) {
        return { ok: false, provider: this.id, candidates, status: 0, errorReason: err instanceof Error ? err.message : String(err) };
      }
    }
    return { ok: true, provider: this.id, candidates, status: 200 };
  }
}

export function inferSinglesActivityKind(text: string): string {
  const lower = text.toLowerCase();
  if (/\b(?:wine\s*bar|wine\s+tasting)\b/.test(lower)) return "wine_bar";
  if (/\b(?:cocktail|mixology|speakeasy)\b/.test(lower)) return "cocktail";
  if (/\b(?:brewery|craft\s+beer|taproom)\b/.test(lower)) return "brewery";
  if (/\b(?:bar\s+crawl|pub\s+crawl|happy\s+hour|drinks\s+mixer)\b/.test(lower)) return "drinks";
  if (/\b(?:comedy|stand[\s-]?up)\b/.test(lower)) return "comedy";
  if (/\b(?:live\s+music|dj\s+night|club\s+night)\b/.test(lower)) return "live_music";
  if (/\b(?:hike|trail|walking\s+tour)\b/.test(lower)) return "hike";
  return "coffee";
}

export function singlesEventPassesRedLines(
  candidate: Pick<RawExternalCandidate, "title" | "summary" | "venue" | "startsAt">,
  redLines?: {
    readonly strictSober?: boolean;
    readonly nonDrinker?: boolean;
    readonly lowWalking?: boolean;
    readonly lowNoise?: boolean;
    readonly daytimeOnly?: boolean;
  },
): boolean {
  if (!redLines) return true;
  const activity = inferSinglesActivityKind(`${candidate.title} ${candidate.summary} ${candidate.venue ?? ""}`);
  const isAfterDark = /\b(?:night|evening|late|8\s*pm|9\s*pm|10\s*pm)\b/i.test(`${candidate.title} ${candidate.summary}`);
  return dateActivityAllowed(
    activity,
    Boolean(redLines.strictSober),
    Boolean(redLines.nonDrinker),
    Boolean(redLines.lowWalking),
    Boolean(redLines.lowNoise),
    Boolean(redLines.daytimeOnly),
    isAfterDark,
  );
}

export class SinglesCuratedEventsProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "singles_curated";
  readonly supportedDomains = ["dating"] as const;
  readonly supportedKinds = ["ExtDatingSingles"] as const;
  readonly allowsMinors = false;
  readonly pacing = {
    complianceMode: "official_api_opt_in" as const,
    cacheTtlMs: 6 * HOUR,
    staleWhileRevalidateMs: 12 * HOUR,
    providerLimitPerHour: 60,
    cityLimitPerHour: 15,
    burst: 2,
    maxConcurrency: 2,
    maxResponseBytes: 2 * 1024 * 1024,
    timeoutMs: 8_000,
  };

  private readonly backing: readonly ExternalRecProvider[];

  constructor(opts: { backingProviders?: readonly ExternalRecProvider[] } = {}) {
    this.backing = opts.backingProviders ?? [new MeetupEventsProvider(), new LumaEventsProvider(), new EventbriteEventsProvider()];
  }

  isConfigured(env: Record<string, string | undefined>): boolean {
    return this.backing.some(p => p.isConfigured(env));
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (query.audienceCeiling === "AudienceAllAges") {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    const candidates: RawExternalCandidate[] = [];
    for (const provider of this.backing) {
      if (!ctx.fetchImpl && !provider.isConfigured(ctx.env)) continue;
      const res = await provider.fetchCandidates(
        { ...query, domain: "dating", kind: "ExtDatingSingles" },
        ctx,
      );
      if (res.captchaOrBlockDetected) {
        return { ...res, provider: this.id };
      }
      for (const c of res.candidates) {
        candidates.push({
          ...c,
          provider: this.id,
          domain: "dating",
          kind: "ExtDatingSingles",
          vettedAllAges: false,
        });
      }
      if (candidates.length >= query.limit) break;
    }
    return { ok: true, provider: this.id, candidates: candidates.slice(0, query.limit), status: 200 };
  }
}
