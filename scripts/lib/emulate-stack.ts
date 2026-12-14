import { existsSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  judgeLLM,
  RealClock,
  recommenderLLM,
  type AppId,
  type Clock,
  type FallbackInfo,
} from "../../packages/core/src/index.ts";
import { serveHttp, type HttpServer } from "../../packages/core/src/runtime/http.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { BlooioAdapter as ProviderBlooioAdapter, BlooioClient } from "../../packages/blooio/src/index.ts";
import { applySchema, DEV_PG_PORT, DEV_PG_URL, devPgUp } from "../../packages/db/dev-pg.ts";
import { makeClefRaterFromEnv } from "../../packages/engine/src/packs/dating/clef.ts";
import { clefRelayClassifierFromEnv } from "../../packages/engine/src/relayClef.ts";
import { modelReviewJudge } from "../../packages/engine/src/reviewJudge.ts";
import type { McpHandler } from "../../packages/mcp/src/index.ts";
import {
  bootSimulationMode,
  installTwinFetch,
  type SeedCity,
  type SimulationModeRuntime,
} from "../../packages/mock-services/src/index.ts";
import { configureTwilioVerify } from "../../packages/mock-services/src/services/twilio.ts";
import { BlooioAdapter } from "../../packages/network/service/channel.ts";
import { createServiceMcp } from "../../packages/network/service/serve.ts";
import { NetworkService } from "../../packages/network/service/service.ts";
import { APP_IDS, DEFAULT_HOST_MAP } from "../../packages/platform/src/apps.ts";
import { otpProviderFromEnv } from "../../packages/platform/src/otp.ts";
import { photoScreenFromEnv } from "../../packages/platform/src/photo-screen.ts";
import { photoStorageFromEnv } from "../../packages/platform/src/photos.ts";
import { turnstileFromEnv } from "../../packages/platform/src/turnstile.ts";
import { dropDb, migratedDb } from "../../packages/platform/test/pg.ts";
import { createBackend, ipOf, loadConfig, MAX_PUBLIC_BODY_BYTES, type Logger } from "../../deploy/backend/backend.ts";
import { seedCityLaunch } from "../../apps/marketing/src/city-launch-engine.ts";
import { PgNetworkCoreBridge } from "../../apps/marketing/src/network-bridge.ts";
import {
  createEmulatedFiatDestinations,
  createEmulatedFiatPayoutTransport,
  createMarketingServer,
} from "../../apps/marketing/src/server.ts";
import { PgMarketingStore } from "../../apps/marketing/src/store.ts";
import { upsertSeedVenues } from "../../apps/observatory/db/seed.ts";
import { createServer as createObservatoryServer, type ObservatoryServer } from "../../apps/observatory/src/server.ts";
import { buildSite, SITES, type Site } from "../../sites/sites.ts";
import { serveSite } from "../sites-dev.ts";

const REPO = resolve(import.meta.dirname, "../..");
const HOST = "127.0.0.1";

const DEPLOYED_ENV_VALUES = new Set(["staging", "stage", "production", "prod"]);

const LIVE_PROVIDER_ENV_KEYS = [
  "SURPLUS_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "BLOOIO_API_KEY",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_VERIFY_SERVICE_SID",
  "RESEND_API_KEY",
  "SENDGRID_API_KEY",
  "POSTMARK_API_KEY",
  "APOLLO_API_KEY",
  "STRIPE_SECRET_KEY",
  "STRIPE_API_KEY",
  "TREMENDOUS_API_KEY",
  "DUB_API_KEY",
  "LUMA_API_KEY",
  "CLOUDFLARE_AI_TOKEN",
  "GOOGLE_PLACES_API_KEY",
  "YELP_API_KEY",
  "RENTAHUMAN_API_KEY",
  "NETWORK_CHANNEL",
  "LIVE_TESTS",
  "OBSERVATORY_LIVE_LLM",
] as const;

const DEFAULT_PROXY_SECRET = "emulate-dev-proxy-secret-0123456789abcdef0123456789abcdef";
const DEFAULT_HASH_KEY = "emulate-dev-platform-hash-key-32b";
const DEFAULT_ATTRIBUTION_SECRET = "emulate-dev-attribution-secret-32b";
const DEFAULT_UNSUBSCRIBE_SECRET = "emulate-dev-unsubscribe-secret-32b";
const DEFAULT_ADMIN_TOKEN = "emulate-dev-admin-token-0123456789abcdef";
const DEFAULT_REVIEWER_TOKEN = "emulate-dev-reviewer-token-0123456789abc";
const DEFAULT_SAFETY_TOKEN = "emulate-dev-safety-token-0123456789abcde";
const DEFAULT_ANALYST_TOKEN = "emulate-dev-analyst-token-0123456789abcd";
const DEFAULT_MARKETING_TOKEN = "emulate-dev-marketing-token-0123456789ab";
const DEFAULT_OBSERVATORY_TOKEN = "emulate-dev-observatory-token-0123456789";

