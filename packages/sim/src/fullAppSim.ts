import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALL_SEED_VENUES,
  DAY,
  HOUR,
  LAUNCH_CITIES,
  SimClock,
  type AppId,
  type City,
  type LLM,
} from "@thenetwork/core";
import { createMarketingServer } from "../../../apps/marketing/src/server.ts";
import { PgMarketingStore } from "../../../apps/marketing/src/store.ts";
import { PgNetworkCoreBridge } from "../../../apps/marketing/src/network-bridge.ts";
import { RealSource } from "../../../apps/observatory/src/sources/real.ts";
import { AccessVerifier } from "../../../apps/observatory/src/staff.ts";
import { createBackend, ipOf, loadConfig, type Logger } from "../../../deploy/backend/backend.ts";
import { catalogMetrics, createOps, lineMetrics, PgAlertStore, runtimeProbe } from "../../../deploy/backend/ops.ts";
import { createPublicEventRefresh } from "../../../deploy/backend/public-events.ts";
import { BlooioAdapter as ProviderBlooioAdapter, BlooioClient } from "../../blooio/src/index.ts";
import { judgeLLM, recommenderLLM, type FallbackInfo } from "../../core/src/llm.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { makeClefRaterFromEnv } from "../../engine/src/packs/dating/clef.ts";
import { clefRelayClassifierFromEnv } from "../../engine/src/relayClef.ts";
import { modelReviewJudge, type ReviewJudge } from "../../engine/src/reviewJudge.ts";
import type { McpHandler } from "../../mcp/src/index.ts";
import { startMockServices, type MockServicesServer } from "../../mock-services/src/index.ts";
import { createTwinFetch, isLoopbackUrl, TwinExternalLeakError } from "../../mock-services/src/twin-fetch.ts";
import { BlooioAdapter } from "../../network/service/channel.ts";
import { CloudChannelAdapter } from "../../network/service/cloud-channel.ts";
import type { SupplyGapPocketSignal } from "../../network/service/fallback.ts";
import { createServiceMcp } from "../../network/service/serve.ts";
import { LUMA_WEBHOOK_PATH, NetworkService, WEBHOOK_PATH } from "../../network/service/service.ts";
import { turnWatchMetrics } from "../../network/service/turn-watch.ts";
import { DEFAULT_HOST_MAP } from "../../platform/src/apps.ts";
import { otpProviderFromEnv } from "../../platform/src/otp.ts";
import { photoScreenFromEnv } from "../../platform/src/photo-screen.ts";
import { photoStorageFromEnv } from "../../platform/src/photos.ts";
import { turnstileFromEnv } from "../../platform/src/turnstile.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { serveSite } from "../../../scripts/sites-dev.ts";
import { buildSite, SITES, type Site } from "../../../sites/sites.ts";
import { TwinFleet, type TwinServiceName } from "../../../test/twins/index.ts";

export { pgAvailable };

export const FULL_APP_SIM_START_MS = Date.UTC(2026, 9, 8, 13, 30);
export const FULL_APP_SIM_PROXY_SECRET = "full-app-sim-proxy-secret-0123456789abcdef0123456789abcdef";
export const FULL_APP_SIM_ADMIN_TOKEN = "full-app-sim-admin-token-0123456789abcdef";
export const FULL_APP_SIM_CONSOLE_TOKEN = "full-app-sim-console-token-0123456789abcdef";
export const FULL_APP_SIM_SAFETY_TOKEN = "full-app-sim-safety-token-0123456789abcdef";
export const FULL_APP_SIM_REVIEWER_TOKEN = "full-app-sim-reviewer-token-0123456789abcdef";
export const FULL_APP_SIM_MARKETING_TOKEN = "full-app-sim-marketing-token-0123456789abcdef";
export const FULL_APP_SIM_HASH_KEY = "full-app-sim-platform-hash-key-32bytes";
export const FULL_APP_SIM_ATTRIBUTION_SECRET = "full-app-sim-attribution-secret-32bytes";

export const FULL_APP_SIM_APPS: readonly AppId[] = ["ntwrk", "slop", "peon", "friends"];
export const ALL_TWENTY_NETWORKS: readonly string[] = FULL_APP_SIM_APPS.flatMap(app =>
  LAUNCH_CITIES.map(city => `${app}:${city}`),
);

export const CORE_TWIN_SERVICES: readonly TwinServiceName[] = [
  "blooio",
  "twilio-verify",
  "turnstile",
  "llm",
  "workers-ai",
  "r2",
  "venues",
  "luma",
  "meetup",
  "eliza-cloud",
  "public-events",
  "cf-access",
  "webhooks-sink",
  "external-recs",
  "work-comms",
];

export class FullAppSimBrowser {
  readonly jar = new Map<string, string>();

  header(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  take(res: Response): void {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      if (i < 0) continue;
      const k = pair!.slice(0, i).trim();
      const v = pair!.slice(i + 1).trim();
      if (!v || /max-age=0\b/i.test(c)) this.jar.delete(k);
      else this.jar.set(k, v);
    }
  }
}

export interface FullAppSimSiteHandle {
  readonly site: Site;
  readonly origin: string;
  readonly port: number;
}

export interface SimElizaTurnInput {
  readonly from: string;
  readonly text: string;
  readonly app?: AppId;
  readonly messageId?: string;
  readonly channel?: "blooio" | "twilio";
  readonly transport?: "imessage" | "sms" | "rcs" | "unknown";
  readonly to?: string | null;
  readonly receivedAt?: number;
}

