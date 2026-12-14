import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleepMs } from "node:timers/promises";
import { hash32, Rng, type Clock } from "@thenetwork/core";
import {
  asBoolean,
  asNumber,
  asRecord,
  asString,
  CORS_HEADERS,
  FaultArmory,
  parseCookies,
  RequestLog,
  resolveNamespace,
  type FaultRule,
  type FaultRuleInput,
  type ParsedRequest,
} from "../../../tools/vibestack/vibestack/emulate/server.ts";
import {
  redactHeaders,
  redactPayload,
  redactStringSecrets,
} from "../../../tools/vibestack/vibestack/emulate/verify.ts";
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
import {
  AGE_ASSURANCE_TWIN_SECRET,
  handleAgeAssuranceRequest,
  summarizeAgeAssuranceState,
} from "./services/age-assurance.ts";
import { handleApolloRequest } from "./services/apollo.ts";
import { handleBeaconAndDubRequest } from "./services/beacon.ts";
import {
  advanceBlooioMessageStatus,
  handleBlooioRequest,
  hostBlooioMedia,
  setBlooioDeferredDelivery,
  triggerBlooioInbound,
} from "./services/blooio.ts";
import {
  getCfAccessJwks,
  handleCfAccessControlRequest,
  handleCfAccessRequest,
  mintCfAccessJwt,
  rotateCfAccessKey,
  summarizeCfAccessState,
  type MockCfAccessMintOptions,
} from "./services/cf-access.ts";
import {
  ALL_CITIZEN_ARCHETYPES,
  getCitizensRegistry,
  handleCitizensControlRequest,
  onCitizenOutboundTouch,
  performDubLinkClick,
  resetCitizensRegistry,
  resolveCitizen,
  summarizeCitizensState,
  tickCitizens,
  triggerCitizenEvent,
  type CitizenArchetype,
  type CitizenEmailStatus,
  type CitizenLinkedInConnection,
  type CitizenPhoneLineType,
  type CitizenScheduledAction,
  type CitizenTimelineEntry,
  type CitizenTriggerAction,
  type ExternalCitizen,
  type ExternalCitizenIdentities,
  type ExternalCitizenState,
  type ExternalCitizensRegistry,
} from "./services/citizens.ts";
import {
  configureCloudAuthSecrets,
  getCloudAuthTwinState,
  handleCloudAuthRequest,
  setCloudCalendarBusy,
  setCloudOptedOut,
  summarizeCloudAuthState,
} from "./services/cloud-auth.ts";
import {
  handleCorpChannelsRequest,
  summarizeCorpChannelsState,
} from "./services/corp-channels.ts";
import {
  handleCorpComputePoolRequest,
  summarizeCorpComputePoolState,
} from "./services/corp-compute-pool.ts";
import {
  handleCorpDemandExchangeRequest,
  summarizeCorpDemandExchangeState,
} from "./services/corp-demand-exchange.ts";
import {
  handleCorpEvolutionRequest,
  summarizeCorpEvolutionState,
} from "./services/corp-evolution.ts";
import {
  handleCorpGpuGithubRequest,
  summarizeCorpGpuGithubState,
} from "./services/corp-gpu-github.ts";
import {
  handleCorpMissionsRequest,
  summarizeCorpMissionsState,
} from "./services/corp-missions.ts";
import {
  handleCorpSponsorshipRequest,
  summarizeCorpSponsorshipState,
} from "./services/corp-sponsorship.ts";
import {
  handleCorpTreasuryRequest,
  summarizeCorpTreasuryState,
} from "./services/corp-treasury.ts";
import {
  handleCorpVideoAvatarRequest,
  summarizeCorpVideoAvatarState,
} from "./services/corp-video-avatar.ts";
import { handleDatingRequest } from "./services/dating.ts";
import { getDevicesTwinState, handleDevicesRequest, summarizeDevicesState } from "./services/devices.ts";
import { handleDiscoveryRequest } from "./services/discovery.ts";
import { handleEmailRequest } from "./services/email.ts";
import { handleEventsRequest } from "./services/events.ts";
import { handleExchangeRequest } from "./services/exchange.ts";
import { handleUpworkRequest } from "./services/upwork.ts";
import { handleYcRequest } from "./services/yc.ts";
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
import { handleS3Request, registerS3Bucket, setS3BucketPublicLeak } from "./services/s3.ts";
import { handleTilesRequest } from "./services/tiles.ts";
import { getWebhooksSinkTwinState, handleWebhooksSinkRequest, summarizeWebhooksSinkState } from "./services/webhooks-sink.ts";
import { handleWorkCommsRequest, summarizeWorkCommsState } from "./services/work-comms.ts";
import { advanceSocialEngagement, handleSocialRequest, triggerSocialInbound } from "./services/social.ts";
import {
  getStripeTwinState,
  handleStripeRequest,
  registerStripeWebhook,
  summarizeStripeState,
} from "./services/stripe.ts";
import { classifyTwilioKeyword, handleTwilioRequest, triggerTwilioDtmf, triggerTwilioInboundSms } from "./services/twilio.ts";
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
  mockServiceMatches,
  MockStateRegistry,
  normalizeMockServiceTag,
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
  type DispatchedWebhookResult,
} from "./webhooks.ts";
import type { ExternalDisposition, LivingWorldEngineOptions } from "./world/index.ts";

export * from "./state.ts";
export * from "./chaos.ts";
export * from "./traffic.ts";
export * from "./webhooks.ts";
export * from "./twin-fetch.ts";
export * from "./twin-env.ts";
export * from "./sim-mode.ts";
export * from "./world/index.ts";
export {
  getLayer2State,
  seedLayer2State,
  summarizeLayer2State,
  type SeedCity,
  type SeedProfile,
} from "./seeds/index.ts";
export {
  advanceBlooioMessageStatus,
  hostBlooioMedia,
  setBlooioDeferredDelivery,
  triggerBlooioInbound,
} from "./services/blooio.ts";
export { summarizeCfAccessState } from "./services/cf-access.ts";
export {
  ALL_CITIZEN_ARCHETYPES,
  getCitizensRegistry,
  onCitizenOutboundTouch,
  performDubLinkClick,
  resetCitizensRegistry,
  resolveCitizen,
  summarizeCitizensState,
  tickCitizens,
  triggerCitizenEvent,
  type CitizenArchetype,
  type CitizenEmailStatus,
  type CitizenLinkedInConnection,
  type CitizenPhoneLineType,
  type CitizenScheduledAction,
  type CitizenTimelineEntry,
  type CitizenTriggerAction,
  type ExternalCitizen,
  type ExternalCitizenIdentities,
  type ExternalCitizenState,
  type ExternalCitizensRegistry,
};
export { registerS3Bucket, setS3BucketPublicLeak } from "./services/s3.ts";
export { getWebhooksSinkTwinState, summarizeWebhooksSinkState } from "./services/webhooks-sink.ts";
export { createMockGmailClient, type MockGmailClient } from "./services/gmail-web.ts";
export { triggerSocialInbound } from "./services/social.ts";
export { triggerTwilioDtmf, triggerTwilioInboundSms } from "./services/twilio.ts";
export { handleWdaRequest } from "./services/wda.ts";
export {
  configureCloudAuthSecrets,
  getCloudAuthTwinState,
  setCloudCalendarBusy,
  setCloudOptedOut,
  summarizeCloudAuthState,
} from "./services/cloud-auth.ts";
export { getDevicesTwinState, summarizeDevicesState } from "./services/devices.ts";
export { getRentAHumanTwinState, signRentAHumanPayload, summarizeRentAHumanState } from "./services/rentahuman.ts";
export { getStripeTwinState, registerStripeWebhook, summarizeStripeState } from "./services/stripe.ts";
export { getVenuesTwinState, setTwinVenueStatus, summarizeVenuesState } from "./services/venues.ts";
export { getWorkersAiTwinState, summarizeWorkersAiState } from "./services/workers-ai.ts";
export {
  summarizeCorpChannelsState,
  summarizeAgeAssuranceState,
  AGE_ASSURANCE_TWIN_SECRET,
  summarizeCorpComputePoolState,
  summarizeCorpDemandExchangeState,
  summarizeCorpEvolutionState,
  summarizeCorpGpuGithubState,
  summarizeCorpMissionsState,
  summarizeCorpSponsorshipState,
  summarizeCorpTreasuryState,
  summarizeCorpVideoAvatarState,
};
export { getCfAccessJwks, mintCfAccessJwt, rotateCfAccessKey, type MockCfAccessMintOptions };

export interface LivingWorldWebhookTarget {
  service: WebhookSubscription["service"];
  url: string;
  secret?: string;
  events?: string[];
}

export interface MockServicesTlsOptions {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string;
}

export interface MockLoopbackTlsBundle {
  readonly dir: string;
  readonly caCertPath: string;
  readonly certPath: string;
  readonly keyPath: string;
  readonly caCertPem: string;
  readonly certPem: string;
  readonly keyPem: string;
  /** Env vars so child Node processes trust this ephemeral loopback CA without disabling TLS verification. */
  env(): Record<string, string>;
  /** Fetch helper trusting this bundle's CA for loopback HTTPS requests. */
  fetch: typeof fetch;
  /** Remove the ephemeral temp directory and key material. */
  cleanup(): void;
}

/**
 * Generate an ephemeral self-signed loopback CA + SAN (`127.0.0.1`, `localhost`) certificate bundle
 * so `MockServicesServer` can serve HTTPS/TLS twins on the same canonical gateway as HTTP twins.
 */
