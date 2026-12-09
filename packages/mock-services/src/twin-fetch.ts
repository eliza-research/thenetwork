/**
 * Loopback-only HTTP fetch redirector and zero-egress leak guard for The Network Digital Twins.
 *
 * Security & Environment Guardrails:
 * - Active ONLY when a loopback mockBaseUrl (`127.0.0.1`, `localhost`, `::1`) is supplied AND
 *   the runtime environment is NOT `staging` or `production`.
 * - When `strict: true` (default in CI/test harnesses), ANY request targeting a non-loopback host
 *   that has no rewrite rule throws `TwinExternalLeakError` instead of touching the real internet.
 */

import http from "node:http";
import https from "node:https";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
]);

export class TwinExternalLeakError extends Error {
  readonly targetUrl: string;
  readonly hostname: string;

  constructor(targetUrl: string, hostname: string) {
    super(`Blocked external network egress in strict Digital Twin mode: ${hostname} (${targetUrl})`);
    this.name = "TwinExternalLeakError";
    this.targetUrl = targetUrl;
    this.hostname = hostname;
  }
}

export interface TwinFetchRewriteRule {
  readonly id: string;
  readonly match: (url: URL) => boolean;
  readonly rewrite: (url: URL, mockBaseUrl: string) => string;
}

export interface CreateTwinFetchOptions {
  /** Base URL of the running local mock-services server (e.g. http://127.0.0.1:4900). */
  readonly mockBaseUrl?: string | null;
  /** Optional environment map (defaults to process.env). */
  readonly env?: Record<string, string | undefined>;
  /** Underlying fetch implementation (defaults to globalThis.fetch). */
  readonly baseFetch?: typeof fetch;
  /** When true, throws TwinExternalLeakError for any non-loopback URL with no rewrite rule. */
  readonly strict?: boolean;
  /** Optional mock session header (`x-mock-session`) injected onto rewritten requests. */
  readonly sessionId?: string;
  /** Optional Vibestack namespace header (`x-vibestack-namespace`) injected onto rewritten requests. */
  readonly namespace?: string;
  /** Additional custom rewrite rules checked before built-in rules. */
  readonly extraRules?: readonly TwinFetchRewriteRule[];
  /** Opt-in: also guard raw Node `http`/`https` requests so non-loopback calls fail closed. */
  readonly guardNodeHttp?: boolean;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

const NON_DEPLOYED_TWIN_ENVS: ReadonlySet<string> = new Set([
  "dev",
  "development",
  "local",
  "test",
]);

export function isDeployedTwinEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const candidates = [
    env.MARKETING_ENV,
    env.PLATFORM_ENV,
    env.NETWORK_ENV,
    env.NODE_ENV,
  ]
    .map((raw) => raw?.trim().toLowerCase() ?? "")
    .filter(Boolean);
  if (candidates.length === 0) return true;
  return !candidates.every((norm) => NON_DEPLOYED_TWIN_ENVS.has(norm));
}

export function resolveTwinBaseUrl(
  env: Record<string, string | undefined> = process.env,
  explicitBaseUrl?: string | null,
): string | null {
  if (isDeployedTwinEnv(env)) return null;
  const raw = (explicitBaseUrl ?? env.MOCK_SERVICES_URL ?? env.MARKETING_MOCK_BASE_URL)?.trim();
  if (!raw) return null;
  const normalized = raw.replace(/\/+$/, "");
  return isLoopbackUrl(normalized) ? normalized : null;
}

function suffix(url: URL, stripPrefix = ""): string {
  const path = stripPrefix && url.pathname.startsWith(stripPrefix)
    ? url.pathname.slice(stripPrefix.length)
    : url.pathname;
  return `${path}${url.search}`;
}

