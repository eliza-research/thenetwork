import { setTimeout as sleepMs } from "node:timers/promises";
import type { Clock } from "@thenetwork/core";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { ChaosEngine, type ChaosRule } from "./chaos.ts";
import { jsonResponse, numField, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "./http-helpers.ts";
import {
  getLayer2State,
  seedLayer2State,
  summarizeLayer2State,
  type SeedCity,
  type SeedProfile,
} from "./seeds/index.ts";
import { advanceAdAuctions, handleAdsRequest } from "./services/ads.ts";
import { handleApolloRequest } from "./services/apollo.ts";
import { handleBeaconAndDubRequest } from "./services/beacon.ts";
import { handleBlooioRequest, triggerBlooioInbound } from "./services/blooio.ts";
import { getCloudAuthTwinState, handleCloudAuthRequest, summarizeCloudAuthState } from "./services/cloud-auth.ts";
import { handleDatingRequest } from "./services/dating.ts";
import { getDevicesTwinState, handleDevicesRequest, summarizeDevicesState } from "./services/devices.ts";
import { handleDiscoveryRequest } from "./services/discovery.ts";
import { handleEmailRequest } from "./services/email.ts";
import { handleEventsRequest } from "./services/events.ts";
import { handleExchangeRequest } from "./services/exchange.ts";
import {
  configureGmailWeb,
  createMockGmailClient,
  handleGmailWebRequest,
  injectGmailWebRow,
  setGmailWebFault,
  type MockGmailClient,
} from "./services/gmail-web.ts";
import { handleJobsRequest } from "./services/jobs.ts";
import { addLlmScript, clearLlmScripts, handleLlmRequest } from "./services/llm.ts";
import { handleOpsRequest } from "./services/ops.ts";
import {
  getRentAHumanTwinState,
  handleRentAHumanRequest,
  signRentAHumanPayload,
  summarizeRentAHumanState,
} from "./services/rentahuman.ts";
import { handleS3Request } from "./services/s3.ts";
import { advanceSocialEngagement, handleSocialRequest, triggerSocialInbound } from "./services/social.ts";
import {
  getStripeTwinState,
  handleStripeRequest,
  registerStripeWebhook,
  summarizeStripeState,
} from "./services/stripe.ts";
import { handleTwilioRequest, triggerTwilioDtmf, triggerTwilioInboundSms } from "./services/twilio.ts";
import { handleWdaRequest } from "./services/wda.ts";
import {
  getVenuesTwinState,
  handleVenuesRequest,
  setTwinVenueStatus,
  summarizeVenuesState,
} from "./services/venues.ts";
import { getWorkersAiTwinState, handleWorkersAiRequest, summarizeWorkersAiState } from "./services/workers-ai.ts";
import {
  DEFAULT_MOCK_EPOCH_MS,
  MockStateRegistry,
  type MockServiceName,
  type MockSessionState,
  type SocialPlatform,
  type WebhookSubscription,
} from "./state.ts";
import { createTrafficSseResponse, sanitizeHeaders, TrafficLog, type MockTrafficEntry } from "./traffic.ts";
import { handleWebTwinRequest } from "./web/index.ts";
import {
  signDubPayload,
  signGenericHmacPayload,
  signLumaPayload,
  signStripePayload,
  signSvixPayload,
  signTremendousPayload,
  signTwilioSignature,
  WebhookDispatcher,
} from "./webhooks.ts";

export * from "./state.ts";
export * from "./chaos.ts";
export * from "./traffic.ts";
export * from "./webhooks.ts";
export * from "./twin-fetch.ts";
export {
  getLayer2State,
  seedLayer2State,
  summarizeLayer2State,
  type SeedCity,
  type SeedProfile,
} from "./seeds/index.ts";
export { triggerBlooioInbound } from "./services/blooio.ts";
export { createMockGmailClient, type MockGmailClient } from "./services/gmail-web.ts";
export { triggerSocialInbound } from "./services/social.ts";
export { triggerTwilioDtmf, triggerTwilioInboundSms } from "./services/twilio.ts";
export { handleWdaRequest } from "./services/wda.ts";
export { getCloudAuthTwinState, summarizeCloudAuthState } from "./services/cloud-auth.ts";
export { getDevicesTwinState, summarizeDevicesState } from "./services/devices.ts";
export { getRentAHumanTwinState, signRentAHumanPayload, summarizeRentAHumanState } from "./services/rentahuman.ts";
export { getStripeTwinState, registerStripeWebhook, summarizeStripeState } from "./services/stripe.ts";
export { getVenuesTwinState, setTwinVenueStatus, summarizeVenuesState } from "./services/venues.ts";
export { getWorkersAiTwinState, summarizeWorkersAiState } from "./services/workers-ai.ts";

export interface MockServicesOptions {
  port?: number;
  hostname?: string;
  seed?: number;
  startMs?: number;
  clock?: Clock;
  s3Dir?: string;
  maxTrafficEntries?: number;
  webhookFetch?: typeof fetch;
}

export interface MockHandlerRuntime {
  registry: MockStateRegistry;
  chaos: ChaosEngine;
  traffic: TrafficLog;
  webhooks: WebhookDispatcher;
  fetch: (req: Request) => Promise<Response>;
  setBaseUrl: (baseUrl: string) => void;
  abort: () => void;
}

export interface MockServicesServer extends MockHandlerRuntime {
  server: HttpServer;
  port: number;
  url: string;
  stop: (force?: boolean) => Promise<void>;
}

const SOCIAL_PLATFORMS: readonly SocialPlatform[] = [
  "x",
  "instagram",
  "tiktok",
  "reddit",
  "linkedin",
  "discord",
];

function detectServiceFromPath(pathname: string): MockServiceName | null {
  if (pathname.startsWith("/social/x")) return "x";
  if (pathname.startsWith("/social/instagram")) return "instagram";
  if (pathname.startsWith("/social/tiktok")) return "tiktok";
  if (pathname.startsWith("/social/reddit")) return "reddit";
  if (pathname.startsWith("/social/linkedin")) return "linkedin";
  if (pathname.startsWith("/social/discord")) return "discord";
  if (pathname.startsWith("/blooio/")) return "blooio";
  if (pathname.startsWith("/twilio/")) return "twilio";
  if (pathname.startsWith("/email/resend")) return "resend";
  if (pathname.startsWith("/email/sendgrid")) return "sendgrid";
  if (pathname.startsWith("/email/postmark")) return "postmark";
  if (pathname.startsWith("/email/agentmail")) return "agentmail";
  if (pathname.startsWith("/email/smtp")) return "smtp";
  if (pathname.startsWith("/ads/meta")) return "meta_ads";
  if (pathname.startsWith("/ads/google")) return "google_ads";
  if (pathname.startsWith("/ads/tiktok")) return "tiktok_ads";
  if (pathname.startsWith("/ads/reddit")) return "reddit_ads";
  if (pathname.startsWith("/ads/x")) return "x_ads";
  if (pathname.startsWith("/s3/")) return "s3";
  if (pathname.startsWith("/beacon/")) return "beacon";
  if (pathname.startsWith("/ops/dub") || pathname.startsWith("/go/")) return "dub";
  if (pathname.startsWith("/ops/luma")) return "luma";
  if (pathname.startsWith("/ops/apollo") || pathname.startsWith("/apollo/")) return "apollo";
  if (pathname.startsWith("/ops/stripe")) return "stripe";
  if (pathname.startsWith("/ops/rentahuman")) return "rentahuman";
  if (pathname.startsWith("/ops/")) return "ops";
  if (pathname.startsWith("/cf/")) return "workers_ai";
  if (pathname.startsWith("/google/places/") || pathname.startsWith("/venues/") || pathname === "/mcp/yelp") return "venues";
  if (pathname.startsWith("/cloud/")) return "cloud_auth";
  if (pathname.startsWith("/wda/adb/")) return "devices";
  if (pathname.startsWith("/wda")) return "wda";
  if (pathname.startsWith("/web/")) return "web";
  if (
    pathname === "/mcp/jobs" ||
    pathname.startsWith("/ats/") ||
    pathname.startsWith("/jobs/") ||
    pathname.startsWith("/exchange/taskrabbit/") ||
    pathname.startsWith("/exchange/thumbtack/")
  ) return "jobs";
  if (pathname.startsWith("/dating/")) return "dating";
  if (pathname.startsWith("/events/")) return "events";
  if (pathname.startsWith("/exchange/")) return "exchange";
  if (pathname.startsWith("/gmail")) return "gmail_web";
  if (pathname.startsWith("/llm/")) return "llm";
  if (pathname.startsWith("/turnstile/")) return "turnstile";
  if (pathname.startsWith("/discovery/")) return "discovery";
  return null;
}

const LAYER2_STATE_SLICES = new Set([
  "layer2",
  "personas",
  "jobs",
  "cofounders",
  "gigs",
  "dating",
  "events",
  "exchange",
  "adversarial",
]);

function summarizeServiceState(state: MockSessionState, service: string): Record<string, unknown> {
  if (service === "all") {
    return {
      sessionId: state.sessionId,
      seed: state.seed,
      socialAccounts: state.socialAccounts.size,
      socialPosts: state.socialPosts.size,
      socialDms: state.socialDms.length,
      blooioMessages: state.blooioMessages.size,
      emailMessages: state.emailMessages.size,
      adCampaigns: state.adCampaigns.size,
      s3Buckets: state.s3Buckets.size,
      dubLinks: state.dubLinks.size,
      beaconEvents: state.beaconEvents.length,
      opsRecords: state.opsRecords.size,
      stripeTransfers: state.stripeTransfers.size,
      rentahumanBounties: state.rentahumanBounties.size,
      gmailWebSent: state.gmailWeb.sent.length,
      gmailWebRows: state.gmailWeb.rows.length,
      apolloCreditsUsed: state.apollo.creditsUsed,
      llmCalls: state.llm.calls.length,
      wdaSessions: state.wda.sessions.size,
      wdaActions: state.wda.actions.length,
      webhooks: state.webhooks.size,
      stripe: summarizeStripeState(state),
      workersAi: summarizeWorkersAiState(state),
      venues: summarizeVenuesState(state),
      cloudAuth: summarizeCloudAuthState(state),
      devices: summarizeDevicesState(state),
      layer2: summarizeLayer2State(state),
    };
  }
  if (service === "workers_ai" || service === "workers-ai") return summarizeWorkersAiState(state);
  if (service === "venues") return { ...summarizeVenuesState(state), layer2: summarizeLayer2State(state, "venues") };
  if (service === "cloud_auth" || service === "cloud-auth") return summarizeCloudAuthState(state);
  if (service === "devices") return summarizeDevicesState(state);
  if (service === "rentahuman") {
    return {
      bounties: [...state.rentahumanBounties.values()],
      mcp: summarizeRentAHumanState(state),
    };
  }
  if (LAYER2_STATE_SLICES.has(service)) {
    return summarizeLayer2State(state, service === "layer2" ? undefined : service);
  }
  if (service === "social" || SOCIAL_PLATFORMS.includes(service as SocialPlatform)) {
    const filterPlatform = service === "social" ? null : service;
    return {
      accounts: [...state.socialAccounts.values()].filter((a) => !filterPlatform || a.platform === filterPlatform),
      posts: [...state.socialPosts.values()].filter((p) => !filterPlatform || p.platform === filterPlatform),
      dms: state.socialDms.filter((d) => !filterPlatform || d.platform === filterPlatform),
    };
  }
  if (service === "blooio") {
    return {
      lines: [...state.blooioLines.values()],
      conversations: [...state.blooioConversations.values()],
      messages: [...state.blooioMessages.values()],
    };
  }
  if (service === "twilio") {
    return { messages: state.twilioMessages, calls: state.twilioCalls };
  }
  if (service === "email" || ["resend", "sendgrid", "postmark", "agentmail", "smtp"].includes(service)) {
    return {
      domains: [...state.emailDomains.values()],
      messages: [...state.emailMessages.values()],
    };
  }
  if (service === "ads" || ["meta_ads", "google_ads", "tiktok_ads", "reddit_ads", "x_ads"].includes(service)) {
    const filterPlatform = service === "ads" ? null : service;
    return {
      campaigns: [...state.adCampaigns.values()].filter((c) => !filterPlatform || c.platform === filterPlatform),
      conversions: state.adConversions.filter((c) => !filterPlatform || c.platform === filterPlatform),
    };
  }
  if (service === "s3") {
    const buckets: Record<string, string[]> = {};
    for (const [b, objs] of state.s3Buckets.entries()) {
      buckets[b] = [...objs.keys()].sort();
    }
    return { buckets, activeMultiparts: state.s3Multiparts.size };
  }
  if (service === "beacon" || service === "dub") {
    return {
      dubLinks: [...state.dubLinks.values()],
      beaconCount: state.beaconEvents.length,
      recentBeacons: state.beaconEvents.slice(-50),
    };
  }
  if (service === "gmail_web" || service === "gmail") {
    return {
      accountsBySlot: state.gmailWeb.accountsBySlot,
      googleOneSlots: state.gmailWeb.googleOneSlots,
      collapseRecipients: state.gmailWeb.collapseRecipients,
      showPreexistingDraft: state.gmailWeb.showPreexistingDraft,
      fault: state.gmailWeb.fault,
      sent: state.gmailWeb.sent,
      rows: state.gmailWeb.rows,
    };
  }
  if (service === "wda") {
    return {
      osVersion: state.wda.osVersion,
      batteryLevel: state.wda.batteryLevel,
      sessions: [...state.wda.sessions.values()],
      actions: state.wda.actions,
      closedSessions: state.wda.closedSessions,
    };
  }
  if (service === "apollo") {
    return {
      creditsUsed: state.apollo.creditsUsed,
      creditLimit: state.apollo.creditLimit,
      searchCalls: state.apollo.searchCalls,
      matchCalls: state.apollo.matchCalls,
      orgEnrichCalls: state.apollo.orgEnrichCalls,
      matchRequests: state.apollo.matchRequests,
      peopleCount: state.apollo.people.size,
      organizationCount: state.apollo.organizations.size,
    };
  }
  if (service === "requests") {
    return {
      requests: state.capturedRequests,
    };
  }
  if (service === "scripts") {
    return {
      scripts: state.scripts,
    };
  }
  if (service === "llm") {
    return {
      scriptedCount: state.llm.scripted.length,
      scripted: state.llm.scripted,
      calls: state.llm.calls,
    };
  }
  if (service === "stripe") {
    return summarizeStripeState(state);
  }
  return {
    opsRecords: [...state.opsRecords.values()],
    rentahumanBounties: [...state.rentahumanBounties.values()],
    webhooks: [...state.webhooks.values()],
  };
}

const FORBIDDEN_SESSION_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Idempotency-Key, X-Vibestack-Namespace, X-Mock-Session, X-Api-Key, b3, traceparent, tracestate",
  "access-control-expose-headers": "Retry-After, Content-Type, X-Vibestack-Namespace, X-Mock-Session",
};