export function createMockLoopbackTlsBundle(prefix = "mock-services-tls-"): MockLoopbackTlsBundle {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const caKeyPath = join(dir, "ca.key.pem");
  const caCertPath = join(dir, "ca.cert.pem");
  const keyPath = join(dir, "server.key.pem");
  const csrPath = join(dir, "server.csr.pem");
  const certPath = join(dir, "server.cert.pem");
  const extPath = join(dir, "server.ext.cnf");

  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-subj",
        "/CN=MockServices-Loopback-CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
        "-keyout",
        caKeyPath,
        "-out",
        caCertPath,
      ],
      { stdio: "pipe" },
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=localhost",
        "-keyout",
        keyPath,
        "-out",
        csrPath,
      ],
      { stdio: "pipe" },
    );
    writeFileSync(
      extPath,
      [
        "authorityKeyIdentifier=keyid,issuer",
        "basicConstraints=CA:FALSE",
        "keyUsage=digitalSignature,keyEncipherment",
        "extendedKeyUsage=serverAuth",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
        "",
      ].join("\n"),
      "utf8",
    );
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        csrPath,
        "-CA",
        caCertPath,
        "-CAkey",
        caKeyPath,
        "-CAcreateserial",
        "-out",
        certPath,
        "-days",
        "2",
        "-sha256",
        "-extfile",
        extPath,
      ],
      { stdio: "pipe" },
    );
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`Failed to generate loopback TLS bundle: ${err instanceof Error ? err.message : String(err)}`);
  }

  const caCertPem = readFileSync(caCertPath, "utf8");
  const certPem = readFileSync(certPath, "utf8");
  const keyPem = readFileSync(keyPath, "utf8");
  const agent = new https.Agent({ ca: caCertPem, keepAlive: false });

  const tlsFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const reqObj = input instanceof Request ? input : new Request(typeof input === "string" ? input : input.toString(), init);
    const parsed = new URL(reqObj.url);
    if (parsed.protocol !== "https:") {
      return fetch(reqObj);
    }
    const method = reqObj.method || "GET";
    const headers: Record<string, string> = {};
    reqObj.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const bodyBuf = method !== "GET" && method !== "HEAD" ? Buffer.from(await reqObj.arrayBuffer()) : undefined;
    if (bodyBuf && bodyBuf.byteLength > 0 && !headers["content-length"]) {
      headers["content-length"] = String(bodyBuf.byteLength);
    }

    return await new Promise<Response>((resolveResponse, rejectResponse) => {
      const hreq = https.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers,
          agent,
          ca: caCertPem,
          servername: parsed.hostname === "127.0.0.1" ? "localhost" : parsed.hostname,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const respHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined) continue;
              if (Array.isArray(v)) {
                for (const item of v) respHeaders.append(k, item);
              } else {
                respHeaders.set(k, v);
              }
            }
            const status = res.statusCode ?? 500;
            const raw = Buffer.concat(chunks);
            const body = status === 204 || status === 304 || method === "HEAD" ? null : raw;
            resolveResponse(new Response(body, { status, headers: respHeaders }));
          });
        },
      );
      hreq.on("error", rejectResponse);
      if (reqObj.signal) {
        if (reqObj.signal.aborted) {
          hreq.destroy(new Error("The operation was aborted."));
          return;
        }
        reqObj.signal.addEventListener("abort", () => hreq.destroy(new Error("The operation was aborted.")), { once: true });
      }
      if (bodyBuf && bodyBuf.byteLength > 0) hreq.write(bodyBuf);
      hreq.end();
    });
  }) as typeof fetch;

  return {
    dir,
    caCertPath,
    certPath,
    keyPath,
    caCertPem,
    certPem,
    keyPem,
    env: () => ({ NODE_EXTRA_CA_CERTS: caCertPath }),
    fetch: tlsFetch,
    cleanup: () => {
      agent.destroy();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface MockServicesOptions {
  port?: number;
  hostname?: string;
  seed?: number;
  startMs?: number;
  clock?: Clock;
  s3Dir?: string;
  maxTrafficEntries?: number;
  maxRequestLog?: number;
  webhookFetch?: typeof fetch;
  /** Optional HTTPS/TLS termination. Pass `{ cert, key, ca? }` or `true` to auto-generate an ephemeral loopback TLS bundle. */
  tls?: MockServicesTlsOptions | true;
  /** Test-only opt-in to keep raw Authorization header in legacy `/_mock/state/requests` (default: false — redacted via `redactHeaders`). */
  exposeRawAuthInCapturedRequests?: boolean;
  /** Opt-in Living External World Engine options (strictly disabled by default). */
  livingWorld?: LivingWorldEngineOptions & {
    webhookTargets?: readonly LivingWorldWebhookTarget[];
  };
}

export interface MockHandlerRuntime {
  registry: MockStateRegistry;
  chaos: ChaosEngine;
  traffic: TrafficLog;
  webhooks: WebhookDispatcher;
  faults: FaultArmory;
  requests: RequestLog;
  fetch: (req: Request) => Promise<Response>;
  setBaseUrl: (baseUrl: string) => void;
  cancelPendingTimers?: () => void;
  abort?: () => void;
}

export interface MockServicesServer extends MockHandlerRuntime {
  server: HttpServer;
  port: number;
  url: string;
  https?: boolean;
  tls?: MockLoopbackTlsBundle;
  stop: (force?: boolean) => Promise<void>;
}

const SOCIAL_PLATFORMS: readonly SocialPlatform[] = [
  "x",
  "instagram",
  "tiktok",
  "reddit",
  "linkedin",
  "discord",
  "youtube_shorts",
];

function detectServiceFromPath(pathname: string): MockServiceName | null {
  if (pathname.startsWith("/social/x")) return "x";
  if (pathname.startsWith("/social/instagram")) return "instagram";
  if (pathname.startsWith("/social/tiktok")) return "tiktok";
  if (pathname.startsWith("/social/reddit")) return "reddit";
  if (pathname.startsWith("/social/linkedin")) return "linkedin";
  if (pathname.startsWith("/social/discord")) return "discord";
  if (pathname.startsWith("/social/youtube_shorts") || pathname.startsWith("/social/youtube")) return "youtube_shorts";
  if (pathname.startsWith("/blooio/") || pathname.startsWith("/media/")) return "blooio";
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
  if (pathname.startsWith("/ops/elevenlabs")) return "elevenlabs";
  if (pathname.startsWith("/ops/hedra")) return "hedra";
  if (pathname.startsWith("/ops/heygen")) return "heygen";
  if (pathname.startsWith("/ops/kling")) return "kling";
  if (pathname.startsWith("/ops/runway")) return "runway";
  if (pathname.startsWith("/ops/lob")) return "lob";
  if (pathname.startsWith("/ops/printful")) return "printful";
  if (pathname.startsWith("/ops/fourover")) return "fourover";
  if (pathname.startsWith("/ops/tremendous")) return "tremendous";
  if (
    pathname === "/ops/alert" ||
    pathname === "/ops/heartbeat" ||
    pathname === "/backup/heartbeat" ||
    pathname === "/ops/backup-heartbeat" ||
    pathname === "/marketing/attribution" ||
    pathname === "/ops/telemetry" ||
    pathname === "/telemetry-sink"
  ) return "webhooks_sink";
  if (pathname === "/telemetry/sink") return "telemetry";
  if (pathname.startsWith("/ops/")) return "ops";
  if (pathname.startsWith("/tiles/")) return "tiles";
  if (pathname.startsWith("/municipal/") || pathname.startsWith("/public-events/")) return "public_events";
  if (pathname.startsWith("/cf/")) return "workers_ai";
  if (pathname.startsWith("/cf-access/") || pathname === "/cdn-cgi/access/certs") return "cf_access";
  if (pathname.startsWith("/google/places/") || pathname.startsWith("/venues/") || pathname === "/mcp/yelp") return "venues";
  if (
    pathname.startsWith("/cloud/") ||
    pathname === "/authorize" ||
    pathname === "/network/sign-in" ||
    pathname.startsWith("/api/v1/network/") ||
    pathname.startsWith("/api/auth/sso-bridge/") ||
    pathname.startsWith("/api/v1/calendar/")
  ) return "cloud_auth";
  if (pathname.startsWith("/wda/adb/")) return "devices";
  if (pathname.startsWith("/wda")) return "wda";
  if (pathname.startsWith("/web/dating/")) return "dating";
  if (pathname.startsWith("/web/exchange/")) return "exchange";
  if (pathname.startsWith("/web/")) return "web";
  if (pathname.startsWith("/exchange/upwork")) return "upwork";
  if (pathname.startsWith("/jobs/yc")) return "yc";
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
  if (pathname.startsWith("/webhooks-sink/")) return "webhooks_sink";
  if (
    pathname.startsWith("/work-comms/") ||
    pathname.startsWith("/work-email/") ||
    pathname.startsWith("/video/")
  ) return "work_comms";
  if (pathname.startsWith("/mock/corp/video-avatar")) return "corp_video_avatar";
  if (pathname.startsWith("/mock/corp/sponsorship")) return "corp_sponsorship";
  if (pathname.startsWith("/mock/corp/compute-pool")) return "corp_compute_pool";
  if (pathname.startsWith("/mock/corp/missions")) return "corp_missions";
  if (pathname.startsWith("/mock/corp/evolution")) return "corp_evolution";
  if (pathname.startsWith("/mock/corp/treasury")) return "corp_treasury";
  if (pathname.startsWith("/mock/corp/demand-exchange")) return "corp_demand_exchange";
  if (pathname.startsWith("/mock/corp/channels")) return "corp_channels";
  if (pathname.startsWith("/mock/corp/gpu") || pathname.startsWith("/mock/corp/github")) return "corp_gpu_github";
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
      webhooksSink: {
        alerts: state.webhooksSink.alerts.length,
        opsHeartbeats: state.webhooksSink.opsHeartbeats.length,
        backupHeartbeats: state.webhooksSink.backupHeartbeats.length,
        attributions: state.webhooksSink.attributions.length,
      },
      stripe: summarizeStripeState(state),
      workersAi: summarizeWorkersAiState(state),
      venues: summarizeVenuesState(state),
      cloudAuth: summarizeCloudAuthState(state),
      devices: summarizeDevicesState(state),
      workComms: summarizeWorkCommsState(state),
      citizens: summarizeCitizensState(state),
      layer2: summarizeLayer2State(state),
      corp: {
        videoAvatar: summarizeCorpVideoAvatarState(state),
        sponsorship: summarizeCorpSponsorshipState(state),
        computePool: summarizeCorpComputePoolState(state),
        missions: summarizeCorpMissionsState(state),
        evolution: summarizeCorpEvolutionState(state),
        treasury: summarizeCorpTreasuryState(state),
        demandExchange: summarizeCorpDemandExchangeState(state),
        channels: summarizeCorpChannelsState(state),
        gpuGithub: summarizeCorpGpuGithubState(state),
      },
    };
  }
  if (service === "corp") {
    return {
      videoAvatar: summarizeCorpVideoAvatarState(state),
      sponsorship: summarizeCorpSponsorshipState(state),
      computePool: summarizeCorpComputePoolState(state),
      missions: summarizeCorpMissionsState(state),
      evolution: summarizeCorpEvolutionState(state),
      treasury: summarizeCorpTreasuryState(state),
      demandExchange: summarizeCorpDemandExchangeState(state),
      channels: summarizeCorpChannelsState(state),
      gpuGithub: summarizeCorpGpuGithubState(state),
    };
  }
  if (service === "corp_video_avatar" || service === "corp-video-avatar") return summarizeCorpVideoAvatarState(state);
  if (service === "corp_sponsorship" || service === "corp-sponsorship") return summarizeCorpSponsorshipState(state);
  if (service === "corp_compute_pool" || service === "corp-compute-pool") return summarizeCorpComputePoolState(state);
  if (service === "corp_missions" || service === "corp-missions") return summarizeCorpMissionsState(state);
  if (service === "corp_evolution" || service === "corp-evolution") return summarizeCorpEvolutionState(state);
  if (service === "corp_treasury" || service === "corp-treasury") return summarizeCorpTreasuryState(state);
  if (service === "corp_demand_exchange" || service === "corp-demand-exchange") return summarizeCorpDemandExchangeState(state);
  if (service === "corp_channels" || service === "corp-channels") return summarizeCorpChannelsState(state);
  if (service === "corp_gpu_github" || service === "corp-gpu-github") return summarizeCorpGpuGithubState(state);
  if (service === "age_assurance" || service === "age-assurance") return summarizeAgeAssuranceState(state);
  if (service === "citizens") return summarizeCitizensState(state);
  if (service === "workers_ai" || service === "workers-ai") return summarizeWorkersAiState(state);
  if (service === "venues") return { ...summarizeVenuesState(state), layer2: summarizeLayer2State(state, "venues") };
  if (service === "cloud_auth" || service === "cloud-auth") return summarizeCloudAuthState(state);
  if (service === "cf_access" || service === "cf-access") return summarizeCfAccessState(state);
  if (service === "webhooks_sink" || service === "webhooks-sink") {
    return {
      ...summarizeWebhooksSinkState(state),
      alerts: state.webhooksSink.alerts,
      opsHeartbeats: state.webhooksSink.opsHeartbeats,
      backupHeartbeats: state.webhooksSink.backupHeartbeats,
      attributions: state.webhooksSink.attributions,
    };
  }
  if (service === "work_comms" || service === "work-comms") return summarizeWorkCommsState(state);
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
    return { messages: state.twilioMessages, calls: state.twilioCalls, verify: state.twilioVerify.records };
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
    webhooks: [...state.webhooks.values()].map(({ secret: _s, ...rest }) => rest),
  };
}