export const BUILTIN_TWIN_REWRITE_RULES: readonly TwinFetchRewriteRule[] = [
  // ---- LLMs (Surplus Intelligence + OpenAI fallback) ----
  {
    id: "llm_surplus",
    match: (u) => u.hostname.toLowerCase() === "api.surplusintelligence.ai",
    rewrite: (u, base) => `${base}/llm/surplus${suffix(u)}`,
  },
  {
    id: "llm_openai",
    match: (u) => u.hostname.toLowerCase() === "api.openai.com",
    rewrite: (u, base) => `${base}/llm/openai${suffix(u)}`,
  },
  // ---- Cloudflare Workers AI (Clef / Clef-Flash) + Turnstile ----
  {
    id: "cloudflare_workers_ai",
    match: (u) => u.hostname.toLowerCase() === "api.cloudflare.com" && u.pathname.startsWith("/client/v4/"),
    rewrite: (u, base) => `${base}/cf${suffix(u)}`,
  },
  {
    id: "cloudflare_turnstile",
    match: (u) => u.hostname.toLowerCase() === "challenges.cloudflare.com" && u.pathname.startsWith("/turnstile/"),
    rewrite: (u, base) => `${base}${suffix(u)}`,
  },
  {
    id: "cloudflare_r2",
    match: (u) => u.hostname.toLowerCase().endsWith(".r2.cloudflarestorage.com"),
    rewrite: (u, base) => `${base}/s3${suffix(u)}`,
  },
  {
    id: "cloudflare_access",
    match: (u) => u.hostname.toLowerCase().endsWith(".cloudflareaccess.com"),
    rewrite: (u, base) => `${base}/cf-access${suffix(u)}`,
  },
  // ---- Venues (Google Places API New + Yelp Fusion) ----
  {
    id: "google_places",
    match: (u) => u.hostname.toLowerCase() === "places.googleapis.com",
    rewrite: (u, base) => `${base}/google/places${suffix(u)}`,
  },
  {
    id: "yelp_fusion",
    match: (u) => u.hostname.toLowerCase() === "api.yelp.com",
    rewrite: (u, base) => `${base}/venues/yelp${suffix(u)}`,
  },
  // ---- Messaging & OTP (Twilio Verify, Lookup, SMS/Voice; Blooio v4/v1) ----
  {
    id: "twilio_verify",
    match: (u) => u.hostname.toLowerCase() === "verify.twilio.com",
    rewrite: (u, base) => `${base}/twilio/verify${suffix(u)}`,
  },
  {
    id: "twilio_lookup",
    match: (u) => u.hostname.toLowerCase() === "lookups.twilio.com",
    rewrite: (u, base) => `${base}/twilio/lookups${suffix(u)}`,
  },
  {
    id: "twilio_rest",
    match: (u) => u.hostname.toLowerCase() === "api.twilio.com",
    rewrite: (u, base) => `${base}/twilio${suffix(u)}`,
  },
  {
    id: "blooio_v4",
    match: (u) => u.hostname.toLowerCase() === "api.blooio.com",
    rewrite: (u, base) => `${base}/blooio${suffix(u)}`,
  },
  {
    id: "blooio_v1",
    match: (u) => u.hostname.toLowerCase() === "backend.blooio.com",
    rewrite: (u, base) => `${base}/blooio${suffix(u)}`,
  },
  // ---- Email (Resend, SendGrid, Postmark, AgentMail) ----
  {
    id: "resend",
    match: (u) => u.hostname.toLowerCase() === "api.resend.com",
    rewrite: (u, base) => `${base}/email/resend${suffix(u)}`,
  },
  {
    id: "sendgrid",
    match: (u) => u.hostname.toLowerCase() === "api.sendgrid.com",
    rewrite: (u, base) => `${base}/email/sendgrid${suffix(u)}`,
  },
  {
    id: "postmark",
    match: (u) => u.hostname.toLowerCase() === "api.postmarkapp.com",
    rewrite: (u, base) => `${base}/email/postmark${suffix(u)}`,
  },
  {
    id: "agentmail",
    match: (u) => u.hostname.toLowerCase() === "api.agentmail.to",
    rewrite: (u, base) => `${base}/email/agentmail${suffix(u)}`,
  },
  {
    id: "gmail_web",
    match: (u) => u.hostname.toLowerCase() === "mail.google.com",
    rewrite: (u, base) => `${base}/gmail${suffix(u)}`,
  },
  // ---- Payments, Enrichment, Links, Media, Ops ----
  {
    id: "stripe",
    match: (u) => u.hostname.toLowerCase() === "api.stripe.com",
    rewrite: (u, base) => `${base}/ops/stripe${suffix(u)}`,
  },
  {
    id: "tremendous",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return h === "api.tremendous.com" || h === "testflight.tremendous.com";
    },
    rewrite: (u, base) => `${base}/ops/tremendous${suffix(u)}`,
  },
  {
    id: "apollo",
    match: (u) => u.hostname.toLowerCase() === "api.apollo.io",
    rewrite: (u, base) => `${base}/apollo${suffix(u)}`,
  },
  {
    id: "dub",
    match: (u) => u.hostname.toLowerCase() === "api.dub.co",
    rewrite: (u, base) => `${base}/ops/dub${suffix(u)}`,
  },
  {
    id: "rentahuman",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return h === "rentahuman.ai" || h === "www.rentahuman.ai";
    },
    rewrite: (u, base) => `${base}/ops/rentahuman${suffix(u)}`,
  },
  {
    id: "printful",
    match: (u) => u.hostname.toLowerCase() === "api.printful.com",
    rewrite: (u, base) => `${base}/ops/printful${suffix(u)}`,
  },
  {
    id: "fourover",
    match: (u) => u.hostname.toLowerCase() === "api.4over.com",
    rewrite: (u, base) => `${base}/ops/fourover${suffix(u)}`,
  },
  {
    id: "lob",
    match: (u) => u.hostname.toLowerCase() === "api.lob.com",
    rewrite: (u, base) => `${base}/ops/lob${suffix(u)}`,
  },
  {
    id: "elevenlabs",
    match: (u) => u.hostname.toLowerCase() === "api.elevenlabs.io",
    rewrite: (u, base) => `${base}/ops/elevenlabs${suffix(u)}`,
  },
  {
    id: "hedra",
    match: (u) => u.hostname.toLowerCase() === "api.hedra.com",
    rewrite: (u, base) => `${base}/ops/hedra${suffix(u)}`,
  },
  {
    id: "kling",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return h === "api.klingai.com" || h === "api-singapore.klingai.com";
    },
    rewrite: (u, base) => `${base}/ops/kling${suffix(u)}`,
  },
  {
    id: "runway",
    match: (u) => u.hostname.toLowerCase() === "api.dev.runwayml.com" || u.hostname.toLowerCase() === "api.runwayml.com",
    rewrite: (u, base) => `${base}/ops/runway${suffix(u)}`,
  },
  {
    id: "heygen",
    match: (u) => u.hostname.toLowerCase() === "api.heygen.com",
    rewrite: (u, base) => `${base}/ops/heygen${suffix(u)}`,
  },
  {
    id: "osm_tiles",
    match: (u) => /^(?:[abc]\.)?tile\.openstreetmap\.org$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/tiles${suffix(u)}`,
  },
  {
    id: "webhooks_slack",
    match: (u) => u.hostname.toLowerCase() === "hooks.slack.com",
    rewrite: (u, base) => `${base}/webhooks-sink${suffix(u)}`,
  },
  {
    id: "work_comms_daily",
    match: (u) => u.hostname.toLowerCase() === "api.daily.co",
    rewrite: (u, base) => `${base}/work-comms${suffix(u)}`,
  },
  // ---- Eliza Cloud SSO / Delegation ----
  {
    id: "eliza_cloud",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return h === "api.eliza.app" || h === "api-staging.eliza.app" || h === "cloud.eliza.app" || h === "cloud-staging.eliza.app";
    },
    rewrite: (u, base) => `${base}/cloud${suffix(u)}`,
  },
  // ---- Social & Paid Ads ----
  {
    id: "social_x",
    match: (u) => u.hostname.toLowerCase() === "api.x.com" || u.hostname.toLowerCase() === "api.twitter.com",
    rewrite: (u, base) => `${base}/social/x${suffix(u)}`,
  },
  {
    id: "social_instagram",
    match: (u) => u.hostname.toLowerCase() === "graph.instagram.com",
    rewrite: (u, base) => `${base}/social/instagram${suffix(u)}`,
  },
  {
    id: "social_tiktok",
    match: (u) => u.hostname.toLowerCase() === "open.tiktokapis.com",
    rewrite: (u, base) => `${base}/social/tiktok${suffix(u)}`,
  },
  {
    id: "social_reddit_oauth",
    match: (u) => u.hostname.toLowerCase() === "oauth.reddit.com",
    rewrite: (u, base) => `${base}/social/reddit${suffix(u)}`,
  },
  {
    id: "social_linkedin",
    match: (u) => u.hostname.toLowerCase() === "api.linkedin.com",
    rewrite: (u, base) => `${base}/social/linkedin${suffix(u)}`,
  },
  {
    id: "web_linkedin",
    match: (u) => u.hostname.toLowerCase() === "www.linkedin.com" || u.hostname.toLowerCase() === "linkedin.com",
    rewrite: (u, base) => `${base}/web/linkedin${suffix(u)}`,
  },
  {
    id: "social_discord",
    match: (u) => u.hostname.toLowerCase() === "discord.com" && u.pathname.startsWith("/api/"),
    rewrite: (u, base) => `${base}/social/discord${suffix(u)}`,
  },
  {
    id: "social_youtube_api",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      if (h === "youtube.googleapis.com") return true;
      return h === "www.googleapis.com" && (u.pathname.startsWith("/youtube/") || u.pathname.startsWith("/upload/youtube/"));
    },
    rewrite: (u, base) => `${base}/social/youtube_shorts${suffix(u)}`,
  },
  {
    id: "corp_channels_whatsapp",
    match: (u) =>
      u.hostname.toLowerCase() === "graph.facebook.com" &&
      (/\/messages\/?$/i.test(u.pathname) || u.pathname.toLowerCase().startsWith("/whatsapp")),
    rewrite: (u, base) => `${base}/mock/corp/channels/whatsapp${suffix(u)}`,
  },
  {
    id: "ads_meta",
    match: (u) => u.hostname.toLowerCase() === "graph.facebook.com",
    rewrite: (u, base) => `${base}/ads/meta${suffix(u)}`,
  },
  {
    id: "ads_google",
    match: (u) => u.hostname.toLowerCase() === "googleads.googleapis.com",
    rewrite: (u, base) => `${base}/ads/google${suffix(u)}`,
  },
  {
    id: "ads_tiktok",
    match: (u) => u.hostname.toLowerCase() === "business-api.tiktok.com",
    rewrite: (u, base) => `${base}/ads/tiktok${suffix(u)}`,
  },
  {
    id: "ads_reddit",
    match: (u) => u.hostname.toLowerCase() === "ads-api.reddit.com",
    rewrite: (u, base) => `${base}/ads/reddit${suffix(u)}`,
  },
  {
    id: "ads_x",
    match: (u) => u.hostname.toLowerCase() === "ads-api.x.com",
    rewrite: (u, base) => `${base}/ads/x${suffix(u)}`,
  },
  // ---- Public ATS, Job Boards & Local Services ----
  {
    id: "ats_greenhouse",
    match: (u) => u.hostname.toLowerCase() === "boards-api.greenhouse.io",
    rewrite: (u, base) => `${base}/ats/greenhouse${suffix(u)}`,
  },
  {
    id: "ats_lever",
    match: (u) => u.hostname.toLowerCase() === "api.lever.co",
    rewrite: (u, base) => `${base}/ats/lever${suffix(u)}`,
  },
  {
    id: "ats_ashby",
    match: (u) => u.hostname.toLowerCase() === "api.ashbyhq.com",
    rewrite: (u, base) => `${base}/ats/ashby${suffix(u)}`,
  },
  {
    id: "jobs_adzuna",
    match: (u) => u.hostname.toLowerCase() === "api.adzuna.com",
    rewrite: (u, base) => `${base}/jobs/adzuna${suffix(u)}`,
  },
  {
    id: "exchange_taskrabbit",
    match: (u) => u.hostname.toLowerCase() === "partner-api.taskrabbit.com",
    rewrite: (u, base) => `${base}/exchange/taskrabbit${suffix(u)}`,
  },
  {
    id: "exchange_thumbtack",
    match: (u) => u.hostname.toLowerCase() === "pro-api.thumbtack.com",
    rewrite: (u, base) => `${base}/exchange/thumbtack${suffix(u)}`,
  },
  {
    id: "yelp_mcp",
    match: (u) => u.hostname.toLowerCase() === "mcp.yelp.com",
    rewrite: (u, base) => `${base}/mcp/yelp${u.search}`,
  },
  {
    id: "indeed_mcp",
    match: (u) => u.hostname.toLowerCase() === "mcp.indeed.com",
    rewrite: (u, base) => `${base}/mcp/jobs${u.search}`,
  },
  {
    id: "meetup_graphql",
    match: (u) => u.hostname.toLowerCase() === "api.meetup.com",
    rewrite: (u, base) => `${base}/events/meetup${suffix(u)}`,
  },
  {
    id: "luma_api",
    match: (u) => u.hostname.toLowerCase() === "public-api.luma.com" || u.hostname.toLowerCase() === "api.lu.ma",
    rewrite: (u, base) => {
      if (u.pathname.startsWith("/public/v1/")) {
        return `${base}/ops/luma${suffix(u)}`;
      }
      return `${base}/events/luma${suffix(u)}`;
    },
  },
  {
    id: "luma_web",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return h === "lu.ma" || h === "luma.com" || h === "www.luma.com";
    },
    rewrite: (u, base) => `${base}/web/luma${suffix(u)}`,
  },
  {
    id: "eventbrite_api",
    match: (u) => u.hostname.toLowerCase() === "www.eventbriteapi.com" || u.hostname.toLowerCase() === "eventbriteapi.com",
    rewrite: (u, base) => `${base}/events/eventbrite${suffix(u)}`,
  },
  {
    id: "eventbrite_web",
    match: (u) => /^(?:www\.)?eventbrite\.[a-z.]+$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/eventbrite${suffix(u)}`,
  },
  {
    id: "partiful_web",
    match: (u) => u.hostname.toLowerCase() === "partiful.com" || u.hostname.toLowerCase() === "www.partiful.com",
    rewrite: (u, base) => `${base}/web/partiful${suffix(u)}`,
  },
  {
    id: "nyc_parks_feed",
    match: (u) => u.hostname.toLowerCase() === "data.cityofnewyork.us" && u.pathname.includes("w3wp-dpdi"),
    rewrite: (u, base) => `${base}/discovery/nyc-parks${u.search}`,
  },
  {
    id: "nyc_opendata",
    match: (u) => u.hostname.toLowerCase() === "data.cityofnewyork.us",
    rewrite: (u, base) =>
      u.pathname.includes("fudw-fenu") || u.pathname.includes("fudw-fgrp")
        ? `${base}/municipal/nyc.json${u.search}`
        : `${base}/discovery/opendata/nyc${u.search}`,
  },
  {
    id: "nys_sla",
    match: (u) => u.hostname.toLowerCase() === "data.ny.gov",
    rewrite: (u, base) =>
      u.pathname.includes("hrvs-fxs2")
        ? `${base}/discovery/nys-sla-pending${u.search}`
        : `${base}/discovery/nys-sla${u.search}`,
  },
  {
    id: "sf_opendata",
    match: (u) => u.hostname.toLowerCase() === "data.sfgov.org",
    rewrite: (u, base) => `${base}/discovery/opendata/sf${u.search}`,
  },
  {
    id: "la_opendata",
    match: (u) => u.hostname.toLowerCase() === "data.lacity.org",
    rewrite: (u, base) => `${base}/discovery/opendata/la${u.search}`,
  },
  {
    id: "chicago_opendata",
    match: (u) => u.hostname.toLowerCase() === "data.cityofchicago.org",
    rewrite: (u, base) =>
      u.pathname.includes("4ijn-s7e5") || u.pathname.includes("nrmj-3kcf") || u.pathname.includes("r5kz-chrr")
        ? `${base}/discovery/opendata/chicago${u.search}`
        : `${base}/municipal/chicago.json${u.search}`,
  },
  {
    id: "austin_opendata",
    match: (u) => u.hostname.toLowerCase() === "data.austintexas.gov",
    rewrite: (u, base) => `${base}/discovery/opendata/austin${u.search}`,
  },
  {
    id: "miami_opendata",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return h === "miamidade.gov" || h.endsWith(".miamidade.gov");
    },
    rewrite: (u, base) => `${base}/municipal/miami.json${u.search}`,
  },
  {
    id: "discovery_hn",
    match: (u) => u.hostname.toLowerCase() === "hn.algolia.com",
    rewrite: (u, base) => {
      const p = u.pathname === "/" ? "/api/v1/search" : u.pathname;
      return `${base}/jobs/hn${p}${u.search}`;
    },
  },
  {
    id: "corp_github",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return (
        h === "github.corp.thenetwork.local" ||
        (h === "api.github.com" && u.pathname.startsWith("/repos/"))
      );
    },
    rewrite: (u, base) => `${base}/mock/corp/github${suffix(u)}`,
  },
  {
    id: "discovery_github",
    match: (u) => u.hostname.toLowerCase() === "api.github.com",
    rewrite: (u, base) => {
      const userMatch = /^\/users\/([^/]+)\/?$/.exec(u.pathname);
      if (userMatch) {
        return `${base}/discovery/github/users/${userMatch[1]}${u.search}`;
      }
      return `${base}/discovery/github${u.search}`;
    },
  },
  {
    id: "discovery_arxiv",
    match: (u) => u.hostname.toLowerCase() === "export.arxiv.org" || u.hostname.toLowerCase() === "arxiv.org",
    rewrite: (u, base) => `${base}/discovery/arxiv${u.search}`,
  },
  {
    id: "discovery_reddit",
    match: (u) => u.hostname.toLowerCase() === "www.reddit.com" || u.hostname.toLowerCase() === "reddit.com",
    rewrite: (u, base) => `${base}/discovery/reddit${suffix(u)}`,
  },
  {
    id: "discovery_youtube_rss",
    match: (u) => u.hostname.toLowerCase() === "www.youtube.com" && u.pathname.startsWith("/feeds/videos.xml"),
    rewrite: (u, base) => `${base}/discovery/youtube-rss${u.search}`,
  },
  {
    id: "discovery_openalex",
    match: (u) => u.hostname.toLowerCase() === "api.openalex.org",
    rewrite: (u, base) => `${base}/discovery/openalex${u.search}`,
  },
  {
    id: "discovery_sec",
    match: (u) => u.hostname.toLowerCase() === "efts.sec.gov" || u.hostname.toLowerCase() === "data.sec.gov",
    rewrite: (u, base) => `${base}/discovery/sec${u.search}`,
  },
  {
    id: "discovery_propublica",
    match: (u) => u.hostname.toLowerCase() === "projects.propublica.org",
    rewrite: (u, base) => `${base}/discovery/propublica${u.search}`,
  },
  {
    id: "discovery_clinicaltrials",
    match: (u) => u.hostname.toLowerCase() === "clinicaltrials.gov",
    rewrite: (u, base) => `${base}/discovery/clinicaltrials${u.search}`,
  },
  {
    id: "exchange_craigslist",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return h === "craigslist.org" || h.endsWith(".craigslist.org");
    },
    rewrite: (u, base) => {
      const sub = u.hostname.toLowerCase().split(".")[0] ?? "newyork";
      const cityMap: Record<string, string> = {
        newyork: "nyc",
        nyc: "nyc",
        sfbay: "sf",
        losangeles: "la",
        chicago: "chicago",
        miami: "miami",
      };
      const city = cityMap[sub] ?? "nyc";
      return `${base}/web/exchange/craigslist/${city}${u.pathname === "/" ? "" : u.pathname}${u.search}`;
    },
  },
  {
    id: "exchange_streeteasy",
    match: (u) => /^(?:www\.)?streeteasy\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/exchange/streeteasy${suffix(u)}`,
  },
  {
    id: "exchange_zillow",
    match: (u) => /^(?:www\.)?zillow\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/exchange/zillow${suffix(u)}`,
  },
  {
    id: "exchange_spareroom",
    match: (u) => /^(?:www\.)?spareroom\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/exchange/spareroom${suffix(u)}`,
  },
  {
    id: "exchange_offerup",
    match: (u) => /^(?:www\.)?offerup\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/exchange/offerup${suffix(u)}`,
  },
  {
    id: "exchange_peerspace",
    match: (u) => /^(?:www\.)?peerspace\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/exchange/peerspace${suffix(u)}`,
  },
  {
    id: "exchange_listingsproject",
    match: (u) => /^(?:www\.)?listingsproject\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/exchange/listingsproject${suffix(u)}`,
  },
  {
    id: "exchange_furnishedfinder",
    match: (u) => /^(?:www\.)?furnishedfinder\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/exchange/furnishedfinder${suffix(u)}`,
  },
  {
    id: "exchange_leasebreak",
    match: (u) => /^(?:www\.)?leasebreak\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/exchange/leasebreak${suffix(u)}`,
  },
  {
    id: "exchange_hotpads",
    match: (u) => /^(?:www\.)?hotpads\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/web/exchange/hotpads${suffix(u)}`,
  },
  {
    id: "exchange_fb_marketplace",
    match: (u) =>
      /^(?:www\.|m\.)?facebook\.com$/i.test(u.hostname) &&
      (u.pathname === "/marketplace" || u.pathname.startsWith("/marketplace/")),
    rewrite: (u, base) => `${base}/web/exchange/fb-marketplace${suffix(u, "/marketplace")}`,
  },
  {
    id: "dating_hinge",
    match: (u) => /^(?:www\.|api\.|prod-api\.)?hinge\.co$/i.test(u.hostname),
    rewrite: (u, base) =>
      u.pathname.startsWith("/v1/")
        ? `${base}/dating/hinge${suffix(u)}`
        : `${base}/web/dating/hinge${suffix(u)}`,
  },
  {
    id: "dating_bumble",
    match: (u) => /^(?:www\.|api\.)?bumble\.com$/i.test(u.hostname),
    rewrite: (u, base) =>
      u.pathname.startsWith("/bff/v1/")
        ? `${base}/dating/bumble-bff${suffix(u, "/bff")}`
        : u.pathname.startsWith("/v1/")
          ? `${base}/dating/bumble${suffix(u)}`
          : `${base}/web/dating/bumble${suffix(u)}`,
  },
  {
    id: "dating_tinder",
    match: (u) => /^(?:www\.|api\.)?(?:tinder\.com|gotinder\.com)$/i.test(u.hostname),
    rewrite: (u, base) =>
      u.pathname.startsWith("/v1/")
        ? `${base}/dating/tinder${suffix(u)}`
        : `${base}/web/dating/tinder${suffix(u)}`,
  },
  {
    id: "jobs_wellfound",
    match: (u) => /^(?:www\.|api\.)?wellfound\.com$/i.test(u.hostname),
    rewrite: (u, base) =>
      u.pathname === "/graphql"
        ? `${base}/jobs/wellfound/graphql${u.search}`
        : `${base}/web/linkedin/jobs${u.search}`,
  },
  {
    id: "jobs_yc_workatastartup",
    match: (u) => /^(?:www\.|api\.)?workatastartup\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/jobs/yc/jobs${u.search}`,
  },
  {
    id: "jobs_yc",
    match: (u) => /^(?:www\.|api\.)?ycombinator\.com$/i.test(u.hostname),
    rewrite: (u, base) => {
      const p = u.pathname.toLowerCase();
      if (p.includes("cofounder")) return `${base}/jobs/yc/cofounders${u.search}`;
      if (p.includes("jobs") || p.includes("companies")) return `${base}/jobs/yc/jobs${u.search}`;
      return `${base}/jobs/yc${suffix(u)}`;
    },
  },
  {
    id: "exchange_upwork",
    match: (u) => /^(?:www\.|api\.)?upwork\.com$/i.test(u.hostname),
    rewrite: (u, base) => {
      if (
        u.pathname === "/graphql" ||
        u.pathname.startsWith("/graphql/") ||
        u.pathname.startsWith("/api/") ||
        u.pathname.startsWith("/proposals") ||
        u.pathname.startsWith("/contracts")
      ) {
        return `${base}/exchange/upwork${suffix(u)}`;
      }
      return `${base}/exchange/upwork/jobs${u.search}`;
    },
  },
  {
    id: "exchange_contra",
    match: (u) => /^(?:www\.|api\.)?contra\.com$/i.test(u.hostname),
    rewrite: (u, base) => `${base}/exchange/upwork/jobs${u.search}${u.search ? "&" : "?"}platform=contra`,
  },
  // ---- Autonomous Corporation Digital Twins (All 9 Corp Services & Providers) ----
  {
    id: "corp_video_avatar",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return (
        h === "video-avatar.corp.thenetwork.local" ||
        h.endsWith(".livekit.cloud") ||
        h === "api.simli.ai" ||
        h === "tavusapi.com" ||
        h === "api.recall.ai" ||
        h.endsWith(".recall.ai")
      );
    },
    rewrite: (u, base) => `${base}/mock/corp/video-avatar${suffix(u)}`,
  },
  {
    id: "corp_sponsorship",
    match: (u) => u.hostname.toLowerCase() === "sponsorship.corp.thenetwork.local",
    rewrite: (u, base) => `${base}/mock/corp/sponsorship${suffix(u)}`,
  },
  {
    id: "corp_compute_pool",
    match: (u) => u.hostname.toLowerCase() === "compute-pool.corp.thenetwork.local",
    rewrite: (u, base) => `${base}/mock/corp/compute-pool${suffix(u)}`,
  },
  {
    id: "corp_missions",
    match: (u) => u.hostname.toLowerCase() === "missions.corp.thenetwork.local",
    rewrite: (u, base) => `${base}/mock/corp/missions${suffix(u)}`,
  },
  {
    id: "corp_evolution",
    match: (u) => u.hostname.toLowerCase() === "evolution.corp.thenetwork.local",
    rewrite: (u, base) => `${base}/mock/corp/evolution${suffix(u)}`,
  },
  {
    id: "corp_treasury",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return h === "treasury.corp.thenetwork.local" || h === "api.mercury.com";
    },
    rewrite: (u, base) => `${base}/mock/corp/treasury${suffix(u)}`,
  },
  {
    id: "corp_demand_exchange",
    match: (u) => u.hostname.toLowerCase() === "demand-exchange.corp.thenetwork.local",
    rewrite: (u, base) => `${base}/mock/corp/demand-exchange${suffix(u)}`,
  },
  {
    id: "corp_channels_telegram",
    match: (u) => u.hostname.toLowerCase() === "api.telegram.org",
    rewrite: (u, base) => `${base}/mock/corp/channels/telegram${suffix(u)}`,
  },
  {
    id: "corp_channels",
    match: (u) => u.hostname.toLowerCase() === "channels.corp.thenetwork.local",
    rewrite: (u, base) => `${base}/mock/corp/channels${suffix(u)}`,
  },
  {
    id: "corp_gpu",
    match: (u) => {
      const h = u.hostname.toLowerCase();
      return (
        h === "gpu.corp.thenetwork.local" ||
        h === "api.runpod.ai" ||
        h === "cloud.lambdalabs.com" ||
        h === "api.hetzner.cloud"
      );
    },
    rewrite: (u, base) => {
      const h = u.hostname.toLowerCase();
      if (h === "cloud.lambdalabs.com" && u.pathname.startsWith("/api/v1/")) {
        return `${base}/mock/corp/gpu/lambda${suffix(u, "/api")}`;
      }
      return `${base}/mock/corp/gpu${suffix(u)}`;
    },
  },
];