export const EMULATE_DEFAULT_PORTS = {
  mock: 4999,
  api: 8790,
  staff: 4848,
  marketing: 4949,
  observatory: 4747,
} as const;

export const EMULATE_DEFAULT_TICK_MS = 2_000;
export const EMULATE_DEFAULT_TIME_SCALE = 60;

export function parseEmulatePort(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : fallback;
}

export function resolveAllowedDevPgPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OBSERVATORY_PG_PORT?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new Error(`Invalid OBSERVATORY_PG_PORT: ${raw}`);
    }
    return parsed;
  }
  return DEV_PG_PORT;
}

export function assertLocalDevPostgresUrl(url: string, env: NodeJS.ProcessEnv = process.env): URL {
  const allowedPort = resolveAllowedDevPgPort(env);
  const redacted = url.replace(/\/\/[^@]*@/, "//");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Emulate mode refuses invalid Postgres URL: ${redacted}`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`Emulate mode requires a postgres:// URL on localhost/127.0.0.1:${allowedPort}, not ${redacted}`);
  }
  if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new Error(`Emulate mode uses local loopback Postgres on localhost/127.0.0.1:${allowedPort} only, not ${redacted}`);
  }
  if (parsed.port !== String(allowedPort)) {
    throw new Error(`Emulate mode uses local dev Postgres on port ${allowedPort} only, not ${redacted}`);
  }
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower === "host" || lower === "hostaddr" || lower === "port" || lower === "dbname" || lower === "service" || lower === "passfile") {
      throw new Error(`Emulate mode refuses Postgres connection override parameter "${key}": ${redacted}`);
    }
  }
  const dbName = parsed.pathname.slice(1);
  if (!/^[a-z_][a-z0-9_]*$/.test(dbName)) {
    throw new Error(`Invalid database name: ${dbName}`);
  }
  return parsed;
}

export interface EmulateStackTokens {
  readonly admin: string;
  readonly reviewer: string;
  readonly safety: string;
  readonly analyst: string;
  readonly marketing: string;
  readonly observatory: string;
  readonly proxySecret: string;
  readonly attributionSecret: string;
}

export interface EmulateSiteHandle {
  readonly app: AppId;
  readonly domain: string;
  readonly port: number;
  readonly origin: string;
  readonly server: HttpServer;
}

export interface BootEmulateStackOptions {
  readonly ephemeral?: boolean;
  readonly seed?: number;
  readonly clock?: Clock;
  readonly dbPrefix?: string;
  readonly dbUrl?: string;
  readonly mockPort?: number;
  readonly apiPort?: number;
  readonly staffPort?: number;
  readonly marketingPort?: number;
  readonly observatoryPort?: number;
  readonly withSites?: boolean;
  readonly withMarketing?: boolean;
  readonly withObservatory?: boolean;
  readonly withLivingWorld?: boolean;
  readonly reuseBuiltSites?: boolean;
  readonly cities?: readonly SeedCity[];
  readonly verbose?: boolean;
  readonly startTicks?: boolean;
  readonly startMarketingDaemon?: boolean;
  readonly tickMs?: number;
  readonly timeScale?: number;
  readonly autonomousMatchmaker?: boolean;
  readonly enableAllMatching?: boolean;
  readonly tokens?: Partial<EmulateStackTokens>;
}

export interface EmulateStackHandle {
  readonly clock: Clock;
  readonly seed: number;
  readonly dbUrl: string;
  readonly mockUrl: string;
  readonly r2Endpoint: string;
  readonly cloudOrigin: string;
  readonly apiUrl: string;
  readonly staffUrl: string;
  readonly marketingUrl: string | null;
  readonly observatoryUrl: string | null;
  readonly observatoryOpenUrl: string | null;
  readonly livingWorldEnabled: boolean;
  readonly tickMs: number;
  readonly timeScale: number;
  readonly sites: Readonly<Partial<Record<AppId, EmulateSiteHandle>>>;
  readonly tokens: EmulateStackTokens;
  readonly env: Readonly<Record<string, string>>;
  readonly simMode: SimulationModeRuntime;
  readonly svc: NetworkService;
  readonly marketing: Awaited<ReturnType<typeof createMarketingServer>> | null;
  readonly observatory: ObservatoryServer | null;
  readonly fallbacks: readonly FallbackInfo[];
  stop: () => Promise<void>;
}

