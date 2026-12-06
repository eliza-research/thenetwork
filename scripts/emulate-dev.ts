#!/usr/bin/env -S node --import=tsx
// One-Command Local Emulation Mode (`pnpm run emulate:dev`).
//
// Boots the ENTIRE application stack locally against a shared dev Postgres (:54339) and
// a single zero-egress loopback Digital Twins gateway (`bootSimulationMode`) with the
// Living External World Engine enabled (`mode: "realtime"`):
//   - MockServicesServer (+ root-mounted R2 & Eliza Cloud + strict TwinFetch + guardNodeHttp)
//   - NetworkService + Platform Public API + MCP + Staff API (Blooio/Twilio/Turnstile/R2/LLM twins)
//   - MarketingServer + PgNetworkCoreBridge + Autopilot Daemon (shared Postgres + auto-webhooks)
//   - Observatory (real mode attached to the same Postgres, Staff API, and MockServicesServer)
//   - Optional 4 app Sites (ntwrk, slop, peon, friends) unless `--no-sites` or `--smoke`
//
// Refuses to start in staging/production environments.
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  judgeLLM,
  RealClock,
  recommenderLLM,
  SimClock,
  type AppId,
  type Clock,
  type LLM,
} from "../packages/core/src/index.ts";
import { serveHttp, type HttpServer } from "../packages/core/src/runtime/http.ts";
import { SQL } from "../packages/core/src/runtime/postgres.ts";
import { spawnProcess } from "../packages/core/src/runtime/process.ts";
import { BlooioAdapter as ProviderBlooioAdapter, BlooioClient } from "../packages/blooio/src/index.ts";
import { applySchema, DEV_PG_URL, devPgUp } from "../packages/db/dev-pg.ts";
import { makeClefRaterFromEnv } from "../packages/engine/src/packs/dating/clef.ts";
import { clefRelayClassifierFromEnv } from "../packages/engine/src/relayClef.ts";
import { modelReviewJudge } from "../packages/engine/src/reviewJudge.ts";
import type { McpHandler } from "../packages/mcp/src/index.ts";
import {
  bootSimulationMode,
  TwinExternalLeakError,
  type SimulationModeRuntime,
} from "../packages/mock-services/src/index.ts";
import { BlooioAdapter } from "../packages/network/service/channel.ts";
import { createServiceMcp } from "../packages/network/service/serve.ts";
import {
  LUMA_WEBHOOK_PATH,
  NetworkService,
  WEBHOOK_PATH,
  WORK_EMAIL_WEBHOOK_PATH,
} from "../packages/network/service/service.ts";
import { DEFAULT_HOST_MAP } from "../packages/platform/src/apps.ts";
import { isProduction } from "../packages/platform/src/env.ts";
import { otpProviderFromEnv } from "../packages/platform/src/otp.ts";
import { photoScreenFromEnv } from "../packages/platform/src/photo-screen.ts";
import { photoStorageFromEnv } from "../packages/platform/src/photos.ts";
import { turnstileFromEnv } from "../packages/platform/src/turnstile.ts";
import { dropDb, migratedDb } from "../packages/platform/test/pg.ts";
import { seedCityLaunch } from "../apps/marketing/src/city-launch-engine.ts";
import { PgNetworkCoreBridge } from "../apps/marketing/src/network-bridge.ts";
import { createMarketingServer } from "../apps/marketing/src/server.ts";
import { PgMarketingStore } from "../apps/marketing/src/store.ts";
import { upsertSeedVenues } from "../apps/observatory/db/seed.ts";
import { createServer as createObservatoryServer, type ObservatoryServer } from "../apps/observatory/src/server.ts";
import { createBackend, ipOf, loadConfig, MAX_PUBLIC_BODY_BYTES, type Logger } from "../deploy/backend/backend.ts";
import { SITES } from "../sites/sites.ts";

const REPO = resolve(import.meta.dirname, "..");
const HOST = "127.0.0.1";

const LLM_ENV_KEYS = [
  "SURPLUS_BASE_URL",
  "SURPLUS_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
  "JUDGE_PROVIDER",
  "JUDGE_MODEL",
  "RECOMMENDER_PROVIDER",
  "RECOMMENDER_MODEL",
] as const;

