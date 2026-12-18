import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  judgeLLM,
  RealClock,
  recommenderLLM,
  type AppId,
  type Clock,
  type FallbackInfo,
} from "../../core/src/index.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { BlooioAdapter as ProviderBlooioAdapter, BlooioClient } from "../../blooio/src/index.ts";
import { applySchema, DEV_PG_PORT, DEV_PG_URL, devPgUp } from "../../db/dev-pg.ts";
import { makeClefRaterFromEnv } from "../../engine/src/packs/love/clef.ts";
import { clefRelayClassifierFromEnv } from "../../engine/src/relayClef.ts";
import { modelReviewJudge } from "../../engine/src/reviewJudge.ts";
import type { McpHandler } from "../../mcp/src/index.ts";
import {
  installTwinFetch,
  type SeedCity,
} from "@vibestack/thenetwork";
import { startEmulatorProcess, type EmulatorProcess } from "@vibestack/thenetwork/process.ts";
import { BlooioAdapter } from "../../network/service/channel.ts";
import { createServiceMcp } from "../../network/service/serve.ts";
import { NetworkService } from "../../network/service/service.ts";
import { APP_IDS, DEFAULT_HOST_MAP } from "../../platform/src/apps.ts";
import { otpProviderFromEnv } from "../../platform/src/otp.ts";
import { photoScreenFromEnv } from "../../platform/src/photo-screen.ts";
import { photoStorageFromEnv } from "../../platform/src/photos.ts";
import { turnstileFromEnv } from "../../platform/src/turnstile.ts";
import { dropDb, migratedDb } from "../../db/test/pg.ts";
import { createBackend, ipOf, loadConfig, MAX_PUBLIC_BODY_BYTES, type Logger } from "../../../apps/backend/backend.ts";
import { upsertSeedVenues } from "../../../apps/observatory/db/seed.ts";
import { createServer as createObservatoryServer, type ObservatoryServer } from "../../../apps/observatory/src/server.ts";
import { buildSite, SITES, type Site } from "../../../apps/site/sites.ts";
import { serveSite } from "../../../apps/site/dev.ts";

const REPO = resolve(import.meta.dirname, "../../..");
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
const DEFAULT_ADMIN_TOKEN = "emulate-dev-admin-token-0123456789abcdef";
const DEFAULT_REVIEWER_TOKEN = "emulate-dev-reviewer-token-0123456789abc";
const DEFAULT_SAFETY_TOKEN = "emulate-dev-safety-token-0123456789abcde";
const DEFAULT_ANALYST_TOKEN = "emulate-dev-analyst-token-0123456789abcd";
const DEFAULT_OBSERVATORY_TOKEN = "emulate-dev-observatory-token-0123456789";

export const EMULATE_DEFAULT_PORTS = {
  mock: 4999,
  api: 8790,
  staff: 4848,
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
    if (lower === "host" || lower === "hostaddr" || lower === "service" || lower === "passfile") {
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
  readonly observatory: string;
  readonly proxySecret: string;
}

export function assertEmulateStackTokens(tokens: EmulateStackTokens): void {
  const staff = [
    ["admin", tokens.admin],
    ["reviewer", tokens.reviewer],
    ["safety", tokens.safety],
    ["analyst", tokens.analyst],
  ] as const;
  for (const [role, value] of staff) {
    if (value.includes(",") || value !== value.trim()) {
      throw new Error(
        `emulate ${role} token must not contain a comma or leading/trailing whitespace: ` +
          "staff tokens are serialized as comma-joined role:token entries, so this value would not round-trip",
      );
    }
  }
  const entries = Object.entries(tokens);
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      if (entries[i]![1] === entries[j]![1]) {
        throw new Error(
          `emulate ${entries[i]![0]} and ${entries[j]![0]} tokens must differ: ` +
            "one credential must not hold two staff roles or surfaces",
        );
      }
    }
  }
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
  readonly observatoryPort?: number;
  readonly withSites?: boolean;
  readonly withObservatory?: boolean;
  readonly withLivingWorld?: boolean;
  readonly reuseBuiltSites?: boolean;
  readonly cities?: readonly SeedCity[];
  readonly verbose?: boolean;
  readonly startTicks?: boolean;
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
  readonly observatoryUrl: string | null;
  readonly observatoryOpenUrl: string | null;
  readonly livingWorldEnabled: boolean;
  readonly tickMs: number;
  readonly timeScale: number;
  readonly sites: Readonly<Partial<Record<AppId, EmulateSiteHandle>>>;
  readonly tokens: EmulateStackTokens;
  readonly env: Readonly<Record<string, string>>;
  readonly simMode: EmulatorProcess;
  readonly svc: NetworkService;
  readonly observatory: ObservatoryServer | null;
  readonly fallbacks: readonly FallbackInfo[];
  stop: () => Promise<void>;
}