function assertNonDeployedEnvironment(env: NodeJS.ProcessEnv): void {
  for (const key of ["NODE_ENV", "PLATFORM_ENV", "MARKETING_ENV", "NETWORK_ENV"] as const) {
    const val = env[key]?.trim().toLowerCase();
    if (val && DEPLOYED_ENV_VALUES.has(val)) {
      throw new Error(`Emulate mode refused in deployed environment (${key}=${env[key]})`);
    }
  }
}

function createLogger(verbose: boolean, quiet: boolean): Logger {
  if (quiet && !verbose) {
    return { info() {}, warn() {}, error() {} };
  }
  const line = (level: string, msg: string, f: Record<string, unknown> = {}) => {
    if (msg === "http" && !verbose) return;
    const rest = Object.entries(f)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" ");
    console.log(`${level === "info" ? "" : `${level}: `}${msg}${rest ? ` ${rest}` : ""}`);
  };
  return {
    info: (m, f) => line("info", m, f),
    warn: (m, f) => line("warn", m, f),
    error: (m, f) => line("error", m, f),
  };
}

async function ensureLocalDatabase(url: string): Promise<void> {
  const parsed = assertLocalDevPostgresUrl(url);
  await devPgUp();
  const db = parsed.pathname.slice(1);
  const adminUrl = new URL(parsed.href);
  adminUrl.pathname = "/postgres";
  const admin = new SQL(adminUrl.href);
  try {
    if (!(await admin`select 1 from pg_database where datname = ${db}`).length) {
      await admin.unsafe(`create database ${db}`);
    }
  } finally {
    await admin.close();
  }
  await applySchema(url);
}