interface ControlFaultRule {
  method?: string;
  path: string;
  namespace?: string;
  status?: number;
  retryAfter?: number;
  body?: unknown;
  remaining: number;
  delayMs?: number;
  stall?: boolean;
}

function sanitizeSessionKey(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_SESSION_KEYS.has(trimmed)) return undefined;
  return trimmed;
}

function readCookieValue(cookieHeader: string | null | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

function resolveRequestSession(
  req: Request,
  url?: URL,
  includeQuery = false,
): { sessionId: string; explicit?: string } {
  const fromMockHeader = sanitizeSessionKey(req.headers.get("x-mock-session"));
  if (fromMockHeader) return { sessionId: fromMockHeader, explicit: fromMockHeader };
  const fromNsHeader = sanitizeSessionKey(req.headers.get("x-vibestack-namespace"));
  if (fromNsHeader) return { sessionId: fromNsHeader, explicit: fromNsHeader };
  const fromCookie = sanitizeSessionKey(readCookieValue(req.headers.get("cookie"), "vibestack-ns"));
  if (fromCookie) return { sessionId: fromCookie, explicit: fromCookie };
  if (includeQuery && url) {
    const fromQuery = sanitizeSessionKey(url.searchParams.get("namespace") ?? url.searchParams.get("session"));
    if (fromQuery) return { sessionId: fromQuery, explicit: fromQuery };
  }
  return { sessionId: "default" };
}

function matchesControlGlob(pattern: string, pathname: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return pathname === pattern;
  }
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += ".*";
      }
    } else if (ch === "?") {
      out += ".";
    } else if (/[\\^$+?.()|[\]{}]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out).test(pathname);
}