function assertNonDeployedEnvironment(env: NodeJS.ProcessEnv): void {
  for (const key of ["NODE_ENV", "PLATFORM_ENV", "NETWORK_ENV"] as const) {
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
    env: Record<string, string>;
  },
): Promise<void> {
  const cleanMock = mockUrl.replace(/\/+$/, "");
  const cleanApi = targets.apiUrl.replace(/\/+$/, "");
  const registrations: Array<{ id: string; service: string; url: string; secret: string | undefined }> = [
    {
      id: "wh-net-blooio",
      service: "blooio",
      url: `${cleanApi}/webhooks/blooio`,
      secret: targets.env.BLOOIO_WEBHOOK_SECRET,
    },
    {
      id: "wh-net-luma",
      service: "luma",
      url: `${cleanApi}/webhooks/luma`,
      secret: targets.env.LUMA_WEBHOOK_SECRET,
    },
    {
      id: "wh-net-work-comms",
      service: "work_comms",
      url: `${cleanApi}/webhooks/work-email`,
      secret: targets.env.WORK_EMAIL_WEBHOOK_SECRET,
    },
  ];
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
  const withObservatory = opts.withObservatory !== false;
  const withLivingWorld = opts.withLivingWorld !== false;
  const startTicks = opts.startTicks ?? !ephemeral;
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
    observatory: opts.tokens?.observatory ?? DEFAULT_OBSERVATORY_TOKEN,
    proxySecret: opts.tokens?.proxySecret ?? DEFAULT_PROXY_SECRET,
  };
  assertEmulateStackTokens(tokens);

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
    const twilioVerifyTtlMs = Math.max(10 * 60_000, Math.round(10 * 60_000 * (withLivingWorld ? timeScale : 1)));
    const simMode = await startEmulatorProcess({
      verifyTtlMs: twilioVerifyTtlMs,
      port: mockPort,
      seed,
      realtime: clock instanceof RealClock,
      startMs: clock.now(),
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

    const stackEnv: Record<string, string> = {
      ...simMode.env,
      MOCK_TWILIO_VERIFY_TTL_MS: String(twilioVerifyTtlMs),
      NODE_ENV: ephemeral ? "test" : "development",
      PLATFORM_ENV: "dev",
      NETWORK_ENV: "dev",
      NETWORK_EMULATE: "1",
      SIMULATION_MODE: "1",
      MOCK_SERVICES_URL: simMode.url,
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
      OBSERVATORY_TOKEN: tokens.observatory,
      OBSERVATORY_TILE_URL: "/api/tiles/{z}/{x}/{y}.svg",
    };

    for (const [k, v] of Object.entries(stackEnv)) {
      setManagedEnv(k, v);
    }

    const twinFetch = installTwinFetch({
      mockBaseUrl: simMode.url,
      strict: true,
      guardNodeHttp: true,
      env: stackEnv,
    });
    cleanupSteps.push(() => twinFetch.restore());

    const seeded = await fetch(`${simMode.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: false, profile: "default", cities }),
    });

    if (!seeded.ok) throw new Error(`Vibestack seed failed (${seeded.status})`);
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

    const hostMap: Record<string, AppId> = {
      ...DEFAULT_HOST_MAP,
      "127.0.0.1:5101": "ntwrk",
      "127.0.0.1:5102": "love",
      "127.0.0.1:5103": "career",
      "127.0.0.1:5104": "friendship",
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
    if (withSites) {
      const runDir = ephemeral ? mkdtempSync(join(tmpdir(), "emulate-sites-")) : undefined;
      if (runDir) cleanupSteps.push(() => rmSync(runDir, { recursive: true, force: true }));
      for (const s of SITES) {
        const dist = join(REPO, "apps", s.domain, "dist");
        const phone = join(dist, "phone.html");
        const html = opts.reuseBuiltSites && existsSync(phone) ? readFileSync(phone, "utf8") : "";
        const reusable = html.includes(`<meta name="turnstile-sitekey" content="${stackEnv.TURNSTILE_SITE_KEY}">`)
          && html.includes(`<meta name="turnstile-script-url" content="${stackEnv.TURNSTILE_SCRIPT_URL}">`)
          && existsSync(join(dist, "index.html"));
        const outdir = runDir && !reusable ? join(runDir, s.domain) : dist;
        if (!reusable) {
          const buildRes = await buildSite(s, outdir, stackEnv);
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
      if (sites.career) {
        stackEnv.NETWORK_CLOUD_AUTH_SITE_ORIGIN = sites.career.origin;
        setManagedEnv("NETWORK_CLOUD_AUTH_SITE_ORIGIN", sites.career.origin);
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

    await registerStackWebhooks(simMode.url, {
      apiUrl,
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
        mockServicesUrl: simMode.url,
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

    if (withLivingWorld && startTicks) {
      let worldTicksStopped = false;
      let worldTickInFlight: Promise<void> | null = null;
      let worldTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
        if (worldTicksStopped || worldTickInFlight) return;
        worldTickInFlight = fetch(`${simMode.url}/_mock/world/tick`, {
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
      mockUrl: simMode.url,
      r2Endpoint: simMode.r2Endpoint,
      cloudOrigin: simMode.cloudOrigin,
      apiUrl,
      staffUrl,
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
