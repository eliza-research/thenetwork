import {
  CITY_TZ,
  loveActivityAllowed,
  devLoopbackUrl,
  extractTagsDeterministic,
  fromLocal,
  getCity,
  HOUR,
  localParts,
  LUMA_API_BASE,
  MEETUP_GRAPHQL_ENDPOINT,
  resolveDevLoopbackUrl,
  timeZoneOf,
  type City,
  type ExternalRecKind,
  type ExternalRecProviderId,
  type RawExternalCandidate,
  type SanitizedExternalQuery,
} from "@thenetwork/core";
import { readCapped } from "@thenetwork/core/body";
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
  return devLoopbackUrl(env.MOCK_SERVICES_URL, env) ?? null;
}

export function normalizeVerifiedPartifulUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const match = PARTIFUL_MEMBER_URL_RE.exec(trimmed);
  return match ? `https://partiful.com/e/${match[1]}` : null;
}

function isCancelledOrPostponedJsonLdEvent(obj: Record<string, unknown>): boolean {
  const raw = obj.eventStatus;
  const values = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  return values.some(
    v => typeof v === "string" && /(?:^|\/)Event(?:Cancelled|Postponed)$/.test(v.trim()),
  );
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
        const rawType = obj["@type"];
        const types = typeof rawType === "string" ? [rawType] : Array.isArray(rawType) ? rawType : [];
        if (types.some(t => typeof t === "string" && /Event$/i.test(t)) && typeof obj.name === "string") {
          out.push(obj);
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }
  return out;
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isDateOnlyString(raw: unknown): raw is string {
  return typeof raw === "string" && DATE_ONLY_RE.test(raw.trim());
}

function parseIsoMs(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : undefined;
}

function parseEventDateTime(raw: unknown, nowMs: number | undefined): { startsAt: number | undefined; isPast: boolean } {
  if (typeof raw !== "string" || !raw.trim()) return { startsAt: undefined, isPast: false };
  const trimmed = raw.trim();
  if (DATE_ONLY_RE.test(trimmed)) {
    const dayStartUtc = Date.parse(`${trimmed}T00:00:00Z`);
    // Date-only values (e.g. Eventbrite JSON-LD "2026-12-11") carry no start hour.
    // Do not set startsAt to UTC midnight (which becomes 19:00 EST and falsely triggers isAfterDark).
    const isPast = nowMs !== undefined && Number.isFinite(dayStartUtc) && dayStartUtc + 36 * HOUR <= nowMs;
    return { startsAt: undefined, isPast };
  }
  const startsAt = parseIsoMs(trimmed);
  return { startsAt, isPast: isEventPast(startsAt, nowMs) };
}

function localEventStartBound(startDate: unknown, location: unknown, city: City): number | undefined {
  if (!isDateOnlyString(startDate) || !location || typeof location !== "object") return;
  const place = location as Record<string, unknown>;
  if (place["@type"] !== "Place" || !place.address || typeof place.address !== "object") return;
  const address = place.address as Record<string, unknown>;
  const locality = typeof address.addressLocality === "string" ? address.addressLocality.trim().toLowerCase() : "";
  const region = typeof address.addressRegion === "string" ? address.addressRegion.trim().toLowerCase() : "";
  const spec = getCity(city);
  if (address.addressCountry !== "US" || !region || !spec?.externalSlugs?.eventbrite?.startsWith(`${region}--`)) return;
  const nycBorough = city === "nyc" && (locality === "the bronx" || locality === "staten island");
  if (!nycBorough && ![spec.name, spec.shortName, ...spec.aliases].some(name => name.toLowerCase() === locality)) return;
  const date = new Date(startDate.trim());
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== startDate.trim()) return;
  return fromLocal(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate() + 1, 0, timeZoneOf(city));
}

function isEventPast(startsAt: number | undefined, nowMs: number | undefined): boolean {
  return nowMs !== undefined && startsAt !== undefined && startsAt <= nowMs;
}