const FORBIDDEN_NAMESPACE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeNamespace(candidate: string | null | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || FORBIDDEN_NAMESPACE_KEYS.has(trimmed)) return undefined;
  return trimmed;
}

function normalizeWebHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (FORBIDDEN_NAMESPACE_KEYS.has(lower)) return;
    out[lower] = value;
  });
  return out;
}

function resolveRequestNamespace(req: Request, url: URL): { readonly namespace: string; readonly explicit?: string } {
  const headers = normalizeWebHeaders(req.headers);
  const cookies = parseCookies(headers.cookie);
  const fromVibestack = resolveNamespace(headers, cookies, "default");
  if (fromVibestack.explicit) return fromVibestack;
  const fromMockHeader = sanitizeNamespace(req.headers.get("x-mock-session"));
  if (fromMockHeader) return { namespace: fromMockHeader, explicit: fromMockHeader };
  const fromQuery = sanitizeNamespace(url.searchParams.get("session"));
  if (fromQuery) return { namespace: fromQuery, explicit: fromQuery };
  return { namespace: "default" };
}

function queryToRecord(url: URL): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (FORBIDDEN_NAMESPACE_KEYS.has(key)) continue;
    query[key] = value;
  }
  return query;
}

export const SERVICE_FAULT_PATHS: Readonly<Record<string, readonly string[]>> = {
  social: ["/social/*"],
  x: ["/social/x/*"],
  instagram: ["/social/instagram/*"],
  tiktok: ["/social/tiktok/*"],
  reddit: ["/social/reddit/*"],
  linkedin: ["/social/linkedin/*"],
  discord: ["/social/discord/*"],
  youtube_shorts: ["/social/youtube_shorts/*", "/social/youtube/*"],
  email: ["/email/*", "/gmail*"],
  resend: ["/email/resend/*"],
  sendgrid: ["/email/sendgrid/*"],
  postmark: ["/email/postmark/*"],
  agentmail: ["/email/agentmail/*"],
  smtp: ["/email/smtp/*"],
  gmail_web: ["/gmail*"],
  ads: ["/ads/*"],
  meta_ads: ["/ads/meta/*"],
  google_ads: ["/ads/google/*"],
  tiktok_ads: ["/ads/tiktok/*"],
  reddit_ads: ["/ads/reddit/*"],
  x_ads: ["/ads/x/*"],
  blooio: ["/blooio/*"],
  twilio: ["/twilio/*"],
  llm: ["/llm/*"],
  surplus: ["/llm/surplus/*"],
  openai: ["/llm/openai/*"],
  stripe: ["/ops/stripe/*"],
  apollo: ["/ops/apollo/*", "/apollo/*"],
  dub: ["/ops/dub/*", "/go/*"],
  beacon: ["/beacon/*", "/ops/dub/*"],
  luma: ["/ops/luma/*", "/events/luma/*", "/discovery/luma*", "/web/luma*", "/web/events/luma*"],
  rentahuman: ["/ops/rentahuman/*"],
  tremendous: ["/ops/tremendous/*"],
  printful: ["/ops/printful/*"],
  fourover: ["/ops/fourover/*"],
  "4over": ["/ops/fourover/*"],
  lob: ["/ops/lob/*"],
  elevenlabs: ["/ops/elevenlabs/*"],
  hedra: ["/ops/hedra/*"],
  kling: ["/ops/kling/*"],
  klingai: ["/ops/kling/*"],
  runway: ["/ops/runway/*"],
  runwayml: ["/ops/runway/*"],
  heygen: ["/ops/heygen/*"],
  ops: ["/ops/*"],
  s3: ["/s3/*"],
  r2: ["/s3/*"],
  cloudflare: ["/turnstile/*", "/cf/*", "/cf-access/*"],
  workers_ai: ["/cf/*"],
  cf_access: ["/cf-access/*"],
  turnstile: ["/turnstile/*"],
  venues: ["/venues/*", "/google/places/*", "/mcp/yelp"],
  google_places: ["/google/places/*", "/venues/google/*"],
  yelp: ["/venues/yelp/*", "/mcp/yelp"],
  cloud_auth: ["/cloud/*"],
  eliza_cloud: ["/cloud/*"],
  work_comms: ["/work-comms/*", "/work-email/*", "/video/*"],
  devices: ["/wda/adb/*"],
  wda: ["/wda*"],
  jobs: ["/ats/*", "/jobs/*", "/mcp/jobs", "/exchange/taskrabbit/*", "/exchange/thumbtack/*"],
  greenhouse: ["/ats/greenhouse/*"],
  lever: ["/ats/lever/*"],
  ashby: ["/ats/ashby/*"],
  adzuna: ["/jobs/adzuna/*"],
  indeed: ["/mcp/jobs", "/jobs/indeed/*"],
  taskrabbit: ["/exchange/taskrabbit/*"],
  thumbtack: ["/exchange/thumbtack/*"],
  events: ["/events/*"],
  eventbrite: ["/events/eventbrite/*", "/discovery/eventbrite*", "/web/eventbrite*", "/web/events/eventbrite*"],
  partiful: ["/discovery/partiful*", "/events/partiful/*", "/web/partiful*", "/web/events/partiful*"],
  meetup: ["/discovery/meetup*", "/events/meetup/*", "/web/meetup*", "/web/events/meetup*"],
  dating: ["/dating/*", "/web/dating/*"],
  exchange: ["/exchange/*", "/web/exchange/*"],
  upwork: ["/exchange/upwork/*"],
  yc: ["/jobs/yc/*"],
  ycombinator: ["/jobs/yc/*"],
  discovery: ["/discovery/*", "/municipal/*"],
  hn_algolia: ["/discovery/hn*", "/jobs/hn/*", "/api/v1/search*"],
  algolia: ["/discovery/hn*", "/jobs/hn/*", "/api/v1/search*"],
  github: ["/discovery/github*"],
  arxiv: ["/discovery/arxiv*"],
  youtube: ["/discovery/youtube*"],
  openalex: ["/discovery/openalex*"],
  sec: ["/discovery/sec*"],
  propublica: ["/discovery/propublica*"],
  clinicaltrials: ["/discovery/clinicaltrials*"],
  public_events: [
    "/municipal/*",
    "/public-events/*",
    "/discovery/nyc-parks*",
    "/discovery/nyc_parks*",
    "/discovery/opendata/*",
    "/discovery/city_open_data*",
    "/discovery/nys*",
    "/events/parks/*",
  ],
  openstreetmap: ["/tiles/*", "/_mock/tiles/*", "/api/tiles/*"],
  webhooks_sink: ["/webhooks-sink/*", "/telemetry-sink*"],
  corp: ["/mock/corp/*"],
  corp_video_avatar: ["/mock/corp/video-avatar/*"],
  corp_sponsorship: ["/mock/corp/sponsorship/*"],
  corp_compute_pool: ["/mock/corp/compute-pool/*"],
  corp_missions: ["/mock/corp/missions/*"],
  corp_evolution: ["/mock/corp/evolution/*"],
  corp_treasury: ["/mock/corp/treasury/*"],
  corp_demand_exchange: ["/mock/corp/demand-exchange/*"],
  corp_channels: ["/mock/corp/channels/*"],
  corp_gpu_github: ["/mock/corp/gpu/*", "/mock/corp/github/*"],
  age_assurance: ["/mock/age-assurance/*"],
};
for (const value of Object.values(SERVICE_FAULT_PATHS)) {
  if (value !== null && typeof value === "object") Object.freeze(value);
}
Object.freeze(SERVICE_FAULT_PATHS);