function buildScopedLlm<T>(env: Record<string, string | undefined>, make: () => T): T {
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

function makeLogger(quiet: boolean): Logger {
  if (quiet) return { info() {}, warn() {}, error() {} };
  const write = (level: string, msg: string, fields: Record<string, unknown> = {}) => {
    if (msg === "http") return;
    const rest = Object.entries(fields)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" ");
    console.log(`[emulate:${level}] ${msg}${rest ? ` ${rest}` : ""}`);
  };
  return {
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
  };
}

export interface EmulateDevOptions {
  readonly smoke?: boolean;
  readonly seed?: number;
  readonly noSites?: boolean;
  readonly mockPort?: number;
  readonly apiPort?: number;
  readonly staffPort?: number;
  readonly marketingPort?: number;
  readonly observatoryPort?: number;
  readonly tickMs?: number;
  readonly timeScale?: number;
  readonly quiet?: boolean;
}

export interface EmulateDevSmokeResult {
  readonly ok: boolean;
  readonly zeroEgressVerified: boolean;
  readonly worldEnabled: boolean;
  readonly totalPeople: number;
  readonly tickOk: boolean;
  readonly backendHealthStatus: number;
  readonly marketingHealthStatus: number;
  readonly observatoryStateStatus: number;
}

export interface EmulateDevHandle {
  readonly mockUrl: string;
  readonly backendOrigin: string;
  readonly staffOrigin: string;
  readonly marketingUrl: string;
  readonly observatoryUrl: string;
  readonly dbUrl: string;
  stop: () => Promise<void>;
}

