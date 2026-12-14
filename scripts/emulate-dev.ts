#!/usr/bin/env -S node --import=tsx
// One-Command Local Emulation Mode (`pnpm run emulate:dev`).
//
// Boots the ENTIRE application stack locally against a shared dev Postgres (:54339 or OBSERVATORY_PG_PORT) and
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
import { configureTwilioVerify } from "../packages/mock-services/src/services/twilio.ts";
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
import {
  assertLocalDevPostgresUrl,
  bootEmulateStack,
  EMULATE_DEFAULT_PORTS,
  EMULATE_DEFAULT_TICK_MS,
  EMULATE_DEFAULT_TIME_SCALE,
  parseEmulatePort,
} from "./lib/emulate-stack.ts";

const REPO = resolve(import.meta.dirname, "..");
const HOST = "127.0.0.1";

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
  readonly noWorld?: boolean;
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

  let dbUrl = "";
  let dropOnStop = false;
  if (smoke) {
    await devPgUp();
    dbUrl = await migratedDb(`emulate_dev_smoke_${process.pid}_${seed}`);
    dropOnStop = true;
  } else {
    dbUrl = process.env.NETWORK_DATABASE_URL?.trim() || DEV_PG_URL.replace(/\/[^/]*$/, "/emulate_dev");
    const parsedDbUrl = assertLocalDevPostgresUrl(dbUrl);
    await devPgUp();
    const dbName = parsedDbUrl.pathname.slice(1);
    const adminUrl = new URL(parsedDbUrl.href);
    adminUrl.pathname = "/postgres";
    const admin = new SQL(adminUrl.href);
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
  let worldTicksStopped = false;
  let worldTickInFlight: Promise<void> | null = null;
  let worldTimer: ReturnType<typeof setInterval> | null = null;

  const stop = async () => {
    worldTicksStopped = true;
    if (worldTimer) {
      clearInterval(worldTimer);
      worldTimer = null;
    }
    if (worldTickInFlight) {
      await worldTickInFlight.catch(() => {});
    }
    await mktServer?.daemon.stop().catch(() => {});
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

    // 1. Boot unified zero-egress Digital Twins with LivingWorldEngine enabled (realtime mode unless --no-world).
    const withLivingWorld = opts.noWorld !== true;
    const scale = Math.max(
      1,
      typeof opts.timeScale === "number" && Number.isFinite(opts.timeScale)
        ? Math.round(opts.timeScale)
        : EMULATE_DEFAULT_TIME_SCALE,
    );
    simMode = await bootSimulationMode({
      hostname: HOST,
      port: smoke ? 0 : (opts.mockPort ?? parseEmulatePort(process.env.MOCK_SERVICES_PORT, EMULATE_DEFAULT_PORTS.mock)),
      seed,
      clock,
      startMs: clock.now(),
      installGlobalFetch: true,
      guardNodeHttp: true,
      rootListeners: true,
      livingWorld: withLivingWorld
        ? {
            enabled: true,
            mode: "realtime",
            seed,
            startMs: clock.now(),
            timeScale: scale,
            cities: ["nyc", "sf", "la", "chicago", "miami"],
          }
        : { enabled: false },
    });

    const twilioVerifyTtlMs = Math.max(10 * 60_000, Math.round(10 * 60_000 * (withLivingWorld && !smoke ? scale : 1)));
    configureTwilioVerify(simMode.mock.registry.session("default"), { verifyTtlMs: twilioVerifyTtlMs });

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
      port: smoke ? 0 : (opts.marketingPort ?? parseEmulatePort(process.env.MARKETING_PORT, EMULATE_DEFAULT_PORTS.marketing)),
      hostname: HOST,
      token: mktToken,
      bridge,
      env: mktEnv,
    });

    // 3. Boot real NetworkService + Platform + MCP pointed strictly at loopback twins.
    const apiPort = smoke ? 0 : (opts.apiPort ?? parseEmulatePort(process.env.PLATFORM_API_PORT, EMULATE_DEFAULT_PORTS.api));
    const staffPort = smoke ? 0 : (opts.staffPort ?? parseEmulatePort(process.env.NETWORK_SERVICE_PORT, EMULATE_DEFAULT_PORTS.staff));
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
      NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1",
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

    const twinJudgeLlm: LLM = judgeLLM({ env: netEnv, retryBaseMs: 5, maxRetries: 1 });
    const twinEngineLlm: LLM = recommenderLLM({ env: netEnv, retryBaseMs: 5, maxRetries: 1 });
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
      port: smoke ? 0 : (opts.observatoryPort ?? parseEmulatePort(process.env.OBSERVATORY_PORT, EMULATE_DEFAULT_PORTS.observatory)),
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

    const tickIntervalMs = Math.max(
      50,
      typeof opts.tickMs === "number" && Number.isFinite(opts.tickMs) ? Math.round(opts.tickMs) : EMULATE_DEFAULT_TICK_MS,
    );
    if (withLivingWorld) {
      worldTimer = setInterval(() => {
        if (worldTicksStopped || worldTickInFlight) return;
        worldTickInFlight = fetch(`${simMode!.mock.url}/_mock/world/tick`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ advanceMs: tickIntervalMs * scale }),
        })
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            worldTickInFlight = null;
          });
      }, tickIntervalMs);
      worldTimer.unref?.();
    }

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