export interface MockFaultRule extends FaultRule {
  readonly id: string;
  readonly service?: string;
  readonly infinite?: boolean;
  readonly probability?: number;
}

export type MockFaultRuleInput = FaultRuleInput & {
  readonly id?: string;
  readonly service?: string;
  readonly infinite?: boolean;
  readonly probability?: number;
};

export function safeMatchesPathGlob(pattern: string, pathname: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  if (!pattern.includes("*") && !pattern.includes("?")) return pathname === pattern;
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < pathname.length) {
    const pc = pattern[pi];
    if (pc === "*") {
      while (pattern[pi] === "*") pi += 1;
      starIdx = pi - 1;
      matchIdx = si;
    } else if (pc === "?" || pc === pathname[si]) {
      pi += 1;
      si += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pattern[pi] === "*") pi += 1;
  return pi === pattern.length;
}

class MockFaultArmory extends FaultArmory {
  readonly #rules: MockFaultRule[] = [];
  #seq = 0;
  #evalCounter = 0;

  override arm(rule: MockFaultRuleInput): MockFaultRule {
    const infinite = rule.infinite === true || rule.remaining === 0;
    const rawRemaining = rule.remaining ?? (infinite ? 0 : 1);
    const remaining = infinite ? 0 : Math.max(0, Math.min(10_000, Math.floor(rawRemaining)));
    const probability =
      rule.probability === undefined
        ? 1
        : Math.max(0, Math.min(1, Number.isFinite(rule.probability) ? rule.probability : 1));
    const normalized: MockFaultRule = {
      id: rule.id?.trim() || `flt_${++this.#seq}`,
      ...(rule.service ? { service: rule.service } : {}),
      method: rule.method?.toUpperCase(),
      path: rule.path,
      namespace: rule.namespace ? sanitizeNamespace(rule.namespace) : undefined,
      status: rule.status,
      retryAfter: rule.retryAfter,
      body: rule.body,
      remaining,
      ...(infinite ? { infinite: true } : {}),
      ...(probability < 1 ? { probability } : {}),
      delayMs: rule.delayMs !== undefined && rule.delayMs > 0 ? Math.min(30_000, Math.floor(rule.delayMs)) : undefined,
      stall: rule.stall,
    };
    if (infinite || normalized.remaining > 0) this.#rules.push(normalized);
    return normalized;
  }