export function extractEventTags(
  parts: readonly (string | undefined)[],
  kind: ExternalRecKind,
  fallbackTag: string,
): string[] {
  const text = parts
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .join(" ");
  if (text) {
    const lane = kind === "ExtLoveSingles" ? "Love" : "Friend";
    const extracted = extractTagsDeterministic(text, { lane, isMinor: false, maxTags: 8 }).tags
      .filter(t => t.polarity !== "avoids")
      .map(t => t.tagId);
    const unique = [...new Set(extracted)];
    if (unique.length > 0) return unique;
  }
  const cleanFallback = fallbackTag.trim().toLowerCase();
  return cleanFallback ? [cleanFallback] : [];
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
  return terms.some(term => term.length >= 2 && new RegExp(`\\b${term}\\b`).test(lower));
}

// A structured venue city is a whole locality name, not address text: match it
// exactly so "West New York" does not pass an NYC search via the "new york"
// substring, while zone localities such as Staten Island still count as NYC.
function cityMatchesLocality(locality: string, city: City): boolean {
  const lower = locality.trim().toLowerCase().replace(/\s+/g, " ");
  if (!lower) return true;
  const spec = getCity(city);
  if (!spec) return true;
  const terms = new Set([spec.id, spec.name.toLowerCase(), spec.shortName.toLowerCase(),
    ...spec.aliases.map(a => a.toLowerCase()), ...spec.zones.map(z => z.name.toLowerCase())]);
  return terms.has(lower);
}

const QUEENS_POSTAL_LOCALITIES = new Set([
  "flushing", "jamaica", "long island city", "astoria", "forest hills", "jackson heights", "elmhurst",
  "corona", "woodside", "sunnyside", "ridgewood", "bayside", "fresh meadows", "rego park", "kew gardens",
  "richmond hill", "ozone park", "howard beach", "far rockaway", "rockaway park", "whitestone",
  "college point", "maspeth", "middle village", "glendale", "east elmhurst", "south ozone park",
  "jamaica estates", "hollis", "queens village", "saint albans", "st. albans", "springfield gardens",
  "rosedale", "cambria heights", "laurelton", "little neck", "douglaston", "oakland gardens", "bellerose",
  "floral park", "glen oaks", "woodhaven", "south richmond hill", "arverne", "breezy point",
]);

function localityMatchesCity(locality: string, region: string, city: City): boolean {
  const specState = /^([a-z]{2})--/.exec(getCity(city)?.externalSlugs?.eventbrite ?? "")?.[1];
  if (/^[a-z]{2}$/.test(region) && specState && region !== specState) return false;
  const lower = locality.toLowerCase().replace(/\s+/g, " ");
  if (city === "nyc" && (lower === "the bronx" || ((region === "ny" || region === "new york") && QUEENS_POSTAL_LOCALITIES.has(lower)))) return true;
  if (getCity(city)?.neighborhoods.some(n => n.aliases.some(a => a.toLowerCase() === lower))) return true;
  return cityMatchesLocality(locality, city);
}

