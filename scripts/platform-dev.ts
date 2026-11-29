#!/usr/bin/env -S node --import=tsx
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { RealClock } from "../packages/core/src/clock.ts";
import { serveHttp } from "../packages/core/src/runtime/http.ts";
import { SQL } from "../packages/core/src/runtime/postgres.ts";
import { spawnProcess } from "../packages/core/src/runtime/process.ts";
import { createBackend, ipOf, loadConfig, MAX_PUBLIC_BODY_BYTES, type Logger } from "../deploy/backend/backend.ts";
import { catalogMetrics, createOps, lineMetrics, PgAlertStore, runtimeProbe } from "../deploy/backend/ops.ts";
import { applySchema, DEV_PG_URL, devPgUp } from "../packages/db/dev-pg.ts";
import { simulatedRelayClassifier } from "../packages/engine/src/relay.ts";
import { createServiceMcp } from "../packages/network/service/serve.ts";
import { NetworkService } from "../packages/network/service/service.ts";
import { createTrajectorySystem } from "../packages/network/service/trajectory.ts";
import { turnWatchMetrics } from "../packages/network/service/turn-watch.ts";
import { APP_IDS, isAppId, type AppId } from "../packages/platform/src/apps.ts";
import { isProduction } from "../packages/platform/src/env.ts";
import { DevConsoleProvider } from "../packages/platform/src/otp.ts";
import { photoRaterFromEnv } from "../packages/platform/src/photos.ts";
import { SITES } from "../sites/sites.ts";

const REPO = resolve(import.meta.dirname, "..");
const HOST = "127.0.0.1";

const TELEMETRY_EVENT_MAP: Record<string, string> = {
  site_visit: "site_visit",
  page_view: "site_visit",
  link_click: "link_click",
  qr_scan: "qr_scan",
  cta_copy_prompt: "cta_copy_prompt",
  agent_handoff: "cta_copy_prompt",
  cta_open_sms: "cta_open_sms",
  cta_open_join: "cta_open_join",
  cta_click: "cta_open_join",
  cta_triggered: "cta_open_join",
  join_started: "cta_open_join",
  signup_started: "cta_open_join",
  join_completed: "cta_open_join",
  signup_verified: "cta_open_join",
  oauth_start: "oauth_start",
  join_underage_declined: "join_underage_declined",
};

const VALID_DEVICE_CLASSES = new Set(["mobile_ios", "mobile_android", "desktop", "bot", "unknown"]);