export function rewriteUrlToTwin(
  rawUrl: string,
  mockBaseUrl: string,
  extraRules: readonly TwinFetchRewriteRule[] = [],
): { rewrittenUrl: string; ruleId: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const normalizedBase = mockBaseUrl.replace(/\/+$/, "");
  for (const rule of extraRules) {
    if (rule.match(parsed)) {
      return { rewrittenUrl: rule.rewrite(parsed, normalizedBase), ruleId: rule.id };
    }
  }
  for (const rule of BUILTIN_TWIN_REWRITE_RULES) {
    if (rule.match(parsed)) {
      return { rewrittenUrl: rule.rewrite(parsed, normalizedBase), ruleId: rule.id };
    }
  }
  return null;
}

const MAX_REDIRECT_HOPS = 10;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

function originOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "";
  }
}

/**
 * Create a `fetch` wrapper that routes known external service URLs to a local loopback
 * Digital Twins server and optionally blocks any unrewritten non-loopback egress (`strict: true`).
 *
 * Refuses to activate in `staging` or `production` environments, or when `mockBaseUrl` is non-loopback.
 */
export function createTwinFetch(opts: CreateTwinFetchOptions = {}): typeof fetch {
  const baseFetch = opts.baseFetch ?? globalThis.fetch;
  const env = opts.env ?? process.env;
  const mockBase = resolveTwinBaseUrl(env, opts.mockBaseUrl);
  const strict = opts.strict === true;
  const extraRules = opts.extraRules ?? [];

  if (!mockBase && (!strict || isDeployedTwinEnv(env))) {
    return baseFetch;
  }

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const initialUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const callerRedirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    const manualOrError = callerRedirect === "manual" || callerRedirect === "error";

    const effectiveNamespace = opts.namespace ?? opts.sessionId;
    const stampIsolationHeaders = (headers: Headers): void => {
      if (opts.sessionId && !headers.has("x-mock-session")) {
        headers.set("x-mock-session", opts.sessionId);
      }
      if (effectiveNamespace && !headers.has("x-vibestack-namespace")) {
        headers.set("x-vibestack-namespace", effectiveNamespace);
      }
    };

    let method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const baseHeaders = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => baseHeaders.set(k, v));
    }
    let body: BodyInit | null | undefined =
      init?.body !== undefined
        ? init.body
        : input instanceof Request && method !== "GET" && method !== "HEAD"
          ? await input.clone().arrayBuffer()
          : undefined;

    let currentUrl = initialUrl;
    let logicalUrl = initialUrl;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const headers = new Headers(baseHeaders);
      let targetUrl: string;

      if (isLoopbackUrl(currentUrl)) {
        targetUrl = currentUrl;
        stampIsolationHeaders(headers);
      } else if (mockBase) {
        const hit = rewriteUrlToTwin(currentUrl, mockBase, extraRules);
        if (hit) {
          targetUrl = hit.rewrittenUrl;
          stampIsolationHeaders(headers);
          headers.set("x-twin-original-url", currentUrl);
        } else if (strict) {
          throw new TwinExternalLeakError(currentUrl, hostOf(currentUrl));
        } else {
          targetUrl = currentUrl;
        }
      } else {
        // !mockBase && strict && !isDeployedTwinEnv
        throw new TwinExternalLeakError(currentUrl, hostOf(currentUrl));
      }

      const nextInit: RequestInit = {
        ...init,
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: manualOrError ? callerRedirect : "manual",
      };
      if (body === undefined && "body" in nextInit) {
        delete nextInit.body;
      }

      const res = await baseFetch(targetUrl, nextInit);

      if (manualOrError || !REDIRECT_STATUSES.has(res.status)) {
        return res;
      }

      const location = res.headers.get("location");
      if (!location) {
        return res;
      }

      res.body?.cancel().catch(() => {});

      if (hop >= MAX_REDIRECT_HOPS) {
        throw new TypeError(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
      }

      let nextUrl: string;
      try {
        nextUrl = new URL(location, targetUrl).href;
      } catch {
        throw new TwinExternalLeakError(location, hostOf(location));
      }

      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        baseHeaders.delete("content-type");
        baseHeaders.delete("content-length");
      }

      let logicalNextUrl = nextUrl;
      if (isLoopbackUrl(nextUrl) && !isLoopbackUrl(logicalUrl)) {
        logicalNextUrl = logicalUrl;
      } else {
        try {
          logicalNextUrl = new URL(location, logicalUrl).href;
        } catch {
          logicalNextUrl = nextUrl;
        }
      }
      if (
        originOf(nextUrl) !== originOf(targetUrl) &&
        originOf(logicalNextUrl) !== originOf(logicalUrl)
      ) {
        baseHeaders.delete("authorization");
        baseHeaders.delete("cookie");
      }
      baseHeaders.delete("x-twin-original-url");

      logicalUrl = logicalNextUrl;
      currentUrl = nextUrl;
    }

    throw new TypeError(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
  }) as typeof fetch;
}