function stringAddressMatchesCity(address: string, city: City): boolean {
  const parts = address.split(",").map(p => p.trim()).filter(Boolean);
  while (parts.length > 0 && /^(?:us|usa|united states|\d{5}(?:-\d{4})?)$/i.test(parts[parts.length - 1]!)) parts.pop();
  if (parts.length < 2) return true;
  const state = /^([a-z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/i.exec(parts[parts.length - 1]!);
  if (!state) return true;
  return localityMatchesCity(parts[parts.length - 2]!, state[1]!.toLowerCase(), city);
}

function structuredLocalityMatchesCity(location: unknown, city: City): boolean {
  if (typeof location === "string") return stringAddressMatchesCity(location, city);
  if (!location || typeof location !== "object") return true;
  const address = (location as Record<string, unknown>).address;
  if (address === undefined || address === null) return true;
  if (typeof address === "string") return stringAddressMatchesCity(address, city);
  if (Array.isArray(address)) return address.every(a => structuredLocalityMatchesCity({ address: a }, city));
  if (typeof address !== "object") return false;
  const a = address as Record<string, unknown>;
  if (a.addressLocality !== undefined && a.addressLocality !== null && typeof a.addressLocality !== "string") return false;
  const locality = typeof a.addressLocality === "string" ? a.addressLocality.trim() : "";
  if (!locality) return true;
  const region = typeof a.addressRegion === "string" ? a.addressRegion.trim().toLowerCase() : "";
  return localityMatchesCity(locality, region, city);
}

const MEETUP_SEARCH_QUERY = `query SearchPublicEvents($query: String!, $lat: Float!, $lon: Float!, $first: Int!) {
  keywordSearch(filter: { query: $query, lat: $lat, lon: $lon, source: EVENTS }, input: { first: $first }) {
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
  readonly supportedDomains = ["friendship", "love"] as const;
  readonly supportedKinds = ["ExtPublicEvent", "ExtLoveSingles"] as const;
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
      query.kind === "ExtLoveSingles" ? "singles mixer" : "",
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
          variables: {
            query: searchStr,
            lat: spec?.center.lat ?? 40.7128,
            lon: spec?.center.lng ?? -74.006,
            first: Math.min(20, query.limit * 2),
          },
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
      const nowMs = ctx.clock.now();
      const candidates: RawExternalCandidate[] = [];
      for (const edge of edges) {
        const ev = edge.node?.result;
        if (!ev) continue;
        const title = stripInlineContacts(cleanExternalSnippet(ev.title, 140));
        const url = typeof ev.eventUrl === "string" ? ev.eventUrl.trim() : "";
        if (!title || !url) continue;
        const startsAt = parseIsoMs(ev.dateTime);
        if (isEventPast(startsAt, nowMs)) continue;
        const venueObj = ev.venue && typeof ev.venue === "object" ? (ev.venue as Record<string, unknown>) : undefined;
        const venueCity = typeof venueObj?.city === "string" ? venueObj.city : undefined;
        if (venueCity && !cityMatchesLocality(venueCity, query.city)) continue;
        const venue = stripInlineContacts(cleanExternalSnippet(venueObj?.name, 100));
        const neighborhood = typeof venueObj?.neighborhood === "string" ? venueObj.neighborhood : undefined;
        const category = typeof ev.category === "string" ? ev.category : undefined;
        const summary = stripInlineContacts(cleanExternalSnippet(ev.description, 220)) || `Meetup event in ${spec?.name ?? query.city}`;
        const idPart = typeof ev.id === "string" ? ev.id : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
        const kind: ExternalRecKind = query.kind === "ExtLoveSingles" ? "ExtLoveSingles" : "ExtPublicEvent";
        const tags = extractEventTags([title, summary, category, venue, neighborhood], kind, "meetup");
        if (kind !== "ExtLoveSingles" && isSinglesEventCandidate({ title, summary, tags })) continue;
        candidates.push({
          id: `meetup_${query.city}_${idPart}`,
          provider: this.id,
          kind,
          domain: kind === "ExtLoveSingles" ? "love" : "friendship",
          title,
          summary,
          url,
          ...(venue ? { venue } : {}),
          ...(startsAt !== undefined ? { startsAt } : {}),
          tags,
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
  nowMs?: number,
): RawExternalCandidate[] {
  const spec = getCity(city);
  const ldEvents = extractJsonLdEvents(html);
  const candidates: RawExternalCandidate[] = [];
  for (const ev of ldEvents) {
    if (isCancelledOrPostponedJsonLdEvent(ev)) continue;
    const title = stripInlineContacts(cleanExternalSnippet(ev.name, 140));
    const rawUrl = typeof ev.url === "string" ? ev.url.trim() : "";
    const canonical = rawUrl.startsWith("https://")
      ? rawUrl
      : rawUrl
        ? `https://lu.ma/${rawUrl.replace(/^\/+/, "")}`
        : "";
    if (!title || !canonical) continue;
    if (!structuredLocalityMatchesCity(ev.location, city)) continue;
    const { startsAt, isPast } = parseEventDateTime(ev.startDate, nowMs);
    if (isPast) continue;
    const endsAt = isDateOnlyString(ev.endDate) ? undefined : parseIsoMs(ev.endDate);
    const venue = stripInlineContacts(cleanExternalSnippet(extractLocationName(ev.location), 100));
    const category = typeof ev.category === "string" ? ev.category : undefined;
    const summary =
      stripInlineContacts(cleanExternalSnippet(ev.description, 220)) ||
      `Public Luma event in ${spec?.name ?? city}`;
    const slugTail = canonical.split("/").filter(Boolean).pop() ?? title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
    const kind: ExternalRecKind = query.kind === "ExtLoveSingles" ? "ExtLoveSingles" : "ExtPublicEvent";
    const tags = extractEventTags([title, summary, category, venue], kind, "luma");
    if (kind !== "ExtLoveSingles" && isSinglesEventCandidate({ title, summary, tags })) continue;
    candidates.push({
      id: `luma_pub_${city}_${slugTail.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40)}`,
      provider: "luma",
      kind,
      domain: kind === "ExtLoveSingles" ? "love" : "friendship",
      title,
      summary,
      url: canonical,
      ...(venue ? { venue } : {}),
      ...(startsAt !== undefined ? { startsAt } : {}),
      ...(endsAt !== undefined ? { endsAt } : {}),
      tags,
      vettedAllAges: false,
      ttlMs,
    });
    if (candidates.length >= query.limit) break;
  }
  return candidates;
}