export interface EmulateDevCliConfig {
  readonly smoke: boolean;
  readonly seed: number;
  readonly mockPort: number;
  readonly apiPort: number;
  readonly staffPort: number;
  readonly marketingPort: number;
  readonly observatoryPort: number;
  readonly noSites: boolean;
  readonly noMarketing: boolean;
  readonly noObservatory: boolean;
  readonly noWorld: boolean;
  readonly verbose: boolean;
  readonly tickMs: number;
  readonly timeScale: number;
  readonly help: boolean;
}

export function parseEmulateDevCliArgs(
  rawArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): EmulateDevCliConfig {
  const cliArgs = rawArgs[0] === "--" ? [...rawArgs.slice(1)] : [...rawArgs];
  const { values } = parseArgs({
    args: cliArgs,
    options: {
      smoke: { type: "boolean", default: false },
      seed: { type: "string", default: env.MOCK_SERVICES_SEED?.trim() || "1" },
      "mock-port": {
        type: "string",
        default: String(parseEmulatePort(env.MOCK_SERVICES_PORT, EMULATE_DEFAULT_PORTS.mock)),
      },
      "api-port": {
        type: "string",
        default: String(parseEmulatePort(env.PLATFORM_API_PORT, EMULATE_DEFAULT_PORTS.api)),
      },
      "staff-port": {
        type: "string",
        default: String(parseEmulatePort(env.NETWORK_SERVICE_PORT, EMULATE_DEFAULT_PORTS.staff)),
      },
      "marketing-port": {
        type: "string",
        default: String(parseEmulatePort(env.MARKETING_PORT, EMULATE_DEFAULT_PORTS.marketing)),
      },
      "observatory-port": {
        type: "string",
        default: String(parseEmulatePort(env.OBSERVATORY_PORT, EMULATE_DEFAULT_PORTS.observatory)),
      },
      "no-sites": { type: "boolean", default: false },
      "no-marketing": { type: "boolean", default: false },
      "no-observatory": { type: "boolean", default: false },
      "no-world": { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      "tick-ms": { type: "string", default: String(EMULATE_DEFAULT_TICK_MS) },
      "time-scale": { type: "string", default: String(EMULATE_DEFAULT_TIME_SCALE) },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const count = (raw: string | undefined) => {
    const trimmed = raw?.trim() ?? "";
    return /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  };
  const seedRaw = count(values.seed ?? "1");
  const tickMsRaw = count(values["tick-ms"] ?? String(EMULATE_DEFAULT_TICK_MS));
  const timeScaleRaw = count(values["time-scale"] ?? String(EMULATE_DEFAULT_TIME_SCALE));

  return {
    smoke: Boolean(values.smoke),
    seed: Number.isFinite(seedRaw) && seedRaw > 0 ? seedRaw : 1,
    mockPort: parseEmulatePort(values["mock-port"], EMULATE_DEFAULT_PORTS.mock),
    apiPort: parseEmulatePort(values["api-port"], EMULATE_DEFAULT_PORTS.api),
    staffPort: parseEmulatePort(values["staff-port"], EMULATE_DEFAULT_PORTS.staff),
    marketingPort: parseEmulatePort(values["marketing-port"], EMULATE_DEFAULT_PORTS.marketing),
    observatoryPort: parseEmulatePort(values["observatory-port"], EMULATE_DEFAULT_PORTS.observatory),
    noSites: Boolean(values["no-sites"]),
    noMarketing: Boolean(values["no-marketing"]),
    noObservatory: Boolean(values["no-observatory"]),
    noWorld: Boolean(values["no-world"]),
    verbose: Boolean(values.verbose),
    tickMs: Number.isFinite(tickMsRaw) && tickMsRaw > 0 ? Math.max(50, tickMsRaw) : EMULATE_DEFAULT_TICK_MS,
    timeScale: Number.isFinite(timeScaleRaw) && timeScaleRaw > 0 ? Math.max(1, timeScaleRaw) : EMULATE_DEFAULT_TIME_SCALE,
    help: Boolean(values.help),
  };
}

const isDirectEntry =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const cli = parseEmulateDevCliArgs(process.argv.slice(2), process.env);

  if (cli.help) {
    console.log(`Usage: pnpm run emulate:dev [options]  (alias: pnpm run dev:emulate)
  --smoke               Boot full stack, run 1 live LivingWorldEngine tick, verify 0 egress, shut down
  --seed N              Deterministic world seed (default: 1)
  --mock-port N         Shared MockServicesServer port (default: ${EMULATE_DEFAULT_PORTS.mock})
  --api-port N          Platform public API / MCP port (default: ${EMULATE_DEFAULT_PORTS.api})
  --staff-port N        Network Service staff API port (default: ${EMULATE_DEFAULT_PORTS.staff})
  --marketing-port N    Marketing Engine port (default: ${EMULATE_DEFAULT_PORTS.marketing})
  --observatory-port N  Observatory port (default: ${EMULATE_DEFAULT_PORTS.observatory})
  --no-sites            Skip spawning the four local site servers
  --no-marketing        Skip the Marketing Engine (interactive mode)
  --no-observatory      Skip the Observatory (interactive mode)
  --no-world            Disable the Living External World engine and world ticker (interactive mode)
  --verbose             Log every HTTP request (interactive mode)
  --tick-ms N           Realtime Living World tick interval in ms (default: ${EMULATE_DEFAULT_TICK_MS})
  --time-scale N        Simulated-ms per real-ms scale factor (default: ${EMULATE_DEFAULT_TIME_SCALE})
  --help                Show this help text`);
    process.exit(0);
  }

  if (cli.smoke) {
    const { smokeResult } = await startEmulateDev({
      smoke: true,
      seed: cli.seed,
      noSites: cli.noSites,
      noWorld: cli.noWorld,
      tickMs: cli.tickMs,
      timeScale: cli.timeScale,
    });
    console.log(JSON.stringify(smokeResult, null, 2));
    process.exit(smokeResult?.ok ? 0 : 1);
  }

  const stack = await bootEmulateStack({
    ephemeral: false,
    seed: cli.seed,
    mockPort: cli.mockPort,
    apiPort: cli.apiPort,
    staffPort: cli.staffPort,
    marketingPort: cli.marketingPort,
    observatoryPort: cli.observatoryPort,
    withSites: !cli.noSites,
    withMarketing: !cli.noMarketing,
    withObservatory: !cli.noObservatory,
    withLivingWorld: !cli.noWorld,
    tickMs: cli.tickMs,
    timeScale: cli.timeScale,
    verbose: cli.verbose,
  });

  const siteLines = Object.values(stack.sites).map(
    (s) => `  ${s.domain.padEnd(13)} ${s.origin}   MCP: ${s.origin}/mcp`,
  );
  const worldSummary = stack.livingWorldEnabled
    ? `Living World ON (tick=${stack.tickMs}ms, scale=${stack.timeScale}x)`
    : "Living World OFF (--no-world)";
  const daemonSummary = stack.marketing?.daemon.getStatus().running ? "marketing daemon ON" : "marketing daemon OFF";
  console.log(
    [
      "",
      `dev:emulate is up (${worldSummary}, ${daemonSummary}, zero external egress, zero live API keys)`,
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
    try {
      await stack.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