  override consume(method: string, pathname: string, namespace?: string, seed = 1): MockFaultRule | undefined {
    const upper = method.toUpperCase();
    for (let index = 0; index < this.#rules.length; index += 1) {
      const rule = this.#rules[index]!;
      if (!rule.infinite && rule.remaining <= 0) {
        this.#rules.splice(index, 1);
        index -= 1;
        continue;
      }
      const methodOk = !rule.method || rule.method === upper;
      const namespaceOk = !rule.namespace || rule.namespace === namespace;
      if (methodOk && namespaceOk && safeMatchesPathGlob(rule.path, pathname)) {
        const prob = rule.probability ?? 1;
        if (prob < 1) {
          this.#evalCounter += 1;
          const rng = new Rng(hash32("fault_armory", seed, rule.id, upper, pathname, this.#evalCounter));
          if (!rng.bool(prob)) continue;
        }
        const matched = { ...rule };
        if (!rule.infinite) {
          rule.remaining -= 1;
          if (rule.remaining <= 0) this.#rules.splice(index, 1);
        }
        return matched;
      }
    }
    return undefined;
  }

  deleteById(id: string): boolean {
    const idx = this.#rules.findIndex((rule) => rule.id === id);
    if (idx < 0) return false;
    this.#rules.splice(idx, 1);
    return true;
  }

  override list(namespace?: string): readonly MockFaultRule[] {
    const matching = namespace
      ? this.#rules.filter((rule) => !rule.namespace || rule.namespace === namespace)
      : this.#rules;
    return matching.map((rule) => ({ ...rule }));
  }

  override clear(namespace?: string, options?: { readonly includeUnscoped?: boolean }): void {
    if (!namespace) {
      this.#rules.length = 0;
      return;
    }
    const includeUnscoped = options?.includeUnscoped ?? false;
    for (let i = this.#rules.length - 1; i >= 0; i -= 1) {
      const ruleNs = this.#rules[i]!.namespace;
      if (ruleNs === namespace || (includeUnscoped && ruleNs === undefined)) {
        this.#rules.splice(i, 1);
      }
    }
  }
}

function armFaultsFromParams(
  params: Readonly<Record<string, unknown>>,
  faults: MockFaultArmory,
  explicitNamespace?: string,
): { ok: true } | { ok: false; error: string } {
  if (asBoolean(params.clear) === true) {
    faults.clear(sanitizeNamespace(asString(params.namespace)) ?? explicitNamespace);
    return { ok: true };
  }
  const rulesRaw = Array.isArray(params.rules) ? params.rules : [params];
  if (rulesRaw.length > 20) {
    return { ok: false, error: "at most 20 fault rules per request" };
  }
  const prepared: MockFaultRuleInput[] = [];
  for (const item of rulesRaw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const explicitPath = asString(rec.path)?.trim();
    if (explicitPath && explicitPath.length > 512) {
      return { ok: false, error: "path exceeds 512 characters" };
    }
    const serviceTag = asString(rec.service)?.trim();
    const paths = explicitPath
      ? [explicitPath]
      : serviceTag && serviceTag !== "*"
        ? (SERVICE_FAULT_PATHS[normalizeMockServiceTag(serviceTag)] ?? ["*"])
        : ["*"];
    const delayMs = asNumber(rec.delayMs ?? rec.delay_ms);
    if (delayMs !== undefined && (delayMs < 0 || delayMs > 30_000)) {
      return { ok: false, error: "delayMs must be between 0 and 30000" };
    }
    const stall = asBoolean(rec.stall);
    const rawStatus = asNumber(rec.status);
    if (rawStatus !== undefined && (!Number.isInteger(rawStatus) || rawStatus < 100 || rawStatus > 599)) {
      return { ok: false, error: "status must be an integer between 100 and 599" };
    }
    const rawRemaining = asNumber(rec.remaining ?? rec.count);
    if (rawRemaining !== undefined && (rawRemaining < 0 || rawRemaining > 10_000)) {
      return { ok: false, error: "remaining must be between 0 and 10000" };
    }
    const rawProb = asNumber(rec.probability);
    if (rawProb !== undefined && (rawProb < 0 || rawProb > 1)) {
      return { ok: false, error: "probability must be between 0 and 1" };
    }
    const infinite = asBoolean(rec.infinite) === true || rawRemaining === 0;
    const status = rawStatus ?? (delayMs === undefined && !stall ? 503 : undefined);
    const ruleId = asString(rec.id)?.trim();
    for (let i = 0; i < paths.length; i += 1) {
      const faultPath = paths[i]!;
      prepared.push({
        ...(ruleId ? { id: paths.length > 1 ? `${ruleId}:${i + 1}` : ruleId } : {}),
        ...(serviceTag && serviceTag !== "*" ? { service: serviceTag } : {}),
        method: asString(rec.method),
        path: faultPath,
        namespace: sanitizeNamespace(asString(rec.namespace)) ?? explicitNamespace,
        status,
        retryAfter: asNumber(rec.retryAfter ?? rec.retry_after),
        body: rec.body,
        remaining: rawRemaining ?? (infinite ? 0 : 1),
        ...(infinite ? { infinite: true } : {}),
        ...(rawProb !== undefined ? { probability: rawProb } : {}),
        delayMs,
        stall,
      });
    }
  }
  for (const input of prepared) {
    faults.arm(input);
  }
  return { ok: true };
}

export function createMockHandler(opts: MockServicesOptions = {}): MockHandlerRuntime {
  const registry = new MockStateRegistry({
    seed: opts.seed ?? 1,
    startMs: opts.startMs ?? DEFAULT_MOCK_EPOCH_MS,
    clock: opts.clock,
    s3Dir: opts.s3Dir,
    livingWorld: opts.livingWorld,
  });
  if (opts.livingWorld?.webhookTargets && opts.livingWorld.webhookTargets.length > 0) {
    const defState = registry.session("default");
    for (const target of opts.livingWorld.webhookTargets) {
      const id = registry.nextId(defState, "wh_lw");
      defState.webhooks.set(id, {
        id,
        service: target.service,
        url: target.url,
        secret: target.secret ?? "mock-webhook-secret",
        events: target.events && target.events.length > 0 ? [...target.events] : ["*"],
        active: true,
      });
    }
  }
  const chaos = new ChaosEngine();
  const traffic = new TrafficLog(opts.maxTrafficEntries ?? 10_000);
  const webhooks = new WebhookDispatcher(registry.clock, opts.webhookFetch);
  const faults = new MockFaultArmory();
  const requests = new RequestLog(opts.maxRequestLog ?? 500);
  const pendingTimers = new Set<() => void>();
  let stopped = false;
  let baseUrl = "http://127.0.0.1:4900";

  const sleepCancellable = (ms: number, signal?: AbortSignal): Promise<boolean> =>
    new Promise((resolve) => {
      if (stopped || signal?.aborted) {
        resolve(false);
        return;
      }
      const cancel = (): void => {
        clearTimeout(timer);
        pendingTimers.delete(cancel);
        signal?.removeEventListener("abort", onAbort);
        resolve(false);
      };
      const onAbort = (): void => {
        cancel();
      };
      const timer = setTimeout(() => {
        pendingTimers.delete(cancel);
        signal?.removeEventListener("abort", onAbort);
        resolve(!stopped && !signal?.aborted);
      }, ms);
      timer.unref();
      pendingTimers.add(cancel);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

  const waitUntilAbortedOrStopped = (signal?: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (stopped || signal?.aborted) {
        resolve();
        return;
      }
      const finish = (): void => {
        pendingTimers.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      pendingTimers.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });

  const makeCtx = (sessionId?: string | null): ServiceContext => ({
    registry,
    state: registry.session(sessionId),
    chaos,
    webhooks,
    baseUrl,
  });

  async function handleVibestackControl(req: Request, url: URL): Promise<Response | null> {
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (!path.startsWith("/__control/")) return null;
    const { namespace, explicit: explicitNamespace } = resolveRequestNamespace(req, url);
    const query = queryToRecord(url);
    const body = req.method === "GET" || req.method === "HEAD" ? {} : await parseJsonBody(req);
    const params: Record<string, unknown> = { ...query, ...body };

    if (path === "/__control/reset" && req.method === "POST") {
      const targetNs = sanitizeNamespace(asString(params.namespace)) ?? explicitNamespace;
      if (asBoolean(params.all) === true) {
        registry.reset();
        faults.clear();
        requests.clear();
        chaos.clear();
        traffic.clear();
        webhooks.clearHistory();
        return jsonResponse({ ok: true, reset: true, namespace: "*" });
      }
      const scopeNs = targetNs ?? namespace;
      registry.reset({ sessionId: scopeNs });
      faults.clear(scopeNs, { includeUnscoped: true });
      requests.clear(scopeNs);
      chaos.clear(scopeNs);
      traffic.clear(scopeNs);
      return jsonResponse({ ok: true, reset: true, namespace: scopeNs });
    }

    if (path === "/__control/requests" && req.method === "GET") {
      const queryNs = query.namespace;
      const namespaceFilter =
        queryNs === "*"
          ? undefined
          : (sanitizeNamespace(queryNs) ?? explicitNamespace);
      const allList = requests.list({
        path: query.path,
        method: query.method,
        namespace: namespaceFilter,
      });
      let list = allList;
      const rawLimit = query.limit !== undefined ? Number(query.limit) : undefined;
      if (rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0) {
        list = allList.slice(-Math.floor(rawLimit));
      }
      return jsonResponse({ ok: true, total: allList.length, requests: list });
    }

    if (path === "/__control/state" && req.method === "GET") {
      const serviceSlice = query.service ?? "all";
      if (asBoolean(query.all) === true) {
        const namespaces: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const ns of registry.listSessions()) {
          if (FORBIDDEN_NAMESPACE_KEYS.has(ns)) continue;
          namespaces[ns] = summarizeServiceState(registry.session(ns), serviceSlice);
        }
        return jsonResponse({ ok: true, namespaces });
      }
      const targetNs = sanitizeNamespace(query.namespace) ?? namespace;
      return jsonResponse({
        ok: true,
        namespace: targetNs,
        state: summarizeServiceState(registry.session(targetNs), serviceSlice),
      });
    }

    if (path === "/__control/fault" && req.method === "GET") {
      const queryNs = query.namespace;
      const targetNs =
        queryNs === "*"
          ? undefined
          : (sanitizeNamespace(queryNs) ?? explicitNamespace);
      return jsonResponse({ ok: true, armed: faults.list(targetNs) });
    }

    if (path === "/__control/fault" && req.method === "POST") {
      if (asBoolean(params.clear) === true) {
        const targetNs = sanitizeNamespace(asString(params.namespace)) ?? explicitNamespace;
        faults.clear(targetNs);
        chaos.clear(targetNs);
      } else {
        const armedRes = armFaultsFromParams(params, faults, explicitNamespace);
        if (!armedRes.ok) {
          return jsonResponse({ ok: false, error: armedRes.error }, 400);
        }
      }
      return jsonResponse({ ok: true, armed: faults.list(), chaosRules: chaos.listRules() });
    }

    if (path === "/__control/fault" && req.method === "DELETE") {
      const targetId = (asString(query.id) ?? asString(params.id))?.trim();
      if (targetId) {
        const deleted = faults.deleteById(targetId);
        return jsonResponse({ ok: true, deleted, armed: faults.list(), chaosRules: chaos.listRules() });
      }
      const queryNs = query.namespace ?? asString(params.namespace);
      const targetNs =
        queryNs === "*"
          ? undefined
          : (sanitizeNamespace(queryNs) ?? explicitNamespace);
      faults.clear(targetNs);
      return jsonResponse({ ok: true, cleared: true, armed: faults.list(), chaosRules: chaos.listRules() });
    }

    if (path.startsWith("/__control/citizens")) {
      const targetNs = sanitizeNamespace(query.namespace) ?? namespace;
      const ctx = makeCtx(targetNs);
      const citizensRes = await handleCitizensControlRequest(ctx, req, url, body);
      if (citizensRes) return citizensRes;
    }

    return jsonResponse({ ok: false, error: "unknown_control_route" }, 404);
  }

  async function handleControlPlane(req: Request, url: URL): Promise<Response | null> {
    const vibestackControl = await handleVibestackControl(req, url);
    if (vibestackControl) return vibestackControl;

    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (!path.startsWith("/_mock")) return null;
    const { namespace: sessionId } = resolveRequestNamespace(req, url);
    const ctx = makeCtx(sessionId);

    if (path.startsWith("/_mock/citizens")) {
      const citizensRes = await handleCitizensControlRequest(ctx, req, url);
      if (citizensRes) return citizensRes;
    }
    if (path.startsWith("/_mock/venues/")) {
      const venueRes = await handleVenuesRequest(ctx, req, url);
      if (venueRes) return venueRes.response;
    }
    if (path.startsWith("/_mock/devices/")) {
      const devRes = await handleDevicesRequest(ctx, req, url);
      if (devRes) return devRes.response;
    }
    if (path.startsWith("/_mock/cf-access/")) {
      const cfCtrlRes = await handleCfAccessControlRequest(ctx, req, url);
      if (cfCtrlRes) return cfCtrlRes;
    }
    if (path.startsWith("/_mock/tiles/")) {
      const tileRes = handleTilesRequest(ctx, req, url);
      if (tileRes) return tileRes.response;
    }
    const blooioAdvanceMatch = /^\/_mock\/blooio\/messages\/([^/]+)\/status$/.exec(path);
    if (blooioAdvanceMatch && req.method === "POST") {
      const body = await parseJsonBody(req);
      const status = strField(body, "status", "delivered") as "queued" | "sent" | "delivered" | "read" | "failed";
      const res = await advanceBlooioMessageStatus(ctx, decodeURIComponent(blooioAdvanceMatch[1]!), status);
      if (!res) return jsonResponse({ ok: false, error: "message_not_found" }, 404);
      return jsonResponse({ ok: true, ...res });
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
            .filter((c): c is SeedCity => c === "nyc" || c === "sf" || c === "la" || c === "chicago" || c === "miami")
        : undefined;
      seedLayer2State(targetState, { profile, ...(cities && cities.length > 0 ? { cities } : {}) });
      getVenuesTwinState(targetState);
      if (body.reset === true || body.citizens === true) {
        resetCitizensRegistry(targetState);
      } else {
        getCitizensRegistry(targetState);
      }
      return jsonResponse({
        ok: true,
        sessionId: targetState.sessionId,
        profile,
        summary: summarizeLayer2State(targetState),
        citizens: summarizeCitizensState(targetState),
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
        const validateChaosFault = (fault: unknown): string | null => {
          if (!fault || typeof fault !== "object" || Array.isArray(fault)) {
            return "rule.fault must be an object";
          }
          const f = fault as Record<string, unknown>;
          if (typeof f.kind !== "string" || !f.kind) {
            return "rule.fault.kind is required";
          }
          if (f.kind === "http_error") {
            const st = f.status;
            if (typeof st !== "number" || !Number.isInteger(st) || st < 100 || st > 599) {
              return "http_error status must be an integer between 100 and 599";
            }
          }
          return null;
        };
        if (Array.isArray(body.rules)) {
          for (const item of body.rules) {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
              return jsonResponse({ ok: false, error: "each rule must be an object" }, 400);
            }
            const r = item as Record<string, unknown>;
            if (typeof r.id !== "string" || !r.id.trim()) {
              return jsonResponse({ ok: false, error: "rule.id is required" }, 400);
            }
            const faultErr = validateChaosFault(r.fault);
            if (faultErr) return jsonResponse({ ok: false, error: faultErr }, 400);
          }
          const rules = chaos.replaceRules(body.rules as ChaosRule[]);
          return jsonResponse({ ok: true, rules });
        }
        const rule = body as unknown as ChaosRule & { sessionId?: string };
        if (!rule.id || !rule.fault) {
          return jsonResponse({ ok: false, error: "rule.id and rule.fault are required" }, 400);
        }
        const faultErr = validateChaosFault(rule.fault);
        if (faultErr) {
          return jsonResponse({ ok: false, error: faultErr }, 400);
        }
        const scopedNs = sanitizeNamespace(rule.namespace ?? rule.sessionId);
        chaos.upsertRule({
          id: rule.id,
          service: rule.service ?? "*",
          pathPattern: rule.pathPattern,
          ...(scopedNs ? { namespace: scopedNs } : {}),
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
      const resetSession = sanitizeNamespace(strField(body, "sessionId") || strField(body, "namespace")) || undefined;
      const seed = typeof body.seed === "number" ? body.seed : undefined;
      const startMs = typeof body.startMs === "number" ? body.startMs : undefined;
      const state = registry.reset({ seed, startMs, sessionId: resetSession });
      if (!resetSession) {
        chaos.clear();
        traffic.clear();
        faults.clear();
        requests.clear();
        webhooks.clearHistory();
      } else {
        chaos.clear(resetSession);
        traffic.clear(resetSession);
        faults.clear(resetSession, { includeUnscoped: true });
        requests.clear(resetSession);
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

    if (path === "/_mock/world/enable" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const cities = Array.isArray(body.cities)
        ? body.cities
            .map((c) => String(c).trim().toLowerCase())
            .filter((c): c is SeedCity => c === "nyc" || c === "sf" || c === "la" || c === "chicago" || c === "miami")
        : undefined;
      const mode =
        body.mode === "realtime" || body.mode === "accelerated" ? body.mode : undefined;
      const config = ctx.state.livingWorld.enable({
        ...(mode ? { mode } : {}),
        ...(typeof body.seed === "number" && Number.isFinite(body.seed) ? { seed: Math.floor(body.seed) } : {}),
        ...(typeof body.startMs === "number" && Number.isFinite(body.startMs) ? { startMs: body.startMs } : {}),
        ...(cities && cities.length > 0 ? { cities } : {}),
        ...(typeof body.timeScale === "number" && Number.isFinite(body.timeScale) ? { timeScale: body.timeScale } : {}),
        ...(typeof body.autoConvertToSignup === "boolean" ? { autoConvertToSignup: body.autoConvertToSignup } : {}),
        ...(typeof body.maxEventsPerDrain === "number" ? { maxEventsPerDrain: body.maxEventsPerDrain } : {}),
      });
      if (Array.isArray(body.webhookTargets)) {
        for (const rawTarget of body.webhookTargets) {
          if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) continue;
          const t = rawTarget as Record<string, unknown>;
          const svc = strField(t, "service") as WebhookSubscription["service"];
          const targetUrl = strField(t, "url");
          if (!svc || !targetUrl) continue;
          const id = strField(t, "id") || registry.nextId(ctx.state, "wh_lw");
          ctx.state.webhooks.set(id, {
            id,
            service: svc,
            url: targetUrl,
            secret: strField(t, "secret", "mock-webhook-secret"),
            events: Array.isArray(t.events) ? t.events.map(String) : ["*"],
            active: t.active !== false,
          });
        }
      }
      // Refresh Apollo cache so Unified ExternalWorldRegistry people are visible immediately
      ctx.state.apollo.people.clear();
      return jsonResponse({
        ok: true,
        config,
        status: ctx.state.livingWorld.getStatus(registry.clock.now()),
      });
    }

    if (path === "/_mock/world/disable" && req.method === "POST") {
      const config = ctx.state.livingWorld.disable();
      return jsonResponse({
        ok: true,
        config,
        status: ctx.state.livingWorld.getStatus(registry.clock.now()),
      });
    }

    if (path === "/_mock/world/status" && req.method === "GET") {
      return jsonResponse({
        ok: true,
        ...ctx.state.livingWorld.getStatus(registry.clock.now()),
      });
    }

    if (path === "/_mock/world/people" && req.method === "GET") {
      const pop = ctx.state.livingWorld.getPopulation();
      const cityRaw = (url.searchParams.get("city") ?? "").trim().toLowerCase();
      const city =
        cityRaw === "nyc" || cityRaw === "sf" || cityRaw === "la" || cityRaw === "chicago" || cityRaw === "miami"
          ? cityRaw
          : undefined;
      const disp = (url.searchParams.get("disposition") ?? "").trim() as ExternalDisposition | "";
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? "200") || 200));
      let list = disp ? pop.listByDisposition(disp, city) : pop.listByCity(city);
      if (q) {
        list = list.filter((p) =>
          `${p.id} ${p.name} ${p.city} ${p.disposition} ${p.linkedin.handle} ${p.apollo.email} ${p.apollo.phone}`
            .toLowerCase()
            .includes(q),
        );
      }
      const people = list.slice(0, limit).map((p) => ({
        id: p.id,
        city: p.city,
        neighborhood: p.neighborhood,
        name: p.name,
        age: p.age,
        disposition: p.disposition,
        primaryApp: p.primaryApp,
        linkedin: { ...p.linkedin },
        apollo: { ...p.apollo },
        social: { ...p.social },
        suppressed: p.suppressed,
        ...(p.suppressedReason ? { suppressedReason: p.suppressedReason } : {}),
        ...(p.convertedMemberId ? { convertedMemberId: p.convertedMemberId } : {}),
        ...(p.bdVenue ? { bdVenue: { ...p.bdVenue } } : {}),
        ...(p.vip ? { vip: { ...p.vip } } : {}),
      }));
      return jsonResponse({
        ok: true,
        total: list.length,
        people,
      });
    }

    if (path === "/_mock/world/tick" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const advanceMsRaw = typeof body.advanceMs === "number" && Number.isFinite(body.advanceMs)
        ? Math.max(0, Math.round(body.advanceMs))
        : typeof body.hours === "number" && Number.isFinite(body.hours)
          ? Math.max(0, Math.round(body.hours * 3_600_000))
          : 0;
      if (advanceMsRaw > 0 && body.advanceClock !== false) {
        registry.clock.advance(advanceMsRaw);
      }
      const nowMs = registry.clock.now();
      const summary = ctx.state.livingWorld.drainDue(nowMs);
      const pop = ctx.state.livingWorld.getPopulation();
      const l2 = getLayer2State(ctx.state);

      // 1. Sync LinkedIn invitation & connection state from world population
      for (const inv of ctx.state.linkedinInvitations.values()) {
        const invHandle = inv.handle ?? inv.toHandle ?? "";
        const invInvitee = inv.invitee ?? (invHandle ? `urn:li:person:${invHandle}` : "");
        const person =
          (invHandle ? pop.resolveByAnyIdentifier(invHandle) : undefined) ??
          (invInvitee ? pop.resolveByAnyIdentifier(invInvitee) : undefined);
        if (person && person.linkedin.connectionStatus !== "none") {
          inv.status = person.linkedin.connectionStatus;
          if (person.linkedin.respondedAtMs) {
            inv.updatedAtMs = Math.max(inv.updatedAtMs, person.linkedin.respondedAtMs);
          }
          if (inv.status === "accepted" && invHandle) {
            ctx.state.linkedinConnections.set(invHandle, {
              id: inv.id,
              handle: invHandle,
              invitee: invInvitee,
              status: "accepted",
              updatedAtMs: inv.updatedAtMs,
            });
          }
        }
      }

      // 2. Mirror Gmail inbox rows & email replies/bounces into gmailWeb + emailMessages
      for (const row of summary.gmailInboxRows) {
        const rowId = registry.nextId(ctx.state, "gmr");
        ctx.state.gmailWeb.rows.push({
          id: rowId,
          bucket: row.bucket,
          fromEmail: row.fromEmail,
          fromName: row.fromName,
          subject: row.subject,
          snippet: row.snippet,
          threadId: row.threadId ?? registry.nextId(ctx.state, "thr"),
          receivedLabel: new Date(row.atMs).toUTCString(),
          ...(row.bouncedRecipient ? { bouncedRecipient: row.bouncedRecipient } : {}),
          kind: row.kind,
          createdAtMs: row.atMs,
        });
        const emlId = registry.nextId(ctx.state, "lw_eml");
        ctx.state.emailMessages.set(emlId, {
          id: emlId,
          provider: "resend",
          from: row.fromEmail,
          to: ["ops@ntwrk.party"],
          subject: row.subject,
          text: row.snippet,
          status: row.kind === "bounce" ? "bounced" : row.kind === "stop" ? "unsubscribed" : "delivered",
          opened: true,
          clicked: false,
          createdAtMs: row.atMs,
        });
      }

      // 3. Apply per-surface twin state mutations & dispatch real signed HTTP webhooks
      const dispatchedWebhooks: DispatchedWebhookResult[] = [];
      for (const em of summary.webhooks) {
        if (
          SOCIAL_PLATFORMS.includes(em.service as SocialPlatform) &&
          (em.eventType === "dm_reply" || em.eventType === "stop" || em.eventType === "spam_report") &&
          typeof em.payload.body === "string"
        ) {
          const senderHandle =
            typeof em.payload.senderHandle === "string"
              ? em.payload.senderHandle
              : typeof em.payload.from_handle === "string"
                ? em.payload.from_handle
                : em.personId;
          ctx.state.socialDms.push({
            id: registry.nextId(ctx.state, `${em.service}_in`),
            platform: em.service as SocialPlatform,
            fromHandle: senderHandle,
            toHandle: "ntwrk_official",
            text: em.payload.body,
            createdAtMs: em.atMs,
            delivered: true,
          });
        } else if (em.service === "dating") {
          const matchId = typeof em.payload.matchId === "string" ? em.payload.matchId : "";
          const match = matchId ? l2.datingMatches.get(matchId) : undefined;
          if (match) {
            if (em.eventType === "message.received" && typeof em.payload.text === "string") {
              match.messages.push({
                id: registry.nextId(ctx.state, "dmsg"),
                sender: "prospect",
                text: em.payload.text,
                sentAtMs: em.atMs,
              });
            } else if (em.eventType === "match.reported") {
              l2.datingMatches.set(matchId, { ...match, reported: true });
            } else if (em.eventType === "match.expired") {
              l2.datingMatches.set(matchId, { ...match, unmatched: true });
            }
          }
        } else if (em.service === "twilio" && em.format === "form" && em.formParams) {
          const fromPhone = em.formParams.From ?? "";
          const smsBody = em.formParams.Body ?? "";
          if (fromPhone && (em.formParams.OptOutType === "STOP" || classifyTwilioKeyword(smsBody) === "opt_out")) {
            ctx.state.twilioOptedOut.add(fromPhone);
          }
          if (smsBody) {
            ctx.state.twilioMessages.push({
              sid: em.formParams.MessageSid ?? registry.nextId(ctx.state, "SM"),
              account_sid: em.formParams.AccountSid ?? "ACmock",
              from: fromPhone,
              to: em.formParams.To ?? "+14155550100",
              body: smsBody,
              direction: "inbound",
              status: "received",
              date_created: new Date(em.atMs).toUTCString(),
            });
          }
        } else if (em.service === "dub" && em.eventType === "link.clicked") {
          const slug = typeof em.payload.key === "string" ? em.payload.key : typeof em.payload.slug === "string" ? em.payload.slug : "";
          const linkId = slug ? ctx.state.dubBySlug.get(slug) : undefined;
          const link = linkId ? ctx.state.dubLinks.get(linkId) : undefined;
          if (link) {
            link.clicks += 1;
            link.updatedAtMs = em.atMs;
          }
        }

        const results =
          em.format === "form"
            ? await webhooks.dispatchForm(
                ctx.state,
                em.service,
                em.eventType,
                em.formParams ?? {},
                em.callbackUrl,
              )
            : await webhooks.dispatch(ctx.state, em.service, em.eventType, em.payload);
        for (const r of results) dispatchedWebhooks.push(r);
      }

      return jsonResponse({
        ok: true,
        ...summary,
        iso: registry.clock.iso(),
        dispatchedWebhooks,
      });
    }

    if (path === "/_mock/tick" && req.method === "POST") {
      const body = await parseJsonBody(req);
      const hours = Math.max(0.25, numField(body, "hours", 1));
      if (body.advanceClock !== false) {
        registry.clock.advance(Math.round(hours * 3_600_000));
      }
      const ads = advanceAdAuctions(ctx, hours);
      const social = advanceSocialEngagement(ctx, hours);
      const citizens = await tickCitizens(ctx);
      return jsonResponse({
        ok: true,
        nowMs: registry.clock.now(),
        iso: registry.clock.iso(),
        ads,
        social,
        citizens,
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
    if (req.method.toUpperCase() === "OPTIONS") {
      const requested = req.headers.get("access-control-request-headers")?.trim();
      const headers = requested
        ? { ...CORS_HEADERS, "access-control-allow-headers": requested }
        : CORS_HEADERS;
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(req.url);
    const controlRes = await handleControlPlane(req, url);
    if (controlRes) return controlRes;

    const { namespace: sessionId, explicit: explicitNamespace } = resolveRequestNamespace(req, url);
    const ctx = makeCtx(sessionId);
    const detected = detectServiceFromPath(url.pathname);
    const t0 = performance.now();
    const p = url.pathname;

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

    const rawHeaders = normalizeWebHeaders(req.headers);
    const redactedHeaders = redactHeaders(rawHeaders);
    const redactedRawBody = capturedBodyText ? redactStringSecrets(capturedBodyText.slice(0, 8192)) : "";
    const parsedForLog: ParsedRequest = {
      method: req.method.toUpperCase(),
      url,
      pathname: p,
      namespace: sessionId,
      explicitNamespace,
      cookies: {},
      query: queryToRecord(url),
      headers: redactedHeaders,
      rawBody: redactedRawBody,
      rawBytes: Buffer.from(redactedRawBody, "utf8"),
      body:
        capturedBodyJson !== null
          ? redactPayload(capturedBodyJson)
          : redactedRawBody || undefined,
      params: {},
    };
    const recorded = requests.record(parsedForLog) as ReturnType<RequestLog["record"]> & {
      status?: number;
      durationMs?: number;
      faultApplied?: string;
    };
    const finishRecorded = (status: number, faultApplied?: string): void => {
      recorded.status = status;
      recorded.durationMs = Math.round(performance.now() - t0);
      if (faultApplied) recorded.faultApplied = faultApplied;
    };

    const armedFault = faults.consume(req.method, p, sessionId, ctx.state.seed);
    if (armedFault) {
      if (armedFault.delayMs !== undefined && armedFault.delayMs > 0) {
        const alive = await sleepCancellable(armedFault.delayMs, req.signal);
        if (!alive) {
          finishRecorded(499, "control_fault_aborted");
          return jsonResponse({ ok: false, error: "fault_aborted" }, 499);
        }
      }
      if (armedFault.stall) {
        await waitUntilAbortedOrStopped(req.signal);
        finishRecorded(499, "control_fault_stall");
        return jsonResponse({ ok: false, error: "fault_stalled" }, 499);
      }
      if (armedFault.status !== undefined) {
        finishRecorded(armedFault.status, `fault_armory:${armedFault.path}`);
        const extraHeaders: Record<string, string> = {};
        if (armedFault.retryAfter !== undefined) {
          extraHeaders["retry-after"] = String(armedFault.retryAfter);
        }
        const faultBody = armedFault.body ?? { ok: false, error: `http_${armedFault.status}` };
        const res = jsonResponse(faultBody, armedFault.status, extraHeaders);
        if (detected) {
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: p,
            status: armedFault.status,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: typeof faultBody === "object" && faultBody !== null ? (faultBody as Record<string, unknown>) : { body: faultBody },
            chaosApplied: `fault_armory:${armedFault.path}`,
          });
        }
        return res;
      }
    }

    if (detected) {
      const httpFault = chaos.evaluateHttpFault(detected, url.pathname, registry.clock.now(), ctx.state.seed, sessionId);
      if (httpFault) {
        const { rule, delayMs } = httpFault;
        if (rule.fault.kind === "latency" && delayMs) {
          await sleepMs(Math.min(delayMs, 5_000));
        } else if (rule.fault.kind === "tcp_drop") {
          finishRecorded(502, rule.id);
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: url.pathname,
            status: 502,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: { fault: "tcp_drop" },
            chaosApplied: rule.id,
          });
          throw new Error("Simulated TCP connection reset");
        } else if (rule.fault.kind === "malformed_json") {
          finishRecorded(200, rule.id);
          const res = new Response("{malformed_json_payload", {
            status: 200,
            headers: { ...CORS_HEADERS, "content-type": "application/json" },
          });
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: url.pathname,
            status: 200,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: { fault: "malformed_json" },
            chaosApplied: rule.id,
          });
          return res;
        } else if (rule.fault.kind === "twilio_rate_limit") {
          finishRecorded(429, rule.id);
          const retryAfter = rule.fault.retryAfterSec ?? 60;
          const errPayload = { code: 20429, message: "Too Many Requests (simulated twilio_rate_limit)", status: 429 };
          const res = jsonResponse(errPayload, 429, { "retry-after": String(retryAfter) });
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: url.pathname,
            status: 429,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: errPayload,
            chaosApplied: rule.id,
          });
          return res;
        } else if (rule.fault.kind === "llm_timeout") {
          if (rule.fault.delayMs && rule.fault.delayMs > 0) {
            await sleepMs(Math.min(rule.fault.delayMs, 500));
          }
          finishRecorded(504, rule.id);
          const errPayload = { error: { message: "Simulated upstream LLM timeout", type: "timeout_error", code: "llm_timeout" } };
          const res = jsonResponse(errPayload, 504);
          traffic.record({
            simTimeMs: registry.clock.now(),
            sessionId,
            service: detected,
            method: req.method,
            path: url.pathname,
            status: 504,
            latencyMs: Math.round(performance.now() - t0),
            requestSummary: { headers: sanitizeHeaders(req.headers) },
            responseSummary: errPayload,
            chaosApplied: rule.id,
          });
          return res;
        } else if (rule.fault.kind === "http_error") {
          finishRecorded(rule.fault.status, rule.id);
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
      const rawAuth = req.headers.get("authorization");
      const storedAuth = opts.exposeRawAuthInCapturedRequests
        ? rawAuth
        : (rawAuth !== null ? (redactedHeaders.authorization ?? null) : null);
      ctx.state.capturedRequests.push({
        service: detected,
        method: req.method,
        path: p,
        authorization: storedAuth,
        bodyText: opts.exposeRawAuthInCapturedRequests
          ? capturedBodyText.slice(0, 8192)
          : redactStringSecrets(capturedBodyText.slice(0, 8192)),
        bodyJson: opts.exposeRawAuthInCapturedRequests
          ? capturedBodyJson
          : (capturedBodyJson !== null ? redactPayload(capturedBodyJson) : null),
      });
      if (ctx.state.capturedRequests.length > 500) {
        ctx.state.capturedRequests.splice(0, ctx.state.capturedRequests.length - 500);
      }
    }

    if (detected && ctx.state.scripts.length > 0) {
      const idemHeader = req.headers.get("idempotency-key") ?? "";
      const idx = ctx.state.scripts.findIndex((s) => {
        if (s.service !== "*" && !mockServiceMatches(s.service, detected)) return false;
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
                headers: { ...CORS_HEADERS, "content-type": hit.contentType ?? "application/json; charset=utf-8" },
              })
            : jsonResponse(hit.body ?? {}, status);
        finishRecorded(status, `script:${hit.id}`);
        traffic.record({
          simTimeMs: registry.clock.now(),
          sessionId,
          service: detected,
          method: req.method,
          path: p,
          status,
          latencyMs: Math.round(performance.now() - t0),
          requestSummary: { scripted: hit.id },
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
    } else if (
      p === "/authorize" ||
      p === "/network/sign-in" ||
      p.startsWith("/api/v1/network/") ||
      p.startsWith("/api/auth/sso-bridge/") ||
      p.startsWith("/api/v1/calendar/")
    ) {
      result = await handleCloudAuthRequest(ctx, req, url, { rootMounted: true });
    } else if (p.startsWith("/wda/adb/")) {
      result = await handleDevicesRequest(ctx, req, url);
    } else if (p.startsWith("/wda")) {
      result = await handleWdaRequest(ctx, req, url);
    } else if (p.startsWith("/web/")) {
      result = await handleWebTwinRequest(ctx, req, url);
    } else if (p.startsWith("/exchange/upwork")) {
      result = await handleUpworkRequest(ctx, req, url);
    } else if (p.startsWith("/jobs/yc")) {
      result = await handleYcRequest(ctx, req, url);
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
    } else if (p.startsWith("/blooio/") || p.startsWith("/media/")) {
      result = await handleBlooioRequest(ctx, req, url);
    } else if (p.startsWith("/tiles/")) {
      result = handleTilesRequest(ctx, req, url);
    } else if (
      p === "/ops/alert" ||
      p === "/ops/heartbeat" ||
      p === "/backup/heartbeat" ||
      p === "/ops/backup-heartbeat" ||
      p === "/marketing/attribution" ||
      p === "/ops/telemetry" ||
      p === "/telemetry-sink"
    ) {
      result = await handleWebhooksSinkRequest(ctx, req, url);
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
    } else if (p.startsWith("/ops/stripe/v1")) {
      result = await handleStripeRequest(ctx, req, url);
    } else if (p.startsWith("/ops/rentahuman/") && p !== "/ops/rentahuman/api/mcp") {
      result = await handleRentAHumanRequest(ctx, req, url);
    } else if (p.startsWith("/cf-access/") || p === "/cdn-cgi/access/certs") {
      result = await handleCfAccessRequest(ctx, req, url);
    } else if (
      p.startsWith("/webhooks-sink/") ||
      p === "/telemetry/sink"
    ) {
      result = await handleWebhooksSinkRequest(ctx, req, url);
    } else if (p.startsWith("/ops/") || p.startsWith("/turnstile/")) {
      result = await handleOpsRequest(ctx, req, url);
    } else if (p.startsWith("/work-comms/") || p.startsWith("/work-email/") || p.startsWith("/video/")) {
      const targetUrl = p.startsWith("/work-comms/")
        ? url
        : (() => {
            const rewritten = new URL(url.toString());
            rewritten.pathname = `/work-comms${p}`;
            return rewritten;
          })();
      result = await handleWorkCommsRequest(ctx, req, targetUrl);
    } else if (p.startsWith("/discovery/") || p.startsWith("/municipal/") || p.startsWith("/public-events/")) {
      result = await handleDiscoveryRequest(ctx, req, url);
    } else if (p.startsWith("/mock/corp/video-avatar")) {
      result = await handleCorpVideoAvatarRequest(ctx, req, url);
    } else if (p.startsWith("/mock/corp/sponsorship")) {
      result = await handleCorpSponsorshipRequest(ctx, req, url);
    } else if (p.startsWith("/mock/corp/compute-pool")) {
      result = await handleCorpComputePoolRequest(ctx, req, url);
    } else if (p.startsWith("/mock/corp/missions")) {
      result = await handleCorpMissionsRequest(ctx, req, url);
    } else if (p.startsWith("/mock/corp/evolution")) {
      result = await handleCorpEvolutionRequest(ctx, req, url);
    } else if (p.startsWith("/mock/corp/treasury")) {
      result = await handleCorpTreasuryRequest(ctx, req, url);
    } else if (p.startsWith("/mock/corp/demand-exchange")) {
      result = await handleCorpDemandExchangeRequest(ctx, req, url);
    } else if (p.startsWith("/mock/corp/channels")) {
      result = await handleCorpChannelsRequest(ctx, req, url);
    } else if (p.startsWith("/mock/corp/gpu") || p.startsWith("/mock/corp/github")) {
      result = await handleCorpGpuGithubRequest(ctx, req, url);
    } else if (p.startsWith("/mock/age-assurance")) {
      result = await handleAgeAssuranceRequest(ctx, req, url);
    }

    if (!result) {
      finishRecorded(404);
      return jsonResponse({ ok: false, error: `No mock service route for ${req.method} ${url.pathname}` }, 404);
    }

    finishRecorded(result.response.status, result.chaosApplied);
    const entry: Omit<MockTrafficEntry, "seq"> = {
      simTimeMs: registry.clock.now(),
      sessionId,
      service: result.service,
      method: req.method,
      path: url.pathname,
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

  const cancelPendingTimers = (): void => {
    stopped = true;
    for (const cancel of [...pendingTimers]) cancel();
    pendingTimers.clear();
  };

  return {
    registry,
    chaos,
    traffic,
    webhooks,
    faults,
    requests,
    fetch: fetchHandler,
    setBaseUrl: (nextUrl: string) => {
      baseUrl = nextUrl.replace(/\/$/, "");
    },
    cancelPendingTimers,
    abort: cancelPendingTimers,
  };
}

async function serveMockHttps(
  hostname: string,
  port: number,
  tlsOpts: MockServicesTlsOptions,
  handler: (req: Request) => Promise<Response>,
): Promise<HttpServer> {
  const httpsServer = https.createServer(
    {
      cert: tlsOpts.cert,
      key: tlsOpts.key,
      ...(tlsOpts.ca ? { ca: tlsOpts.ca } : {}),
    },
    (incoming: IncomingMessage, out: ServerResponse) => {
      void (async () => {
        const method = incoming.method ?? "GET";
        const hostHeader = incoming.headers.host ?? `${hostname}:${boundPort}`;
        const rawUrl = `https://${hostHeader}${incoming.url ?? "/"}`;
        const headers = new Headers();
        for (const [k, v] of Object.entries(incoming.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else {
            headers.set(k, v);
          }
        }
        let body: Buffer | undefined;
        if (method !== "GET" && method !== "HEAD") {
          const chunks: Buffer[] = [];
          for await (const chunk of incoming) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          body = Buffer.concat(chunks);
        }
        const req = new Request(rawUrl, {
          method,
          headers,
          ...(body && body.byteLength > 0 ? { body: new Uint8Array(body) } : {}),
        });
        const response = await handler(req);
        out.statusCode = response.status;
        response.headers.forEach((value, key) => {
          if (key !== "set-cookie") out.setHeader(key, value);
        });
        const cookies = response.headers.getSetCookie();
        if (cookies.length > 0) out.setHeader("set-cookie", cookies);
        if (method === "HEAD" || !response.body) {
          out.end();
        } else {
          await pipeline(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), out);
        }
      })().catch(() => {
        if (!out.headersSent) out.statusCode = 500;
        if (!out.writableEnded) out.end("Internal Server Error");
      });
    },
  );

  await new Promise<void>((resolveListen, rejectListen) => {
    httpsServer.once("error", rejectListen);
    httpsServer.listen(port, hostname, () => {
      httpsServer.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = httpsServer.address() as AddressInfo;
  const boundPort = addr.port;
  const boundHost = addr.address.includes(":") ? `[${addr.address}]` : hostname;
  const url = new URL(`https://${boundHost}:${boundPort}/`);

  return {
    port: boundPort,
    hostname,
    url,
    requestIP: () => null,
    upgrade: () => false,
    publish: () => {},
    stop: async (force = false) => {
      if (force) httpsServer.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        httpsServer.close(() => resolveClose());
      });
    },
  };
}

export async function startMockServices(opts: MockServicesOptions = {}): Promise<MockServicesServer> {
  const runtime = createMockHandler(opts);
  const hostname = opts.hostname ?? "127.0.0.1";
  const port = opts.port ?? 0;

  if (opts.tls) {
    const ownedBundle = opts.tls === true ? createMockLoopbackTlsBundle() : undefined;
    const tlsConfig: MockServicesTlsOptions = ownedBundle
      ? { cert: ownedBundle.certPem, key: ownedBundle.keyPem, ca: ownedBundle.caCertPem }
      : (opts.tls as MockServicesTlsOptions);
    const server = await serveMockHttps(hostname, port, tlsConfig, (req) => runtime.fetch(req));
    const url = server.url.toString().replace(/\/$/, "");
    runtime.setBaseUrl(url);
    return {
      ...runtime,
      server,
      port: server.port,
      url,
      https: true,
      ...(ownedBundle ? { tls: ownedBundle } : {}),
      stop: async (force = false) => {
        runtime.cancelPendingTimers?.();
        await server.stop(force);
        ownedBundle?.cleanup();
      },
    };
  }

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
    https: false,
    stop: async (force = false) => {
      runtime.cancelPendingTimers?.();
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