/**
 * Luma events provider with two cleanly separated modes:
 * 1. Official Luma Public API (`GET /v1/calendars/events/list` — strictly scoped to owned/partner
 *    calendars via `LUMA_API_KEY` + optional `LUMA_CALENDAR_IDS`, NEVER passing `?city=`).
 * 2. Public city JSON-LD discovery (`GET https://lu.ma/{citySlug}`) for broader metro events.
 */
export class LumaEventsProvider implements ExternalRecProvider {
  readonly id = "luma" as const;
  readonly supportedDomains = ["friendship", "love"] as const;
  readonly supportedKinds = ["ExtPublicEvent", "ExtLoveSingles"] as const;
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
    let lastSuccessStatus: number | undefined;
    let firstFailure: ExternalRecProviderResult | undefined;

    for (const calId of targets) {
      if (candidates.length >= query.limit) break;
      try {
        const params = new URLSearchParams({ pagination_limit: String(Math.min(20, query.limit * 2)) });
        if (calId) params.set("calendar_api_id", calId);
        const url = `${apiBase}/v1/calendars/events/list?${params.toString()}`;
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
        const bytes = await readCapped(res, Math.min(ctx.maxResponseBytes, this.pacing.maxResponseBytes));
        if (bytes === "too_large") {
          void res.body?.cancel().catch(() => {});
          firstFailure ??= { ok: false, provider: this.id, candidates: [], status: res.status, errorReason: "response_too_large" };
          continue;
        }
        const text = new TextDecoder("utf-8").decode(bytes);
        if (!res.ok || looksLikeCaptchaOrBlock(res.status, text)) {
          const failure: ExternalRecProviderResult = {
            ok: false,
            provider: this.id,
            candidates: [],
            status: res.status,
            retryAfterHeader: res.headers.get("retry-after"),
            captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, text),
            errorReason: `luma_http_${res.status}`,
          };
          if (failure.captchaOrBlockDetected) return { ...failure, candidates };
          firstFailure ??= failure;
          continue;
        }
        const parsed = JSON.parse(text) as { entries?: Array<Record<string, unknown>>; events?: Array<Record<string, unknown>> };
        lastSuccessStatus = res.status;
        const rows = parsed.entries ?? parsed.events ?? [];
        const nowMs = ctx.clock.now();
        for (const row of rows) {
          const ev = (row.event && typeof row.event === "object" ? row.event : row) as Record<string, unknown>;
          const title = stripInlineContacts(cleanExternalSnippet(ev.name ?? ev.title, 140));
          const rawUrl = typeof ev.url === "string" ? ev.url.trim() : "";
          const canonical = rawUrl.startsWith("https://") ? rawUrl : rawUrl ? `https://lu.ma/${rawUrl.replace(/^\/+/, "")}` : "";
          if (!title || !canonical) continue;
          const startsAt = parseIsoMs(ev.start_at);
          if (isEventPast(startsAt, nowMs)) continue;
          const endsAt = parseIsoMs(ev.end_at);
          const geo = ev.geo_address_info && typeof ev.geo_address_info === "object"
            ? (ev.geo_address_info as Record<string, unknown>)
            : undefined;
          const cityField = [geo?.city, geo?.city_state, geo?.full_address].filter((v): v is string => typeof v === "string").join(" ");
          if (cityField && !cityMatchesAddress(cityField, query.city)) continue;
          const venue = stripInlineContacts(cleanExternalSnippet(geo?.full_address ?? geo?.city_state ?? ev.location, 100));
          const neighborhood = typeof geo?.neighborhood === "string" ? geo.neighborhood : undefined;
          const category = typeof ev.category === "string" ? ev.category : undefined;
          const summary = stripInlineContacts(cleanExternalSnippet(ev.description, 220)) || `Luma calendar event in ${spec?.name ?? query.city}`;
          const idPart = typeof ev.api_id === "string" ? ev.api_id : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
          const kind: ExternalRecKind = query.kind === "ExtLoveSingles" ? "ExtLoveSingles" : "ExtPublicEvent";
          const tags = extractEventTags([title, summary, category, venue, neighborhood], kind, "luma");
          if (kind !== "ExtLoveSingles" && isSinglesEventCandidate({ title, summary, tags })) continue;
          candidates.push({
            id: `luma_${query.city}_${idPart}`,
            provider: this.id,
            kind,
            domain: kind === "ExtLoveSingles" ? "love" : "friendship",
            title,
            summary,
            url: canonical,
            ...(venue ? { venue } : {}),
            ...(startsAt !== undefined ? { startsAt } : {}),
            ...(endsAt !== undefined ? { endsAt } : {}),
            tags,
            vettedAllAges: false,
            ttlMs: this.pacing.cacheTtlMs,
          });
          if (candidates.length >= query.limit) break;
        }
      } catch (err) {
        firstFailure ??= { ok: false, provider: this.id, candidates: [], status: 0, errorReason: err instanceof Error ? err.message : String(err) };
        continue;
      }
    }
    if (lastSuccessStatus === undefined && firstFailure) return firstFailure;
    return { ok: true, provider: this.id, candidates, status: lastSuccessStatus ?? 200 };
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
    const candidates = parseLumaPublicCityHtml(html, query.city, query, this.pacing.cacheTtlMs, ctx.clock.now());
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
  nowMs?: number,
): RawExternalCandidate[] {
  const spec = getCity(city);
  const ldEvents = extractJsonLdEvents(html);
  const candidates: RawExternalCandidate[] = [];
  for (const ev of ldEvents) {
    if (isCancelledOrPostponedJsonLdEvent(ev)) continue;
    const title = stripInlineContacts(cleanExternalSnippet(ev.name, 140));
    const evUrl = typeof ev.url === "string" ? ev.url.trim() : "";
    if (!title || !evUrl) continue;
    if (!structuredLocalityMatchesCity(ev.location, city)) continue;
    const startsBefore = localEventStartBound(ev.startDate, ev.location, city);
    const { startsAt, isPast } = parseEventDateTime(ev.startDate, nowMs);
    if (startsBefore !== undefined ? isEventPast(startsBefore, nowMs) : isPast) continue;
    const endsAt = isDateOnlyString(ev.endDate) ? undefined : parseIsoMs(ev.endDate);
    const venue = stripInlineContacts(cleanExternalSnippet(extractLocationName(ev.location), 100));
    const category = typeof ev.category === "string" ? ev.category : undefined;
    const summary =
      stripInlineContacts(cleanExternalSnippet(ev.description, 220)) ||
      `Eventbrite listing in ${spec?.name ?? city}`;
    const idTail = evUrl.split("/").filter(Boolean).pop() ?? title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
    const kind: ExternalRecKind = query.kind === "ExtLoveSingles" ? "ExtLoveSingles" : "ExtPublicEvent";
    const tags = extractEventTags([title, summary, category, venue], kind, "eventbrite");
    if (kind !== "ExtLoveSingles" && isSinglesEventCandidate({ title, summary, tags })) continue;
    candidates.push({
      id: `eb_${city}_${idTail.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48)}`,
      provider: "eventbrite",
      kind,
      domain: kind === "ExtLoveSingles" ? "love" : "friendship",
      title,
      summary,
      url: evUrl,
      ...(venue ? { venue } : {}),
      ...(startsAt !== undefined ? { startsAt } : {}),
      ...(startsBefore !== undefined ? { startsBefore } : {}),
      ...(endsAt !== undefined ? { endsAt } : {}),
      tags,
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
  readonly supportedDomains = ["friendship", "love"] as const;
  readonly supportedKinds = ["ExtPublicEvent", "ExtLoveSingles"] as const;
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
    const nowMs = ctx.clock.now();
    const candidates: RawExternalCandidate[] = [];
    for (const ev of parsed.events ?? []) {
      const nameObj = ev.name && typeof ev.name === "object" ? (ev.name as Record<string, unknown>) : undefined;
      const title = stripInlineContacts(cleanExternalSnippet(nameObj?.text ?? ev.name ?? ev.title, 140));
      const evUrl = typeof ev.url === "string" ? ev.url.trim() : "";
      if (!title || !evUrl) continue;
      const startObj = ev.start && typeof ev.start === "object" ? (ev.start as Record<string, unknown>) : undefined;
      const endObj = ev.end && typeof ev.end === "object" ? (ev.end as Record<string, unknown>) : undefined;
      const startsAt = parseIsoMs(startObj?.utc ?? ev.start);
      if (isEventPast(startsAt, nowMs)) continue;
      const endsAt = parseIsoMs(endObj?.utc ?? ev.end);
      const venueObj = ev.venue && typeof ev.venue === "object" ? (ev.venue as Record<string, unknown>) : undefined;
      const venueAddr = venueObj?.address && typeof venueObj.address === "object"
        ? (venueObj.address as Record<string, unknown>)
        : undefined;
      const venueCityText = [venueAddr?.city, venueAddr?.localized_address_display, venueObj?.name]
        .filter((v): v is string => typeof v === "string")
        .join(" ");
      if (venueCityText && !cityMatchesAddress(venueCityText, query.city)) continue;
      const venue = stripInlineContacts(cleanExternalSnippet(venueObj?.name, 100));
      const neighborhood = typeof venueAddr?.localized_area_display === "string" ? venueAddr.localized_area_display : undefined;
      const descObj = ev.description && typeof ev.description === "object" ? (ev.description as Record<string, unknown>) : undefined;
      const summary = stripInlineContacts(cleanExternalSnippet(ev.summary ?? descObj?.text ?? "", 220)) || `Eventbrite listing in ${spec?.name ?? query.city}`;
      const idPart = typeof ev.id === "string" ? ev.id : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
      const kind: ExternalRecKind = query.kind === "ExtLoveSingles" ? "ExtLoveSingles" : "ExtPublicEvent";
      const tags = extractEventTags([title, summary, venue, neighborhood], kind, "eventbrite");
      if (kind !== "ExtLoveSingles" && isSinglesEventCandidate({ title, summary, tags })) continue;
      candidates.push({
        id: `eb_org_${query.city}_${idPart}`,
        provider: this.id,
        kind,
        domain: kind === "ExtLoveSingles" ? "love" : "friendship",
        title,
        summary,
        url: evUrl,
        ...(venue ? { venue } : {}),
        ...(startsAt !== undefined ? { startsAt } : {}),
        ...(endsAt !== undefined ? { endsAt } : {}),
        tags,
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
    const kindPath = query.kind === "ExtLoveSingles" ? "singles" : "events";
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
    const candidates = parseEventbriteCityJsonLd(html, query.city, query, this.pacing.cacheTtlMs, ctx.clock.now());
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
    let firstFailure: ExternalRecProviderResult | undefined;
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
          const failure: ExternalRecProviderResult = {
            ok: false,
            provider: this.id,
            candidates: [],
            status: res.status,
            retryAfterHeader: res.headers.get("retry-after"),
            captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, html),
            errorReason: `partiful_http_${res.status}`,
          };
          // A captcha/block stops the whole provider; one dead submitted
          // event (e.g. deleted, 404) must not lose the live ones after it.
          if (failure.captchaOrBlockDetected) return { ...failure, candidates };
          firstFailure ??= failure;
          continue;
        }
        const ld = extractJsonLdEvents(html)[0];
        if (ld && isCancelledOrPostponedJsonLdEvent(ld)) continue;
        const title = stripInlineContacts(
          cleanExternalSnippet(
            ld?.name ??
              /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ??
              /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1],
            140,
          ),
        );
        if (!title) continue;
        const { startsAt, isPast } = parseEventDateTime(ld?.startDate, ctx.clock.now());
        if (isPast) continue;
        const venue = stripInlineContacts(cleanExternalSnippet(extractLocationName(ld?.location), 100));
        const summary = stripInlineContacts(
          cleanExternalSnippet(
            ld?.description ??
              /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] ??
              "",
            220,
          ),
        ) || `Member-submitted public Partiful event in ${getCity(query.city)?.shortName ?? query.city}`;
        const slugId = url.split("/e/")[1] ?? title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32);
        const tags = extractEventTags([title, summary, venue], "ExtPublicEvent", "partiful");
        if (isSinglesEventCandidate({ title, summary, tags })) continue;
        candidates.push({
          id: `partiful_${query.city}_${slugId}`,
          provider: this.id,
          kind: "ExtPublicEvent",
          domain: "friendship",
          title,
          summary,
          url,
          ...(venue ? { venue } : {}),
          ...(startsAt !== undefined ? { startsAt } : {}),
          tags,
          vettedAllAges: false,
          ttlMs: this.pacing.cacheTtlMs,
        });
      } catch (err) {
        firstFailure ??= { ok: false, provider: this.id, candidates: [], status: 0, errorReason: err instanceof Error ? err.message : String(err) };
        continue;
      }
    }
    if (candidates.length === 0 && firstFailure) return firstFailure;
    return { ok: true, provider: this.id, candidates, status: 200 };
  }
}