export interface SimElizaTurnResult {
  readonly status: number;
  readonly messageId: string;
  readonly body: TurnResponse | Record<string, unknown>;
}

export class SimElizaGateway {
  private seq = 0;

  constructor(
    private readonly backendOrigin: string,
    private readonly secret: string,
    private readonly clock: SimClock,
    private readonly defaultLine: string,
  ) {}

  async sendTurn(input: SimElizaTurnInput): Promise<SimElizaTurnResult> {
    const messageId = input.messageId ?? `sim_turn_${++this.seq}`;
    const receivedAt = input.receivedAt ?? this.clock.now();
    const payload: TurnRequest = {
      messageId,
      channel: input.channel ?? "blooio",
      from: input.from,
      to: input.to === undefined ? this.defaultLine : input.to,
      text: input.text,
      transport: input.transport ?? "imessage",
      receivedAt,
      ...(input.app ? { app: input.app } : {}),
    };
    const rawBody = JSON.stringify(payload);
    const sig = await svcSign(this.secret, {
      method: "POST",
      path: TURN_PATH,
      id: messageId,
      body: rawBody,
      nowS: Math.floor(receivedAt / 1000),
    });
    const res = await fetch(`${this.backendOrigin}${TURN_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...sig,
      },
      body: rawBody,
    });
    const text = await res.text();
    const body = text ? (JSON.parse(text) as TurnResponse | Record<string, unknown>) : {};
    return { status: res.status, messageId, body };
  }
}

export interface JoinViaWebOptions {
  readonly app: AppId;
  readonly phone: string;
  readonly firstName: string;
  readonly age?: number;
  readonly birthdate?: string;
  readonly homeCity?: City;
  readonly neighborhood?: string;
  readonly zip?: string;
  readonly about?: string;
  readonly interests?: readonly string[];
  readonly attribution?: Readonly<Record<string, string>>;
  readonly code?: string;
  readonly turnstileToken?: string;
  readonly browser?: FullAppSimBrowser;
}

export interface JoinViaWebResult {
  readonly browser: FullAppSimBrowser;
  readonly status: number;
  readonly ok: boolean;
  readonly memberId?: string;
  readonly body: Record<string, unknown>;
}

export interface TwinTrafficSnapshot {
  readonly twinFleet: Readonly<Record<string, number>> & { readonly total: number };
  readonly mockServices: {
    readonly total: number;
    readonly byService: Readonly<Record<string, number>>;
  };
  readonly externalEgressAttempts: number;
  readonly blockedEgressUrls: readonly string[];
}

export interface FullAppLifecycleStackOptions {
  readonly startMs?: number;
  readonly seed?: number;
  readonly otpProvider?: "twilio" | "blooio";
  readonly channel?: "blooio" | "eliza_cloud";
  readonly dbPrefix?: string;
  readonly log?: Logger;
  readonly reviewJudge?: ReviewJudge;
  readonly onFallback?: (info: FallbackInfo) => void;
  readonly seedVenues?: boolean;
}

export interface AdvanceOptions {
  readonly tickMarketing?: boolean;
  readonly tickOps?: boolean;
  readonly tickPublicEvents?: boolean;
}

export interface FullAppSimStack {
  readonly url: string;
  readonly sql: SQL;
  readonly clock: SimClock;
  readonly fleet: TwinFleet;
  readonly mockServices: MockServicesServer;
  readonly svc: NetworkService;
  readonly mcp: McpHandler;
  readonly backendOrigin: string;
  readonly sites: Record<AppId, FullAppSimSiteHandle>;
  readonly marketing: Awaited<ReturnType<typeof createMarketingServer>>;
  readonly marketingStore: PgMarketingStore;
  readonly marketingBridge: PgNetworkCoreBridge;
  readonly marketingCampaignId: string;
  readonly marketingHeaders: Record<string, string>;
  readonly accessVerifier: AccessVerifier;
  readonly gateway: SimElizaGateway;
  readonly env: Record<string, string | undefined>;
  readonly supplyGaps: SupplyGapPocketSignal[];
  readonly llmFallbacks: FallbackInfo[];
  readonly externalEgressAttempts: number;
  readonly blockedEgressUrls: readonly string[];
  observatory(app?: AppId): Promise<RealSource>;
  site(
    app: AppId,
    path: string,
    init?: RequestInit & {
      browser?: FullAppSimBrowser;
      json?: unknown;
      form?: Record<string, string> | URLSearchParams;
    },
  ): Promise<Response>;
  staff(path: string, body?: unknown, opts?: { method?: string; token?: string; staffId?: string }): Promise<Response>;
  joinViaWeb(opts: JoinViaWebOptions): Promise<JoinViaWebResult>;
  verifyMember(app: AppId, memberId: string, checks?: { age?: boolean; liveness?: boolean; city?: City }): Promise<Response>;
  sendSignedTurn(opts: SimElizaTurnInput): Promise<SimElizaTurnResult>;
  sendBlooioInbound(from: string, body: string, opts?: { app?: AppId; messageId?: string }): Promise<string>;
  sendLumaWebhook(payload: Record<string, unknown>): Promise<Response>;
  advance(ms: number, opts?: AdvanceOptions): Promise<void>;
  tickAll(opts?: AdvanceOptions): Promise<void>;
  snapshotTwinTraffic(): TwinTrafficSnapshot;
  close(): Promise<void>;
}

const LLM_ENV_KEYS = [
  "NODE_ENV",
  "PLATFORM_ENV",
  "NETWORK_ENV",
  "MARKETING_ENV",
  "SURPLUS_BASE_URL",
  "SURPLUS_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
  "JUDGE_PROVIDER",
  "JUDGE_MODEL",
  "RECOMMENDER_PROVIDER",
  "RECOMMENDER_MODEL",
] as const;

function buildTwinLlm<T>(env: Record<string, string | undefined>, make: () => T): T {
  const prev = new Map<string, string | undefined>();
  for (const k of LLM_ENV_KEYS) {
    prev.set(k, process.env[k]);
    const v = env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return make();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function urlOfFetchInput(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function hostOfUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

let fullAppSimSeq = 0;

export async function startFullAppSim(opts: FullAppLifecycleStackOptions = {}): Promise<FullAppSimStack> {
  if (!pgAvailable) {
    throw new Error("startFullAppSim requires local Postgres on :54339");
  }
  const seed = opts.seed ?? 1;
  const clock = new SimClock(opts.startMs ?? FULL_APP_SIM_START_MS);
  const log: Logger = opts.log ?? { info() {}, warn() {}, error() {} };
  const write = (message: string) => log.info(message);

  const url = await migratedDb(`${opts.dbPrefix ?? "full_app_sim"}_${++fullAppSimSeq}`);
  const sql = new SQL({ url, max: 4 });
  const opsSql = new SQL({ url, max: 2 });
  const publicEventsSql = new SQL({ url, max: 2 });
  const marketingSql = new SQL({ url, max: 4 });
  const pingSql = new SQL({ url, max: 1 });

  const fleet = await TwinFleet.start({ clock });
  const mockServices = await startMockServices({
    hostname: "127.0.0.1",
    port: 0,
    seed,
    startMs: clock.now(),
    clock,
  });

  const origFetch = globalThis.fetch;
  let externalEgressAttempts = 0;
  const blockedEgressUrls: string[] = [];

  const guardedBaseFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = urlOfFetchInput(input);
    if (!isLoopbackUrl(raw)) {
      externalEgressAttempts += 1;
      blockedEgressUrls.push(raw);
      throw new TwinExternalLeakError(raw, hostOfUrl(raw));
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const twinFetch = createTwinFetch({
    mockBaseUrl: mockServices.url,
    strict: true,
    baseFetch: guardedBaseFetch,
    env: { NODE_ENV: "test", MARKETING_ENV: "dev", PLATFORM_ENV: "dev" },
  });

  const wrappedGlobalFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    try {
      return await twinFetch(input, init);
    } catch (err) {
      if (err instanceof TwinExternalLeakError) {
        const raw = err.targetUrl || urlOfFetchInput(input);
        if (blockedEgressUrls.at(-1) !== raw) {
          externalEgressAttempts += 1;
          blockedEgressUrls.push(raw);
        }
      }
      throw err;
    }
  }) as typeof fetch;

  globalThis.fetch = wrappedGlobalFetch;

  const guardedTlsFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = urlOfFetchInput(input);
    if (!isLoopbackUrl(raw)) {
      externalEgressAttempts += 1;
      blockedEgressUrls.push(raw);
      throw new TwinExternalLeakError(raw, hostOfUrl(raw));
    }
    return fleet.tls.fetch(input, init);
  }) as typeof fetch;

  const dist = mkdtempSync(join(tmpdir(), "full-app-sim-sites-"));
  const siteServers: HttpServer[] = [];
  const observatories = new Map<AppId, RealSource>();

  let backendServer: HttpServer | undefined;
  let backend: ReturnType<typeof createBackend> | undefined;
  let mcp: McpHandler | undefined;
  let marketing: Awaited<ReturnType<typeof createMarketingServer>> | undefined;
  let marketingStore: PgMarketingStore | undefined;

  try {
    await sql`update platform.networks set matching_enabled = true`;

    const marketingEnv: Record<string, string> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServices.url,
      MARKETING_WEBHOOK_SECRET: "full-app-sim-mkt-webhook-secret-32b",
      MARKETING_ATTRIBUTION_SECRET: FULL_APP_SIM_ATTRIBUTION_SECRET,
      RESEND_WEBHOOK_SECRET: "full-app-sim-resend-secret-32bytes",
      SENDGRID_WEBHOOK_SECRET: "full-app-sim-sendgrid-secret-32bytes",
      STRIPE_WEBHOOK_SECRET: "whsec_full_app_sim_stripe_32bytes",
      TWILIO_AUTH_TOKEN: fleet.twilioVerify.authToken,
      BLOOIO_WEBHOOK_SECRET: fleet.blooio.webhookSecret,
      TREMENDOUS_WEBHOOK_SECRET: "full-app-sim-tremendous-secret-32b",
      RENTAHUMAN_WEBHOOK_SECRET: "full-app-sim-rentahuman-secret-32b",
      DUB_WEBHOOK_SECRET: "full-app-sim-dub-secret-32bytes",
      LUMA_WEBHOOK_SECRET: fleet.luma.webhookSecret,
      PLATFORM_HASH_KEY: FULL_APP_SIM_HASH_KEY,
      MARKETING_UNSUBSCRIBE_SECRET: "full-app-sim-unsub-secret-32bytes",
    };

    marketingStore = new PgMarketingStore(marketingSql, { clock, hashKey: FULL_APP_SIM_HASH_KEY });
    const marketingBridge = new PgNetworkCoreBridge({ sql: marketingSql, clock, env: marketingEnv });
    const seededCampaign = await marketingStore.createCampaign({
      slug: "full-app-sim-five-cities",
      name: "Full-App Simulation 5-City Launch",
      appId: "ntwrk",
      city: "nyc",
      monthlyBudgetCents: 1_000_000,
      dailyCapCents: 200_000,
      maxTaskCents: 60_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });

    marketing = await createMarketingServer({
      store: marketingStore,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: FULL_APP_SIM_MARKETING_TOKEN,
      bridge: marketingBridge,
      env: marketingEnv,
      discoveryFetch: wrappedGlobalFetch,
    });

    const marketingHeaders: Record<string, string> = {
      authorization: `Bearer ${marketing.token}`,
      "content-type": "application/json",
    };

    const {
      NETWORK_CLOUD_AUTH_MODE: _dropCloudAuthMode,
      NETWORK_CLOUD_AUTH_LOGIN_ORIGIN: _dropCloudAuthLogin,
      NETWORK_CLOUD_AUTH_API_ORIGIN: _dropCloudAuthApi,
      NETWORK_CLOUD_AUTH_SITE_ORIGIN: _dropCloudAuthSite,
      NETWORK_CLOUD_AUTH_SERVER_TOKEN: _dropCloudAuthToken,
      ...fleetEnv
    } = fleet.env({
      otpProvider: opts.otpProvider ?? "twilio",
    });

    const env: Record<string, string | undefined> = {
      ...fleetEnv,
      NODE_ENV: "test",
      PLATFORM_ENV: "dev",
      NETWORK_ENV: "dev",
      MARKETING_ENV: "dev",
      PLATFORM_PROXY_SECRET: FULL_APP_SIM_PROXY_SECRET,
      PLATFORM_HASH_KEY: FULL_APP_SIM_HASH_KEY,
      SERVICE_TURN_SECRET: fleet.elizaCloud.serviceSecret,
      OTP_PROVIDER: opts.otpProvider ?? "twilio",
      PHOTO_STORAGE: "r2",
      NETWORK_EXTERNAL_FALLBACK: "1",
      NETWORK_EXTERNAL_FALLBACK_LIVE: "1",
      NETWORK_EXTERNAL_SYNDICATED_HITL_APPROVED: "1",
      NETWORK_CALENDAR_REVEAL_LINKS: "1",
      NETWORK_CALENDAR_FREE_BUSY_SECRET: fleet.elizaCloud.calendarSecret,
      NETWORK_CLOUD_DELIVERY_ORIGIN: fleet.elizaCloud.httpsOrigin,
      MARKETING_ATTRIBUTION_URL: `${marketing.url}/api/webhooks/network-attribution`,
      MARKETING_ATTRIBUTION_SECRET: FULL_APP_SIM_ATTRIBUTION_SECRET,
      MARKETING_ATTRIBUTION_TOKEN: FULL_APP_SIM_MARKETING_TOKEN,
      JUDGE_PROVIDER: "surplus",
      JUDGE_MODEL: "gpt-6-luna",
      RECOMMENDER_PROVIDER: "surplus",
      RECOMMENDER_MODEL: "gpt-6-luna",
      OPS_HEARTBEAT_URL: fleet.webhooksSink.opsHeartbeatUrl,
      ALERT_WEBHOOK_URL: fleet.webhooksSink.alertWebhookUrl,
      TELEMETRY_SINK_URL: fleet.webhooksSink.telemetrySinkUrl,
      OBSERVATORY_TILE_URL: fleet.webhooksSink.tileUrlTemplate,
      OBS_TILE_URL: fleet.webhooksSink.tileUrlTemplate,
      WORK_EMAIL_WEBHOOK_SECRET: fleet.workComms.workEmailApiKey,
    };

    const llmFallbacks: FallbackInfo[] = [];
    const onFallback = (info: FallbackInfo) => {
      llmFallbacks.push(info);
      opts.onFallback?.(info);
    };

    const twinJudgeLlm: LLM = buildTwinLlm(env, () =>
      judgeLLM({ retryBaseMs: 5, maxRetries: 1, onFallback }),
    );
    const twinEngineLlm: LLM = buildTwinLlm(env, () =>
      recommenderLLM({ retryBaseMs: 5, maxRetries: 1, onFallback }),
    );
    const reviewJudge = opts.reviewJudge ?? modelReviewJudge(twinJudgeLlm, "gpt-6-luna");

    const photoStorage = photoStorageFromEnv(env);
    if (!photoStorage) throw new Error("R2PhotoStorage failed to initialize from TwinFleet env");
    const photoRater = makeClefRaterFromEnv(env);
    const photoScreen = photoScreenFromEnv(env);
    const relayClassifier = clefRelayClassifierFromEnv(env);
    const turnstile = turnstileFromEnv(env);
    const otpProvider = otpProviderFromEnv(env);

    const hostMap: Record<string, AppId> = { ...DEFAULT_HOST_MAP };
    const supplyGaps: SupplyGapPocketSignal[] = [];
    const channel = opts.channel ?? "blooio";

    const svc = await NetworkService.fromDatabase({
      url,
      clock,
      env,
      instance: `full-app-sim-${fullAppSimSeq}`,
      tokens: `admin:${FULL_APP_SIM_ADMIN_TOKEN},admin:${FULL_APP_SIM_CONSOLE_TOKEN},safety@slop:${FULL_APP_SIM_SAFETY_TOKEN},reviewer:${FULL_APP_SIM_REVIEWER_TOKEN}`,
      consoleToken: FULL_APP_SIM_CONSOLE_TOKEN,
      webhookSecret: fleet.blooio.webhookSecret,
      webhookSecrets: {
        ntwrk: fleet.blooio.webhookSecret,
        slop: fleet.blooio.webhookSecret,
        peon: fleet.blooio.webhookSecret,
        friends: fleet.blooio.webhookSecret,
      },
      lumaWebhookSecret: fleet.luma.webhookSecret,
      network: { seed },
      devMatching: [...ALL_TWENTY_NETWORKS],
      log: write,
      reviewJudge,
      engineJudge: twinEngineLlm,
      photoStorage,
      photoRater,
      photoScreen,
      relayClassifier,
      calendarFreeBusyFetch: guardedTlsFetch,
      calendarLinks: true,
      onSupplyGap: signal => {
        supplyGaps.push(signal);
      },
      publicApi: {
        otp: otpProvider,
        turnstile,
        minStartMs: 0,
        minVerifyMs: 0,
        ipOf,
        hostMap,
        otpLimits: { perIpPerHour: 100_000, verifyPerIpPerHour: 100_000 },
        cloudValidationTtlMs: 0,
      },
      adapter: (_net, rt) =>
        channel === "eliza_cloud"
          ? new CloudChannelAdapter({
              clock,
              from: fleet.blooio.defaultLine,
              app: rt.app.id,
              city: rt.city,
              env,
              origin: fleet.elizaCloud.origin,
              secret: fleet.elizaCloud.serviceSecret,
              log: write,
            })
          : new BlooioAdapter({
              clock,
              provider: new ProviderBlooioAdapter(
                new BlooioClient({ apiKey: fleet.blooio.apiKey, env }),
                fleet.blooio.defaultLine,
              ),
              from: fleet.blooio.defaultLine,
              app: rt.app.id,
              city: rt.city,
              env,
              log: write,
            }),
    });

    if (opts.seedVenues !== false) {
      let linkedCafe = false;
      let linkedBook = false;
      for (const venue of ALL_SEED_VENUES) {
        let enriched = venue;
        if (venue.city === "nyc" && !linkedCafe && venue.category === "coffee_shop") {
          linkedCafe = true;
          enriched = {
            ...venue,
            googlePlaceId: "ChIJ_twin_nyc_cafe_01",
            yelpId: "twin-yelp-cafe-01",
          };
        } else if (venue.city === "nyc" && !linkedBook && venue.category === "bookstore_cafe") {
          linkedBook = true;
          enriched = {
            ...venue,
            googlePlaceId: "ChIJ_twin_nyc_book_02",
            yelpId: "twin-yelp-bakery-02",
          };
        }
        await svc.meetup.upsertVenue(enriched);
      }
    }

    await svc.start();

    const config = loadConfig({
      ...env,
      DATABASE_URL: url,
      PORT: "0",
      BACKEND_STAFF: "off",
      MIGRATE_ON_BOOT: "0",
    });

    const publicEventRefresh = createPublicEventRefresh({
      sql: publicEventsSql,
      clock,
      request: wrappedGlobalFetch,
      env,
    });

    const ops = createOps({
      config: config.ops,
      probes: () => [...svc.runtimes.values()].map(runtimeProbe),
      line: () => lineMetrics(opsSql),
      turns: now => turnWatchMetrics(opsSql, now),
      catalog: now => catalogMetrics(opsSql, now),
      cost: svc.cost,
      store: new PgAlertStore(opsSql),
      now: () => clock.now(),
      log,
    });

    backend = createBackend({
      svc,
      config,
      log,
      ping: async () => {
        try {
          const [row] = await pingSql<{ ok: number }[]>`select 1 as ok`;
          return row?.ok === 1;
        } catch {
          return false;
        }
      },
      now: () => clock.now(),
      ops,
      publicEvents: async () => {
        await publicEventRefresh();
      },
      mcp: async req => (mcp ? mcp.fetch(req) : undefined),
    });

    backendServer = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, s) => backend!.publicFetch(req, s),
    });
    const backendOrigin = `http://127.0.0.1:${backendServer.port}`;

    const sites = {} as Record<AppId, FullAppSimSiteHandle>;
    for (const s of SITES) {
      const outdir = join(dist, s.domain);
      const siteBuildEnv = {
        ...process.env,
        PLATFORM_ENV: "dev",
        BACKEND_ORIGIN: "",
        MCP_URL: "",
        TURNSTILE_SITE_KEY: fleet.turnstile.defaultSiteKey,
        TURNSTILE_SCRIPT_URL: fleet.turnstile.scriptUrl,
        DEPLOY_TARGET: "",
      };
      const built = await buildSite(s, outdir, siteBuildEnv);
      if (!built.ok) throw new Error(`Site build failed for ${s.domain}: ${built.logs.join("\n")}`);
      const up = await serveSite(s, {
        port: 0,
        apiOrigin: backendOrigin,
        outdir,
        proxySecret: FULL_APP_SIM_PROXY_SECRET,
        now: () => clock.now(),
        env: siteBuildEnv,
      });
      siteServers.push(up);
      sites[s.app] = { site: s, port: up.port!, origin: `http://127.0.0.1:${up.port}` };
      hostMap[`127.0.0.1:${up.port}`] = s.app;
    }

    const devOrigins = Object.fromEntries(Object.values(sites).map(h => [h.site.app, h.origin]));
    mcp = await createServiceMcp(svc, {
      env,
      databaseUrl: url,
      proxySecret: FULL_APP_SIM_PROXY_SECRET,
      devOrigins,
      log: write,
    });
    if (!mcp) throw new Error("MCP server failed to start in FullAppSimStack");

    const accessVerifier = new AccessVerifier({
      team: fleet.cfAccess.team,
      aud: fleet.cfAccess.aud,
      certsUrl: fleet.cfAccess.certsUrl,
      now: () => clock.now(),
      cacheMs: 60_000,
    });

    const gateway = new SimElizaGateway(
      backendOrigin,
      fleet.elizaCloud.serviceSecret,
      clock,
      fleet.blooio.defaultLine,
    );

    const syncMockClock = async (): Promise<void> => {
      const res = await wrappedGlobalFetch(`${mockServices.url}/_mock/clock`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nowMs: clock.now() }),
      });
      if (!res.ok) {
        throw new Error(`MockServicesServer clock sync failed: ${res.status}`);
      }
    };

    const tickAll = async (tickOpts: AdvanceOptions = {}): Promise<void> => {
      await syncMockClock();
      await svc.inboxTick();
      await svc.tick();
      await svc.reviewJudgeTick();
      await svc.purge();
      if (tickOpts.tickPublicEvents !== false) {
        await publicEventRefresh();
      }
      if (tickOpts.tickOps !== false) {
        await ops.tick();
      }
      if (tickOpts.tickMarketing !== false) {
        await marketing!.daemon.tickNow();
      }
    };

    const site: FullAppSimStack["site"] = async (app, path, init = {}) => {
      const { browser, json, form, ...rest } = init;
      const h = sites[app];
      const headers = new Headers(rest.headers);
      if (browser?.jar.size) headers.set("cookie", browser.header());
      let body = rest.body;
      if (json !== undefined) {
        headers.set("content-type", "application/json");
        body = JSON.stringify(json);
      }
      if (form) {
        headers.set("content-type", "application/x-www-form-urlencoded");
        body = new URLSearchParams(form).toString();
      }
      const method = rest.method ?? (body !== undefined ? "POST" : "GET");
      if (method === "POST" && !headers.has("origin")) {
        if (form) {
          headers.set("origin", "null");
          headers.set("sec-fetch-site", "same-origin");
        } else {
          headers.set("origin", h.origin);
        }
      }
      const res = await wrappedGlobalFetch(`${h.origin}${path}`, {
        ...rest,
        method,
        headers,
        body,
        redirect: "manual",
      });
      browser?.take(res);
      return res;
    };

    let otpSeq = 100000;
    let inboundSeq = 0;

    const stack: FullAppSimStack = {
      url,
      sql,
      clock,
      fleet,
      mockServices,
      svc,
      get mcp() {
        return mcp!;
      },
      backendOrigin,
      sites,
      marketing,
      marketingStore,
      marketingBridge,
      marketingCampaignId: seededCampaign.id,
      marketingHeaders,
      accessVerifier,
      gateway,
      env,
      supplyGaps,
      llmFallbacks,
      get externalEgressAttempts() {
        return externalEgressAttempts;
      },
      get blockedEgressUrls() {
        return blockedEgressUrls;
      },

      async observatory(app: AppId = "ntwrk"): Promise<RealSource> {
        let src = observatories.get(app);
        if (!src) {
          src = new RealSource({
            url,
            app,
            clock,
            service: false,
            pollMs: 600_000,
            pushMs: 600_000,
          });
          await src.init();
          observatories.set(app, src);
        } else {
          await src.sync();
        }
        return src;
      },

      site,

      staff(path, body, staffOpts = {}) {
        const method = staffOpts.method ?? (body !== undefined ? "POST" : "GET");
        const staffId = staffOpts.staffId ?? "ops@thenetwork.test";
        const token = staffOpts.token ?? FULL_APP_SIM_CONSOLE_TOKEN;
        return svc.fetch(
          new Request(`http://127.0.0.1${path}`, {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              "x-network-staff-id": staffId,
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        );
      },

      async joinViaWeb(joinOpts) {
        if (svc.apps[joinOpts.app].joinMode === "invite") {
          const invRes = await stack.staff(`/apps/${joinOpts.app}/invite`, { phone: joinOpts.phone });
          if (invRes.status !== 200) {
            throw new Error(`staff invite failed on ${joinOpts.app}: ${invRes.status} ${await invRes.text()}`);
          }
        }
        const browser = joinOpts.browser ?? new FullAppSimBrowser();
        clock.advance(31_000);
        const code = joinOpts.code ?? String(100000 + ((++otpSeq * 7919) % 900000));
        if ((opts.otpProvider ?? "twilio") === "twilio") {
          fleet.twilioVerify.setNextCode(code);
        }
        const startRes = await site(joinOpts.app, "/api/auth/otp/start", {
          browser,
          json: {
            phone: joinOpts.phone,
            turnstileToken: joinOpts.turnstileToken ?? `human-tok-${code}`,
          },
        });
        if (startRes.status !== 200) {
          throw new Error(`otp/start failed on ${joinOpts.app}: ${startRes.status} ${await startRes.text()}`);
        }
        let verifyCode = code;
        if ((opts.otpProvider ?? "twilio") === "blooio") {
          const sent = [...fleet.blooio.messages.values()].reverse().find(m => m.to === joinOpts.phone);
          const extracted = sent?.text?.match(/\b(\d{6})\b/)?.[1];
          if (extracted) verifyCode = extracted;
        }
        const verifyRes = await site(joinOpts.app, "/api/auth/otp/verify", {
          browser,
          json: { phone: joinOpts.phone, code: verifyCode },
        });
        if (verifyRes.status !== 200) {
          throw new Error(`otp/verify failed on ${joinOpts.app}: ${verifyRes.status} ${await verifyRes.text()}`);
        }
        const appInfoRes = await site(joinOpts.app, "/api/app", { browser });
        const appInfo = (await appInfoRes.json()) as { consent: { version: string } };
        const joinPayload: Record<string, unknown> = {
          firstName: joinOpts.firstName,
          consent: { sms: true, version: appInfo.consent.version },
          ...(joinOpts.birthdate !== undefined ? { birthdate: joinOpts.birthdate } : { age: joinOpts.age ?? 28 }),
          ...(joinOpts.homeCity ? { homeCity: joinOpts.homeCity } : {}),
          ...(joinOpts.neighborhood ? { neighborhood: joinOpts.neighborhood } : {}),
          ...(joinOpts.zip ? { zip: joinOpts.zip } : {}),
          ...(joinOpts.about ? { about: joinOpts.about } : {}),
          ...(joinOpts.interests ? { interests: [...joinOpts.interests] } : {}),
          ...(joinOpts.attribution ? { attribution: { ...joinOpts.attribution } } : {}),
        };
        const res = await site(joinOpts.app, "/api/join", {
          browser,
          json: joinPayload,
        });
        const body = (await res.json()) as Record<string, unknown>;
        let memberId = (body.membership as { memberId?: string } | undefined)?.memberId;
        if (!memberId && res.status === 200 && body.ok === true) {
          const active = await svc.accounts.activeMembership(svc.apps[joinOpts.app], {
            e164: joinOpts.phone,
            personId: null,
          });
          memberId = active?.membership.memberId;
        }
        return {
          browser,
          status: res.status,
          ok: res.status === 200 && body.ok === true,
          ...(memberId ? { memberId } : {}),
          body,
        };
      },

      async verifyMember(app, memberId, checks = { age: true, liveness: true }) {
        let lastRes: Response | undefined;
        const cityQuery = checks.city ? `?city=${encodeURIComponent(checks.city)}` : "";
        if (checks.age !== false) {
          lastRes = await stack.staff(`/apps/${app}/members/${encodeURIComponent(memberId)}/verify${cityQuery}`, {
            check: "age",
            result: "pass",
            note: "Full-app simulation age verification",
          });
          if (lastRes.status !== 200) {
            throw new Error(`verifyMember age failed (${app}:${memberId}): ${lastRes.status} ${await lastRes.text()}`);
          }
        }
        if (checks.liveness !== false) {
          lastRes = await stack.staff(`/apps/${app}/members/${encodeURIComponent(memberId)}/verify${cityQuery}`, {
            check: "liveness",
            result: "pass",
            note: "Full-app simulation liveness verification",
          });
          if (lastRes.status !== 200) {
            throw new Error(`verifyMember liveness failed (${app}:${memberId}): ${lastRes.status} ${await lastRes.text()}`);
          }
        }
        return lastRes ?? new Response(JSON.stringify({ ok: true }), { status: 200 });
      },

      sendSignedTurn(turnOpts) {
        return gateway.sendTurn(turnOpts);
      },

      async sendBlooioInbound(from, body, inOpts = {}) {
        const messageId = inOpts.messageId ?? `sim_blooio_${++inboundSeq}`;
        const built = fleet.blooio.buildWebhook({
          version: "2026-10-01",
          type: "message.received",
          data: { message_id: messageId, sender: from, chat_id: from, text: body, protocol: "imessage" },
        });
        const path = inOpts.app ? `${WEBHOOK_PATH}/${inOpts.app}` : WEBHOOK_PATH;
        const res = await wrappedGlobalFetch(`${backendOrigin}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...built.headers },
          body: built.rawBody,
        });
        if (res.status !== 200) {
          throw new Error(`Blooio webhook failed (${res.status}): ${await res.text()}`);
        }
        clock.advance(60_000);
        const parsed = (await res.json()) as { result: string };
        await svc.inboxTick();
        return parsed.result;
      },

      async sendLumaWebhook(payload) {
        const rawBody = JSON.stringify(payload);
        const sig = createHmac("sha256", fleet.luma.webhookSecret).update(rawBody, "utf8").digest("hex");
        return wrappedGlobalFetch(`${backendOrigin}${LUMA_WEBHOOK_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-luma-signature": `sha256=${sig}`,
          },
          body: rawBody,
        });
      },

      async advance(ms, advOpts = {}) {
        if (ms > 0) clock.advance(ms);
        await tickAll(advOpts);
      },

      tickAll,

      snapshotTwinTraffic() {
        const twinCounts: Record<string, number> = {};
        for (const svcName of CORE_TWIN_SERVICES) {
          twinCounts[svcName] = fleet.traffic(svcName).length;
        }
        twinCounts["llm-surplus"] = fleet.traffic("llm-surplus").length;
        twinCounts["llm-openai"] = fleet.traffic("llm-openai").length;
        twinCounts["venues-google"] = fleet.traffic("venues-google").length;
        twinCounts["venues-yelp"] = fleet.traffic("venues-yelp").length;
        const mockEntries = mockServices.traffic.query({ limit: 10_000 });
        const mockByService: Record<string, number> = {};
        for (const entry of mockEntries) {
          mockByService[entry.service] = (mockByService[entry.service] ?? 0) + 1;
        }
        return {
          twinFleet: {
            ...twinCounts,
            total: fleet.traffic().length,
          },
          mockServices: {
            total: mockServices.traffic.stats().totalRecorded,
            byService: mockByService,
          },
          externalEgressAttempts,
          blockedEgressUrls: [...blockedEgressUrls],
        };
      },

      async close() {
        globalThis.fetch = origFetch;
        for (const src of observatories.values()) {
          await src.dispose().catch(() => {});
        }
        observatories.clear();
        for (const s of siteServers) {
          await s.stop(true).catch(() => {});
        }
        if (backend && backendServer) {
          await backend.shutdown([backendServer]).catch(() => {});
        }
        await (mcp as unknown as { store?: { close?(): Promise<void> } })?.store?.close?.().catch(() => {});
        await marketing?.stop().catch(() => {});
        await marketingStore?.close().catch(() => {});
        await Promise.all([
          sql.close().catch(() => {}),
          opsSql.close().catch(() => {}),
          publicEventsSql.close().catch(() => {}),
          marketingSql.close().catch(() => {}),
          pingSql.close().catch(() => {}),
        ]);
        await fleet.stop().catch(() => {});
        await mockServices.stop(true).catch(() => {});
        rmSync(dist, { recursive: true, force: true });
        await dropDb(url).catch(() => {});
      },
    };

    return stack;
  } catch (err) {
    globalThis.fetch = origFetch;
    for (const src of observatories.values()) {
      await src.dispose().catch(() => {});
    }
    for (const s of siteServers) {
      await s.stop(true).catch(() => {});
    }
    if (backend && backendServer) {
      await backend.shutdown([backendServer]).catch(() => {});
    }
    await (mcp as unknown as { store?: { close?(): Promise<void> } })?.store?.close?.().catch(() => {});
    await marketing?.stop().catch(() => {});
    await marketingStore?.close().catch(() => {});
    await Promise.all([
      sql.close().catch(() => {}),
      opsSql.close().catch(() => {}),
      publicEventsSql.close().catch(() => {}),
      marketingSql.close().catch(() => {}),
      pingSql.close().catch(() => {}),
    ]);
    await fleet.stop().catch(() => {});
    await mockServices.stop(true).catch(() => {});
    rmSync(dist, { recursive: true, force: true });
    await dropDb(url).catch(() => {});
    throw err;
  }
}