function loadDotEnv(): void {
  const loader = (process as unknown as { loadEnvFile?: (path?: string) => void }).loadEnvFile;
  if (!loader) return;
  try {
    loader(resolve(REPO, ".env"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

function devLogger(verbose: boolean): Logger {
  const line = (level: string, msg: string, f: Record<string, unknown> = {}) => {
    if (msg === "http" && !verbose) return;
    const rest = Object.entries(f).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ");
    console.log(`${level === "info" ? "" : `${level}: `}${msg}${rest ? ` ${rest}` : ""}`);
  };
  return { info: (m, f) => line("info", m, f), warn: (m, f) => line("warn", m, f), error: (m, f) => line("error", m, f) };
}

function inferDeviceClass(raw: unknown, ua: string): string {
  if (typeof raw === "string" && VALID_DEVICE_CLASSES.has(raw)) return raw;
  if (/bot|crawler|spider|curl|wget/i.test(ua)) return "bot";
  if (/iphone|ipad|ipod/i.test(ua)) return "mobile_ios";
  if (/android/i.test(ua)) return "mobile_android";
  if (/mozilla|chrome|safari|firefox|edg/i.test(ua)) return "desktop";
  return "unknown";
}

function createDevTelemetrySink(sql: SQL, log: Logger): (req: Request) => Promise<Response> {
  const clip = (v: unknown, max = 128): string | null => {
    if (typeof v !== "string") return null;
    const s = v.trim();
    return s ? s.slice(0, max) : null;
  };
  return async (req: Request): Promise<Response> => {
    let payload: Record<string, unknown>;
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const rawApp = typeof payload.app === "string" ? payload.app
      : typeof payload.app_id === "string" ? payload.app_id
      : typeof payload.appId === "string" ? payload.appId
      : "ntwrk";
    const appId: AppId = isAppId(rawApp) ? rawApp : "ntwrk";
    const rawEvent = typeof payload.event === "string" ? payload.event
      : typeof payload.event_type === "string" ? payload.event_type
      : typeof payload.eventType === "string" ? payload.eventType
      : "site_visit";
    const eventType = TELEMETRY_EVENT_MAP[rawEvent] ?? "site_visit";
    const path = clip(payload.path ?? payload.landingPath ?? payload.landing_path, 256) ?? "/";
    const deviceClass = inferDeviceClass(payload.device_class ?? payload.deviceClass, req.headers.get("user-agent") ?? "");
    const occurredAt = typeof payload.at === "number" && Number.isFinite(payload.at)
      ? new Date(payload.at)
      : typeof payload.occurredAt === "string" && !Number.isNaN(Date.parse(payload.occurredAt))
        ? new Date(payload.occurredAt)
        : new Date();
    try {
      await sql`insert into analytics.site_events (
          app_id, city_bucket, event_type, path, referrer_domain,
          utm_source, utm_medium, utm_campaign, utm_content,
          qr_code, mc_code, desire_lane, device_class, visit_bucket_hash, occurred_at
        ) values (
          ${appId},
          ${clip(payload.city_bucket ?? payload.cityBucket ?? payload.city, 64) ?? "unknown"},
          ${eventType},
          ${path},
          ${clip(payload.referrer_domain ?? payload.referrerDomain ?? payload.referrer_host ?? payload.referrerHost)},
          ${clip(payload.utm_source ?? payload.utmSource)},
          ${clip(payload.utm_medium ?? payload.utmMedium)},
          ${clip(payload.utm_campaign ?? payload.utmCampaign)},
          ${clip(payload.utm_content ?? payload.utmContent)},
          ${clip(payload.qr_code ?? payload.qrCode ?? payload.qrBatch ?? payload.qr)},
          ${clip(payload.mc_code ?? payload.mcCode)},
          ${clip(payload.desire_lane ?? payload.desireLane)},
          ${deviceClass},
          ${clip(payload.visit_bucket_hash ?? payload.visitBucketHash)},
          ${occurredAt}
        )`;
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    } catch (err) {
      log.warn("dev telemetry sink insert failed", { error: (err as Error).message });
      return Response.json({ ok: false, error: "telemetry_insert_failed" }, { status: 500 });
    }
  };
}

async function main() {
  loadDotEnv();
  if (isProduction()) throw new Error("platform:dev is for local development only (NODE_ENV/PLATFORM_ENV is production)");
  process.env.PLATFORM_ENV ??= "dev";
  process.env.PHOTO_STORAGE ??= "local";
  if (process.env.PLATFORM_ENV !== "dev") throw new Error(`platform:dev needs PLATFORM_ENV=dev (got ${process.env.PLATFORM_ENV})`);
  if (process.env.NETWORK_CHANNEL) console.warn("NETWORK_CHANNEL is set: ignored here, platform:dev never sends (dry-run adapter)");
  delete process.env.NETWORK_CHANNEL;
  if (process.env.PLATFORM_DEV_LIVE_LLM === undefined && (process.env.SURPLUS_API_KEY || process.env.OPENAI_API_KEY)) {
    process.env.PLATFORM_DEV_LIVE_LLM = "1";
  }
  const url = process.env.NETWORK_DATABASE_URL ?? DEV_PG_URL;
  if (!/@(localhost|127\.0\.0\.1):54339\//.test(url)) throw new Error(`platform:dev uses the local dev Postgres on port 54339 only, not ${url.replace(/\/\/[^@]*@/, "//")}`);
  await devPgUp();
  const db = new URL(url).pathname.slice(1);
  if (!/^[a-z_][a-z0-9_]*$/.test(db)) throw new Error(`bad database name ${db}`);
  const admin = new SQL(url.replace(/\/[^/]*$/, "/postgres"));
  if (!(await admin`select 1 from pg_database where datname = ${db}`).length) await admin.unsafe(`create database ${db}`);
  await admin.close();
  await applySchema(url);
  console.log(`database ${url} migrated`);

  process.env.PLATFORM_PROXY_SECRET ||= randomBytes(32).toString("hex");
  const generatedTurnSecret = !process.env.SERVICE_TURN_SECRET;
  process.env.SERVICE_TURN_SECRET ||= randomBytes(32).toString("hex");
  process.env.OPS_METRICS_TOKEN ||= "dev-ops-metrics";
  const apiPort = Number(process.env.PLATFORM_API_PORT ?? 8790);
  const staffPort = Number(process.env.NETWORK_SERVICE_PORT ?? 4848);
  const verbose = process.argv.includes("--verbose");
  const log = devLogger(verbose);
  const config = loadConfig({ ...process.env, DATABASE_URL: url, PORT: String(apiPort), STAFF_PORT: String(staffPort), MIGRATE_ON_BOOT: "0", TICK_MS: "60000" });

  const clock = new RealClock();
  const trajectoryPool = new SQL({ url, max: 2 });
  const trajectory = await createTrajectorySystem({ sql: trajectoryPool, env: process.env, clock, log: s => log.info(s) });
  console.log(`trajectory recorder: driver=${trajectory.driver}, manifests=${trajectory.hasManifestStore}, keyRing=${trajectory.hasKeyRing}`);

  const raterEnv = await photoRaterFromEnv(process.env, { log: s => log.warn(s) });
  const photoRater = raterEnv.status === "refused_weights" ? undefined : raterEnv.rater;
  console.log(`photo rater: ${photoRater ? `${photoRater.id} (${raterEnv.status})` : `off (${raterEnv.status})`}`);

  const liveRelay = Boolean(process.env.CLOUDFLARE_AI_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID);
  const tokens = process.env.NETWORK_SERVICE_TOKENS ?? "admin:dev-admin,reviewer:dev-reviewer,safety:dev-safety,analyst:dev-analyst";
  const secret = process.env.BLOOIO_WEBHOOK_SECRET ?? "whsec_dev_shared";
  const svc = await NetworkService.fromDatabase({
    url, clock, instance: "platform-dev", tokens, webhookSecret: secret,
    webhookSecrets: Object.fromEntries(APP_IDS.map(a => [a, process.env[`${a.toUpperCase()}_BLOOIO_WEBHOOK_SECRET`] ?? `whsec_dev_${a}`])),
    network: { seed: 1 },
    devMatching: ["ntwrk:nyc", "slop:nyc", "friends:nyc", "peon:nyc"],
    publicApi: { otp: new DevConsoleProvider(), ipOf },
    photoRater,
    trajectoryWriter: trajectory.writer,
    ...(liveRelay ? {} : { relayClassifier: simulatedRelayClassifier }),
    log: s => log.info(s),
  });
  await svc.start();
  svc.publicApi.accounts.onPhoneChanged(async () => {
    for (const rt of svc.runtimes.values()) await rt.identities().catch(e => log.warn("identities refresh failed", { network: rt.id, error: (e as Error).message }));
  });
  console.log(`live LLM (PLATFORM_DEV_LIVE_LLM): ${process.env.PLATFORM_DEV_LIVE_LLM === "1" ? "ON (gpt-6-luna)" : "OFF (heuristic/deterministic)"}`);
  console.log(`relay classifier: ${liveRelay ? "Workers AI Clef (live)" : "simulated (clears every text the rules pass; dev only)"}`);
  for (const rt of svc.runtimes.values()) console.log(`network ${rt.id}: sends dry-run, review by the judge (staff decide held items), matching ${rt.matchingAllowed ? "allowed (admin switch)" : "not allowed (registry row)"}`);
  if (!process.env.NETWORK_SERVICE_TOKENS) console.log(`staff tokens (dev only): ${tokens}`);
  if (generatedTurnSecret) console.log(`SERVICE_TURN_SECRET (dev only): ${process.env.SERVICE_TURN_SECRET}`);

  const devOrigins = Object.fromEntries(SITES.map(s => [s.app, `http://${HOST}:${s.port}`]));
  const mcp = await createServiceMcp(svc, { databaseUrl: url, proxySecret: config.proxySecret, devOrigins, log: s => log.info(s) });
  const pool = new SQL({ url, max: 2 });
  const opsPool = new SQL({ url, max: 2 });
  const ops = createOps({
    config: config.ops,
    probes: () => [...svc.runtimes.values()].map(runtimeProbe),
    line: () => lineMetrics(opsPool),
    turns: now => turnWatchMetrics(opsPool, now),
    catalog: now => catalogMetrics(opsPool, now),
    cost: svc.cost,
    store: new PgAlertStore(opsPool),
    now: () => clock.now(),
    log,
  });
  const backend = createBackend({
    svc, config, log,
    ping: async () => { await pool`select 1`; return true; },
    mcp: mcp && (req => mcp.fetch(req)),
    ops,
    devTelemetrySink: createDevTelemetrySink(pool, log),
  });
  const pub = await serveHttp({ hostname: HOST, port: apiPort, fetch: (req, server) => backend.publicFetch(req, server), maxRequestBodySize: MAX_PUBLIC_BODY_BYTES });
  const staff = await serveHttp({ hostname: HOST, port: staffPort, fetch: req => backend.staffFetch(req), maxRequestBodySize: 256 * 1024 });
  void backend.startTicks();

  const telemetrySinkUrl = `http://${HOST}:${pub.port}/api/dev/telemetry-sink`;
  let sites: ReturnType<typeof spawnProcess> | undefined;
  if (!process.argv.includes("--no-sites")) {
    sites = spawnProcess([process.execPath, "--import", "tsx", "scripts/sites-dev.ts"], {
      cwd: REPO, stdout: "inherit", stderr: "inherit",
      env: { ...process.env, PLATFORM_API_ORIGIN: `http://${HOST}:${pub.port}`, TELEMETRY_SINK_URL: telemetrySinkUrl },
    });
  }
  console.log([
    "",
    "platform:dev is up (dry-run: nothing is texted; OTP codes print here)",
    `  backend    http://${HOST}:${pub.port}  (/api/*, /api/dev/telemetry-sink, /ops/metrics, /webhooks/blooio, /mcp, /oauth/*; /healthz)`,
    `  staff API  http://${HOST}:${staff.port}  (Authorization: Bearer dev-admin; POST /staff/dev/tick)`,
    ...(sites ? SITES.map(s => `  ${s.domain.padEnd(12)} http://${HOST}:${s.port}   MCP: http://${HOST}:${s.port}/mcp${s.app === "slop" ? "" : `  (OpenAI surface: /mcp/openai)`}`) : []),
    "  Use 555-01xx numbers only, for example (212) 555-0142.",
    "",
  ].join("\n"));

  const stop = async () => {
    sites?.kill();
    await backend.shutdown([pub, staff]);
    await trajectory.shutdown().catch(() => {});
    await Promise.allSettled([pool.close(), opsPool.close(), trajectoryPool.close()]);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch(e => { console.error((e as Error).message); process.exit(1); });