export interface EventRedLines {
  readonly strictSober?: boolean;
  readonly nonDrinker?: boolean;
  readonly lowWalking?: boolean;
  readonly lowNoise?: boolean;
  readonly daytimeOnly?: boolean;
}

const AFTER_DARK_TEXT_RE = /\b(?:night|evening|late|7\s*pm|8\s*pm|9\s*pm|10\s*pm|11\s*pm)\b/i;

export function inferSinglesActivityKind(text: string): string {
  const lower = text.toLowerCase();
  if (/\b(?:wine\s*bar|wine\s+tasting)\b/.test(lower)) return "wine_bar";
  if (/\b(?:cocktail|mixology|speakeasy)\b/.test(lower)) return "cocktail";
  if (/\b(?:brewery|craft\s+beer|taproom|beer\s+garden)\b/.test(lower)) return "brewery";
  if (/\b(?:bar\s+crawl|pub\s+crawl|happy\s+hour|drinks\s+mixer|open\s+bar|dive\s+bar)\b/.test(lower)) return "drinks";
  if (/\b(?:(?<!(?:juice|coffee|espresso|mocktail|sober)[\s-]+)bars?|pub|tavern)\b/.test(lower)) return "bar";
  if (/\b(?<!(?:soft|non[\s-]?alcoholic)[\s-]+)(?:drinks|beer|wine)\b/.test(lower)) return "drinks";
  if (/\b(?:comedy|stand[\s-]?up)\b/.test(lower)) return "comedy";
  if (/\b(?:live\s+music|dj\s+night|club\s+night|nightclub|concert|rave)\b/.test(lower)) return "live_music";
  if (/\b(?:hike|hiking|trail|walking\s+tour|run\s+club|running\s+club|5k|10k|marathon|climbing|bouldering)\b/.test(lower)) return "hike";
  return "coffee";
}