async function registerStackWebhooks(
  mockUrl: string,
  targets: {
    apiUrl: string;
    marketingUrl: string | null;
    env: Record<string, string>;
  },
): Promise<void> {
  const cleanMock = mockUrl.replace(/\/+$/, "");
  const cleanApi = targets.apiUrl.replace(/\/+$/, "");
  const defaultSecret = targets.env.MARKETING_WEBHOOK_SECRET || DEFAULT_ATTRIBUTION_SECRET;
  const registrations: Array<{ id: string; service: string; url: string; secret: string }> = [
    {
      id: "wh-net-blooio",
      service: "blooio",
      url: `${cleanApi}/webhooks/blooio`,
      secret: targets.env.BLOOIO_WEBHOOK_SECRET || defaultSecret,
    },
    {
      id: "wh-net-luma",
      service: "luma",
      url: `${cleanApi}/webhooks/luma`,
      secret: targets.env.LUMA_WEBHOOK_SECRET || defaultSecret,
    },
    {
      id: "wh-net-work-comms",
      service: "work_comms",
      url: `${cleanApi}/webhooks/work-email`,
      secret: targets.env.WORK_EMAIL_WEBHOOK_SECRET || defaultSecret,
    },
  ];
  if (targets.marketingUrl) {
    const cleanMkt = targets.marketingUrl.replace(/\/+$/, "");
    registrations.push(
      { id: "wh-mkt-twilio", service: "twilio", url: `${cleanMkt}/api/webhooks/twilio`, secret: targets.env.TWILIO_AUTH_TOKEN || defaultSecret },
      { id: "wh-mkt-stripe", service: "stripe", url: `${cleanMkt}/api/webhooks/stripe`, secret: targets.env.STRIPE_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-resend", service: "resend", url: `${cleanMkt}/api/webhooks/email/resend`, secret: targets.env.RESEND_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-sendgrid", service: "sendgrid", url: `${cleanMkt}/api/webhooks/email/sendgrid`, secret: targets.env.SENDGRID_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-postmark", service: "postmark", url: `${cleanMkt}/api/webhooks/email/postmark`, secret: targets.env.POSTMARK_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-blooio", service: "blooio", url: `${cleanMkt}/api/webhooks/blooio`, secret: targets.env.BLOOIO_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-dub", service: "dub", url: `${cleanMkt}/api/webhooks/dub`, secret: targets.env.DUB_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-luma", service: "luma", url: `${cleanMkt}/api/webhooks/luma`, secret: targets.env.LUMA_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-tremendous", service: "tremendous", url: `${cleanMkt}/api/webhooks/tremendous`, secret: targets.env.TREMENDOUS_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-rentahuman", service: "rentahuman", url: `${cleanMkt}/api/webhooks/rentahuman`, secret: targets.env.RENTAHUMAN_WEBHOOK_SECRET || defaultSecret },
      { id: "wh-mkt-x", service: "x", url: `${cleanMkt}/api/webhooks/social/x`, secret: defaultSecret },
      { id: "wh-mkt-instagram", service: "instagram", url: `${cleanMkt}/api/webhooks/social/instagram`, secret: defaultSecret },
      { id: "wh-mkt-tiktok", service: "tiktok", url: `${cleanMkt}/api/webhooks/social/tiktok`, secret: defaultSecret },
      { id: "wh-mkt-reddit", service: "reddit", url: `${cleanMkt}/api/webhooks/social/reddit`, secret: defaultSecret },
      { id: "wh-mkt-linkedin", service: "linkedin", url: `${cleanMkt}/api/webhooks/social/linkedin`, secret: defaultSecret },
      { id: "wh-mkt-discord", service: "discord", url: `${cleanMkt}/api/webhooks/social/discord`, secret: defaultSecret },
      { id: "wh-mkt-dating", service: "dating", url: `${cleanMkt}/api/webhooks/social/dating`, secret: defaultSecret },
    );
  }
  await Promise.all(
    registrations.map((reg) =>
      fetch(`${cleanMock}/_mock/webhooks/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...reg, events: ["*"], active: true }),
      }).catch(() => undefined),
    ),
  );
}

let ephemeralSeq = 0;

export async function bootEmulateStack(opts: BootEmulateStackOptions = {}): Promise<EmulateStackHandle> {
  assertNonDeployedEnvironment(process.env);

  const ephemeral = Boolean(opts.ephemeral);
  const seed = opts.seed ?? 1;
  const clock: Clock = opts.clock ?? new RealClock();
  const withSites = opts.withSites !== false;
  const withMarketing = opts.withMarketing !== false;
  const withObservatory = opts.withObservatory !== false;
  const withLivingWorld = opts.withLivingWorld !== false;
  const startTicks = opts.startTicks ?? !ephemeral;
  const startMarketingDaemon = opts.startMarketingDaemon ?? startTicks;
  const tickMs = Math.max(
    50,
    typeof opts.tickMs === "number" && Number.isFinite(opts.tickMs) ? Math.round(opts.tickMs) : EMULATE_DEFAULT_TICK_MS,
  );
  const timeScale = Math.max(
    1,
    typeof opts.timeScale === "number" && Number.isFinite(opts.timeScale)
      ? Math.round(opts.timeScale)
      : EMULATE_DEFAULT_TIME_SCALE,
  );
  const autonomousMatchmaker = opts.autonomousMatchmaker !== false;
  const enableAllMatching = opts.enableAllMatching !== false;
  const cities: readonly SeedCity[] = opts.cities ?? ["nyc", "sf", "la", "chicago", "miami"];
  const log = createLogger(Boolean(opts.verbose), ephemeral);

  const tokens: EmulateStackTokens = {
    admin: opts.tokens?.admin ?? DEFAULT_ADMIN_TOKEN,
    reviewer: opts.tokens?.reviewer ?? DEFAULT_REVIEWER_TOKEN,
    safety: opts.tokens?.safety ?? DEFAULT_SAFETY_TOKEN,
    analyst: opts.tokens?.analyst ?? DEFAULT_ANALYST_TOKEN,
    marketing: opts.tokens?.marketing ?? DEFAULT_MARKETING_TOKEN,
    observatory: opts.tokens?.observatory ?? DEFAULT_OBSERVATORY_TOKEN,
    proxySecret: opts.tokens?.proxySecret ?? DEFAULT_PROXY_SECRET,
    attributionSecret: opts.tokens?.attributionSecret ?? DEFAULT_ATTRIBUTION_SECRET,
  };

  const savedEnv = new Map<string, string | undefined>();
  const setManagedEnv = (key: string, value: string | undefined): void => {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const restoreManagedEnv = (): void => {
    for (const [k, v] of savedEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    savedEnv.clear();
  };

  const cleanupSteps: Array<() => Promise<void> | void> = [];
  const runCleanup = async (): Promise<void> => {
    for (let i = cleanupSteps.length - 1; i >= 0; i -= 1) {
      await Promise.resolve(cleanupSteps[i]?.()).catch(() => undefined);
    }
    cleanupSteps.length = 0;
  };

  try {
    for (const k of LIVE_PROVIDER_ENV_KEYS) {
      setManagedEnv(k, undefined);
    }
    cleanupSteps.push(() => restoreManagedEnv());

    const mockPort = opts.mockPort ?? (ephemeral ? 0 : parseEmulatePort(process.env.MOCK_SERVICES_PORT, EMULATE_DEFAULT_PORTS.mock));
    const simMode = await bootSimulationMode({
      hostname: HOST,
      port: mockPort,
      seed,
      clock,
      startMs: clock.now(),
      rootListeners: true,
      installGlobalFetch: false,
      applyProcessEnv: false,
      livingWorld: withLivingWorld
        ? {
            enabled: true,
            mode: "realtime",
            seed,
            startMs: clock.now(),
            timeScale,
            cities: [...cities],
          }
        : { enabled: false },
    });
    cleanupSteps.push(() => simMode.stop(true));

    // Scale Twilio Verify OTP TTL by timeScale when Living World is active so humans still get
    // 10 real wall-clock minutes to read & enter OTPs while simulated time ticks faster.
    const twilioVerifyTtlMs = Math.max(10 * 60_000, Math.round(10 * 60_000 * (withLivingWorld ? timeScale : 1)));
    configureTwilioVerify(simMode.mock.registry.session("default"), { verifyTtlMs: twilioVerifyTtlMs });

    const stackEnv: Record<string, string> = {
      ...simMode.env,
      MOCK_TWILIO_VERIFY_TTL_MS: String(twilioVerifyTtlMs),
      NODE_ENV: ephemeral ? "test" : "development",
      PLATFORM_ENV: "dev",
      MARKETING_ENV: "dev",
      NETWORK_ENV: "dev",
      NETWORK_EMULATE: "1",
      MARKETING_EMULATE: "1",
      SIMULATION_MODE: "1",
      MOCK_SERVICES_URL: simMode.mock.url,
      MARKETING_MOCK_BASE_URL: simMode.mock.url,
      MARKETING_MOCK_LLM: "1",
      MARKETING_LIVE_SEND: "1",
      PLATFORM_PROXY_SECRET: tokens.proxySecret,
      PLATFORM_HASH_KEY: DEFAULT_HASH_KEY,
      OTP_PROVIDER: "twilio",
      PHOTO_STORAGE: "r2",
      JUDGE_PROVIDER: "surplus",
      JUDGE_MODEL: "gpt-6-luna",
      RECOMMENDER_PROVIDER: "surplus",
      RECOMMENDER_MODEL: "gpt-6-luna",
      NETWORK_EXTERNAL_FALLBACK: "1",
      NETWORK_EXTERNAL_FALLBACK_LIVE: "1",
      NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: autonomousMatchmaker ? "1" : "0",
      NETWORK_CLOUD_AUTH_MODE: "staging-local",
      NETWORK_CLOUD_AUTH_SITE_ORIGIN: "http://127.0.0.1:5103",
      MARKETING_TOKEN: tokens.marketing,
      MARKETING_ATTRIBUTION_SECRET: tokens.attributionSecret,
      MARKETING_ATTRIBUTION_TOKEN: tokens.marketing,
      MARKETING_WEBHOOK_SECRET: tokens.attributionSecret,
      MARKETING_UNSUBSCRIBE_SECRET: DEFAULT_UNSUBSCRIBE_SECRET,
      SENDGRID_WEBHOOK_SECRET: "emulate-dev-sendgrid-webhook-secret",
      POSTMARK_WEBHOOK_SECRET: "emulate-dev-postmark-webhook-secret",
      RENTAHUMAN_WEBHOOK_SECRET: tokens.attributionSecret,
      ELEVENLABS_API_KEY: "sim-elevenlabs-api-key",
      HEDRA_API_KEY: "sim-hedra-api-key",
      PRINTFUL_API_KEY: "sim-printful-api-key",
      META_AD_ACCOUNT_ID: "act_emulate_dev",
      MARKETING_GMAIL_ACCOUNT: "ops@ntwrk.local",
      OBSERVATORY_TOKEN: tokens.observatory,
      OBSERVATORY_TILE_URL: "/api/tiles/{z}/{x}/{y}.svg",
    };

    for (const [k, v] of Object.entries(stackEnv)) {
      setManagedEnv(k, v);
    }

    const twinFetch = installTwinFetch({
      mockBaseUrl: simMode.mock.url,
      strict: true,
      guardNodeHttp: true,
      env: stackEnv,
    });
    cleanupSteps.push(() => twinFetch.restore());

    await fetch(`${simMode.mock.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: false, profile: "default", cities }),
    });

    let dbUrl: string;
    let ownsDb = false;
    if (opts.dbUrl) {
      dbUrl = opts.dbUrl;
      await ensureLocalDatabase(dbUrl);
    } else if (ephemeral) {
      const prefix = opts.dbPrefix ?? `emulate_stack_${process.pid}_${++ephemeralSeq}`;
      dbUrl = await migratedDb(prefix);
      ownsDb = true;
      cleanupSteps.push(() => dropDb(dbUrl));
    } else {
      dbUrl = process.env.NETWORK_DATABASE_URL?.trim() || DEV_PG_URL;
      await ensureLocalDatabase(dbUrl);
    }
    stackEnv.NETWORK_DATABASE_URL = dbUrl;
    setManagedEnv("NETWORK_DATABASE_URL", dbUrl);

    const seedSql = new SQL({ url: dbUrl, max: 2 });
    try {
      await upsertSeedVenues(seedSql);
    } finally {
      await seedSql.close();
    }

    let marketing: Awaited<ReturnType<typeof createMarketingServer>> | null = null;
    let mktSql: SQL | null = null;
    if (withMarketing) {
      mktSql = new SQL({ url: dbUrl, max: 6 });
      cleanupSteps.push(() => mktSql!.close());
      const mktStore = new PgMarketingStore(mktSql, {
        clock,
        hashKey: DEFAULT_HASH_KEY,
        verifiedFiatDestinations: createEmulatedFiatDestinations(),
      });
      const existingCampaigns = await mktStore.listCampaigns();
      if (existingCampaigns.length === 0) {
        const seeded = await seedCityLaunch(mktStore, "nyc", { env: stackEnv });
        if (!seeded.campaign.billingArmed) {
          await mktStore.setRiskDial(seeded.campaign.id, seeded.campaign.riskDial, true);
        }
      }
      const bridge = new PgNetworkCoreBridge({ sql: mktSql, clock, env: stackEnv });
      const marketingPort =
        opts.marketingPort ??
        (ephemeral ? 0 : parseEmulatePort(process.env.MARKETING_PORT, EMULATE_DEFAULT_PORTS.marketing));
      marketing = await createMarketingServer({
        store: mktStore,
        clock,
        port: marketingPort,
        hostname: HOST,
        token: tokens.marketing,
        bridge,
        emulate: true,
        mockBaseUrl: simMode.mock.url,
        fiatPayoutTransport: createEmulatedFiatPayoutTransport(simMode.mock.url),
        env: stackEnv,
      });
      cleanupSteps.push(() => marketing!.stop());
      stackEnv.MARKETING_ATTRIBUTION_URL = `${marketing.url}/api/webhooks/network-attribution`;
      setManagedEnv("MARKETING_ATTRIBUTION_URL", stackEnv.MARKETING_ATTRIBUTION_URL);
    }

    const hostMap: Record<string, AppId> = {
      ...DEFAULT_HOST_MAP,
      "127.0.0.1:5101": "ntwrk",
      "127.0.0.1:5102": "slop",
      "127.0.0.1:5103": "peon",
      "127.0.0.1:5104": "friends",
    };

    const fallbacks: FallbackInfo[] = [];
    const twinJudge = modelReviewJudge(
      judgeLLM({
        env: stackEnv,
        onFallback: (info) => {
          fallbacks.push(info);
        },
      }),
      "gpt-6-luna",
    );
    const twinEngineJudge = recommenderLLM({
      env: stackEnv,
      onFallback: (info) => {
        fallbacks.push(info);
      },
    });
    const photoStorage = photoStorageFromEnv(stackEnv);
    const photoRater = makeClefRaterFromEnv(stackEnv);
    const photoScreen = photoScreenFromEnv(stackEnv);
    const relayClassifier = clefRelayClassifierFromEnv(stackEnv);
    const turnstile = turnstileFromEnv(stackEnv);
    const otp = otpProviderFromEnv(stackEnv);
    const blooioLine = stackEnv.BLOOIO_FROM!;
    const blooioSecret = stackEnv.BLOOIO_WEBHOOK_SECRET!;
    const staffTokens = `admin:${tokens.admin},reviewer:${tokens.reviewer},safety:${tokens.safety},analyst:${tokens.analyst}`;

    const svc = await NetworkService.fromDatabase({
      url: dbUrl,
      clock,
      env: stackEnv,
      instance: ephemeral ? `emulate-test-${seed}` : "emulate-dev",
      tokens: staffTokens,
      webhookSecret: blooioSecret,
      webhookSecrets: Object.fromEntries(APP_IDS.map((a) => [a, blooioSecret])),
      lumaWebhookSecret: stackEnv.LUMA_WEBHOOK_SECRET,
      network: { seed },
      devMatching: enableAllMatching ? APP_IDS.map((app) => `${app}:nyc`) : undefined,
      reviewJudge: twinJudge,
      engineJudge: twinEngineJudge,
      ...(photoStorage ? { photoStorage } : {}),
      ...(photoRater ? { photoRater } : {}),
      ...(photoScreen ? { photoScreen } : {}),
      relayClassifier,
      publicApi: {
        otp,
        turnstile,
        ipOf,
        hostMap,
        minStartMs: 0,
        minVerifyMs: 0,
        otpLimits: { perIpPerHour: 100_000, verifyPerIpPerHour: 100_000 },
        cloudValidationTtlMs: 0,
      },
      adapter: (_net, rt) =>
        new BlooioAdapter({
          clock,
          provider: new ProviderBlooioAdapter(
            new BlooioClient({ apiKey: stackEnv.BLOOIO_API_KEY!, env: stackEnv }),
            blooioLine,
          ),
          from: blooioLine,
          app: rt.app.id,
          city: rt.city,
          env: stackEnv,
          log: (s) => log.info(s),
        }),
      log: (s) => log.info(s),
    });
    let backendShutdownRegistered = false;
    cleanupSteps.push(async () => {
      if (!backendShutdownRegistered) {
        await svc.close(true);
      }
    });
    await svc.start();

    const apiPort = opts.apiPort ?? (ephemeral ? 0 : parseEmulatePort(process.env.PLATFORM_API_PORT, EMULATE_DEFAULT_PORTS.api));
    const staffPort = opts.staffPort ?? (ephemeral ? 0 : parseEmulatePort(process.env.NETWORK_SERVICE_PORT, EMULATE_DEFAULT_PORTS.staff));
    const backendConfig = loadConfig({
      ...stackEnv,
      DATABASE_URL: dbUrl,
      PORT: String(apiPort),
      ...(staffPort === apiPort ? { BACKEND_STAFF: "off" } : { STAFF_PORT: String(staffPort) }),
      MIGRATE_ON_BOOT: "0",
      TICK_MS: "60000",
    });

    const pingPool = new SQL({ url: dbUrl, max: 1 });
    cleanupSteps.push(() => pingPool.close());

    let mcpHandle: McpHandler | undefined;
    const backend = createBackend({
      svc,
      config: backendConfig,
      log,
      ping: async () => {
        await pingPool`select 1`;
        return true;
      },
      now: () => clock.now(),
      mcp: async (req) => (mcpHandle ? mcpHandle.fetch(req) : undefined),
    });

    const pubServer = await serveHttp({
      hostname: HOST,
      port: apiPort,
      fetch: (req, srv) => backend.publicFetch(req, srv),
      maxRequestBodySize: MAX_PUBLIC_BODY_BYTES,
    });
    const staffServer = await serveHttp({
      hostname: HOST,
      port: staffPort,
      fetch: (req) => backend.staffFetch(req),
      maxRequestBodySize: 256 * 1024,
    });
    backendShutdownRegistered = true;
    cleanupSteps.push(async () => {
      await backend.shutdown([pubServer, staffServer]);
      await (mcpHandle as unknown as { store?: { close?: () => Promise<void> } } | undefined)?.store?.close?.();
    });

    const apiUrl = `http://${HOST}:${pubServer.port}`;
    const staffUrl = `http://${HOST}:${staffServer.port}`;

    const sites: Partial<Record<AppId, EmulateSiteHandle>> = {};
    const devOrigins: Record<string, string> = {};
    const sitesDir = join(REPO, "sites");
    if (withSites) {
      for (const s of SITES) {
        const outdir = join(sitesDir, s.domain, "dist");
        const indexPath = join(outdir, "index.html");
        if (!opts.reuseBuiltSites || !existsSync(indexPath)) {
          const buildRes = await buildSite(s, outdir, { ...stackEnv, TURNSTILE_SITE_KEY: "" });
          if (!buildRes.ok) {
            throw new Error(`Site build failed for ${s.domain}: ${buildRes.logs.join("; ")}`);
          }
        }
        const sitePort = ephemeral ? 0 : s.port;
        const srv = await serveSite(s as Site, {
          port: sitePort,
          apiOrigin: apiUrl,
          outdir,
          proxySecret: tokens.proxySecret,
          telemetrySinkUrl: stackEnv.TELEMETRY_SINK_URL,
          now: () => clock.now(),
          env: stackEnv,
        });
        cleanupSteps.push(() => srv.stop(true));
        const origin = `http://${HOST}:${srv.port}`;
        sites[s.app] = { app: s.app, domain: s.domain, port: srv.port, origin, server: srv };
        devOrigins[s.app] = origin;
        hostMap[`${HOST}:${srv.port}`] = s.app;
      }
      if (sites.peon) {
        stackEnv.NETWORK_CLOUD_AUTH_SITE_ORIGIN = sites.peon.origin;
        setManagedEnv("NETWORK_CLOUD_AUTH_SITE_ORIGIN", sites.peon.origin);
      }
    } else {
      for (const s of SITES) {
        devOrigins[s.app] = `http://${HOST}:${s.port}`;
      }
    }

    mcpHandle = await createServiceMcp(svc, {
      env: stackEnv,
      databaseUrl: dbUrl,
      proxySecret: tokens.proxySecret,
      devOrigins,
      log: (s) => log.info(s),
      now: () => clock.now(),
    });

    if (startTicks) {
      void backend.startTicks();
    }

    if (enableAllMatching) {
      await Promise.all(
        APP_IDS.map((app) =>
          fetch(`${staffUrl}/apps/${app}/matching`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${tokens.admin}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ on: true }),
          }).catch(() => undefined),
        ),
      );
    }

    await registerStackWebhooks(simMode.mock.url, {
      apiUrl,
      marketingUrl: marketing?.url ?? null,
      env: stackEnv,
    });

    let observatory: ObservatoryServer | null = null;
    if (withObservatory) {
      const obsTmpDir = ephemeral ? mkdtempSync(join(tmpdir(), "emulate-obs-")) : undefined;
      if (obsTmpDir) {
        cleanupSteps.push(() => {
          rmSync(obsTmpDir, { recursive: true, force: true });
        });
      }
      const observatoryPort =
        opts.observatoryPort ??
        (ephemeral ? 0 : parseEmulatePort(process.env.OBSERVATORY_PORT, EMULATE_DEFAULT_PORTS.observatory));
      observatory = await createObservatoryServer({
        port: observatoryPort,
        hostname: HOST,
        mode: "real",
        platformEnv: "dev",
        development: !ephemeral,
        token: tokens.observatory,
        clock,
        tileUrl: "/api/tiles/{z}/{x}/{y}.svg",
        mockServicesUrl: simMode.mock.url,
        ...(obsTmpDir ? { audit: { dir: join(obsTmpDir, "audit") }, lab: { dir: join(obsTmpDir, "lab") } } : {}),
        real: {
          url: dbUrl,
          clock,
          pollMs: ephemeral ? 60_000 : 5_000,
          service: { url: staffUrl, token: tokens.admin },
        },
      });
      cleanupSteps.push(() => observatory!.stop());
    }

    if (marketing && startMarketingDaemon) {
      marketing.daemon.start();
      cleanupSteps.push(() => marketing!.daemon.stop());
    }

    if (withLivingWorld && startTicks) {
      let worldTicksStopped = false;
      let worldTickInFlight: Promise<void> | null = null;
      let worldTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
        if (worldTicksStopped || worldTickInFlight) return;
        worldTickInFlight = fetch(`${simMode.mock.url}/_mock/world/tick`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ advanceMs: tickMs * timeScale }),
        })
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            worldTickInFlight = null;
          });
      }, tickMs);
      worldTimer.unref?.();
      cleanupSteps.push(async () => {
        worldTicksStopped = true;
        if (worldTimer) {
          clearInterval(worldTimer);
          worldTimer = null;
        }
        if (worldTickInFlight) {
          await worldTickInFlight.catch(() => undefined);
        }
      });
    }

    let stopped = false;
    return {
      clock,
      seed,
      dbUrl,
      mockUrl: simMode.mock.url,
      r2Endpoint: simMode.r2Endpoint,
      cloudOrigin: simMode.cloudOrigin,
      apiUrl,
      staffUrl,
      marketingUrl: marketing?.url ?? null,
      observatoryUrl: observatory?.url ?? null,
      observatoryOpenUrl: observatory?.openUrl ?? null,
      livingWorldEnabled: withLivingWorld,
      tickMs,
      timeScale,
      sites,
      tokens,
      env: stackEnv,
      simMode,
      svc,
      marketing,
      observatory,
      fallbacks,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        await runCleanup();
        void ownsDb;
      },
    };
  } catch (err) {
    await runCleanup();
    throw err;
  }
}