export interface InstallNodeHttpEgressGuardOptions {
  /** Optional environment map (defaults to process.env). */
  readonly env?: Record<string, string | undefined>;
  /** Additional hostnames allowed in addition to loopback hosts. */
  readonly allowHosts?: readonly string[];
}

export type InstalledNodeHttpEgressGuard = (() => void) & {
  restore: () => void;
};

function normalizeHostCandidate(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
  }
  // Strip :port on IPv4 or hostnames (leave bare IPv6 like ::1 intact)
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > 0 && trimmed.indexOf(":") === colonIdx && /^\d+$/.test(trimmed.slice(colonIdx + 1))) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

function resolveNodeHttpTarget(
  defaultProtocol: "http:" | "https:",
  first: unknown,
  second: unknown,
): { url: string; hostname: string; isSocketPath: boolean } {
  const optsObj =
    first && typeof first === "object" && !(first instanceof URL)
      ? (first as http.RequestOptions)
      : second && typeof second === "object"
        ? (second as http.RequestOptions)
        : undefined;

  if (typeof first === "string" || first instanceof URL) {
    const rawUrl = typeof first === "string" ? first : first.href;
    let parsedHost = "";
    try {
      const parsed = new URL(rawUrl);
      parsedHost = normalizeHostCandidate(parsed.hostname);
    } catch {
      parsedHost = normalizeHostCandidate(rawUrl);
    }
    const overrideRaw =
      (typeof optsObj?.hostname === "string" && optsObj.hostname.trim()) ||
      (typeof optsObj?.host === "string" && optsObj.host.trim()) ||
      "";
    const hostname = overrideRaw ? normalizeHostCandidate(overrideRaw) : parsedHost;
    return { url: rawUrl, hostname, isSocketPath: false };
  }

  if (optsObj?.socketPath) {
    return { url: `unix://${optsObj.socketPath}`, hostname: "localhost", isSocketPath: true };
  }

  const rawHost =
    (typeof optsObj?.hostname === "string" && optsObj.hostname.trim()) ||
    (typeof optsObj?.host === "string" && optsObj.host.trim()) ||
    "localhost";
  const hostname = normalizeHostCandidate(rawHost);
  const protocol = typeof optsObj?.protocol === "string" && optsObj.protocol ? optsObj.protocol : defaultProtocol;
  const portPart = optsObj?.port !== undefined && optsObj?.port !== null ? `:${optsObj.port}` : "";
  const pathPart = typeof optsObj?.path === "string" && optsObj.path ? optsObj.path : "/";
  return { url: `${protocol}//${hostname}${portPart}${pathPart}`, hostname, isSocketPath: false };
}