export const inferEventActivityKind = inferSinglesActivityKind;

function isCandidateAfterDark(
  candidate: Pick<RawExternalCandidate, "title" | "summary" | "startsAt">,
  city?: City,
): boolean {
  if (candidate.startsAt !== undefined && Number.isFinite(candidate.startsAt)) {
    const tz = city ? CITY_TZ[city] : "America/New_York";
    const { hour } = localParts(candidate.startsAt, tz);
    return hour >= 19 || hour < 7;
  }
  return AFTER_DARK_TEXT_RE.test(`${candidate.title} ${candidate.summary}`);
}

export function eventPassesRedLines(
  candidate: Pick<RawExternalCandidate, "title" | "summary" | "venue" | "startsAt">,
  redLines?: EventRedLines,
  city?: City,
): boolean {
  if (!redLines) return true;
  const activity = inferEventActivityKind(`${candidate.title} ${candidate.summary} ${candidate.venue ?? ""}`);
  const isAfterDark = isCandidateAfterDark(candidate, city);
  return loveActivityAllowed(
    activity,
    Boolean(redLines.strictSober),
    Boolean(redLines.nonDrinker),
    Boolean(redLines.lowWalking),
    Boolean(redLines.lowNoise),
    Boolean(redLines.daytimeOnly),
    isAfterDark,
  );
}

