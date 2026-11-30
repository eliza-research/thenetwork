import {
  getCity,
  HOUR,
  type City,
  type ExternalRecKind,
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

export interface CraigslistCategorySpec {
  readonly code: string;
  readonly exchangeCategory: string;
  readonly kind: ExternalRecKind;
  readonly domain: "exchange" | "business" | "friendship";
}

export const SAFE_CRAIGSLIST_CATEGORIES: Readonly<Record<string, CraigslistCategorySpec>> = {
  housing: { code: "apa", exchangeCategory: "housing", kind: "ExtClassifiedExchange", domain: "exchange" },
  housing_apt: { code: "apa", exchangeCategory: "housing_apt", kind: "ExtClassifiedExchange", domain: "exchange" },
  housing_room_shared: { code: "roo", exchangeCategory: "housing_roommate_search", kind: "ExtClassifiedExchange", domain: "exchange" },
  housing_roommate_search: { code: "roo", exchangeCategory: "housing_roommate_search", kind: "ExtClassifiedExchange", domain: "exchange" },
  housing_sublet: { code: "sub", exchangeCategory: "housing_sublet", kind: "ExtClassifiedExchange", domain: "exchange" },
  items: { code: "sss", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  items_free: { code: "zip", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  items_bikes: { code: "bik", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  items_furniture: { code: "fua", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  items_electronics: { code: "ela", exchangeCategory: "items", kind: "ExtClassifiedExchange", domain: "exchange" },
  services: { code: "bbb", exchangeCategory: "services", kind: "ExtClassifiedExchange", domain: "exchange" },
  rentals: { code: "sss", exchangeCategory: "rentals", kind: "ExtClassifiedExchange", domain: "exchange" },
  gigs: { code: "ggg", exchangeCategory: "gigs", kind: "ExtJobOrGig", domain: "business" },
  gigs_computer: { code: "cpg", exchangeCategory: "gigs", kind: "ExtJobOrGig", domain: "business" },
  gigs_creative: { code: "crg", exchangeCategory: "gigs", kind: "ExtJobOrGig", domain: "business" },
  gigs_event: { code: "evg", exchangeCategory: "gigs", kind: "ExtJobOrGig", domain: "business" },
  jobs: { code: "jjj", exchangeCategory: "jobs", kind: "ExtJobOrGig", domain: "business" },
  jobs_software: { code: "sof", exchangeCategory: "jobs", kind: "ExtJobOrGig", domain: "business" },
  community_adult: { code: "eve", exchangeCategory: "community_adult", kind: "ExtPublicEvent", domain: "friendship" },
};

const BLOCKED_CL_CODES = new Set(["cas", "stp", "msr", "ppa", "rnr", "kid", "chc", "rid", "bar"]);

export function craigslistSlugForCity(city: City): string | undefined {
  return getCity(city)?.externalSlugs?.craigslist;
}

function extractXmlTag(block: string, tag: string): string {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i").exec(block);
  return m ? (m[1] ?? "").trim() : "";
}

function parsePriceFromText(text: string): number | null {
  const m = /\$\s*(\d{1,6}(?:,\d{3})*)/.exec(text);
  if (!m) return null;
  const n = Number(m[1]!.replaceAll(",", ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
}

function isValidCityCraigslistUrl(rawUrl: string, expectedSlug: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.hostname.toLowerCase() !== `${expectedSlug}.craigslist.org`) return null;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseCraigslistRssOrHtml(
  body: string,
  city: City,
  slug: string,
  spec: CraigslistCategorySpec,
  publicTags: readonly string[],
  limit: number,
): RawExternalCandidate[] {
  const out: RawExternalCandidate[] = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRe.exec(body)) !== null && out.length < limit) {
    const block = match[1] ?? "";
    const rawTitle = cleanExternalSnippet(extractXmlTag(block, "title"), 140);
    const rawLink = cleanExternalSnippet(extractXmlTag(block, "link"), 300);
    const rawDesc = cleanExternalSnippet(extractXmlTag(block, "description"), 240);
    const canonicalUrl = isValidCityCraigslistUrl(rawLink, slug);
    const title = stripInlineContacts(rawTitle);
    const summary = stripInlineContacts(rawDesc) || `Craigslist (${slug}) ${spec.exchangeCategory} listing`;
    if (!title || !canonicalUrl) continue;

    const priceCents = spec.code === "zip" ? 0 : parsePriceFromText(`${rawTitle} ${rawDesc}`);
    const idTail = canonicalUrl.split("/").pop()?.replace(/\.html$/i, "") || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32);
    out.push({
      id: `cl_${slug}_${spec.code}_${idTail}`,
      provider: "craigslist",
      kind: spec.kind,
      domain: spec.domain,
      title,
      summary,
      url: canonicalUrl,
      category: spec.exchangeCategory,
      priceCents,
      tags: [...new Set([...publicTags, "craigslist", spec.exchangeCategory])],
      vettedAllAges: false,
      ttlMs: 4 * HOUR,
    });
  }

  if (out.length > 0) return out;

  const htmlLiRe = /<li[^>]*class=["'][^"']*cl-static-search-result[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi;
  while ((match = htmlLiRe.exec(body)) !== null && out.length < limit) {
    const block = match[1] ?? "";
    const href = /href=["']([^"']+)["']/i.exec(block)?.[1] ?? "";
    const titleRaw = /<div[^>]*class=["'][^"']*title[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1] ?? "";
    const priceRaw = /<div[^>]*class=["'][^"']*price[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1] ?? "";
    const hoodRaw = /<div[^>]*class=["'][^"']*location[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1] ?? "";

    const canonicalUrl = isValidCityCraigslistUrl(href, slug);
    const title = stripInlineContacts(cleanExternalSnippet(titleRaw, 140));
    if (!title || !canonicalUrl) continue;
    const hood = stripInlineContacts(cleanExternalSnippet(hoodRaw, 60));
    const priceCents = spec.code === "zip" ? 0 : parsePriceFromText(priceRaw || titleRaw);
    const idTail = canonicalUrl.split("/").pop()?.replace(/\.html$/i, "") || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32);
    out.push({
      id: `cl_${slug}_${spec.code}_${idTail}`,
      provider: "craigslist",
      kind: spec.kind,
      domain: spec.domain,
      title,
      summary: hood ? `Craigslist (${slug}, ${hood}) ${spec.exchangeCategory} listing` : `Craigslist (${slug}) ${spec.exchangeCategory} listing`,
      url: canonicalUrl,
      category: spec.exchangeCategory,
      priceCents,
      tags: [...new Set([...publicTags, "craigslist", spec.exchangeCategory])],
      vettedAllAges: false,
      ttlMs: 4 * HOUR,
    });
  }

  return out;
}

export class CraigslistProvider implements ExternalRecProvider {
  readonly id = "craigslist" as const;
  readonly supportedDomains = ["exchange", "business", "friendship"] as const;
  readonly supportedKinds = ["ExtClassifiedExchange", "ExtJobOrGig", "ExtPublicEvent"] as const;
  readonly allowsMinors = false;
  readonly pacing = {
    complianceMode: "public_syndicated_feed" as const,
    cacheTtlMs: 4 * HOUR,
    staleWhileRevalidateMs: 24 * HOUR,
    providerLimitPerHour: 30,
    cityLimitPerHour: 6,
    burst: 1,
    maxConcurrency: 1,
    maxResponseBytes: 1_500_000,
    timeoutMs: 8_000,
  };

  isConfigured(): boolean {
    return true;
  }

  async fetchCandidates(
    query: SanitizedExternalQuery,
    ctx: ExternalRecFetchContext,
  ): Promise<ExternalRecProviderResult> {
    if (query.audienceCeiling === "AudienceAllAges") {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "craigslist_adults_only" };
    }
    if (!ctx.allowLiveNetwork && !ctx.fetchImpl) {
      return { ok: true, provider: this.id, candidates: [], status: 200 };
    }
    const slug = craigslistSlugForCity(query.city);
    if (!slug) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "missing_craigslist_city_slug" };
    }

    const requestedCat = (query.category ?? (query.kind === "ExtJobOrGig" ? "gigs" : query.kind === "ExtPublicEvent" ? "community_adult" : "items")).toLowerCase();
    if (BLOCKED_CL_CODES.has(requestedCat)) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "craigslist_category_blocked" };
    }
    const spec = SAFE_CRAIGSLIST_CATEGORIES[requestedCat] ?? SAFE_CRAIGSLIST_CATEGORIES.items!;
    if (BLOCKED_CL_CODES.has(spec.code)) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: "craigslist_category_blocked" };
    }

    const searchTerms = query.publicTags
      .map(t => t.split(":").pop()!.replace(/_/g, " "))
      .slice(0, 3)
      .join(" ");
    const params = new URLSearchParams({ format: "rss" });
    if (searchTerms) params.set("query", searchTerms);
    const url = `https://${slug}.craigslist.org/search/${spec.code}?${params.toString()}`;
    const fetchFn = ctx.fetchImpl ?? fetch;

    try {
      const res = await fetchFn(url, {
        method: "GET",
        redirect: "error",
        headers: {
          accept: "application/rss+xml, application/xml, text/html;q=0.8",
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
      // Zero CAPTCHA or anti-bot bypass: fail closed immediately and signal circuit breaker.
      if (!res.ok || looksLikeCaptchaOrBlock(res.status, text)) {
        return {
          ok: false,
          provider: this.id,
          candidates: [],
          status: res.status,
          retryAfterHeader: res.headers.get("retry-after"),
          captchaOrBlockDetected: looksLikeCaptchaOrBlock(res.status, text),
          errorReason: `craigslist_blocked_or_http_${res.status}`,
        };
      }
      const candidates = parseCraigslistRssOrHtml(text, query.city, slug, spec, query.publicTags, query.limit);
      return { ok: true, provider: this.id, candidates, status: res.status };
    } catch (err) {
      return { ok: false, provider: this.id, candidates: [], status: 0, errorReason: err instanceof Error ? err.message : String(err) };
    }
  }
}