export async function startEmulateDev(opts: EmulateDevOptions = {}): Promise<{
  handle: EmulateDevHandle;
  smokeResult?: EmulateDevSmokeResult;
}> {
  if (isProduction()) {
    throw new Error("emulate:dev is for local development only (NODE_ENV/PLATFORM_ENV is production)");
  }
  const smoke = opts.smoke === true;
  const seed = opts.seed ?? 1;
  const quiet = opts.quiet ?? smoke;
  const log = makeLogger(quiet);
  const clock: Clock = smoke ? new SimClock(Date.UTC(2026, 9, 5, 14, 0, 0)) : new RealClock();

  await devPgUp();
  let dbUrl = "";
  let dropOnStop = false;
  if (smoke) {
    dbUrl = await migratedDb(`emulate_dev_smoke_${process.pid}_${seed}`);
    dropOnStop = true;
  } else {
    dbUrl = process.env.NETWORK_DATABASE_URL?.trim() || DEV_PG_URL.replace(/\/[^/]*$/, "/emulate_dev");
    if (!/@(localhost|127\.0\.0\.1):54339\//.test(dbUrl)) {
      throw new Error("emulate:dev refuses non-local Postgres (requires localhost:54339)");
    }
    const dbName = new URL(dbUrl).pathname.slice(1);
    if (!/^[a-z_][a-z0-9_]*$/.test(dbName)) {
      throw new Error(`Invalid local database name: ${dbName}`);
    }
    const admin = new SQL(dbUrl.replace(/\/[^/]*$/, "/postgres"));
    try {
      if (!(await admin`select 1 from pg_database where datname = ${dbName}`).length) {
        await admin.unsafe(`create database ${dbName}`);
      }
    } finally {
      await admin.close();
    }
    await applySchema(dbUrl);
  }

  let simMode: SimulationModeRuntime | null = null;
  let mktSql: SQL | null = null;
  let pingSql: SQL | null = null;
  let mktStore: PgMarketingStore | null = null;
  let mktServer: Awaited<ReturnType<typeof createMarketingServer>> | null = null;
  let svc: NetworkService | null = null;
  let mcp: McpHandler | undefined;
  let backend: ReturnType<typeof createBackend> | null = null;
  let pubServer: HttpServer | null = null;
  let staffServer: HttpServer | null = null;
  let observatory: ObservatoryServer | null = null;
  let sitesProc: ReturnType<typeof spawnProcess> | undefined;
  let worldTimer: ReturnType<typeof setInterval> | null = null;

  const stop = async () => {
    if (worldTimer) {
      clearInterval(worldTimer);
      worldTimer = null;
    }
    sitesProc?.kill();
    await observatory?.stop().catch(() => {});
    if (backend && pubServer) {
      await backend.shutdown(staffServer ? [pubServer, staffServer] : [pubServer]).catch(() => {});
    } else {
      await pubServer?.stop(true).catch(() => {});
      await staffServer?.stop(true).catch(() => {});
    }
    await (mcp as unknown as { store?: { close?: () => Promise<void> } } | undefined)?.store?.close?.().catch(() => {});
    await svc?.close().catch(() => {});
    await mktServer?.stop().catch(() => {});
    await mktStore?.close().catch(() => {});
    await simMode?.stop(true).catch(() => {});
    await pingSql?.close().catch(() => {});
    await mktSql?.close().catch(() => {});
    if (dropOnStop && dbUrl) {
      await dropDb(dbUrl).catch(() => {});
    }
  };

  try {
    const proxySecret = process.env.PLATFORM_PROXY_SECRET?.trim() || randomBytes(32).toString("hex");
    const hashKey = process.env.PLATFORM_HASH_KEY?.trim() || "emulate-dev-platform-hash-key-32bytes!";
    const adminToken = "emulate-dev-admin-token-0123456789abcdef";
    const reviewerToken = "emulate-dev-reviewer-token-0123456789abc";
    const safetyToken = "emulate-dev-safety-token-0123456789abcde";
    const mktToken = "emulate-dev-marketing-token-0123456789ab";
    const attribSecret = "emulate-dev-attribution-secret-012345678";

    // 1. Boot unified zero-egress Digital Twins with LivingWorldEngine enabled (realtime mode).
    simMode = await bootSimulationMode({
      hostname: HOST,
      port: smoke ? 0 : (opts.mockPort ?? Number(process.env.MOCK_SERVICES_PORT ?? 4900)),
      seed,
      clock,
      startMs: clock.now(),
      installGlobalFetch: true,
      guardNodeHttp: true,
      rootListeners: true,
      livingWorld: {
        enabled: true,
        mode: "realtime",
        seed,
        startMs: clock.now(),
        timeScale: opts.timeScale ?? 60,
        cities: ["nyc", "sf", "la", "chicago", "miami"],
      },
    });

    const seedRes = await fetch(`${simMode.mock.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: false, profile: "default", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });
    if (!seedRes.ok) {
      throw new Error(`MockServices /_mock/seed failed (${seedRes.status})`);
    }

    mktSql = new SQL({ url: dbUrl, max: 6 });
    pingSql = new SQL({ url: dbUrl, max: 1 });
    await upsertSeedVenues(mktSql);

    // 2. Boot real MarketingServer on shared Postgres + shared MockServicesServer (auto-registers webhooks).
    const mktEnv: Record<string, string> = {
      ...simMode.env,
      NODE_ENV: "development",
      PLATFORM_ENV: "dev",
      MARKETING_ENV: "dev",
      NETWORK_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_TOKEN: mktToken,
      MARKETING_ATTRIBUTION_SECRET: attribSecret,
      MARKETING_ATTRIBUTION_TOKEN: mktToken,
      MARKETING_WEBHOOK_SECRET: attribSecret,
      MARKETING_UNSUBSCRIBE_SECRET: "emulate-dev-unsub-secret-0123456789abcd!",
      MARKETING_MOCK_BASE_URL: simMode.mock.url,
      MOCK_SERVICES_URL: simMode.mock.url,
      RESEND_WEBHOOK_SECRET: "whsec_emulate_dev_resend_webhook_secret",
      SENDGRID_WEBHOOK_SECRET: "emulate-dev-sendgrid-webhook-secret-32b!",
      POSTMARK_WEBHOOK_SECRET: "emulate-dev-postmark-webhook-secret-32b!",
      STRIPE_WEBHOOK_SECRET: "whsec_emulate_dev_stripe_webhook_secret",
      TREMENDOUS_WEBHOOK_SECRET: attribSecret,
      RENTAHUMAN_WEBHOOK_SECRET: attribSecret,
      DUB_WEBHOOK_SECRET: attribSecret,
      LUMA_WEBHOOK_SECRET: simMode.env.LUMA_WEBHOOK_SECRET!,
      ELEVENLABS_API_KEY: "sim-elevenlabs-api-key",
      HEDRA_API_KEY: "sim-hedra-api-key",
      RUNWAY_API_KEY: "sim-runway-api-key",
      HEYGEN_API_KEY: "sim-heygen-api-key",
      PRINTFUL_API_KEY: "sim-printful-api-key",
    };

    mktStore = new PgMarketingStore(mktSql, { clock, hashKey });
    const bridge = new PgNetworkCoreBridge({ sql: mktSql, clock, env: mktEnv });
    const existingCampaigns = await mktStore.listCampaigns({ limit: 1 });
    if (existingCampaigns.length === 0) {
      await seedCityLaunch(mktStore, "nyc");
    }

    mktServer = await createMarketingServer({
      store: mktStore,
      clock,
      port: smoke ? 0 : (opts.marketingPort ?? Number(process.env.MARKETING_PORT ?? 4788)),
      hostname: HOST,
      token: mktToken,
      bridge,
      env: mktEnv,
    });

    // 3. Boot real NetworkService + Platform + MCP pointed strictly at loopback twins.
    const apiPort = smoke ? 0 : (opts.apiPort ?? Number(process.env.PLATFORM_API_PORT ?? 8790));
    const staffPort = smoke ? 0 : (opts.staffPort ?? Number(process.env.NETWORK_SERVICE_PORT ?? 4848));
    const netEnv: Record<string, string | undefined> = {
      ...simMode.env,
      NODE_ENV: "development",
      PLATFORM_ENV: "dev",
      NETWORK_ENV: "dev",
      MARKETING_ENV: "dev",
      PLATFORM_PROXY_SECRET: proxySecret,
      PLATFORM_HASH_KEY: hashKey,
      NETWORK_CHANNEL: "blooio",
      OTP_PROVIDER: "twilio",
      PHOTO_STORAGE: "r2",
      NETWORK_EXTERNAL_FALLBACK: "1",
      NETWORK_EXTERNAL_FALLBACK_LIVE: "1",
      NETWORK_CLOUD_AUTH_MODE: "staging-local",
      NETWORK_CLOUD_AUTH_SITE_ORIGIN: "http://127.0.0.1:5103",
      JUDGE_PROVIDER: "surplus",
      JUDGE_MODEL: "gpt-6-luna",
      RECOMMENDER_PROVIDER: "surplus",
      RECOMMENDER_MODEL: "gpt-6-luna",
      MARKETING_ATTRIBUTION_URL: `${mktServer.url}/api/webhooks/network-attribution`,
      MARKETING_ATTRIBUTION_SECRET: attribSecret,
      MARKETING_ATTRIBUTION_TOKEN: mktToken,
      WORK_EMAIL_WEBHOOK_SECRET: simMode.env.WORK_EMAIL_WEBHOOK_SECRET!,
    };

    const twinJudgeLlm: LLM = buildScopedLlm(netEnv, () => judgeLLM({ retryBaseMs: 5, maxRetries: 1 }));
    const twinEngineLlm: LLM = buildScopedLlm(netEnv, () => recommenderLLM({ retryBaseMs: 5, maxRetries: 1 }));
    const reviewJudge = modelReviewJudge(twinJudgeLlm, "gpt-6-luna");
    const photoStorage = photoStorageFromEnv(netEnv);
    if (!photoStorage) throw new Error("R2PhotoStorage failed to initialize from Simulation Mode env");
    const photoRater = makeClefRaterFromEnv(netEnv);
    const photoScreen = photoScreenFromEnv(netEnv);
    const relayClassifier = clefRelayClassifierFromEnv(netEnv);
    const turnstile = turnstileFromEnv(netEnv);
    const otpProvider = otpProviderFromEnv(netEnv);
    const blooioLine = simMode.env.BLOOIO_FROM!;
    const blooioWebhookSecret = simMode.env.BLOOIO_WEBHOOK_SECRET!;

    const hostMap: Record<string, AppId> = {
      ...DEFAULT_HOST_MAP,
      "127.0.0.1:5101": "ntwrk",
      "127.0.0.1:5102": "slop",
      "127.0.0.1:5103": "peon",
      "127.0.0.1:5104": "friends",
    };

    svc = await NetworkService.fromDatabase({
      url: dbUrl,
      clock,
      env: netEnv,
      instance: `emulate-dev-${seed}`,
      tokens: `admin:${adminToken},reviewer:${reviewerToken},safety:${safetyToken}`,
      webhookSecret: blooioWebhookSecret,
      lumaWebhookSecret: simMode.env.LUMA_WEBHOOK_SECRET,
      network: { seed },
      devMatching: ["ntwrk:nyc", "slop:nyc", "peon:nyc", "friends:nyc"],
      log: (s) => log.info(s),
      reviewJudge,
      engineJudge: twinEngineLlm,
      photoStorage,
      photoRater,
      photoScreen,
      relayClassifier,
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
        new BlooioAdapter({
          clock,
          provider: new ProviderBlooioAdapter(
            new BlooioClient({ apiKey: simMode!.env.BLOOIO_API_KEY!, env: netEnv }),
            blooioLine,
          ),
          from: blooioLine,
          app: rt.app.id,
          city: rt.city,
          env: netEnv,
          log: (s) => log.info(s),
        }),
    });
    await svc.start();

    const devOrigins = Object.fromEntries(SITES.map((s) => [s.app, `http://${HOST}:${s.port}`]));
    mcp = await createServiceMcp(svc, {
      env: netEnv,
      databaseUrl: dbUrl,
      proxySecret,
      devOrigins,
      log: (s) => log.info(s),
      now: () => clock.now(),
    });

    const config = loadConfig({
      ...netEnv,
      DATABASE_URL: dbUrl,
      PORT: String(apiPort),
      STAFF_PORT: String(staffPort),
      BACKEND_STAFF: "off",
      MIGRATE_ON_BOOT: "0",
      TICK_MS: "60000",
    });

    backend = createBackend({
      svc,
      config,
      log,
      ping: async () => {
        const [r] = await pingSql!<{ ok: number }[]>`select 1 as ok`;
        return r?.ok === 1;
      },
      now: () => clock.now(),
      mcp: mcp && ((req) => mcp!.fetch(req)),
    });

    pubServer = await serveHttp({
      hostname: HOST,
      port: apiPort,
      fetch: (req, s) => backend!.publicFetch(req, s),
      maxRequestBodySize: MAX_PUBLIC_BODY_BYTES,
    });
    const backendOrigin = `http://${HOST}:${pubServer.port}`;

    staffServer = await serveHttp({
      hostname: HOST,
      port: staffPort,
      fetch: (req) => svc!.fetch(req),
      maxRequestBodySize: 256 * 1024,
    });
    const staffOrigin = `http://${HOST}:${staffServer.port}`;

    // Register Backend webhook targets on shared MockServicesServer (Marketing auto-registered on boot).
    const backendWebhookTargets = [
      { id: "wh-net-blooio", service: "blooio", url: `${backendOrigin}${WEBHOOK_PATH}`, secret: blooioWebhookSecret },
      { id: "wh-net-luma", service: "luma", url: `${backendOrigin}${LUMA_WEBHOOK_PATH}`, secret: simMode.env.LUMA_WEBHOOK_SECRET! },
      { id: "wh-net-work-comms", service: "work_comms", url: `${backendOrigin}${WORK_EMAIL_WEBHOOK_PATH}`, secret: simMode.env.WORK_EMAIL_WEBHOOK_SECRET! },
    ];
    await Promise.all(
      backendWebhookTargets.map((reg) =>
        fetch(`${simMode!.mock.url}/_mock/webhooks/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...reg, events: ["*"], active: true }),
        }),
      ),
    );

    // 4. Boot Observatory in real mode against the same Postgres, Staff API, and MockServicesServer.
    observatory = await createObservatoryServer({
      port: smoke ? 0 : (opts.observatoryPort ?? Number(process.env.OBSERVATORY_PORT ?? 4747)),
      hostname: HOST,
      mode: "real",
      token: adminToken,
      clock,
      mockServicesUrl: simMode.mock.url,
      real: {
        url: dbUrl,
        service: { url: staffOrigin, token: adminToken },
      },
    });

    const handle: EmulateDevHandle = {
      mockUrl: simMode.mock.url,
      backendOrigin,
      staffOrigin,
      marketingUrl: mktServer.url,
      observatoryUrl: observatory.openUrl,
      dbUrl,
      stop,
    };

    if (smoke) {
      // Verify strict zero-egress firewall blocks unmapped external internet hosts.
      let zeroEgressVerified = false;
      try {
        await fetch("https://unmapped-emulate-smoke.invalid/probe");
      } catch (err) {
        zeroEgressVerified = err instanceof TwinExternalLeakError;
      }

      const [healthRes, mktHealthRes, worldStatusRes, obsStateRes] = await Promise.all([
        fetch(`${backendOrigin}/healthz`),
        fetch(`${mktServer.url}/healthz`, {
          headers: { authorization: `Bearer ${mktToken}` },
        }),
        fetch(`${simMode.mock.url}/_mock/world/status`),
        fetch(`${observatory.url}/api/state`, {
          headers: { authorization: `Bearer ${adminToken}` },
        }),
      ]);
      const worldStatus = (await worldStatusRes.json()) as { enabled?: boolean; totalPeople?: number };
      const tickRes = await fetch(`${simMode.mock.url}/_mock/world/tick`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ advanceMs: 60_000 }),
      });
      const tickJson = (await tickRes.json()) as { ok?: boolean };

      const smokeResult: EmulateDevSmokeResult = {
        ok:
          zeroEgressVerified &&
          healthRes.status === 200 &&
          mktHealthRes.status === 200 &&
          obsStateRes.status === 200 &&
          worldStatus.enabled === true &&
          (worldStatus.totalPeople ?? 0) >= 100 &&
          tickRes.status === 200 &&
          tickJson.ok === true,
        zeroEgressVerified,
        worldEnabled: worldStatus.enabled === true,
        totalPeople: worldStatus.totalPeople ?? 0,
        tickOk: tickRes.status === 200 && tickJson.ok === true,
        backendHealthStatus: healthRes.status,
        marketingHealthStatus: mktHealthRes.status,
        observatoryStateStatus: obsStateRes.status,
      };
      await stop();
      return { handle, smokeResult };
    }

    // Interactive realtime mode: start backend ticks, marketing daemon, living world ticker, and sites.
    void backend.startTicks();
    mktServer.daemon.start();

    const tickIntervalMs = Math.max(500, opts.tickMs ?? 2_000);
    const scale = opts.timeScale ?? 60;
    worldTimer = setInterval(() => {
      void fetch(`${simMode!.mock.url}/_mock/world/tick`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ advanceMs: tickIntervalMs * scale }),
      }).catch(() => {});
    }, tickIntervalMs);
    worldTimer.unref?.();

    if (!opts.noSites) {
      sitesProc = spawnProcess([process.execPath, "--import", "tsx", "scripts/sites-dev.ts"], {
        cwd: REPO,
        stdout: "inherit",
        stderr: "inherit",
        env: {
          ...process.env,
          PLATFORM_ENV: "dev",
          PLATFORM_PROXY_SECRET: proxySecret,
          PLATFORM_API_ORIGIN: backendOrigin,
          TURNSTILE_SITE_KEY: simMode.env.TURNSTILE_SITE_KEY!,
          TURNSTILE_SCRIPT_URL: simMode.env.TURNSTILE_SCRIPT_URL!,
          TELEMETRY_SINK_URL: simMode.env.TELEMETRY_SINK_URL!,
        },
      });
    }

    if (!quiet) {
      console.log(
        [
          "",
          "emulate:dev is up (Local Emulation Mode — Living External World ON, strict zero-egress)",
          `  mock-services  ${simMode.mock.url}  (control: ${simMode.mock.url}/_mock/world/status)`,
          `  backend        ${backendOrigin}  (/api/*, /mcp, /oauth/*, /webhooks/*, /healthz)`,
          `  staff API      ${staffOrigin}`,
          `  marketing      ${mktServer.url}`,
          `  observatory    ${observatory.openUrl}`,
          ...(sitesProc ? SITES.map((s) => `  ${s.domain.padEnd(14)} http://${HOST}:${s.port}`) : []),
          "",
        ].join("\n"),
      );
    }

    return { handle };
  } catch (err) {
    await stop();
    throw err;
  }
}

const isDirectEntry =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const rawArgs = process.argv.slice(2);
  const cliArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { values } = parseArgs({
    args: cliArgs,
    options: {
      smoke: { type: "boolean", default: false },
      seed: { type: "string", default: process.env.MOCK_SERVICES_SEED ?? "1" },
      "mock-port": { type: "string", default: process.env.MOCK_SERVICES_PORT ?? "4999" },
      "api-port": { type: "string", default: process.env.PLATFORM_API_PORT ?? "8790" },
      "staff-port": { type: "string", default: process.env.NETWORK_SERVICE_PORT ?? "4848" },
      "marketing-port": { type: "string", default: process.env.MARKETING_PORT ?? "4949" },
      "observatory-port": { type: "string", default: process.env.OBSERVATORY_PORT ?? "4747" },
      "no-sites": { type: "boolean", default: false },
      "no-marketing": { type: "boolean", default: false },
      "no-observatory": { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      "tick-ms": { type: "string", default: "2000" },
      "time-scale": { type: "string", default: "60" },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(`Usage: pnpm run emulate:dev [options]  (alias: pnpm run dev:emulate)
  --smoke               Boot full stack, run 1 live LivingWorldEngine tick, verify 0 egress, shut down
  --seed N              Deterministic world seed (default: 1)
  --mock-port N         Shared MockServicesServer port (default: 4999)
  --api-port N          Platform public API / MCP port (default: 8790)
  --staff-port N        Network Service staff API port (default: 4848)
  --marketing-port N    Marketing Engine port (default: 4949)
  --observatory-port N  Observatory port (default: 4747)
  --no-sites            Skip spawning the four local site servers
  --no-marketing        Skip the Marketing Engine (interactive mode)
  --no-observatory      Skip the Observatory (interactive mode)
  --verbose             Log every HTTP request (interactive mode)
  --tick-ms N           Realtime Living World tick interval in ms (default: 2000)
  --time-scale N        Simulated-ms per real-ms scale factor (default: 60)
  --help                Show this help text`);
    process.exit(0);
  }

  const seed = Number.parseInt(values.seed ?? "1", 10) || 1;
  const tickMs = Number.parseInt(values["tick-ms"] ?? "2000", 10) || 2000;
  const timeScale = Number.parseInt(values["time-scale"] ?? "60", 10) || 60;

  if (values.smoke) {
    const { smokeResult } = await startEmulateDev({
      smoke: true,
      seed,
      noSites: Boolean(values["no-sites"]),
      tickMs,
      timeScale,
    });
    console.log(JSON.stringify(smokeResult, null, 2));
    process.exit(smokeResult?.ok ? 0 : 1);
  }

  const { bootEmulateStack } = await import("./lib/emulate-stack.ts");
  const stack = await bootEmulateStack({
    ephemeral: false,
    seed,
    mockPort: Number(values["mock-port"] ?? 4999),
    apiPort: Number(values["api-port"] ?? 8790),
    staffPort: Number(values["staff-port"] ?? 4848),
    marketingPort: Number(values["marketing-port"] ?? 4949),
    observatoryPort: Number(values["observatory-port"] ?? 4747),
    withSites: !values["no-sites"],
    withMarketing: !values["no-marketing"],
    withObservatory: !values["no-observatory"],
    verbose: Boolean(values.verbose),
  });

  const siteLines = Object.values(stack.sites).map(
    (s) => `  ${s.domain.padEnd(13)} ${s.origin}   MCP: ${s.origin}/mcp`,
  );
  console.log(
    [
      "",
      "dev:emulate is up (zero external egress, zero live API keys)",
      `  mock services ${stack.mockUrl}  (citizens: /__control/citizens, living-world: /_mock/world/status, health: /_mock/health)`,
      `  platform API  ${stack.apiUrl}  (/api/*, /webhooks/*, /mcp, /oauth/*, /healthz)`,
      `  staff API     ${stack.staffUrl}  (Authorization: Bearer ${stack.tokens.admin})`,
      ...(stack.marketingUrl ? [`  marketing     ${stack.marketingUrl}/#token=${encodeURIComponent(stack.tokens.marketing)}`] : []),
      ...(stack.observatoryOpenUrl ? [`  observatory   ${stack.observatoryOpenUrl}`] : []),
      ...siteLines,
      "",
    ].join("\n"),
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await stack.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