function asFiniteNum(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractQueryRecord(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams.entries()) {
    if (FORBIDDEN_SESSION_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

async function delayWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return !signal.aborted;
  if (signal.aborted) return false;
  try {
    await sleepMs(ms, undefined, { signal });
    return true;
  } catch {
    return false;
  }
}

export function createMockHandler(opts: MockServicesOptions = {}): MockHandlerRuntime {
  const registry = new MockStateRegistry({
    seed: opts.seed ?? 1,
    startMs: opts.startMs ?? DEFAULT_MOCK_EPOCH_MS,
    clock: opts.clock,
    s3Dir: opts.s3Dir,
  });
  const chaos = new ChaosEngine();
  const controlFaults: ControlFaultRule[] = [];
  const traffic = new TrafficLog(opts.maxTrafficEntries ?? 10_000);
  const webhooks = new WebhookDispatcher(registry.clock, opts.webhookFetch);
  const shutdown = new AbortController();
  let baseUrl = "http://127.0.0.1:4900";

  const listControlFaults = (namespace?: string): ControlFaultRule[] => {
    const filtered = namespace
      ? controlFaults.filter((r) => !r.namespace || r.namespace === namespace)
      : controlFaults;
    return filtered.map((r) => ({ ...r }));
  };

  const clearControlFaults = (namespace?: string, includeUnscoped = false): void => {
    if (!namespace) {
      controlFaults.length = 0;
      return;
    }
    for (let i = controlFaults.length - 1; i >= 0; i -= 1) {
      const ns = controlFaults[i]!.namespace;
      if (ns === namespace || (includeUnscoped && ns === undefined)) {
        controlFaults.splice(i, 1);
      }
    }
  };

  const consumeControlFault = (method: string, pathname: string, namespace: string): ControlFaultRule | undefined => {
    const upper = method.toUpperCase();
    for (let i = 0; i < controlFaults.length; i += 1) {
      const rule = controlFaults[i]!;
      if (rule.remaining <= 0) {
        controlFaults.splice(i, 1);
        i -= 1;
        continue;
      }
      if (rule.method && rule.method !== upper) continue;
      if (rule.namespace && rule.namespace !== namespace) continue;
      if (!matchesControlGlob(rule.path, pathname)) continue;
      rule.remaining -= 1;
      if (rule.remaining <= 0) controlFaults.splice(i, 1);
      return rule;
    }
    return undefined;
  };

  const makeCtx = (sessionId?: string | null): ServiceContext => ({
    registry,
    state: registry.session(sessionId),
    chaos,
    webhooks,
    baseUrl,
  });

  async function handleVibestackControl(req: Request, url: URL): Promise<Response | null> {
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (!path.startsWith("/__control")) return null;
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CONTROL_CORS_HEADERS });
    }
    const { sessionId, explicit } = resolveRequestSession(req, url, false);

    if (path === "/__control/reset" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const all = body.all === true || url.searchParams.get("all") === "true";
      const targetNs =
        sanitizeSessionKey(strField(body, "namespace") || strField(body, "sessionId")) ??
        sanitizeSessionKey(url.searchParams.get("namespace") ?? url.searchParams.get("session")) ??
        explicit;
      const seed = typeof body.seed === "number" ? body.seed : undefined;
      const startMs = typeof body.startMs === "number" ? body.startMs : undefined;
      if (all) {
        const state = registry.reset({ seed, startMs });
        chaos.clear();
        clearControlFaults();
        traffic.clear();
        webhooks.clearHistory();
        return jsonResponse(
          {
            ok: true,
            reset: true,
            namespace: "*",
            sessionId: state.sessionId,
            seed: state.seed,
            nowMs: registry.clock.now(),
          },
          200,
          CONTROL_CORS_HEADERS,
        );
      }
      const scopeNs = targetNs ?? "default";
      const state = registry.reset({ seed, startMs, sessionId: scopeNs });
      chaos.resetRateLimits(`${scopeNs}:`);
      clearControlFaults(scopeNs, true);
      traffic.clear(scopeNs);
      return jsonResponse(
        {
          ok: true,
          reset: true,
          namespace: scopeNs,
          sessionId: state.sessionId,
          seed: state.seed,
          nowMs: registry.clock.now(),
        },
        200,
        CONTROL_CORS_HEADERS,
      );
    }

    if (path === "/__control/requests" && req.method === "GET") {
      const queryNs = url.searchParams.get("namespace") ?? url.searchParams.get("session");
      const namespaceFilter =
        queryNs === "*" ? undefined : (sanitizeSessionKey(queryNs) ?? explicit);
      const pathFilter = url.searchParams.get("path") ?? undefined;
      const methodFilter = url.searchParams.get("method")?.toUpperCase();
      const limitRaw = url.searchParams.get("limit");
      const parsedLimit = limitRaw !== null && limitRaw.trim() !== "" ? Number(limitRaw) : undefined;
      const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : 500;
      const entries = traffic.query({
        sessionId: namespaceFilter,
        service: url.searchParams.get("service") ?? undefined,
        method: methodFilter,
        path: pathFilter,
        limit,
      });
      const requests = entries.map((entry) => ({
        seq: entry.seq,
        at: entry.simTimeMs,
        namespace: entry.sessionId,
        method: entry.method,
        path: entry.path,
        query: entry.query ?? {},
        headers: (entry.requestSummary.headers as Record<string, string> | undefined) ?? {},
        body: entry.requestBody,
        service: entry.service,
        status: entry.status,
        latencyMs: entry.latencyMs,
        ...(entry.chaosApplied ? { faultApplied: entry.chaosApplied } : {}),
      }));
      return jsonResponse({ ok: true, requests }, 200, CONTROL_CORS_HEADERS);
    }

    if (path === "/__control/state" && req.method === "GET") {
      const service = url.searchParams.get("service") ?? "all";
      if (url.searchParams.get("all") === "true") {
        const namespaces: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const sid of registry.listSessions()) {
          if (FORBIDDEN_SESSION_KEYS.has(sid)) continue;
          namespaces[sid] = summarizeServiceState(registry.session(sid), service);
        }
        return jsonResponse({ ok: true, namespaces }, 200, CONTROL_CORS_HEADERS);
      }
      const targetNs =
        sanitizeSessionKey(url.searchParams.get("namespace") ?? url.searchParams.get("session")) ?? sessionId;
      return jsonResponse(
        {
          ok: true,
          namespace: targetNs,
          state: summarizeServiceState(registry.session(targetNs), service),
        },
        200,
        CONTROL_CORS_HEADERS,
      );
    }

    if (path === "/__control/fault") {
      if (req.method === "GET") {
        const queryNs = url.searchParams.get("namespace") ?? url.searchParams.get("session");
        const targetNs = queryNs === "*" ? undefined : (sanitizeSessionKey(queryNs) ?? explicit);
        return jsonResponse(
          { ok: true, armed: listControlFaults(targetNs), chaosRules: chaos.listRules() },
          200,
          CONTROL_CORS_HEADERS,
        );
      }
      if (req.method === "POST") {
        const body = await parseJsonBody(req);
        if (body.clear === true) {
          const targetNs = sanitizeSessionKey(strField(body, "namespace")) ?? explicit;
          clearControlFaults(targetNs);
          if (!targetNs) chaos.clear();
        } else {
          const items = Array.isArray(body.rules) ? body.rules : [body];
          for (const item of items) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const rec = item as Record<string, unknown>;
            const delayMs = asFiniteNum(rec.delayMs ?? rec.delay_ms);
            const stall = rec.stall === true || rec.stall === "true";
            const rawStatus = asFiniteNum(rec.status);
            const status = rawStatus ?? (delayMs === undefined && !stall ? 503 : undefined);
            const remaining = Math.max(0, Math.floor(asFiniteNum(rec.remaining ?? rec.count) ?? 1));
            if (remaining <= 0) continue;
            const ruleNs = sanitizeSessionKey(typeof rec.namespace === "string" ? rec.namespace : undefined) ?? explicit;
            controlFaults.push({
              method: typeof rec.method === "string" ? rec.method.toUpperCase() : undefined,
              path: typeof rec.path === "string" ? rec.path : "*",
              namespace: ruleNs,
              status,
              retryAfter: asFiniteNum(rec.retryAfter ?? rec.retry_after),
              body: rec.body,
              remaining,
              delayMs: delayMs !== undefined && delayMs > 0 ? delayMs : undefined,
              stall: stall || undefined,
            });
          }
        }
        return jsonResponse(
          { ok: true, armed: listControlFaults(), chaosRules: chaos.listRules() },
          200,
          CONTROL_CORS_HEADERS,
        );
      }
      if (req.method === "DELETE") {
        const body = await parseJsonBody(req);
        const queryNs =
          url.searchParams.get("namespace") ??
          url.searchParams.get("session") ??
          (typeof body.namespace === "string" ? body.namespace : undefined);
        const targetNs = queryNs === "*" ? undefined : (sanitizeSessionKey(queryNs) ?? explicit);
        clearControlFaults(targetNs);
        if (!targetNs) chaos.clear();
        return jsonResponse(
          { ok: true, cleared: true, armed: listControlFaults(), chaosRules: chaos.listRules() },
          200,
          CONTROL_CORS_HEADERS,
        );
      }
    }

    return jsonResponse({ ok: false, error: "unknown_control_route" }, 404, CONTROL_CORS_HEADERS);
  }

  async function handleControlPlane(req: Request, url: URL): Promise<Response | null> {
    const vibestackRes = await handleVibestackControl(req, url);
    if (vibestackRes) return vibestackRes;
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (!path.startsWith("/_mock")) return null;
    const sessionId = resolveRequestSession(req, url, true).sessionId;
    const ctx = makeCtx(sessionId);

    if (path.startsWith("/_mock/venues/")) {
      const venueRes = await handleVenuesRequest(ctx, req, url);
      if (venueRes) return venueRes.response;
    }
    if (path.startsWith("/_mock/devices/")) {
      const devRes = await handleDevicesRequest(ctx, req, url);
      if (devRes) return devRes.response;
    }

    if (path === "/_mock/health" && req.method === "GET") {
      return jsonResponse({
        ok: true,
        simTimeMs: registry.clock.now(),
        simTimeIso: registry.clock.iso(),
        traffic: traffic.stats(),
        activeChaosRules: chaos.listRules().filter((r) => r.enabled).length,
      });
    }

    if (path === "/_mock/seed" && req.method === "POST") {
      const body = await parseJsonBody(req);
      let targetState = ctx.state;
      if (body.reset === true) {
        targetState = registry.reset({
          sessionId: ctx.state.sessionId,
          seed: typeof body.seed === "number" ? body.seed : undefined,
          startMs: typeof body.startMs === "number" ? body.startMs : undefined,
        });
      }
      const rawProfile = strField(body, "profile");
      const profile: SeedProfile =
        rawProfile === "minimal" || rawProfile === "adversarial" || rawProfile === "default"
          ? rawProfile
          : "default";
      const cities = Array.isArray(body.cities)
        ? body.cities
            .map((c) => String(c).trim().toLowerCase())
            .filter((c): c is SeedCity => c === "nyc" || c === "sf" || c === "la")
        : undefined;
      seedLayer2State(targetState, { profile, ...(cities && cities.length > 0 ? { cities } : {}) });
      getVenuesTwinState(targetState);
      return jsonResponse({
        ok: true,
        sessionId: targetState.sessionId,
        profile,
        summary: summarizeLayer2State(targetState),
      });
    }

    if (path === "/_mock/traffic" && req.method === "GET") {
      const statusRaw = url.searchParams.get("status");
      const sinceRaw = url.searchParams.get("sinceSeq");
      const limitRaw = url.searchParams.get("limit");
      const entries = traffic.query({
        sessionId: url.searchParams.get("session") ?? undefined,
        service: url.searchParams.get("service") ?? undefined,
        status: statusRaw ? Number(statusRaw) : undefined,
        sinceSeq: sinceRaw ? Number(sinceRaw) : undefined,
        limit: limitRaw ? Number(limitRaw) : undefined,
      });
      return jsonResponse({ entries, stats: traffic.stats() });
    }

    if (path === "/_mock/traffic/stream" && req.method === "GET") {
      const sinceRaw = url.searchParams.get("sinceSeq");
      return createTrafficSseResponse(traffic, {
        sessionId: url.searchParams.get("session") ?? undefined,
        service: url.searchParams.get("service") ?? undefined,
        sinceSeq: sinceRaw ? Number(sinceRaw) : undefined,
      });
    }

    if (path === "/_mock/chaos") {
      if (req.method === "GET") {
        return jsonResponse({ rules: chaos.listRules() });
      }
      if (req.method === "PUT" || req.method === "POST") {
        const body = await parseJsonBody(req);
        if (Array.isArray(body.rules)) {
          const rules = chaos.replaceRules(body.rules as ChaosRule[]);
          return jsonResponse({ ok: true, rules });
        }
        const rule = body as unknown as ChaosRule;
        if (!rule.id || !rule.fault) {
          return jsonResponse({ ok: false, error: "rule.id and rule.fault are required" }, 400);
        }
        chaos.upsertRule({
          id: rule.id,
          service: rule.service ?? "*",
          pathPattern: rule.pathPattern,
          probability: typeof rule.probability === "number" ? rule.probability : 1,
          fault: rule.fault,
          startsAtSimMs: rule.startsAtSimMs,
          expiresAtSimMs: rule.expiresAtSimMs,
          enabled: rule.enabled !== false,
        });
        return jsonResponse({ ok: true, rules: chaos.listRules() });
      }
      if (req.method === "DELETE") {
        chaos.clear();
        clearControlFaults();
        return jsonResponse({ ok: true, rules: [] });
      }
    }

    const chaosDeleteMatch = /^\/_mock\/chaos\/([^/]+)$/.exec(path);
    if (chaosDeleteMatch && req.method === "DELETE") {
      const deleted = chaos.deleteRule(decodeURIComponent(chaosDeleteMatch[1]!));
      return jsonResponse({ ok: true, deleted, rules: chaos.listRules() });
    }

    if (path === "/_mock/clock") {
      if (req.method === "GET") {
        return jsonResponse({ nowMs: registry.clock.now(), iso: registry.clock.iso() });
      }
      if (req.method === "POST") {
        const body = await parseJsonBody(req);
        if (typeof body.nowMs === "number" && Number.isFinite(body.nowMs)) {
          registry.clock.set(body.nowMs);
        } else if (typeof body.advanceMs === "number" && Number.isFinite(body.advanceMs)) {
          registry.clock.advance(body.advanceMs);
        } else {
          return jsonResponse({ ok: false, error: "nowMs or advanceMs required" }, 400);
        }
        return jsonResponse({ ok: true, nowMs: registry.clock.now(), iso: registry.clock.iso() });
      }
    }

    if (path === "/_mock/reset" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const resetSession = strField(body, "sessionId") || undefined;
      const seed = typeof body.seed === "number" ? body.seed : undefined;
      const startMs = typeof body.startMs === "number" ? body.startMs : undefined;
      const state = registry.reset({ seed, startMs, sessionId: resetSession });
      if (!resetSession) {
        chaos.clear();
        clearControlFaults();
        traffic.clear();
        webhooks.clearHistory();
      } else {
        chaos.resetRateLimits(`${resetSession}:`);
        clearControlFaults(resetSession, true);
      }
      return jsonResponse({
        ok: true,
        sessionId: state.sessionId,
        seed: state.seed,
        nowMs: registry.clock.now(),
      });
    }

    if (path === "/_mock/gmail/config" && req.method === "POST") {
      const body = await parseJsonBody(req);
      return jsonResponse({ ok: true, gmail: configureGmailWeb(ctx, body) });
    }

    if (path === "/_mock/gmail/inject" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const row = injectGmailWebRow(ctx, body);
      return jsonResponse({ ok: true, row }, 201);
    }

    if (path === "/_mock/gmail/fault" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const fault = setGmailWebFault(ctx, strField(body, "fault", "none"));
      return jsonResponse({ ok: true, fault });
    }

    if (path === "/_mock/llm/script") {
      if (req.method === "POST") {
        const body = await parseJsonBody(req);
        const script = addLlmScript(ctx, body);
        return jsonResponse({ ok: true, script, total: ctx.state.llm.scripted.length }, 201);
      }
      if (req.method === "DELETE") {
        const removed = clearLlmScripts(ctx);
        return jsonResponse({ ok: true, removed });
      }
    }

    if (path === "/_mock/social/inbound" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const platform = strField(body, "platform", "x") as SocialPlatform;
      if (!SOCIAL_PLATFORMS.includes(platform)) {
        return jsonResponse({ ok: false, error: `Unsupported social platform ${platform}` }, 400);
      }
      const res = await triggerSocialInbound(ctx, {
        platform,
        fromHandle: strField(body, "fromHandle", "prospect_user"),
        toHandle: strField(body, "toHandle") || undefined,
        text: strField(body, "text", "Interested!"),
        kind: (strField(body, "kind", "dm") as "dm" | "comment" | "reply"),
        postId: strField(body, "postId") || undefined,
      });
      return jsonResponse({ ok: true, ...res });
    }

    if (path === "/_mock/twilio/dtmf" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const digits = strField(body, "digits", "1");
      const res = await triggerTwilioDtmf(ctx, {
        callSid: strField(body, "callSid") || undefined,
        digits,
        callbackUrl: strField(body, "callbackUrl") || undefined,
        authToken: strField(body, "authToken") || undefined,
      });
      return jsonResponse({ ok: true, ...res });
    }

    if (path === "/_mock/webhooks" && req.method === "GET") {
      return jsonResponse({
        subscriptions: [...ctx.state.webhooks.values()],
        history: webhooks.history.slice(-100),
      });
    }

    if (path === "/_mock/webhooks/register" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const service = strField(body, "service") as WebhookSubscription["service"];
      const targetUrl = strField(body, "url");
      const secret = strField(body, "secret", "mock-webhook-secret");
      if (!service || !targetUrl) {
        return jsonResponse({ ok: false, error: "service and url are required" }, 400);
      }
      const id = strField(body, "id") || registry.nextId(ctx.state, "wh");
      const sub: WebhookSubscription = {
        id,
        service,
        url: targetUrl,
        secret,
        events: Array.isArray(body.events) ? body.events.map(String) : ["*"],
        active: body.active !== false,
      };
      ctx.state.webhooks.set(id, sub);
      return jsonResponse({ ok: true, subscription: sub }, 201);
    }

    if (path === "/_mock/webhooks/trigger" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const service = strField(body, "service") as WebhookSubscription["service"];
      if (service === "blooio" && strField(body, "type", "message.received") === "message.received") {
        const res = await triggerBlooioInbound(ctx, {
          from: strField(body, "from", "+12125550101"),
          to: strField(body, "to") || undefined,
          chatId: strField(body, "chatId") || undefined,
          text: strField(body, "text", "Hello"),
          protocol: (strField(body, "protocol", "imessage") as "imessage" | "sms" | "rcs"),
          isGroup: Boolean(body.isGroup),
          replyToMessageId: strField(body, "replyToMessageId") || undefined,
        });
        return jsonResponse({ ok: true, ...res });
      }
      if (service === "twilio" && strField(body, "type", "sms.received") === "sms.received") {
        const res = await triggerTwilioInboundSms(ctx, {
          from: strField(body, "from", "+12125550101"),
          to: strField(body, "to") || undefined,
          body: strField(body, "body") || strField(body, "text", "STOP"),
          accountSid: strField(body, "accountSid") || undefined,
          callbackUrl: strField(body, "callbackUrl") || undefined,
          authToken: strField(body, "authToken") || undefined,
        });
        return jsonResponse({ ok: true, ...res });
      }
      if (SOCIAL_PLATFORMS.includes(service as SocialPlatform) && (body.fromHandle || body.text)) {
        const res = await triggerSocialInbound(ctx, {
          platform: service as SocialPlatform,
          fromHandle: strField(body, "fromHandle", "prospect_user"),
          toHandle: strField(body, "toHandle") || undefined,
          text: strField(body, "text", "Hello"),
          kind: (strField(body, "kind", "dm") as "dm" | "comment" | "reply"),
          postId: strField(body, "postId") || undefined,
        });
        return jsonResponse({ ok: true, ...res });
      }
      const eventType = strField(body, "eventType") || strField(body, "type", "event");
      const payload = (body.payload && typeof body.payload === "object" ? body.payload : body) as Record<string, unknown>;
      const results = await webhooks.dispatch(ctx.state, service, eventType, payload);
      return jsonResponse({ ok: true, results });
    }

    if (path === "/_mock/tick" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const hours = Math.max(0.25, numField(body, "hours", 1));
      if (body.advanceClock !== false) {
        registry.clock.advance(Math.round(hours * 3_600_000));
      }
      const ads = advanceAdAuctions(ctx, hours);
      const social = advanceSocialEngagement(ctx, hours);
      return jsonResponse({
        ok: true,
        nowMs: registry.clock.now(),
        iso: registry.clock.iso(),
        ads,
        social,
      });
    }

    if (path === "/_mock/script") {
      if (req.method === "POST") {
        const body = await parseJsonBody(req);
        const script = {
          id: strField(body, "id") || registry.nextId(ctx.state, "mscr"),
          service: strField(body, "service", "*"),
          pathPrefix: strField(body, "pathPrefix") || undefined,
          match: strField(body, "match") || undefined,
          status: typeof body.status === "number" ? body.status : 200,
          ...(body.body !== undefined ? { body: body.body } : {}),
          ...(typeof body.rawBody === "string" ? { rawBody: body.rawBody } : {}),
          contentType: strField(body, "contentType") || undefined,
          once: body.once === true,
        };
        ctx.state.scripts.push(script);
        return jsonResponse({ ok: true, script, total: ctx.state.scripts.length }, 201);
      }
      if (req.method === "DELETE") {
        const removed = ctx.state.scripts.length;
        ctx.state.scripts.length = 0;
        return jsonResponse({ ok: true, removed });
      }
    }

    if (path === "/_mock/state" && req.method === "GET") {
      return jsonResponse(summarizeServiceState(ctx.state, "all"));
    }

    const stateMatch = /^\/_mock\/state\/([^/]+)$/.exec(path);
    if (stateMatch && req.method === "GET") {
      const svc = decodeURIComponent(stateMatch[1]!);
      return jsonResponse(summarizeServiceState(ctx.state, svc));
    }

    return jsonResponse({ ok: false, error: `Unknown control plane path ${path}` }, 404);
  }

  async function fetchHandler(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const controlRes = await handleControlPlane(req, url);
    if (controlRes) return controlRes;

    const sessionId = resolveRequestSession(req, url, false).sessionId;
    const ctx = makeCtx(sessionId);
    const detected = detectServiceFromPath(url.pathname);
    const t0 = performance.now();
    const p = url.pathname;
    const reqQuery = extractQueryRecord(url);
    const reqSignal = AbortSignal.any([req.signal, shutdown.signal]);
    let capturedBodyText = "";
    let capturedBodyJson: unknown = null;
    if (!p.startsWith("/s3/") && req.method !== "GET" && req.method !== "HEAD") {
      capturedBodyText = await req.clone().text().catch(() => "");
      if (capturedBodyText.trim().startsWith("{") || capturedBodyText.trim().startsWith("[")) {
        try {
          capturedBodyJson = JSON.parse(capturedBodyText);
        } catch {
          capturedBodyJson = null;
        }
      }
    }
    const recordedBody: unknown =
      capturedBodyJson !== null ? capturedBodyJson : capturedBodyText ? capturedBodyText.slice(0, 8192) : undefined;

    const controlFault = consumeControlFault(req.method, url.pathname, sessionId);
    if (controlFault) {
      if (controlFault.delayMs && controlFault.delayMs > 0) {
        const completed = await delayWithSignal(controlFault.delayMs, reqSignal);
        if (!completed) {
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected ?? "ops",
            method: req.method,
            path: url.pathname,
            query: reqQuery,
            requestBody: recordedBody,
            status: 499,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: { fault: "delay_aborted" },
            chaosApplied: `control_fault_delay_${controlFault.delayMs}ms`,
          });
          return new Response(null, { status: 499 });
        }
      }
      if (controlFault.stall) {
        traffic.record({
          simTimeMs: registry.clock.now(),
          sessionId,
          service: detected ?? "ops",
          method: req.method,
          path: url.pathname,
          query: reqQuery,
          requestBody: recordedBody,
          status: 499,
          latencyMs: Math.round(performance.now() - t0),
          requestSummary: { headers: sanitizeHeaders(req.headers) },
          responseSummary: { fault: "stall" },
          chaosApplied: "control_fault_stall",
        });
        await new Promise<void>((resolve) => {
          if (reqSignal.aborted) {
            resolve();
            return;
          }
          reqSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        return new Response(null, { status: 499 });
      }
      if (controlFault.status !== undefined) {
        const extraHeaders: Record<string, string> = {};
        if (controlFault.retryAfter !== undefined) {
          extraHeaders["retry-after"] = String(controlFault.retryAfter);
        }
        const errPayload = controlFault.body ?? { ok: false, error: `http_${controlFault.status}` };
        const res = jsonResponse(errPayload, controlFault.status, extraHeaders);
        traffic.record({
          simTimeMs: registry.clock.now(),
          sessionId,
          service: detected ?? "ops",
          method: req.method,
          path: url.pathname,
          query: reqQuery,
          requestBody: recordedBody,
          status: controlFault.status,
          latencyMs: Math.round(performance.now() - t0),
          requestSummary: { headers: sanitizeHeaders(req.headers) },
          responseSummary: typeof errPayload === "object" && errPayload !== null ? (errPayload as Record<string, unknown>) : { body: errPayload },
          chaosApplied: `control_fault_${controlFault.status}`,
        });
        return res;
      }
    }

    if (detected) {
      const httpFault = chaos.evaluateHttpFault(detected, url.pathname, registry.clock.now(), ctx.state.seed);
      if (httpFault) {
        const { rule, delayMs } = httpFault;
        if (rule.fault.kind === "latency" && delayMs) {
          const completed = await delayWithSignal(Math.min(delayMs, 5_000), reqSignal);
          if (!completed) return new Response(null, { status: 499 });
        } else if (rule.fault.kind === "tcp_drop") {
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: url.pathname,
            query: reqQuery,
            requestBody: recordedBody,
            status: 502,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: { fault: "tcp_drop" },
            chaosApplied: rule.id,
          });
          throw new Error("Simulated TCP connection reset");
        } else if (rule.fault.kind === "malformed_json") {
          const res = new Response("{malformed_json_payload", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: url.pathname,
            query: reqQuery,
            requestBody: recordedBody,
            status: 200,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: { fault: "malformed_json" },
            chaosApplied: rule.id,
          });
          return res;
        } else if (rule.fault.kind === "twilio_rate_limit") {
          const retryAfter = rule.fault.retryAfterSec ?? 60;
          const errPayload = { code: 20429, message: "Too Many Requests (simulated twilio_rate_limit)", status: 429 };
          const res = jsonResponse(errPayload, 429, { "retry-after": String(retryAfter) });
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: url.pathname,
            query: reqQuery,
            requestBody: recordedBody,
            status: 429,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: errPayload,
            chaosApplied: rule.id,
          });
          return res;
        } else if (rule.fault.kind === "llm_timeout") {
          if (rule.fault.delayMs && rule.fault.delayMs > 0) {
            const completed = await delayWithSignal(Math.min(rule.fault.delayMs, 500), reqSignal);
            if (!completed) return new Response(null, { status: 499 });
          }
          const errPayload = { error: { message: "Simulated upstream LLM timeout", type: "timeout_error", code: "llm_timeout" } };
          const res = jsonResponse(errPayload, 504);
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: url.pathname,
            query: reqQuery,
            requestBody: recordedBody,
            status: 504,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: errPayload,
            chaosApplied: rule.id,
          });
          return res;
        } else if (rule.fault.kind === "http_error") {
          const extraHeaders: Record<string, string> = {};
          if (rule.fault.retryAfterSec !== undefined) {
            extraHeaders["retry-after"] = String(rule.fault.retryAfterSec);
          }
          const errPayload = rule.fault.body ?? { error: "injected_chaos_error", status: rule.fault.status };
          const res = jsonResponse(errPayload, rule.fault.status, extraHeaders);
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: url.pathname,
            query: reqQuery,
            requestBody: recordedBody,
            status: rule.fault.status,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: errPayload,
            chaosApplied: rule.id,
          });
          return res;
        }
      }
    }

    if (detected) {
      ctx.state.capturedRequests.push({
        service: detected,
        method: req.method,
        path: p,
        authorization: req.headers.get("authorization"),
        bodyText: capturedBodyText.slice(0, 8192),
        bodyJson: capturedBodyJson,
      });
      if (ctx.state.capturedRequests.length > 500) {
        ctx.state.capturedRequests.splice(0, ctx.state.capturedRequests.length - 500);
      }
    }

    if (detected && ctx.state.scripts.length > 0) {
      const idemHeader = req.headers.get("idempotency-key") ?? "";
      const idx = ctx.state.scripts.findIndex((s) => {
        if (s.service !== "*" && s.service !== detected) return false;
        if (s.pathPrefix && !p.startsWith(s.pathPrefix)) return false;
        if (s.match && !capturedBodyText.includes(s.match) && !idemHeader.includes(s.match)) return false;
        return true;
      });
      if (idx >= 0) {
        const hit = ctx.state.scripts[idx]!;
        if (hit.once) ctx.state.scripts.splice(idx, 1);
        const status = hit.status ?? 200;
        const response =
          hit.rawBody !== undefined
            ? new Response(hit.rawBody, {
                status,
                headers: { "content-type": hit.contentType ?? "application/json; charset=utf-8" },
              })
            : jsonResponse(hit.body ?? {}, status);
        traffic.record({
          simTimeMs: registry.clock.now(),
          sessionId,
          service: detected,
          method: req.method,
          path: p,
          query: reqQuery,
          requestBody: recordedBody,
          status,
          latencyMs: Math.round(performance.now() - t0),
          requestSummary: { headers: sanitizeHeaders(req.headers), scripted: hit.id },
          responseSummary: { status, scripted: hit.id },
        });
        return response;
      }
    }

    let result: ServiceResult | null = null;
    if (p.startsWith("/s3/")) {
      result = await handleS3Request(ctx, req, url);
    } else if (p.startsWith("/gmail")) {
      result = await handleGmailWebRequest(ctx, req, url);
    } else if (p.startsWith("/llm/")) {
      result = await handleLlmRequest(ctx, req, url);
    } else if (p.startsWith("/cf/")) {
      result = await handleWorkersAiRequest(ctx, req, url);
    } else if (p.startsWith("/google/places/") || p.startsWith("/venues/") || p === "/mcp/yelp") {
      result = await handleVenuesRequest(ctx, req, url);
    } else if (p.startsWith("/cloud/")) {
      result = await handleCloudAuthRequest(ctx, req, url);
    } else if (p.startsWith("/wda/adb/")) {
      result = await handleDevicesRequest(ctx, req, url);
    } else if (p.startsWith("/wda")) {
      result = await handleWdaRequest(ctx, req, url);
    } else if (p.startsWith("/web/")) {
      result = await handleWebTwinRequest(ctx, req, url);
    } else if (
      p === "/mcp/jobs" ||
      p.startsWith("/ats/") ||
      p.startsWith("/jobs/") ||
      p.startsWith("/exchange/taskrabbit/") ||
      p.startsWith("/exchange/thumbtack/")
    ) {
      result = await handleJobsRequest(ctx, req, url);
    } else if (p.startsWith("/dating/")) {
      result = await handleDatingRequest(ctx, req, url);
    } else if (p.startsWith("/events/")) {
      result = await handleEventsRequest(ctx, req, url);
    } else if (p.startsWith("/exchange/")) {
      result = await handleExchangeRequest(ctx, req, url);
    } else if (p.startsWith("/social/")) {
      result = await handleSocialRequest(ctx, req, url);
    } else if (p.startsWith("/blooio/")) {
      result = await handleBlooioRequest(ctx, req, url);
    } else if (p.startsWith("/twilio/")) {
      result = await handleTwilioRequest(ctx, req, url);
    } else if (p.startsWith("/email/")) {
      result = await handleEmailRequest(ctx, req, url);
    } else if (p.startsWith("/ads/")) {
      result = await handleAdsRequest(ctx, req, url);
    } else if (
      p.startsWith("/beacon/") ||
      p.startsWith("/ops/dub") ||
      p.startsWith("/go/")
    ) {
      result = await handleBeaconAndDubRequest(ctx, req, url);
    } else if (p.startsWith("/ops/apollo")) {
      result = await handleApolloRequest(ctx, req, url);
    } else if (p.startsWith("/apollo/")) {
      const rewritten = new URL(url.toString());
      rewritten.pathname = `/ops${p}`;
      result = await handleApolloRequest(ctx, req, rewritten);
    } else if (
      p.startsWith("/ops/stripe/v1/treasury") ||
      p.startsWith("/ops/stripe/v1/issuing") ||
      p.startsWith("/ops/stripe/v1/accounts") ||
      p.startsWith("/ops/stripe/v1/customers") ||
      p.startsWith("/ops/stripe/v1/payment_intents") ||
      p.startsWith("/ops/stripe/v1/webhook_endpoints")
    ) {
      result = await handleStripeRequest(ctx, req, url);
    } else if (p.startsWith("/ops/rentahuman/") && p !== "/ops/rentahuman/api/mcp") {
      result = await handleRentAHumanRequest(ctx, req, url);
    } else if (p.startsWith("/ops/") || p.startsWith("/turnstile/")) {
      result = await handleOpsRequest(ctx, req, url);
    } else if (p.startsWith("/discovery/")) {
      result = await handleDiscoveryRequest(ctx, req, url);
    }

    if (!result) {
      return jsonResponse({ ok: false, error: `No mock service route for ${req.method} ${url.pathname}` }, 404);
    }

    const entry: Omit<MockTrafficEntry, "seq"> = {
      simTimeMs: registry.clock.now(),
      sessionId,
      service: result.service,
      method: req.method,
      path: url.pathname,
      query: reqQuery,
      requestBody: recordedBody,
      status: result.response.status,
      latencyMs: Math.round(performance.now() - t0),
      requestSummary: {
        headers: sanitizeHeaders(req.headers),
        ...(result.requestSummary ?? {}),
      },
      responseSummary: result.responseSummary ?? {},
      ...(result.rateLimit ? { rateLimit: result.rateLimit } : {}),
      ...(result.chaosApplied ? { chaosApplied: result.chaosApplied } : {}),
      ...(result.webhookTriggered ? { webhookTriggered: result.webhookTriggered } : {}),
    };
    traffic.record(entry);
    return result.response;
  }

  return {
    registry,
    chaos,
    traffic,
    webhooks,
    fetch: fetchHandler,
    setBaseUrl: (nextUrl: string) => {
      baseUrl = nextUrl.replace(/\/$/, "");
    },
    abort: () => {
      shutdown.abort();
    },
  };
}

export async function startMockServices(opts: MockServicesOptions = {}): Promise<MockServicesServer> {
  const runtime = createMockHandler(opts);
  const hostname = opts.hostname ?? "127.0.0.1";
  const port = opts.port ?? 0;
  const server = await serveHttp({
    hostname,
    port,
    fetch: (req) => runtime.fetch(req),
  });
  const url = server.url.toString().replace(/\/$/, "");
  runtime.setBaseUrl(url);
  return {
    ...runtime,
    server,
    port: server.port,
    url,
    stop: async (force = false) => {
      runtime.abort();
      await server.stop(force);
    },
  };
}

export {
  signDubPayload,
  signGenericHmacPayload,
  signLumaPayload,
  signStripePayload,
  signSvixPayload,
  signTremendousPayload,
  signTwilioSignature,
};