export function makeSyntheticPng(tag: string): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    return out;
  };
  const parts = [
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", new Uint8Array(13)),
    chunk("IDAT", new TextEncoder().encode(`SIM-PNG-${tag}`)),
    chunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export interface FullAppLifecycleSummary {
  readonly seed: number;
  readonly days: number;
  readonly networksEnabled: number;
  readonly externalEgressAttempts: number;
  readonly phases: {
    readonly phase0: {
      readonly publicEventsImported: number;
      readonly marketingLeadsDiscovered: number;
      readonly marketingBridgeMode: string;
    };
    readonly phase1: {
      readonly coldStartMembersJoined: number;
      readonly attributionWebhookEvents: number;
      readonly datingPhotoId: string;
      readonly datingExternalRecsCount: number;
      readonly businessExternalRecsCount: number;
      readonly friendshipExternalRecsCount: number;
      readonly teenExternalRecsAllAgesOnly: boolean;
      readonly under13Declined: boolean;
    };
    readonly phase2: {
      readonly lumaEventExternalId: string;
      readonly meetupEventExternalId: string;
      readonly lumaGuestConvertedMemberId: string | null;
      readonly prospectConvertedMemberId: string | null;
      readonly sourcingTicketsClosed: number;
      readonly workEmailSent: number;
      readonly videoMeetingsCreated: number;
      readonly videoMeetingsRescheduled: number;
      readonly surplusToOpenAiFallbacks: number;
    };
    readonly phase3: {
      readonly totalMembers: number;
      readonly inNetworkOpportunities: number;
      readonly teenCircleOpportunities: number;
      readonly crossCityTravelMembers: number;
      readonly venueClosurePivotTriggered: boolean;
      readonly denseMarketProactiveSunset: boolean;
      readonly observatoryMembers: number;
      readonly observatoryVenues: number;
      readonly observatoryClockNow: number;
    };
  };
  readonly safety: {
    readonly invariantViolations: number;
    readonly teenViolations: number;
    readonly canaryLeaks: number;
    readonly externalEgressAttempts: number;
  };
  readonly traffic: TwinTrafficSnapshot;
}

export const SIM_PHASE_DAY_BUDGET = {
  phase1Days: 2,
  phase2Days: 5,
  phase3MinDays: 14,
} as const;

export function simPhone(index: number): string {
  return `+1212555${String(1000 + index).padStart(4, "0")}`;
}

export { DAY, HOUR };
export { runFullAppLifecycle, type RunFullAppLifecycleOptions } from "./fullAppScenario.ts";
export { runFullAppSimulation, signTestAttributionHeader } from "./fullAppWorldSim.ts";