export function singlesEventPassesRedLines(
  candidate: Pick<RawExternalCandidate, "title" | "summary" | "venue" | "startsAt">,
  redLines?: EventRedLines,
  city?: City,
): boolean {
  return eventPassesRedLines(candidate, redLines, city);
}

const SINGLES_EVENT_RE = /\b(?:singles|speed[- ]?dat(?:ing|e)|blind[- ]?dat(?:ing|e)|dating\s+(?:mixer|event|night|party|social|walk|run)|matchmaking|pitch[- ]?a[- ]?friend|lock\s+and\s+key|looking\s+for\s+love|single\s+(?:professionals|mixer|night|social|walk|run|dinner|happy\s+hour|mingle|adults?))\b/i;
const SINGLES_TAG_RE = /(?:^|:)(?:singles|dating|romance)$/i;

export function isSinglesEventCandidate(
  candidate: Pick<RawExternalCandidate, "title" | "summary" | "tags">,
): boolean {
  const haystack = `${candidate.title} ${candidate.summary} ${(candidate.tags ?? []).join(" ")}`;
  return SINGLES_EVENT_RE.test(haystack) || (candidate.tags ?? []).some(tag => SINGLES_TAG_RE.test(tag.trim()));
}

export class SinglesCuratedEventsProvider implements ExternalRecProvider {
  readonly id: ExternalRecProviderId = "singles_curated";
  readonly supportedDomains = ["love"] as const;
  readonly supportedKinds = ["ExtLoveSingles"] as const;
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
        { ...query, domain: "love", kind: "ExtLoveSingles" },
        ctx,
      );
      if (res.captchaOrBlockDetected) {
        return { ...res, provider: this.id };
      }
      for (const c of res.candidates) {
        if (!isSinglesEventCandidate(c)) continue;
        candidates.push({
          ...c,
          provider: this.id,
          domain: "love",
          kind: "ExtLoveSingles",
          vettedAllAges: false,
        });
      }
      if (candidates.length >= query.limit) break;
    }
    return { ok: true, provider: this.id, candidates: candidates.slice(0, query.limit), status: 200 };
  }
}