/**
 * Opt-in loopback-only egress guard for raw Node `http.request`, `http.get`,
 * `https.request`, and `https.get`.
 *
 * Refuses to activate in `staging` or `production` environments (`isDeployedTwinEnv`).
 * Any non-loopback request throws `TwinExternalLeakError` synchronously before a socket opens.
 */
export function installNodeHttpEgressGuard(
  opts: InstallNodeHttpEgressGuardOptions = {},
): InstalledNodeHttpEgressGuard {
  const env = opts.env ?? process.env;
  if (isDeployedTwinEnv(env)) {
    const noop = (): void => {};
    return Object.assign(noop, { restore: noop });
  }

  const allowed = new Set<string>(LOOPBACK_HOSTS);
  for (const host of opts.allowHosts ?? []) {
    const norm = normalizeHostCandidate(host);
    if (norm) allowed.add(norm);
  }

  const origHttpRequest = http.request;
  const origHttpGet = http.get;
  const origHttpsRequest = https.request;
  const origHttpsGet = https.get;

  const assertLoopback = (defaultProtocol: "http:" | "https:", args: unknown[]): void => {
    const target = resolveNodeHttpTarget(defaultProtocol, args[0], args[1]);
    if (target.isSocketPath) return;
    if (!target.hostname || !allowed.has(target.hostname)) {
      throw new TwinExternalLeakError(target.url, target.hostname || target.url);
    }
  };

  const wrappedHttpRequest = function guardedHttpRequest(
    this: unknown,
    ...args: Parameters<typeof http.request>
  ): ReturnType<typeof http.request> {
    assertLoopback("http:", args);
    return origHttpRequest.apply(this, args);
  } as typeof http.request;

  const wrappedHttpGet = function guardedHttpGet(
    this: unknown,
    ...args: Parameters<typeof http.get>
  ): ReturnType<typeof http.get> {
    assertLoopback("http:", args);
    return origHttpGet.apply(this, args);
  } as typeof http.get;

  const wrappedHttpsRequest = function guardedHttpsRequest(
    this: unknown,
    ...args: Parameters<typeof https.request>
  ): ReturnType<typeof https.request> {
    assertLoopback("https:", args);
    return origHttpsRequest.apply(this, args);
  } as typeof https.request;

  const wrappedHttpsGet = function guardedHttpsGet(
    this: unknown,
    ...args: Parameters<typeof https.get>
  ): ReturnType<typeof https.get> {
    assertLoopback("https:", args);
    return origHttpsGet.apply(this, args);
  } as typeof https.get;

  http.request = wrappedHttpRequest;
  http.get = wrappedHttpGet;
  https.request = wrappedHttpsRequest;
  https.get = wrappedHttpsGet;

  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    if (http.request === wrappedHttpRequest) http.request = origHttpRequest;
    if (http.get === wrappedHttpGet) http.get = origHttpGet;
    if (https.request === wrappedHttpsRequest) https.request = origHttpsRequest;
    if (https.get === wrappedHttpsGet) https.get = origHttpsGet;
  };

  return Object.assign(restore, { restore });
}

export type InstalledTwinFetch = (() => void) & {
  fetch: typeof fetch;
  restore: () => void;
};

/**
 * Install `createTwinFetch` on `globalThis.fetch` (defaulting to `strict: true`)
 * so ANY unrewritten external HTTP call throws `TwinExternalLeakError` immediately.
 * When `guardNodeHttp: true`, also installs `installNodeHttpEgressGuard`.
 * Returns a callable disposer function that also exposes `.restore()` and `.fetch`.
 */
export function installTwinFetch(opts: CreateTwinFetchOptions = {}): InstalledTwinFetch {
  const previousFetch = globalThis.fetch;
  const wrapped = createTwinFetch({
    strict: true,
    ...opts,
    baseFetch: opts.baseFetch ?? previousFetch,
  });
  globalThis.fetch = wrapped;
  const nodeGuard = opts.guardNodeHttp ? installNodeHttpEgressGuard({ env: opts.env }) : null;
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    nodeGuard?.restore();
    if (globalThis.fetch === wrapped) {
      globalThis.fetch = previousFetch;
    }
  };
  return Object.assign(restore, { fetch: wrapped, restore });
}
