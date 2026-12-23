// The deployable backend (apps/backend): config, edge headers, routing, logs,
// shutdown, and one boot of the real process against a database of its own on the dev cluster.
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, matchesGlob, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { spawnProcess, spawnProcessSync } from "../../packages/core/src/runtime/process.ts";
import { serveHttp } from "../../packages/core/src/runtime/http.ts";
import { afterAll, beforeAll, describe, expect, test, vi, type TestContext } from "vitest";
import { parse as parseToml } from "smol-toml";
import { DEFAULT_HOST_MAP } from "../../packages/platform/src/apps.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { dropDb, emptyDb, pgAvailable } from "../../packages/db/test/pg.ts";
import { migrate, migrations } from "../../packages/db/migrate.ts";
import { SimClock } from "../../packages/core/src/clock.ts";
import { createPublicEventRefresh } from "./public-events.ts";
import { PROXY_MAX_SKEW_S, signProxyHeaders } from "../../packages/platform/src/proxy.ts";
import { PROFILE_REVIEW_DISCONNECT_PATH } from "../../packages/core/src/svc/profile-review-disconnect.ts";
import { PROFILE_REVIEW_WITHDRAWAL_PATH } from "../../packages/core/src/svc/profile-review-withdrawal.ts";
import { calendarOwnerPath } from "../../packages/core/src/generated/calendarFreeBusy.ts";
import { RELAY_PHOTO_RESOLVE_PATH } from "../../packages/core/src/svc/contract.ts";
import {
  BUILD_HEADER, captureConsole, CLIENT_IP, createBackend, ipOf, jsonLogger, loadConfig, normalizeEdge, PROXY_HEADERS,
  redact, routeLabel, serviceLoginProblem, type BackendConfig, type ServiceLike,
} from "./backend.ts";
import { opsConfigFromEnv } from "./ops.ts";
import { startTicks } from "../../packages/network/service/serve.ts";
import type { NetworkService } from "../../packages/network/service/service.ts";
import type { BackendBoot } from "../../packages/core/src/generated/bootPolicy.ts";
import { createPublicApi } from "../../packages/platform/src/api.ts";
import { MemoryPeopleStore } from "../../packages/platform/src/store.ts";
import { buildMeetupIcs } from "../../packages/core/src/ics.ts";
import { signCalendarToken, verifyCalendarToken } from "../../packages/core/src/runtime/calendar-token.ts";

const SECRET = "s".repeat(40);
const ADMIN_TOKEN = "a".repeat(40);
const DEPLOYED = {
  PLATFORM_ENV: "staging", DATABASE_URL: "postgres://svc@db.invalid/x", MIGRATION_DATABASE_URL: "postgres://owner@db.invalid/x", PLATFORM_HASH_KEY: "h".repeat(40), LEAK_LABEL_KEY: "l".repeat(40), PLATFORM_PROXY_SECRET: SECRET,
  TURNSTILE_SECRET_KEY: "fake", TURNSTILE_SITE_KEY: "fake-site", OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "ACfake", TWILIO_AUTH_TOKEN: "fake", TWILIO_VERIFY_SERVICE_SID: "VAfake",
  SERVICE_TURN_SECRET: "t".repeat(40), NETWORK_SERVICE_TOKENS: `admin@*:${ADMIN_TOKEN}`, NETWORK_PUBLIC_EVENTS_DATABASE_URL: "postgres://events@db.invalid/x",
  PLATFORM_SESSION_SECRET: "e".repeat(40), PHOTO_STORAGE: "r2", CLOUDFLARE_AI_TOKEN: "synthetic-ai-token", CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
  SURPLUS_API_KEY: "synthetic-surplus-key",
};

describe("config", () => {
  test("isolated signed route cannot enable direct Blooio or proactive Cloud sends", () => {
    const policy = JSON.stringify({authority:{version:1,routeId:"qa",generation:"g1",audience:"network-qa",realmId:"qa"},admitUntil:1000,drainUntil:2000});
    for (const NETWORK_CHANNEL of ["blooio", "eliza_cloud"]) {
      const c = loadConfig({...DEPLOYED,NETWORK_ROUTE_AUTHORITY_POLICY:policy,NETWORK_CHANNEL,BLOOIO_API_KEY:"synthetic",BLOOIO_FROM:"+12125550142",NETWORK_CLOUD_DELIVERY_ORIGIN:"https://cloud.example.test"});
      expect(c.channel).toBe("dry-run");
    }
    expect(() => loadConfig({...DEPLOYED,PLATFORM_ENV:"production",NETWORK_ROUTE_AUTHORITY_POLICY:policy})).toThrow(/staging/);
  });

  test("binds loopback locally and every interface only when deployed", () => {
    const dev = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x" });
    expect(dev.host).toBe("127.0.0.1");
    expect(dev.staff).toEqual({ host: "127.0.0.1", port: 4848 });
    expect(dev.port).toBe(8790);
    const st = loadConfig({ ...DEPLOYED, PORT: "3000" });
    expect(st.host).toBe("0.0.0.0");
    expect(st.staff?.host).toBe("::");
    expect(st.port).toBe(3000);
    expect(loadConfig({ ...DEPLOYED, PLATFORM_ENV: "production" }).host).toBe("0.0.0.0");
  });

  test("an undeclared environment does not start", () => {
    expect(() => loadConfig({ DATABASE_URL: "postgres://x@localhost/x" })).toThrow(/PLATFORM_ENV/);
    expect(() => loadConfig({ PLATFORM_ENV: "prod", DATABASE_URL: "postgres://x@localhost/x" })).toThrow(/PLATFORM_ENV/);
  });

  test("deployed: migrations and the service use two logins (audit: the superuser URL made RLS moot)", async () => {
    expect(() => loadConfig({ ...DEPLOYED, MIGRATION_DATABASE_URL: undefined })).toThrow(/MIGRATION_DATABASE_URL/);
    expect(loadConfig({ ...DEPLOYED, MIGRATION_DATABASE_URL: undefined, MIGRATE_ON_BOOT: "0" }).migrateOnBoot).toBe(false);
    expect(() => loadConfig({ ...DEPLOYED, MIGRATION_DATABASE_URL: DEPLOYED.DATABASE_URL })).toThrow(/different login/);
    const c = loadConfig(DEPLOYED);
    expect([c.databaseUrl, c.migrationUrl]).toEqual([DEPLOYED.DATABASE_URL, DEPLOYED.MIGRATION_DATABASE_URL]);
    // Locally one URL does both.
    const dev = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x" });
    expect(dev.migrationUrl).toBe(dev.databaseUrl);
    // The boot check refuses a superuser, BYPASSRLS or an owner of the tables.
    const as = (r: Record<string, unknown>) => serviceLoginProblem(async () => [r]);
    expect(await as({ member: false, rolsuper: false, rolbypassrls: false, owner: false })).toMatch(/network_service/);
    expect(await as({ member: true, rolsuper: true, rolbypassrls: false, owner: false })).toMatch(/superuser/);
    expect(await as({ member: true, rolsuper: false, rolbypassrls: true, owner: false })).toMatch(/BYPASSRLS/);
    expect(await as({ member: true, rolsuper: false, rolbypassrls: false, owner: true })).toMatch(/owns/);
    expect(await as({ member: true, rolsuper: false, rolbypassrls: false, owner: false })).toBeUndefined();
  });

  test("a deployed environment needs every secret", () => {
    for (const k of ["DATABASE_URL", "PLATFORM_HASH_KEY", "PLATFORM_SESSION_SECRET", "LEAK_LABEL_KEY", "PLATFORM_PROXY_SECRET", "TURNSTILE_SECRET_KEY", "TWILIO_AUTH_TOKEN"]) {
      const e: Record<string, string | undefined> = { ...DEPLOYED, [k]: undefined };
      expect(() => loadConfig(e)).toThrow(k);
    }
    expect(() => loadConfig({ ...DEPLOYED, OTP_PROVIDER: "dev" })).toThrow(/OTP_PROVIDER=twilio/);
    expect(() => loadConfig({ ...DEPLOYED, PLATFORM_PROXY_SECRET: "short" })).toThrow(/at least 32/);
    expect(() => loadConfig({ ...DEPLOYED, PLATFORM_HASH_KEY: "short" })).toThrow(/at least 32/);
    expect(() => loadConfig({ ...DEPLOYED, PLATFORM_SESSION_SECRET: "short" })).toThrow(/at least 32/);
  });

  // spec/bootPolicy.md, "The combined backend entry checks its own database, provider and secret configuration"
  test("a deployed backend refuses to start without the signup connector, the shared line or the staff API (audit OPS29, PER33)", () => {
    for (const k of ["TURNSTILE_SITE_KEY", "NETWORK_SERVICE_TOKENS", "SERVICE_TURN_SECRET", "NETWORK_PUBLIC_EVENTS_DATABASE_URL"]) {
      expect(() => loadConfig({ ...DEPLOYED, [k]: undefined }), k).toThrow(k);
      expect(() => loadConfig({ ...DEPLOYED, PLATFORM_ENV: "production", [k]: undefined }), k).toThrow(k);
    }
    expect(() => loadConfig({ ...DEPLOYED, TURNSTILE_SITE_KEY: "  " })).toThrow("TURNSTILE_SITE_KEY");
    expect(() => loadConfig({ ...DEPLOYED, SERVICE_TURN_SECRET: "t".repeat(31) })).toThrow(/SERVICE_TURN_SECRET of at least 32/);
    expect(() => loadConfig({ ...DEPLOYED, NETWORK_SERVICE_TOKENS: `admin@*:${"a".repeat(40)},reviewer@love:short-token` })).toThrow(/every NETWORK_SERVICE_TOKENS token/);
    expect(() => loadConfig({ ...DEPLOYED, PLATFORM_ENV: "production", NETWORK_SERVICE_TOKENS: `admin:${"a".repeat(40)}` })).toThrow(/names no app/);
    const dev = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x" });
    expect(dev.warnings.join(" ")).toMatch(/NETWORK_SERVICE_TOKENS is not set/);
  });

  // spec/bootPolicy.md, "The combined backend entry checks its own database, provider and secret configuration"
  test("every refused boot fact stops loadConfig with its own message, in staging and production", () => {
    const refusals: Record<Exclude<keyof BackendBoot, "deployed">, [Record<string, string | undefined>, RegExp]> = {
      devConflict: [{ PLATFORM_ENV: "dev", NODE_ENV: "production" }, /a NODE_ENV other than production when PLATFORM_ENV=dev/],
      databaseMissing: [{ DATABASE_URL: undefined }, /DATABASE_URL \(or NETWORK_DATABASE_URL\)/],
      turnstileMissing: [{ TURNSTILE_SECRET_KEY: undefined }, /TURNSTILE_SECRET_KEY/],
      turnstileSiteMissing: [{ TURNSTILE_SITE_KEY: undefined }, /TURNSTILE_SITE_KEY/],
      proxyMissing: [{ PLATFORM_PROXY_SECRET: undefined }, /PLATFORM_PROXY_SECRET(;|$)/],
      hashMissing: [{ PLATFORM_HASH_KEY: undefined }, /PLATFORM_HASH_KEY(;|$)/],
      proxyShort: [{ PLATFORM_PROXY_SECRET: "p".repeat(31) }, /PLATFORM_PROXY_SECRET of at least 32 characters/],
      hashShort: [{ PLATFORM_HASH_KEY: "h".repeat(31) }, /PLATFORM_HASH_KEY of at least 32 characters/],
      sessionMissing: [{ PLATFORM_SESSION_SECRET: undefined }, /PLATFORM_SESSION_SECRET(;|$)/],
      sessionShort: [{ PLATFORM_SESSION_SECRET: "e".repeat(31) }, /PLATFORM_SESSION_SECRET of at least 32 characters/],
      sessionReused: [{ PLATFORM_SESSION_SECRET: DEPLOYED.PLATFORM_HASH_KEY }, /PLATFORM_SESSION_SECRET that differs from PLATFORM_HASH_KEY/],
      leakKeyShort: [{ LEAK_LABEL_KEY: "l".repeat(31) }, /LEAK_LABEL_KEY of at least 32 bytes/],
      migrationMissing: [{ MIGRATION_DATABASE_URL: undefined }, /MIGRATION_DATABASE_URL \(or MIGRATE_ON_BOOT=0\)/],
      sharedLogin: [{ MIGRATION_DATABASE_URL: DEPLOYED.DATABASE_URL }, /different login/],
      turnSecretShort: [{ SERVICE_TURN_SECRET: "t".repeat(31) }, /SERVICE_TURN_SECRET of at least 32/],
      staffTokensMissing: [{ NETWORK_SERVICE_TOKENS: undefined }, /NETWORK_SERVICE_TOKENS \(the staff API/],
      staffTokenShort: [{ NETWORK_SERVICE_TOKENS: `admin@*:${"a".repeat(40)},reviewer@love:${"r".repeat(31)}` }, /every NETWORK_SERVICE_TOKENS token/],
      publicEventsLoginMissing: [{ NETWORK_PUBLIC_EVENTS_DATABASE_URL: undefined }, /NETWORK_PUBLIC_EVENTS_DATABASE_URL/],
      turnSecretReused: [{ SERVICE_TURN_SECRET: "a".repeat(40) }, /not also a NETWORK_SERVICE_TOKENS token/],
      modelProviderMissing: [{ SURPLUS_API_KEY: undefined, OPENAI_API_KEY: undefined }, /JUDGE_PROVIDER and RECOMMENDER_PROVIDER need an API key \(SURPLUS_API_KEY, OPENAI_API_KEY, or CEREBRAS_API_KEY\)/],
      devSwitchSet: [{ PLATFORM_DEV_CONSOLE_OTP: "1" }, /unset PLATFORM_DEV_CONSOLE_OTP \(dev only\)/],
    };
    for (const environment of ["staging", "production"]) {
      const ready = { ...DEPLOYED, PLATFORM_ENV: environment };
      expect(loadConfig(ready).env).toBe(environment);
      for (const [field, [change, message]] of Object.entries(refusals)) {
        expect(() => loadConfig({ ...ready, ...change }), `${environment} ${field}`).toThrow(message);
      }
    }
    expect(loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x", PLATFORM_DEV_CONSOLE_OTP: "1" }).env).toBe("dev");
    expect(() => loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x", JUDGE_PROVIDER: "elsewhere" })).toThrow(/JUDGE_PROVIDER\/RECOMMENDER_PROVIDER names an unknown provider/);
    expect(() => loadConfig({ ...DEPLOYED, RECOMMENDER_PROVIDER: "openai" })).toThrow(/need an API key/);
    expect(loadConfig({ ...DEPLOYED, SURPLUS_API_KEY: undefined, OPENAI_API_KEY: "synthetic-openai-key", JUDGE_PROVIDER: "openai" }).env).toBe("staging");
    expect(() => createPublicApi({ store: new MemoryPeopleStore(), env: { PLATFORM_ENV: "staging" }, hashKey: "h".repeat(40), turnstile: { verify: async () => true },
      otp: { name: "fixture", send: async () => ({ code: "123456" }) } })).toThrow(/PLATFORM_SESSION_SECRET/);
    for (const environment of ["staging", "production"]) {
      expect(() => createPublicApi({ store: new MemoryPeopleStore(), env: { PLATFORM_ENV: environment }, hashKey: "h".repeat(40), sessionSecret: "h".repeat(40),
        turnstile: { verify: async () => true }, otp: { name: "fixture", send: async () => ({ code: "123456" }) } }), environment).toThrow(/PLATFORM_SESSION_SECRET must differ from PLATFORM_HASH_KEY/);
    }
    expect(() => createPublicApi({ store: new MemoryPeopleStore(), env: { PLATFORM_ENV: "dev" }, hashKey: "h".repeat(40), sessionSecret: "",
      otp: { name: "fixture", send: async () => ({ code: "123456" }) } })).not.toThrow();
  });

  // spec/bootPolicy.md, "A deployed backend keeps photos in private storage"
  test("a deployed backend needs private photo storage", () => {
    for (const PHOTO_STORAGE of [undefined, "", "local", "R2"]) {
      expect(() => loadConfig({ ...DEPLOYED, PHOTO_STORAGE }), String(PHOTO_STORAGE)).toThrow("PHOTO_STORAGE=r2 (private photo storage) on a deployed backend");
    }
    expect(loadConfig(DEPLOYED).photoStorage).toBe(true);
    const dev = loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x" });
    expect(dev.photoStorage).toBe(false);
    expect(loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x", PHOTO_STORAGE: "local" }).photoStorage).toBe(true);
  });

  // spec/bootPolicy.md, "Exactly one system answers the carrier's inbound messages"
  test("with NETWORK_CHANNEL=eliza_cloud the backend does not own the carrier webhook (audit SHA43)", () => {
    expect(loadConfig(DEPLOYED).blooioWebhook).toBe(true);
    expect(loadConfig({ ...DEPLOYED, NETWORK_CHANNEL: "blooio", BLOOIO_API_KEY: "k", BLOOIO_FROM: "+12125550100" }).blooioWebhook).toBe(true);
    const cloud = loadConfig({ ...DEPLOYED, NETWORK_CHANNEL: "eliza_cloud", NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.test", BLOOIO_FROM: "+12125550100", BLOOIO_WEBHOOK_SECRET: "w".repeat(40) });
    expect([cloud.channel, cloud.blooioWebhook]).toEqual(["eliza_cloud", false]);
    expect(loadConfig({ ...DEPLOYED, NETWORK_CHANNEL: "eliza_cloud", NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.test", BLOOIO_FROM: "+12125550100" }, ["--dry-run"]).blooioWebhook).toBe(false);
    expect(cloud.warnings.join(" ")).toMatch(/BLOOIO_WEBHOOK_SECRET is ignored/);
    expect(cloud.warnings.join(" ")).not.toMatch(/BLOOIO_WEBHOOK_SECRET is not set/);
  });

  test("the staff API never shares the public port", () => {
    expect(() => loadConfig({ ...DEPLOYED, PORT: "4848" })).toThrow(/STAFF_PORT/);
    expect(loadConfig({ ...DEPLOYED, PORT: "4848", BACKEND_STAFF: "off" }).staff).toBeUndefined();
    expect(() => loadConfig({ ...DEPLOYED, PORT: "http" })).toThrow(/PORT/);
  });

  // spec/bootPolicy.md, "The configured channel alone decides whether a send is real" (owner decision 2026-11-22)
  test("the configured channel alone decides real sends for every app; a channel without its credentials does not start", () => {
    const blooio = { ...DEPLOYED, NETWORK_CHANNEL: "blooio", BLOOIO_API_KEY: "k", BLOOIO_FROM: "+15550100" };
    const cloud = { ...DEPLOYED, NETWORK_CHANNEL: "eliza_cloud", NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.test", BLOOIO_FROM: "+15550100" };
    expect(loadConfig(DEPLOYED).channel).toBe("dry-run");
    expect(loadConfig({ ...DEPLOYED, BLOOIO_API_KEY: "k", BLOOIO_FROM: "+15550100" }).channel).toBe("dry-run");
    expect(() => loadConfig({ ...DEPLOYED, NETWORK_CHANNEL: "Blooio", BLOOIO_API_KEY: "k", BLOOIO_FROM: "+15550100" })).toThrow(/NETWORK_CHANNEL/);
    expect(() => loadConfig({ ...DEPLOYED, NETWORK_CHANNEL: "eliza-cloud", NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.test", BLOOIO_FROM: "+15550100" })).toThrow(/NETWORK_CHANNEL/);
    expect(loadConfig(blooio).channel).toBe("blooio");
    expect(loadConfig(cloud).channel).toBe("eliza_cloud");
    expect(loadConfig(blooio, ["--dry-run"]).channel).toBe("dry-run");
    expect(loadConfig(blooio, ["--dry-run"]).warnings.join(" ")).toMatch(/stay dry-run/);
    expect(loadConfig(cloud, ["--dry-run"]).channel).toBe("dry-run");
    expect(() => loadConfig({ ...blooio, BLOOIO_API_KEY: undefined })).toThrow(/BLOOIO_API_KEY/);
    expect(() => loadConfig({ ...blooio, BLOOIO_FROM: undefined })).toThrow(/BLOOIO_FROM/);
    expect(() => loadConfig({ ...cloud, NETWORK_CLOUD_DELIVERY_ORIGIN: undefined })).toThrow(/NETWORK_CLOUD_DELIVERY_ORIGIN/);
    expect(() => loadConfig({ ...cloud, BLOOIO_FROM: undefined })).toThrow(/BLOOIO_FROM/);
    expect(() => loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x", NETWORK_CHANNEL: "blooio" })).toThrow(/BLOOIO_API_KEY/);
    expect(loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x" }).channel).toBe("dry-run");
  });

  test("the production start command has no dry-run option: eliza_cloud owns inbound and every queued send is real from the first deploy", async () => {
    const { readFile } = await import("node:fs/promises");
    const toml = await readFile(new URL("./railway.toml", import.meta.url), "utf8");
    const dockerfile = await readFile(new URL("./Dockerfile", import.meta.url), "utf8");
    const start = /^startCommand = "(.+)"$/m.exec(toml)?.[1];
    const cmd = JSON.parse(/^CMD (\[.+\])$/m.exec(dockerfile)?.[1] ?? "null") as string[] | null;
    expect(start).toBe("node --import tsx apps/backend/server.ts");
    expect(cmd).toEqual(start!.split(" "));
    expect(toml).not.toMatch(/^startCommand = ".*--dry-run/m);
    const c = loadConfig({ ...DEPLOYED, PLATFORM_ENV: "production", NETWORK_CHANNEL: "eliza_cloud", NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.test", BLOOIO_FROM: "+15550100" }, start!.split(" "));
    expect([c.channel, c.blooioWebhook]).toEqual(["eliza_cloud", false]);
    expect(c.warnings.join(" ")).not.toMatch(/stay dry-run/);
    expect(loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x" }, start!.split(" ")).channel).toBe("dry-run");
  });

  // spec/bootPolicy.md, "A deployed entry refuses a partial Workers AI setup, and production needs Workers AI" (owner decisions 2026-11-22, D18)
  test("a deployed backend refuses a Workers AI token without its account, and production refuses a start without Workers AI", () => {
    expect(() => loadConfig({ ...DEPLOYED, CLOUDFLARE_ACCOUNT_ID: undefined })).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    expect(() => loadConfig({ ...DEPLOYED })).not.toThrow();
    expect(() => loadConfig({ ...DEPLOYED, CLOUDFLARE_AI_TOKEN: undefined })).not.toThrow();
    expect(() => loadConfig({ ...DEPLOYED, CLOUDFLARE_AI_TOKEN: undefined, CLOUDFLARE_ACCOUNT_ID: undefined })).not.toThrow();
    expect(() => loadConfig({ PLATFORM_ENV: "dev", DATABASE_URL: "postgres://x@localhost/x", CLOUDFLARE_AI_TOKEN: "t" })).not.toThrow();
    expect(() => loadConfig({ ...DEPLOYED, PLATFORM_ENV: "production" })).not.toThrow();
    expect(() => loadConfig({ ...DEPLOYED, PLATFORM_ENV: "production", CLOUDFLARE_AI_TOKEN: undefined })).toThrow(/CLOUDFLARE_AI_TOKEN and CLOUDFLARE_ACCOUNT_ID/);
    expect(() => loadConfig({ ...DEPLOYED, PLATFORM_ENV: "production", CLOUDFLARE_ACCOUNT_ID: undefined })).toThrow(/CLOUDFLARE_AI_TOKEN and CLOUDFLARE_ACCOUNT_ID/);
    expect(() => loadConfig({ ...DEPLOYED, PLATFORM_ENV: "production", CLOUDFLARE_AI_TOKEN: undefined, CLOUDFLARE_ACCOUNT_ID: undefined })).toThrow(/relay classifier/);
  });

  test("extra hosts are for staging only and must name a known app", () => {
    expect(loadConfig({ ...DEPLOYED, BACKEND_EXTRA_HOSTS: "pr-1-love.example.workers.dev=love" }).hostMap["pr-1-love.example.workers.dev"]).toBe("love");
    expect(() => loadConfig({ ...DEPLOYED, BACKEND_EXTRA_HOSTS: "x.dev=nope" })).toThrow(/known app/);
    expect(loadConfig({ ...DEPLOYED, BACKEND_EXTRA_HOSTS: "pr-1-slop.example.workers.dev=slop" }).hostMap["pr-1-slop.example.workers.dev"]).toBe("love");
    expect(() => loadConfig({ ...DEPLOYED, PLATFORM_ENV: "production", BACKEND_EXTRA_HOSTS: "x.dev=love" })).toThrow(/not production/);
  });

  test("the build id comes from BUILD_ID, then Railway's commit", () => {
    expect(loadConfig({ ...DEPLOYED, RAILWAY_GIT_COMMIT_SHA: "abc123" }).build).toBe("abc123");
    expect(loadConfig({ ...DEPLOYED, BUILD_ID: "b7", RAILWAY_GIT_COMMIT_SHA: "abc123" }).build).toBe("b7");
  });

  test("OPS_HEARTBEAT_URL must be a valid URL and https when deployed", () => {
    expect(() => opsConfigFromEnv({ OPS_HEARTBEAT_URL: "not-a-url" }, { env: "dev", build: "t", deployed: false })).toThrow(/not a URL/);
    expect(() => opsConfigFromEnv({ OPS_HEARTBEAT_URL: "https://[bad" }, { env: "staging", build: "t", deployed: true })).toThrow(/not a URL/);
    expect(() => opsConfigFromEnv({ OPS_HEARTBEAT_URL: "http://heartbeat.example/ping" }, { env: "staging", build: "t", deployed: true })).toThrow(/https/);
    expect(opsConfigFromEnv({ OPS_HEARTBEAT_URL: "https://heartbeat.example/ping" }, { env: "staging", build: "t", deployed: true }).heartbeatUrl).toBe("https://heartbeat.example/ping");
  });
});

/** What a site router sends for one request, signed with the platform's own signer (packages/platform/src/proxy.ts). */
async function signed(o: { method?: string; path?: string; host: string; ip?: string; secret?: string; now?: number }) {
  return signProxyHeaders(o.secret ?? SECRET, { method: o.method ?? "GET", path: o.path ?? "/api/app", host: o.host, ip: o.ip ?? "203.0.113.7", ts: Math.floor((o.now ?? Date.now()) / 1000) });
}

describe("edge headers", () => {
  const site = Object.keys(DEFAULT_HOST_MAP).find(h => !h.includes(":") && !h.startsWith("www.") && DEFAULT_HOST_MAP[h] !== "ntwrk")!;
  const app = DEFAULT_HOST_MAP[site]!;
  const req = (h: Record<string, string>, init: RequestInit = {}, path = "/api/app") => new Request(`http://api.example.test${path}`, { ...init, headers: { host: "api.example.test", ...h } });
  const edge = async (h: Record<string, string>, init: RequestInit = {}, path = "/api/app", now?: number) => normalizeEdge(req(h, init, path), SECRET, DEFAULT_HOST_MAP, now);
  const trusted = async (h: Record<string, string>, init?: RequestInit, path?: string, now?: number) => (await edge(h, init, path, now)).edge;

  test("a router signature verifies; any change to what it covers does not", async () => {
    expect(await trusted(await signed({ host: site }))).toBe(true);
    expect(await trusted(await signed({ host: site, secret: "x".repeat(40) }))).toBe(false);
    expect((await normalizeEdge(req(await signed({ host: site })), undefined, DEFAULT_HOST_MAP)).edge).toBe(false);
    // Another path, query, method, host or IP than the one signed.
    expect(await trusted(await signed({ host: site }), {}, "/api/me")).toBe(false);
    expect(await trusted(await signed({ host: site }), {}, "/api/app?x=1")).toBe(false);
    expect(await trusted(await signed({ host: site, method: "POST" }))).toBe(false);
    expect(await trusted({ ...(await signed({ host: site })), [PROXY_HEADERS.host]: "ntwrk.party" })).toBe(false);
    expect(await trusted({ ...(await signed({ host: site })), [PROXY_HEADERS.ip]: "198.51.100.1" })).toBe(false);
    // Stale or future timestamps.
    expect(await trusted(await signed({ host: site, now: Date.now() - (PROXY_MAX_SKEW_S + 5) * 1000 }))).toBe(false);
    expect(await trusted(await signed({ host: site, now: Date.now() + (PROXY_MAX_SKEW_S + 5) * 1000 }))).toBe(false);
    expect(await trusted({ ...(await signed({ host: site })), [PROXY_HEADERS.sig]: "zz" })).toBe(false);
  });

  test("verified: the site host picks the app and the visitor IP is kept", async () => {
    const n = await edge(await signed({ host: site }));
    expect(n.edge).toBe(true);
    expect(n.app).toBe(app);
    expect(n.req.headers.get("host")).toBe(site);
    expect(new URL(n.req.url).host).toBe(site);
    expect(n.req.headers.get(CLIENT_IP)).toBe("203.0.113.7");
    // The signed headers stay, so the same check further in still passes.
    expect((await normalizeEdge(n.req, SECRET, DEFAULT_HOST_MAP)).edge).toBe(true);
    expect(ipOf(n.req, "10.0.0.1")).toBe("203.0.113.7");
  });

  test("unsigned or wrongly signed: every proxy and forwarding header is removed", async () => {
    const forged = [
      { "x-forwarded-host": site, [PROXY_HEADERS.host]: site, [PROXY_HEADERS.ip]: "203.0.113.7", "x-ntwrk-proxy-app": app, "x-forwarded-for": "198.51.100.1" },
      await signed({ host: site, secret: "w".repeat(40) }),
    ];
    for (const h of forged) {
      const n = await edge(h);
      expect(n.edge).toBe(false);
      expect(n.app).toBeUndefined();
      expect(n.req.headers.get("host")).toBe("api.example.test");
      for (const x of ["x-forwarded-host", ...Object.values(PROXY_HEADERS), "x-ntwrk-proxy-app", "x-forwarded-for"]) expect(n.req.headers.get(x)).toBeNull();
      expect(ipOf(n.req, "10.0.0.1")).toBe("10.0.0.1");
    }
  });

  test("an unknown site host is not trusted even when signed", async () => {
    const n = await edge(await signed({ host: "evil.example" }));
    expect(n.edge).toBe(false);
    expect(n.req.headers.get("host")).toBe("api.example.test");
    expect(n.req.headers.get(CLIENT_IP)).toBeNull();
  });

  test("a POST body survives the rewrite", async () => {
    const n = await edge({ ...(await signed({ host: site, method: "POST" })), "content-type": "application/json" }, { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(n.edge).toBe(true);
    expect(n.req.method).toBe("POST");
    expect(await n.req.json()).toEqual({ a: 1 });
  });
});

describe("logs", () => {
  test("phone numbers are masked and text and secrets are dropped", () => {
    const lines: string[] = [];
    const log = jsonLogger(s => lines.push(s), { svc: "t" });
    log.info("inbound from +15550100123 and (555) 010-0199 and 5550100177", { text: "my secret message", body: "x", phone: "+15550100123", token: "t0k", note: "call +1 555 010 0123", ms: 12 });
    const o = JSON.parse(lines[0]!);
    expect(o.level).toBe("info");
    expect(o.svc).toBe("t");
    expect(o.ms).toBe(12);
    expect(o.msg).toBe("inbound from [phone] and [phone] and [phone]");
    expect(lines[0]).not.toMatch(/secret message|t0k/);
    expect(o.text).toBeUndefined();
    expect(o.phone).toBeUndefined();
    expect(o.note).toBe("call [phone]");
  });

  test("timestamps and short numbers are left alone", () => {
    expect(redact("took 1234 ms at 2026-10-08T05:48:24.645Z, id 1696000000000")).toBe("took 1234 ms at 2026-10-08T05:48:24.645Z, id 1696000000000");
  });

  test("JSON logs drop OAuth credentials and response cookies while keeping operation details", () => {
    const lines: string[] = [];
    const fields = { route: "/oauth/token", status: 200, access_token: "synthetic-auth-access-value",
      response: { token_type: "Bearer", expires_in: 3600, refresh_token: "synthetic-auth-refresh-value" },
      request: { grant_type: "authorization_code", code_verifier: "synthetic-auth-pkce-value" },
      headers: { "Content-Type": "application/json", "Set-Cookie": "sid_friendship=synthetic-auth-session-value" },
    };
    jsonLogger(line => lines.push(line)).info("OAuth response received", fields);
    const secretFields = { access_token: fields.access_token, refresh_token: fields.response.refresh_token,
      code_verifier: fields.request.code_verifier, "Set-Cookie": fields.headers["Set-Cookie"] };
    expect(Object.entries(secretFields).filter(([, value]) => lines[0]?.includes(value)).map(([key]) => key)).toEqual([]);
    const output = JSON.parse(lines[0]!);
    expect(output).toEqual({ t: expect.any(String), level: "info", msg: "OAuth response received", route: "/oauth/token", status: 200,
      response: { token_type: "Bearer", expires_in: 3600 }, request: { grant_type: "authorization_code" },
      headers: { "Content-Type": "application/json" },
    });
  });

  test("JSON logs drop camelCase and api-key secret fields while keeping operation details", () => {
    const lines: string[] = [];
    const fields = { route: "/oauth/token", status: 200, accessToken: "synthetic-camel-access", refreshToken: "synthetic-camel-refresh",
      codeVerifier: "synthetic-camel-pkce", idToken: "synthetic-camel-id", sessionToken: "synthetic-camel-session",
      clientSecret: "synthetic-camel-client-secret", password: "synthetic-password", apiKey: "synthetic-api-key",
      authToken: "synthetic-auth-token", privateKey: "synthetic-private-key", apiKeyId: "synthetic-api-key-id", sessionId: "synthetic-session-id",
      appSecret: "synthetic-app-secret", userPassword: "synthetic-user-password", sessionCount: 3,
      response: { token_type: "Bearer", expires_in: 3600 },
      headers: { "Content-Type": "application/json", "x-api-key": "synthetic-header-key", "x-goog-api-key": "synthetic-goog-key", "x-luma-api-key": "synthetic-luma-key" },
    };
    jsonLogger(line => lines.push(line)).info("OAuth response received", fields);
    expect(lines[0]).not.toMatch(/synthetic-camel|synthetic-password|synthetic-api-key|synthetic-header-key|synthetic-goog-key|synthetic-luma-key|synthetic-auth-token|synthetic-private-key|synthetic-session-id|synthetic-app-secret|synthetic-user-password/);
    const output = JSON.parse(lines[0]!);
    expect(output).toEqual({ t: expect.any(String), level: "info", msg: "OAuth response received", route: "/oauth/token", status: 200,
      response: { token_type: "Bearer", expires_in: 3600 }, headers: { "Content-Type": "application/json" }, sessionCount: 3,
    });
  });

  test("route labels carry no query string and no ids", () => {
    expect(routeLabel("/api/auth/otp/start")).toBe("/api/auth/otp");
    expect(routeLabel("/cal/eyJhIjoic2xvcCJ9.secret-sig.ics")).toBe("/cal/:token.ics");
    expect(routeLabel("/review/opp_123")).toBe("/review/:id");
    expect(routeLabel("/webhooks/blooio/love")).toBe("/webhooks/blooio/love");
    expect(routeLabel("/members/m_123456/photos")).toBe("/members/:id/photos");
    expect(routeLabel("/members/m_123456/verify")).toBe("/members/:id/verify");
    expect(routeLabel("/venues/v_789/status")).toBe("/venues/:id/status");
    expect(routeLabel("/external-events/ev_42/review")).toBe("/external-events/:id/review");
    expect(routeLabel("/gatherings/123e4567-e89b-12d3-a456-426614174000/roster")).toBe("/gatherings/:id/roster");
    expect(routeLabel("/apps/ntwrk/gatherings/123e4567-e89b-12d3-a456-426614174000/priority")).toBe("/apps/ntwrk/gatherings/:id/priority");
    expect(routeLabel("/relay/pri_abc123/photo")).toBe("/relay/:id/photo");
    expect(routeLabel("/staff/relay/held")).toBe("/staff/relay/held");
    expect(routeLabel("/matchmakers/tickets/t_55/scout")).toBe("/matchmakers/tickets/:id/scout");
    expect(routeLabel("/matchmakers/mk_9/status")).toBe("/matchmakers/:id/status");
    expect(routeLabel("/postings/p_123/close")).toBe("/postings/:id/close");
    expect(routeLabel("/employers/e_123/verify")).toBe("/employers/:id/verify");
    expect(routeLabel("/signals/s_123")).toBe("/signals/:id");
    expect(routeLabel("/privacy/requests/r_123/confirm")).toBe("/privacy/requests/:id/confirm");
    expect(routeLabel("/privacy/requests")).toBe("/privacy/requests");
    expect(routeLabel("/safety/home-help/h_123")).toBe("/safety/home-help/:id");
    expect(routeLabel("/safety/home-help")).toBe("/safety/home-help");
  });

  test("nested fields are recursively redacted and circular objects or BigInt never crash logging", () => {
    const lines: string[] = [];
    const log = jsonLogger(s => lines.push(s));
    const cyclic: Record<string, unknown> = { note: "call +15550100123", token: "nested-secret", count: 42n };
    cyclic.self = cyclic;
    log.info("nested", { detail: cyclic, items: [{ phone: "+15550100199", msg: "reach (555) 010-0177" }] });
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.detail.note).toBe("call [phone]");
    expect(parsed.detail.token).toBeUndefined();
    expect(parsed.detail.count).toBe("42");
    expect(parsed.detail.self).toBe("[circular]");
    expect(parsed.items[0].phone).toBeUndefined();
    expect(parsed.items[0].msg).toBe("reach [phone]");
    expect(lines[0]).not.toContain("nested-secret");

    const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    try {
      captureConsole(log);
      expect(() => console.error("captured", cyclic, 99n)).not.toThrow();
    } finally {
      Object.assign(console, orig);
    }
    const captured = JSON.parse(lines[1]!);
    expect(captured.level).toBe("error");
    expect(captured.msg).toContain("[circular]");
    expect(captured.msg).toContain("99");
    expect(captured.msg).not.toMatch(/555|nested-secret/);
  });
});

// ------------------------------------------------------------------ routing and shutdown with a fake service

function fakeService() {
  const calls: { kind: string; host: string | null; path: string; ip: string | null }[] = [];
  let release: () => void = () => {};
  const svc: ServiceLike & { closed: boolean; ticks: number; slowTick: boolean; rounds: string[] } = {
    closed: false, ticks: 0, slowTick: false, rounds: [],
    async fetch(req) { calls.push({ kind: "staff", host: req.headers.get("host"), path: new URL(req.url).pathname, ip: null }); return Response.json({ ok: true, staff: true }); },
    async publicFetch(req) { calls.push({ kind: "public", host: req.headers.get("host"), path: new URL(req.url).pathname, ip: req.headers.get(CLIENT_IP) }); return Response.json({ ok: true }); },
    runtimes: new Map([["ntwrk:nyc", { id: "ntwrk:nyc", lastStoredTickAt: async () => undefined, tick: async () => {
      svc.ticks++;
      svc.rounds.push("network:ntwrk:nyc");
      if (svc.slowTick) await new Promise<void>(r => { release = r; });
      return true;
    } }]]),
    async inboxTick() { svc.rounds.push("inbox"); },
    async purge() { svc.rounds.push("retention"); },
    async notifyTick() { svc.rounds.push("notify"); },
    async close() { svc.closed = true; },
  };
  return { svc, calls, release: () => release() };
}

const cfg = (o: Partial<BackendConfig> = {}): BackendConfig => ({ ...loadConfig(DEPLOYED), build: "test-build", tickMs: 3_600_000, shutdownGraceMs: 2_000, ...o });
const silent = jsonLogger(() => {});

describe("routing", () => {
  test("/healthz answers without auth or data, and 503 when the database is down", async () => {
    const { svc } = fakeService();
    const up = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    const r = await up.publicFetch(new Request("http://x/healthz"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, build: "test-build", env: "staging" });
    expect(r.headers.get(BUILD_HEADER)).toBe("test-build");
    const down = createBackend({ svc, config: cfg(), log: silent, ping: async () => { throw new Error("connection refused"); } });
    expect((await down.publicFetch(new Request("http://x/healthz"))).status).toBe(503);
  });

  test("/api goes to the public API with the edge applied; webhooks to the service", async () => {
    const { svc, calls } = fakeService();
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    const site = "slop.date";
    const r = await b.publicFetch(new Request("http://api.example.test/api/app", { headers: { host: "api.example.test", ...(await signed({ host: site, ip: "203.0.113.9" })) } }));
    expect(r.status).toBe(200);
    expect(r.headers.get(BUILD_HEADER)).toBe("test-build");
    expect(calls.at(-1)).toEqual({ kind: "public", host: site, path: "/api/app", ip: "203.0.113.9" });
    await b.publicFetch(new Request("http://api.example.test/webhooks/blooio/love", { method: "POST", body: "{}" }));
    expect(calls.at(-1)!.kind).toBe("staff");
    expect(calls.at(-1)!.path).toBe("/webhooks/blooio/love");
  });

  // spec/bootPolicy.md, "Exactly one system answers the carrier's inbound messages"
  test("with the Eliza gateway as the inbound owner, neither port serves the direct Blooio webhook (audit SHA43)", async () => {
    const { svc, calls } = fakeService();
    const b = createBackend({ svc, config: cfg({ blooioWebhook: false }), log: silent, ping: async () => true });
    for (const path of ["/webhooks/blooio", "/webhooks/blooio/love"]) {
      const pub = await b.publicFetch(new Request(`http://api.example.test${path}`, { method: "POST", body: "{}" }));
      const staff = await b.staffFetch(new Request(`http://10.0.0.2:4848${path}`, { method: "POST", body: "{}" }));
      expect([pub.status, (await pub.json()).error, staff.status, (await staff.json()).error]).toEqual([404, "webhook_not_served", 404, "webhook_not_served"]);
    }
    expect(calls).toEqual([]);
    expect((await b.publicFetch(new Request("http://api.example.test/internal/turn", { method: "POST", body: "{}" }))).status).toBe(200);
    expect((await b.staffFetch(new Request("http://10.0.0.2:4848/review"))).status).toBe(200);
  });

  test("the Eliza gateway's signed routes reach the service on the public port, /internal/relay included (it was 404), each under its own body cap, and the removed relay-photo resolve answers 404", async () => {
    const { svc, calls } = fakeService();
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    for (const p of ["/internal/turn", "/internal/turn-receipt", "/internal/set-state", "/internal/signals", "/internal/updates", "/internal/relay",
      "/internal/profile-suggestions/preview", "/internal/profile-suggestions/decide", "/internal/profile-suggestions/delete", "/internal/profile-suggestions/collect", "/internal/profile-suggestions/consent-context",
      PROFILE_REVIEW_DISCONNECT_PATH, PROFILE_REVIEW_WITHDRAWAL_PATH, calendarOwnerPath]) {
      const r = await b.publicFetch(new Request(`http://api.example.test${p}`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }));
      expect([p, r.status]).toEqual([p, 200]);
      expect(calls.at(-1)).toMatchObject({ kind: "staff", path: p });
    }
    const n = calls.length;
    // The relay action's cap is 16 KiB (relay-endpoint.ts RELAY_MAX_BODY_BYTES): a larger declared body never reaches the service.
    const big = await b.publicFetch(new Request("http://api.example.test/internal/relay", { method: "POST", body: "x".repeat(17 * 1024), headers: { "content-length": String(17 * 1024) } }));
    expect(big.status).toBe(413);
    const oversizedCalendar = await b.publicFetch(new Request(`http://api.example.test${calendarOwnerPath}`, {
      method: "POST", body: "x".repeat(17 * 1024), headers: { "content-length": String(17 * 1024) },
    }));
    expect(oversizedCalendar.status).toBe(413);
    for (const body of ["{}", "x".repeat(17 * 1024)]) {
      const resolve = await b.publicFetch(new Request(`http://api.example.test${RELAY_PHOTO_RESOLVE_PATH}`, { method: "POST", body, headers: { "content-length": String(body.length), "content-type": "application/json" } }));
      expect([resolve.status, (await resolve.json()).error]).toEqual([404, "not_found"]);
    }
    expect(calls.length).toBe(n);
    // The same size is fine on the turn route (256 KiB).
    expect((await b.publicFetch(new Request("http://api.example.test/internal/turn", { method: "POST", body: "x".repeat(17 * 1024), headers: { "content-length": String(17 * 1024) } }))).status).toBe(200);
    expect((await b.publicFetch(new Request("http://api.example.test/internal/profile-suggestions/decide", { method: "POST", body: "x".repeat(17 * 1024), headers: { "content-length": String(17 * 1024) } }))).status).toBe(413);
    for (const path of [PROFILE_REVIEW_DISCONNECT_PATH, PROFILE_REVIEW_WITHDRAWAL_PATH]) {
      const before = calls.length;
      const r = await b.publicFetch(new Request(`http://api.example.test${path}`, { method: "POST", body: "x".repeat(4097), headers: { "content-length": "4097" } }));
      expect(r.status).toBe(413);
      expect(calls.length).toBe(before);
    }
  });

  test("deployed, an unsigned request names no site: /api, /cal and /mcp answer 421 (audit: Host: slop.date was served as slop.date)", async () => {
    const { svc, calls } = fakeService();
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true, mcp: async () => new Response("ok") });
    for (const p of ["/api/app", "/cal/body.sig.ics", "/mcp", "/oauth/authorize"]) {
      const r = await b.publicFetch(new Request(`https://network-backend.up.railway.app${p}`, { headers: { host: "slop.date" } }));
      expect([p, r.status, (await r.json()).error]).toEqual([p, 421, "edge_required"]);
    }
    expect(calls.length).toBe(0);
    // Locally (dev), the site ports name their app without a router.
    const local = createBackend({ svc, config: cfg({ deployed: false }), log: silent, ping: async () => true });
    expect((await local.publicFetch(new Request("http://127.0.0.1:8790/api/app", { headers: { host: "slop.date" } }))).status).toBe(200);
    expect((await local.publicFetch(new Request("http://127.0.0.1:8790/cal/body.sig.ics", { headers: { host: "slop.date" } }))).status).toBe(200);
  });

  test("GET /cal/:token.ics routes through publicFetch, returns 200 text/calendar for a valid signed token, 404 for invalid tokens, and 405 for non-read methods", async () => {
    const { handle } = await import("../site/deploy/router.ts");
    const { svc, calls } = fakeService();
    const lines: string[] = [];
    const nowMs = Date.UTC(2026, 9, 8, 15, 0, 0);
    const calSecret = "calendar-test-secret-key-0123456789";
    const validToken = signCalendarToken({ app: "love", oppId: "opp-cal-1", memberId: "mem-1", exp: nowMs + 3_600_000, rev: 0 }, calSecret);

    svc.publicFetch = async (req) => {
      const pathname = new URL(req.url).pathname;
      calls.push({ kind: "public", host: req.headers.get("host"), path: pathname, ip: req.headers.get(CLIENT_IP) });
      const match = /^\/cal\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\.ics$/.exec(pathname);
      if (!match) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      const payload = verifyCalendarToken(match[1]!, calSecret, nowMs);
      if (!payload) return Response.json({ ok: false, error: "not_found" }, { status: 404, headers: { "cache-control": "private, no-store" } });
      const ics = buildMeetupIcs({
        uid: "caltest1234@slop.date",
        dtstampMs: nowMs,
        startMs: nowMs + 1_800_000,
        summary: "Love meetup",
        location: "Devocion, Williamsburg",
      });
      return new Response(ics, {
        status: 200,
        headers: {
          "content-type": "text/calendar; charset=utf-8",
          "content-disposition": 'inline; filename="meetup.ics"',
          "cache-control": "private, no-store",
        },
      });
    };

    const b = createBackend({ svc, config: cfg(), log: jsonLogger(s => lines.push(s)), ping: async () => true, now: () => nowMs });
    const env = { ASSETS: { fetch: async () => new Response("asset") }, BACKEND_ORIGIN: "https://api.example.test", APP_ID: "love", SITE_HOST: "slop.date", PLATFORM_PROXY_SECRET: SECRET };
    const forward = (url: string | URL | Request, init?: RequestInit) => b.publicFetch(new Request(url, init));

    const okRes = await handle(new Request(`https://slop.date/cal/${validToken}.ics`, { headers: { "cf-connecting-ip": "203.0.113.21" } }), env, forward as typeof fetch, () => nowMs);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(okRes.headers.get(BUILD_HEADER)).toBe("test-build");
    const icsBody = await okRes.text();
    expect(icsBody).toContain("BEGIN:VCALENDAR");
    expect(icsBody).toContain("BEGIN:VEVENT");
    expect(calls.at(-1)).toEqual({ kind: "public", host: "slop.date", path: `/cal/${validToken}.ics`, ip: "203.0.113.21" });
    expect(lines.join("\n")).toContain('"route":"/cal/:token.ics"');
    expect(lines.join("\n")).not.toContain(validToken);

    const headRes = await handle(new Request(`https://slop.date/cal/${validToken}.ics`, { method: "HEAD", headers: { "cf-connecting-ip": "203.0.113.21" } }), env, forward as typeof fetch, () => nowMs);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/calendar; charset=utf-8");

    const invalidRes = await handle(new Request("https://slop.date/cal/tampered.token.ics", { headers: { "cf-connecting-ip": "203.0.113.21" } }), env, forward as typeof fetch, () => nowMs);
    expect(invalidRes.status).toBe(404);
    expect(await invalidRes.json()).toEqual({ ok: false, error: "not_found" });

    const beforeBad = calls.length;
    const postRes = await handle(new Request(`https://slop.date/cal/${validToken}.ics`, { method: "POST", headers: { "cf-connecting-ip": "203.0.113.21" } }), env, forward as typeof fetch, () => nowMs);
    expect(postRes.status).toBe(405);
    expect(await postRes.json()).toEqual({ ok: false, error: "method_not_allowed" });

    for (const badPath of ["/cal/", "/cal/foo.txt", "/cal/..ics", "/cal/a..b.ics", "/cal/sub/a.b.ics"]) {
      const r = await b.publicFetch(new Request(`http://api.example.test${badPath}`, { headers: await signed({ host: "slop.date", path: badPath, now: nowMs }) }));
      expect([badPath, r.status]).toEqual([badPath, 404]);
    }
    expect(calls.length).toBe(beforeBad);
  });

  test("the staff API never answers on the public port", async () => {
    const { svc, calls } = fakeService();
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    for (const p of ["/health", "/review", "/review/opp_1", "/safety/lift", "/matching", "/holds", "/apps/love/health", "/invite"]) {
      const r = await b.publicFetch(new Request(`http://x${p}`, { method: p === "/health" || p === "/review" ? "GET" : "POST" }));
      expect(r.status).toBe(404);
    }
    expect(calls.length).toBe(0);
    const s = await b.staffFetch(new Request("http://x/health"));
    expect(s.status).toBe(200);
    expect(calls.at(-1)!.kind).toBe("staff");
  });

  test("MCP and OAuth paths answer 404 until an MCP server is wired in, then go to it", async () => {
    const { svc } = fakeService();
    const paths = ["/mcp", "/oauth/authorize", "/oauth/token", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"];
    const none = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    for (const p of paths) {
      const r = await none.publicFetch(new Request(`http://x${p}`, { headers: await signed({ host: "slop.date", path: p }) }));
      expect(r.status).toBe(404);
      expect((await r.json()).error).toBe("mcp_not_enabled");
    }
    const seen: string[] = [];
    const wired = createBackend({ svc, config: cfg(), log: silent, ping: async () => true, mcp: async req => { seen.push(new URL(req.url).pathname); return new Response("ok"); } });
    for (const p of paths) expect((await wired.publicFetch(new Request(`http://x${p}`, { headers: await signed({ host: "slop.date", path: p }) }))).status).toBe(200);
    expect(seen).toEqual(paths);
    expect((await wired.publicFetch(new Request("http://x/mcpx"))).status).toBe(404);
  });

  test("an error in the service is a 500 without detail, and the access log has no phone or query", async () => {
    const lines: string[] = [];
    const { svc } = fakeService();
    svc.publicFetch = async () => { throw new Error("boom for +15550100123"); };
    const b = createBackend({ svc, config: cfg(), log: jsonLogger(s => lines.push(s)), ping: async () => true });
    const r = await b.publicFetch(new Request("http://x/api/auth/otp/start?phone=%2B15550100123", { headers: await signed({ host: "slop.date", path: "/api/auth/otp/start?phone=%2B15550100123" }) }));
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ ok: false, error: "internal_error" });
    expect(lines.map(line => JSON.parse(line))).toEqual([
      expect.objectContaining({ level: "error", msg: "request failed", route: "/api/auth/otp", error: "boom for [phone]" }),
      expect.objectContaining({ level: "info", msg: "http", port: "public", route: "/api/auth/otp", status: 500 }),
    ]);
    expect(lines.join("\n")).not.toMatch(/15550100123|phone=/);
  });

  test("an unexpected error on the staff port returns 500 with build header and redacted error log", async () => {
    const lines: string[] = [];
    const { svc } = fakeService();
    svc.fetch = async () => { throw new Error("staff failure for +15550100123"); };
    const b = createBackend({ svc, config: cfg(), log: jsonLogger(s => lines.push(s)), ping: async () => true });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T02:22:17.555Z"));
    try {
      const r = await b.staffFetch(new Request("http://x/review/opp_1"));
      expect(r.status).toBe(500);
      expect(r.headers.get(BUILD_HEADER)).toBe("test-build");
      expect(await r.json()).toEqual({ ok: false, error: "internal_error" });
      expect(lines.map(line => JSON.parse(line))).toEqual([
        expect.objectContaining({ t: "2026-12-02T02:22:17.555Z", level: "error", msg: "request failed", port: "staff", route: "/review/:id", error: "staff failure for [phone]" }),
        expect.objectContaining({ level: "info", msg: "http", port: "staff", route: "/review/:id", status: 500 }),
      ]);
      expect(lines.join("\n")).not.toContain("15550100123");
    } finally {
      vi.useRealTimers();
    }
  });

  test("/ops/metrics requires an explicit Bearer authorization prefix", async () => {
    const { svc } = fakeService();
    const token = "m".repeat(40);
    const baseCfg = cfg();
    const b = createBackend({
      svc,
      config: { ...baseCfg, ops: { ...baseCfg.ops, metricsToken: token } },
      log: silent,
      ping: async () => true,
      ops: { tick: async () => {}, metrics: async () => ({ ok: true }) },
    });
    expect((await b.publicFetch(new Request("http://x/ops/metrics", { headers: { authorization: token } }))).status).toBe(401);
    expect((await b.publicFetch(new Request("http://x/ops/metrics", { headers: { authorization: `Basic ${token}` } }))).status).toBe(401);
    expect((await b.publicFetch(new Request("http://x/ops/metrics", { headers: { authorization: `Bearer ${token}` } }))).status).toBe(200);
  });

  test("/ops/unmet-asks forwards GET to staff service and rejects non-GET with 405", async () => {
    const { svc, calls } = fakeService();
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    expect((await b.publicFetch(new Request("http://x/ops/unmet-asks?days=14", { method: "POST" }))).status).toBe(405);
    const r = await b.publicFetch(new Request("http://x/ops/unmet-asks?days=14", { headers: { authorization: "Bearer adm" } }));
    expect(r.status).toBe(200);
    expect(calls.at(-1)).toMatchObject({ kind: "staff", path: "/ops/unmet-asks" });
  });

  test("serveHttp does not kill an active in-flight async handler past idleTimeout", async () => {
    const listener = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 1,
      fetch: async () => {
        await sleep(1250);
        return Response.json({ ok: true, slow: true });
      },
    });
    try {
      const res = await fetch(new URL("/slow", listener.url), { signal: AbortSignal.timeout(5000) });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, slow: true });
    } finally {
      await listener.stop(true);
    }
  }, 10_000);
});

describe("router to backend (apps/site/deploy/router.ts, the real Worker code)", () => {
  test("each site's Worker reaches its own app; a client's own proxy headers never count", async () => {
    const { handle } = await import("../site/deploy/router.ts");
    const { svc, calls } = fakeService();
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    const sites = Object.entries(DEFAULT_HOST_MAP).filter(([h]) => !h.includes(":") && !h.startsWith("www."));
    for (const [host, app] of sites) {
      const env = { ASSETS: { fetch: async () => new Response("asset") }, BACKEND_ORIGIN: "https://api.example.test", APP_ID: app, SITE_HOST: host, PLATFORM_PROXY_SECRET: SECRET };
      const visitor = new Request(`https://${host}/api/app?x=1`, { headers: { "cf-connecting-ip": "203.0.113.20", [PROXY_HEADERS.host]: "evil.example", "x-forwarded-host": "evil.example" } });
      const res = await handle(visitor, env, (async (url: string | URL | Request, init?: RequestInit) => b.publicFetch(new Request(url, init))) as typeof fetch);
      expect(res.status).toBe(200);
      expect(calls.at(-1)).toEqual({ kind: "public", host, path: "/api/app", ip: "203.0.113.20" });
    }
  });
});

describe("deployed tick round", () => {
  // spec/platformRetention.md, "Platform rows and inbox payloads have separate cutoffs"
  // spec/backendLifecycle.md, "Reserve each tick worker before starting its work"
  test("redrives inbound work before the network ticks, and purges expired data and runs notifications in every round", async () => {
    const { svc } = fakeService();
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    await b.tickAll();
    await b.tickAll();
    const [first, second] = [svc.rounds.slice(0, 4), svc.rounds.slice(4)];
    for (const round of [first, second]) {
      expect([...round].sort()).toEqual(["inbox", "network:ntwrk:nyc", "notify", "retention"]);
      expect(round.indexOf("inbox")).toBeLessThan(round.indexOf("network:ntwrk:nyc"));
    }
  });

  // spec/backendLifecycle.md, "Reserve each tick worker before starting its work"
  test("a long network tick does not delay retention or notifications in the same round", async () => {
    const { svc, release } = fakeService();
    svc.slowTick = true;
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    const first = b.tickAll();
    await sleep(10);
    expect([...svc.rounds].sort()).toEqual(["inbox", "network:ntwrk:nyc", "notify", "retention"]);
    await b.tickAll();
    expect(svc.rounds.filter(r => r === "notify")).toHaveLength(2);
    expect(svc.rounds.filter(r => r === "retention")).toHaveLength(2);
    expect(svc.ticks).toBe(1);
    release();
    await first;
  });

  // spec/backendLifecycle.md, "Reserve each tick worker before starting its work"
  test("the public event catalog refresh runs in every round on its own key, beside the network work (audit PER32)", async () => {
    const { svc } = fakeService();
    let refreshes = 0, release: () => void = () => {};
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true,
      publicEvents: async () => { if (++refreshes === 1) await new Promise<void>(r => { release = r; }); } });
    const first = b.tickAll();
    await sleep(10);
    expect([...svc.rounds].sort()).toEqual(["inbox", "network:ntwrk:nyc", "notify", "retention"]);
    await b.tickAll().then(() => undefined, () => undefined);
    expect(refreshes).toBe(1);
    release();
    await first;
    await b.tickAll();
    expect(refreshes).toBe(2);
  });

  test("a redrive or retention error does not stop the remaining workers", async () => {
    const { svc } = fakeService();
    const lines: string[] = [];
    svc.inboxTick = async () => { svc.rounds.push("inbox"); throw new Error("inbox unavailable"); };
    svc.purge = async () => { svc.rounds.push("retention"); throw new Error("retention unavailable"); };
    const b = createBackend({ svc, config: cfg(), log: jsonLogger(s => lines.push(s)), ping: async () => true });
    await b.tickAll();
    expect([...svc.rounds].sort()).toEqual(["inbox", "network:ntwrk:nyc", "notify", "retention"]);
    expect(lines.join("\n")).toMatch(/"msg":"inbox tick failed"/);
    expect(lines.join("\n")).toMatch(/"msg":"retention tick failed"/);
  });

  test("standalone startTicks catches inboxTick and purge errors without crashing the tick loop", async () => {
    const { svc } = fakeService();
    const logs: string[] = [];
    svc.inboxTick = async () => { svc.rounds.push("inbox"); throw new Error("inbox down"); };
    svc.purge = async () => { svc.rounds.push("retention"); throw new Error("purge down"); };
    const ticks = startTicks(svc as unknown as NetworkService, s => logs.push(s));
    try {
      await ticks.first;
      expect([...svc.rounds].sort()).toEqual(["inbox", "network:ntwrk:nyc", "notify", "retention"]);
      expect(svc.rounds.indexOf("inbox")).toBeLessThan(svc.rounds.indexOf("network:ntwrk:nyc"));
      expect(logs).toContain("inbox: tick failed: inbox down");
      expect(logs).toContain("retention: tick failed: purge down");
    } finally {
      await ticks.stop();
    }
  });
});

describe("graceful shutdown", () => {
  test("a tick in flight finishes before the pool closes; new work is refused meanwhile", async () => {
    const { svc, release } = fakeService();
    svc.slowTick = true;
    const b = createBackend({ svc, config: cfg(), log: silent, ping: async () => true });
    const first = b.startTicks();
    await sleep(5);
    expect(b.inFlight).toBe(1);
    const stopped: boolean[] = [];
    const server = { stop: (force?: boolean) => { stopped.push(!!force); } };
    const done = b.shutdown([server]);
    await sleep(20);
    expect(svc.closed).toBe(false);
    const health = await b.publicFetch(new Request("http://x/healthz"));
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({ status: "draining" });
    const refused = await b.publicFetch(new Request("http://x/api/app"));
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: "shutting_down" });
    const refusedStaff = await b.staffFetch(new Request("http://x/review"));
    expect(refusedStaff.status).toBe(503);
    expect(await refusedStaff.json()).toMatchObject({ error: "shutting_down" });
    await b.tickAll();
    expect(svc.ticks).toBe(1);
    release();
    expect(await done).toEqual({ clean: true });
    await first;
    expect(svc.closed).toBe(true);
    expect(stopped).toEqual([false, true]);
    expect(b.shutdown()).toBe(done);
  });

  test("work that outlives the grace period is cut off and reported", async () => {
    const { svc } = fakeService();
    svc.slowTick = true;
    const b = createBackend({ svc, config: cfg({ shutdownGraceMs: 30 }), log: silent, ping: async () => true });
    void b.startTicks();
    await sleep(5);
    expect(await b.shutdown()).toEqual({ clean: false });
    expect(svc.closed).toBe(true);
  });

  test.each(["listener", "service"] as const)("reports an unclean shutdown when the %s close fails", async failedClose => {
    const { svc, release } = fakeService();
    svc.slowTick = true;
    const closeModes: boolean[] = [];
    svc.close = async (force = false) => {
      closeModes.push(force);
      if (failedClose === "service" && !force) throw new Error("fixture service close failed");
      svc.closed = true;
    };
    const backend = createBackend({ svc, config: cfg({ deployed: false }), log: silent, ping: async () => true });
    const listener = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: backend.publicFetch });
    try {
      expect((await fetch(new URL("/healthz", listener.url))).status).toBe(200);
      const tick = backend.startTicks();
      await expect.poll(() => backend.inFlight).toBe(1);
      const done = backend.shutdown([{ async stop(force = false) {
        if (failedClose === "listener" && !force) throw new Error("fixture listener close failed");
        await listener.stop(force);
      } }]);
      expect(backend.shutdown()).toBe(done);
      expect(await Promise.race([done, sleep(20, "draining")])).toBe("draining");
      expect(svc.closed).toBe(false);
      release();
      await tick;
      expect(await done).toEqual({ clean: false });
      expect(backend.draining).toBe(true);
      expect(closeModes.at(-1)).toBe(true);
      expect(svc.closed).toBe(true);
      await expect(fetch(new URL("/healthz", listener.url))).rejects.toThrow();
    } finally {
      release();
      await listener.stop(true);
      await backend.shutdown();
    }
  });

  // spec/backendLifecycle.md, "The grace period covers listener and work drain"
  test("the shutdown grace period also bounds an in-flight HTTP response", async () => {
    const { svc } = fakeService();
    let recordEntry!: () => void;
    let finishResponse!: (response: Response) => void;
    const entered = new Promise<void>(resolve => { recordEntry = resolve; });
    const response = new Promise<Response>(resolve => { finishResponse = resolve; });
    const closeMode: boolean[] = [];
    svc.publicFetch = () => { recordEntry(); return response; };
    svc.close = async (force = false) => { closeMode.push(force); };
    const b = createBackend({ svc, config: cfg({ deployed: false, shutdownGraceMs: 30 }), log: silent, ping: async () => true });
    const listener = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: b.publicFetch });
    const client = fetch(new URL("/api/app", listener.url), { signal: AbortSignal.timeout(2000) })
      .then(res => res.status, () => null);
    const reachedService = await Promise.race([entered.then(() => true), client.then(() => false)]);
    try {
      expect(reachedService).toBe(true);
      const result = await Promise.race([b.shutdown([listener]), sleep(600, "still draining")]);
      expect(result).toEqual({ clean: false });
      expect(closeMode).toEqual([true]);
      expect(await client).toBeNull();
    } finally {
      finishResponse(Response.json({ ok: true }));
      await listener.stop(true);
      await b.shutdown();
    }
  });
});

// ------------------------------------------------------------------ the real process

describe.skipIf(!pgAvailable)("boot (dev Postgres, a database of its own)", () => {
  const role = `backend_boot_${process.pid}`;
  let url = "";
  afterAll(async () => {
    if (!url) return;
    await dropDb(url);
    const admin = new SQL({ url: new URL("/postgres", url).toString(), max: 1 });
    try {
      await admin.unsafe(`drop role if exists ${role}, ${role}_events`);
    } finally {
      await admin.close();
    }
  });

  function freshLoopbackConnection(port: number): Promise<string> {
    return new Promise(resolve => {
      const socket = createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); resolve("connected"); });
      socket.once("error", error => resolve("code" in error ? String(error.code) : error.name));
      socket.setTimeout(500, () => { socket.destroy(); resolve("timeout"); });
    });
  }

  beforeAll(async () => {
    url = await emptyDb("backend_boot");
    // The owner migrates; the service runs as a network_service login that RLS applies to (the boot check refuses the owner).
    await migrate(url, { lockTimeout: "5s" });
    const owner = new SQL({ url, max: 1 });
    try {
      await owner.unsafe(`drop role if exists ${role}`).catch(() => {});
      await owner.unsafe(`create role ${role} login nosuperuser nobypassrls`);
      await owner.unsafe(`grant network_service to ${role}`);
      await owner.unsafe(`grant connect on database ${new URL(url).pathname.slice(1)} to ${role}`);
      await owner.unsafe(`drop role if exists ${role}_events`);
      await owner.unsafe(`create role ${role}_events login nosuperuser nobypassrls`);
      await owner.unsafe(`grant network_public_event_ingest to ${role}_events`);
      await owner.unsafe(`grant connect on database ${new URL(url).pathname.slice(1)} to ${role}_events`);
      await owner`insert into network.public_event_imports (source, checked_at) values ('nyc-parks', now())`;
    } finally { await owner.close(); }
  });

  const closeFaults = {
    health: { caller: "/apps/backend/server.ts", application: "network-backend-health" },
    audit: { caller: "/packages/platform/src/staff.ts", application: "network-observatory-audit" },
    oauth: { caller: "/packages/mcp/src/pg-store.ts", application: undefined },
  } as const;

  function poolCloseFault(resource: keyof typeof closeFaults): string {
    const { caller, application } = closeFaults[resource];
    const source = new URL("../../packages/core/src/runtime/postgres.ts", import.meta.url).href;
    const wrapper = [
      'export * from ' + JSON.stringify(source) + ';',
      'import { SQL as RealSQL } from ' + JSON.stringify(source) + ';',
      'export const SQL = new Proxy(RealSQL, { construct(Target, [options]) {',
      '  const sql = new Target(options);',
      '  if (options.connection?.application_name === ' + (JSON.stringify(application) ?? "undefined") + ') {',
      '    const end = sql.end;',
      '    sql.end = async (...args) => { await end(...args); throw new Error("fixture pool close failed"); };',
      '  }',
      '  return sql;',
      '} });',
    ].join("\n");
    const hook = [
      'import { registerHooks } from "node:module";',
      'registerHooks({ resolve(specifier, context, next) {',
      '  const resolved = next(specifier, context);',
      '  if (resolved.url === ' + JSON.stringify(source) + ' && context.parentURL?.endsWith(' + JSON.stringify(caller) + '))',
      '    return { ...resolved, url: ' + JSON.stringify("data:text/javascript," + encodeURIComponent(wrapper)) + ' };',
      '  return resolved;',
      '} });',
    ].join("\n");
    return "data:text/javascript," + encodeURIComponent(hook);
  }

  async function shutdownPorts() {
    await using publicProbe = createServer(socket => socket.destroy());
    await using staffProbe = createServer(socket => socket.destroy());
    await once(publicProbe.listen(0), "listening");
    await once(staffProbe.listen(0), "listening");
    const pub = publicProbe.address();
    const staff = staffProbe.address();
    if (!pub || typeof pub === "string" || !staff || typeof staff === "string") throw new Error("Expected two TCP ports for the backend");
    return { port: pub.port, staff: staff.port };
  }

  async function exerciseShutdown(closeFault: keyof typeof closeFaults | undefined, annotate: TestContext["annotate"]) {
    const { port, staff } = await shutdownPorts();
    const graceMs = 25_000;
    const svcUrl = Object.assign(new URL(url), { username: role }).toString();
    const eventsUrl = Object.assign(new URL(url), { username: `${role}_events` }).toString();
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, TMPDIR: process.env.TMPDIR,
      ...DEPLOYED, DATABASE_URL: svcUrl, MIGRATION_DATABASE_URL: url, NETWORK_PUBLIC_EVENTS_DATABASE_URL: eventsUrl, PORT: String(port), STAFF_PORT: String(staff), TICK_MS: "3600000", SHUTDOWN_GRACE_MS: String(graceMs),
      PLATFORM_DB_ENVIRONMENT_INIT: "1", BUILD_ID: "boot-test", NODE_ENV: "", NETWORK_CHANNEL: "",
      R2_ENDPOINT: "https://r2.example.test", R2_BUCKET: "boot-photos", R2_ACCESS_KEY_ID: "fixture", R2_SECRET_ACCESS_KEY: "fixture",
    };
    const faultImport = closeFault ? ["--import", poolCloseFault(closeFault)] : [];
    const proc = spawnProcess([process.execPath, "--import", "tsx", ...faultImport, `${import.meta.dirname}/server.ts`], { env, stdout: "pipe", stderr: "pipe" });
    const out = new Response(proc.stdout).text();
    const err = new Response(proc.stderr).text();
    let exited: { code: number; at: number } | undefined;
    const exit = proc.exited.then(code => (exited = { code, at: performance.now() }));
    void exit.catch(() => {});
    const monitor = new SQL({ url, max: 2 });
    try {
      let ok = false;
      for (let i = 0; i < 250 && !ok; i++) {
        await sleep(100);
        ok = await fetch(`http://127.0.0.1:${port}/healthz`).then(r => r.status === 200, () => false);
      }
      if (!ok) { proc.kill("SIGKILL"); throw new Error(`the backend did not become healthy:\n${(await out).split("\n").filter(l => !l.includes('"applied ')).slice(-5).join("\n")}\n${(await err).split("\n").slice(-5).join("\n")}`); }
      const health = async () => {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(5000) });
        return { status: response.status, build: response.headers.get(BUILD_HEADER), body: await response.json() };
      };
      const ready = { status: 200, build: "boot-test", body: { ok: true, build: "boot-test", env: "staging" } };
      expect(await health()).toEqual(ready);
      await monitor.unsafe(`alter role ${role} nologin`);
      let unavailable: Awaited<ReturnType<typeof health>>;
      try {
        const stopped = await monitor<{ stopped: boolean }[]>`
          select pg_terminate_backend(pid, 5000) as stopped from pg_stat_activity
          where datname = current_database() and usename = ${role} and application_name = 'network-backend-health'
        `;
        expect(stopped).toEqual([{ stopped: true }]);
        unavailable = await health();
        expect(unavailable).toEqual({ status: 503, build: "boot-test", body: { ok: false, status: "database", build: "boot-test" } });
      } finally {
        await monitor.unsafe(`alter role ${role} login`);
      }
      await expect.poll(health, { timeout: 10_000 }).toEqual(ready);
      expect(exited).toBeUndefined();
      await annotate(JSON.stringify({ before: ready, fault: unavailable, recovered: ready }), "LT-DEPLOY-03");
      const hosts = Object.entries(DEFAULT_HOST_MAP).filter(([h]) => !h.includes(":") && !h.startsWith("www.") && !h.endsWith(".pages.dev"));
      expect(hosts.length).toBe(4);
      for (const [host, app] of hosts) {
        const r = await fetch(`http://127.0.0.1:${port}/api/app`, { headers: await signed({ host }) });
        expect(r.status).toBe(200);
        expect((await r.json()).id).toBe(app);
        expect(r.headers.get(BUILD_HEADER)).toBe("boot-test");
      }
      const spoof = await fetch(`http://127.0.0.1:${port}/api/app`, { headers: { "x-forwarded-host": hosts[1]![0], [PROXY_HEADERS.host]: hosts[1]![0], [PROXY_HEADERS.ip]: "203.0.113.1" } });
      expect([spoof.status, (await spoof.json()).error]).toEqual([421, "edge_required"]);
      expect((await fetch(`http://127.0.0.1:${port}/review`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${staff}/health`)).status).toBe(401);
      // The actual service owns cleanup authority; the public router must forward these routes
      // without granting access when the private profile-review runtime is off.
      for (const path of [PROFILE_REVIEW_DISCONNECT_PATH, PROFILE_REVIEW_WITHDRAWAL_PATH]) {
        const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: "{}" });
        expect(r.status).toBe(503);
        expect(await r.json()).toEqual({ error: "cleanup_unavailable" });
        expect(r.headers.get("cache-control")).toBe("no-store");
        const big = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: "x".repeat(4097) });
        expect(big.status).toBe(413);
      }

      const requestWaiting = async (lockOwner: number) => {
        const [row] = await monitor<{ waiting: boolean }[]>`
          select exists (
            select 1 from pg_stat_activity where datname = current_database() and usename = ${role}
              and ${lockOwner} = any(pg_blocking_pids(pid))
          ) as waiting
        `;
        return row?.waiting;
      };
      const held = await monitor.begin(async tx => {
        await tx`set local lock_timeout = '5s'`;
        await tx`lock table platform.matchmaker_personas in access exclusive mode`;
        const [holder] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        if (!holder) throw new Error("Postgres did not identify the shutdown fixture lock holder");
        const response = fetch(`http://127.0.0.1:${staff}/apps/love/matchmakers?city=nyc`, {
          headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, Connection: "close" },
          signal: AbortSignal.timeout(graceMs + 10_000),
        }).then(async res => {
          const body: unknown = await res.json();
          return { status: res.status, body, finishedAt: performance.now() };
        });
        void response.catch(() => {});
        await expect.poll(() => requestWaiting(holder.pid), { timeout: 5000 }).toBe(true);
        const signalAt = performance.now();
        expect(proc.kill("SIGTERM")).toBe(true);
        await expect.poll(() => Promise.all([freshLoopbackConnection(port), freshLoopbackConnection(staff)]), { timeout: 5000 })
          .toEqual(["ECONNREFUSED", "ECONNREFUSED"]);
        expect(exited).toBeUndefined();
        expect(proc.kill("SIGINT")).toBe(true);
        expect(await requestWaiting(holder.pid)).toBe(true);
        return { response, signalAt };
      });
      const response = await held.response;
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ ok: true, personas: [{ id: "nyc-f" }, { id: "nyc-m" }] });
      const responseMs = Math.round(response.finishedAt - held.signalAt);
      expect(responseMs).toBeLessThan(graceMs);
      await expect.poll(() => exited !== undefined, { timeout: graceMs + 5000 }).toBe(true);
      const completion = await exit;
      expect(completion.code).toBe(closeFault ? 1 : 0);
      const [sessions] = await monitor<{ count: number }[]>`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and usename in (${role}, ${`${role}_events`})
      `;
      expect(sessions?.count).toBe(0);
      await annotate(JSON.stringify({
        graceMs, responseMs, exitMs: Math.round(completion.at - held.signalAt),
        responseStatus: response.status, exitCode: completion.code, remainingDatabaseSessions: sessions?.count, closeFault,
        newPublicConnection: "ECONNREFUSED", newStaffConnection: "ECONNREFUSED",
      }), "LT-DEPLOY-04");
    } finally {
      if (!exited) proc.kill("SIGKILL");
      await Promise.allSettled([exit, monitor.close()]);
    }
    const logs = await out;
    const lines = logs.trim().split("\n");
    for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
    expect(lines.filter(line => line.includes('"msg":"shutdown"'))).toHaveLength(1);
    const shutdown = lines.filter(line => line.includes('"msg":"shutdown complete"'));
    expect(shutdown).toHaveLength(1);
    expect(JSON.parse(shutdown[0]!)).toMatchObject({ clean: closeFault === undefined });
    if (closeFault) {
      expect(logs).toMatch(/"msg":"shutdown: cleanup failed".*"error":"fixture pool close failed"/);
    } else {
      expect(logs).not.toMatch(/"msg":"shutdown: cleanup failed"/);
    }
    expect(logs).toMatch(/"sends":"dry-run"/);
    expect(logs).not.toMatch(/"sends":"(blooio|eliza_cloud)"/);
    expect(logs).toMatch(/"msg":"sends".*"channel":"dry-run".*"inbound":"backend webhook".*"turnReplies":"sent by the gateway"/);
    expect(logs).toMatch(/"msg":"mcp".*"enabled":true/);
    expect(logs).toMatch(/"msg":"photo relay".*"enabled":true/);
    expect(logs).not.toMatch(/"msg":"photo relay".*"version"/);
  }

  // spec/backendLifecycle.md, "The grace period covers listener and work drain"
  test("migrates on boot, serves /healthz and /api/app per site host, refuses spoofed edges, drains real HTTP work on SIGTERM",
    { timeout: 60_000 }, ({ annotate }) => exerciseShutdown(undefined, annotate));

  test.for(["health", "audit", "oauth"] as const)("real SIGTERM reports a %s pool close failure",
    { timeout: 60_000 }, (closeFault, { annotate }) => exerciseShutdown(closeFault, annotate));
});

// spec/publicEventCatalog.md, "The backend scans once a day, at most one process at a time, and waits after a failed attempt"
describe.skipIf(!pgAvailable)("public event catalog refresh (dev Postgres, the ingest login; audit PER32)", () => {
  let url = "";
  const role = `backend_events_${process.pid}`;
  afterAll(async () => { if (url) await dropDb(url); });

  test("scans when the catalog is missing or a day old, never twice at once, and waits an hour after a failure", async () => {
    url = await emptyDb("backend_events");
    await migrate(url, { lockTimeout: "5s" });
    const owner = new SQL({ url, max: 1 });
    const HOUR = 3_600_000, DAY = 24 * HOUR;
    const clock = new SimClock(Date.UTC(2026, 9, 6, 12));
    let feedCalls = 0, feedDown = false;
    const feed: typeof fetch = async () => {
      feedCalls++;
      if (feedDown) return new Response(null, { status: 503 });
      return Response.json([{ guid: "2257118", title: "Outdoor climbing", categories: "Fitness", location: "McCarren Park",
        starttime: "2026-10-09T18:00:00.000", endtime: "2026-10-09T19:00:00.000", coordinates: "40.7206,-73.9518",
        link: { url: "https://www.nycgovparks.org/events/2026/10/09/climbing" } }]);
    };
    let created = false, events: SQL | undefined;
    try {
      await owner.unsafe(`drop role if exists ${role}`);
      await owner.unsafe(`create role ${role} login nosuperuser nobypassrls`);
      created = true;
      await owner.unsafe(`grant network_public_event_ingest to ${role}`);
      await owner.unsafe(`grant connect on database ${new URL(url).pathname.slice(1)} to ${role}`);
      events = new SQL({ url: Object.assign(new URL(url), { username: role }).toString(), max: 2 });
      const refresh = createPublicEventRefresh({ sql: events, clock, request: feed });
      expect(await refresh()).toEqual({ kind: "scanned", published: true, events: 1 });
      expect(await refresh()).toEqual({ kind: "not_due" });
      clock.advance(DAY - 1);
      expect(await refresh()).toEqual({ kind: "not_due" });
      clock.advance(1);
      expect(await refresh()).toEqual({ kind: "scanned", published: true, events: 1 });
      expect(feedCalls).toBe(2);
      clock.advance(DAY);
      feedDown = true;
      await expect(refresh()).rejects.toThrow(/HTTP 503/);
      const [kept] = await owner`select checked_at from network.public_event_imports`;
      expect(new Date(kept.checked_at).getTime()).toBe(clock.now() - DAY);
      clock.advance(HOUR - 1);
      expect(await refresh()).toEqual({ kind: "not_due" });
      expect(feedCalls).toBe(3);
      feedDown = false;
      clock.advance(1);
      expect(await refresh()).toEqual({ kind: "scanned", published: true, events: 1 });
      clock.advance(DAY);
      await owner`select pg_advisory_lock(hashtext('thenetwork-public-events-refresh'))`;
      expect(await refresh()).toEqual({ kind: "lease_held" });
      await owner`select pg_advisory_unlock(hashtext('thenetwork-public-events-refresh'))`;
      expect(feedCalls).toBe(4);
      expect(await refresh()).toEqual({ kind: "scanned", published: true, events: 1 });
    } finally {
      await events?.close();
      if (created) await owner.unsafe(`drop owned by ${role}`);
      await owner.close();
    }
  }, 30_000);
});

describe("ensureServiceLogin (first deploy)", () => {
  test("creates the login once, escapes the password, and refuses unsafe names", async () => {
    const { ensureServiceLogin } = await import("./backend.ts");
    const qs: string[] = [];
    let exists = false;
    const q = async (s: string) => { qs.push(s); return s.startsWith("select") && exists ? [{ x: 1 }] : []; };
    const url = "postgres://network_backend:" + encodeURIComponent("a'b" + "x".repeat(30)) + "@h:5432/railway";
    expect(await ensureServiceLogin(q, url)).toEqual({ role: "network_backend", created: true });
    expect(qs[1]).toBe("begin");
    expect(qs[2]).toContain("password 'a''b");
    expect(qs[2]).toContain("nosuperuser nobypassrls");
    expect(qs[3]).toBe("grant network_service to network_backend");
    expect(qs[5]).toBe("commit");
    exists = true; qs.length = 0;
    expect(await ensureServiceLogin(q, url)).toEqual({ role: "network_backend", created: false });
    expect(qs.length).toBe(1);
    await expect(ensureServiceLogin(q, "postgres://postgres:" + "x".repeat(30) + "@h/db")).rejects.toThrow();
    await expect(ensureServiceLogin(q, "postgres://bad-name:" + "x".repeat(30) + "@h/db")).rejects.toThrow();
    exists = false;
    await expect(ensureServiceLogin(q, "postgres://svc:short@h/db")).rejects.toThrow();
  });
});

describe("apps/backend/Dockerfile runtime & migration asset coverage", () => {
  test("Railway watches the backend image inputs", () => {
    const { build } = parseToml(readFileSync(resolve(import.meta.dirname, "railway.toml"), "utf8"));
    if (!build || typeof build !== "object" || !("watchPatterns" in build)) throw new Error("Missing Railway build watch paths");
    const { watchPatterns } = build;
    if (!Array.isArray(watchPatterns) || !watchPatterns.every(pattern => typeof pattern === "string")) {
      throw new Error("Railway build watch paths must be a list of strings");
    }
    const imageInputs = [
      "apps/observatory/package.json",
      "apps/observatory/src/server.ts",
      "packages/platform/src/staff.ts",
      "apps/observatory/tsconfig.json",
      "apps/observatory/web/main.tsx",
      "apps/site/public/fonts/host-grotesk.woff2",
      "apps/backend/Dockerfile",
      "packages/engine/src/clef-relay-weights.json",
      "packages/network/service/qualified.json",
      "packages/network/package.json",
      "pnpm-lock.yaml",
      "packages/scripts/setup-vibestack.ts",
    ];
    const otherChanges = [
      "apps/observatory/test/apps.test.ts",
      "apps/backup/railway.toml",
      "packages/sim/evals/review/judge-answers.jsonl",
      "apps/peon.biz/wrangler.toml",
      "packages/claude-plugin/skills/peon-biz/SKILL.md",
    ];
    const dir = mkdtempSync(resolve(tmpdir(), "network-railway-watch-"));
    try {
      const init = spawnProcessSync(["git", "init", "--quiet", "--template="], { cwd: dir });
      if (!init.success) throw new Error(init.stderr.toString());
      writeFileSync(resolve(dir, ".gitignore"), watchPatterns.join("\n") + "\n");
      const check = spawnProcessSync([
        "git", "-c", "core.excludesFile=", "check-ignore", "--no-index", "--", ...imageInputs, ...otherChanges,
      ], { cwd: dir });
      expect(check.stderr.toString()).toBe("");
      const watched = new Set(check.stdout.toString().trim().split("\n"));
      expect(imageInputs.filter(file => !watched.has(file))).toEqual([]);
      expect(otherChanges.filter(file => watched.has(file))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("copies and un-ignores every SQL migration, runtime weights/eval JSON, and build helper", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const dockerfile = readFileSync(resolve(import.meta.dirname, "Dockerfile"), "utf8");
    const dockerignore = readFileSync(resolve(import.meta.dirname, "Dockerfile.dockerignore"), "utf8");

    const copiedSources = [...dockerfile.matchAll(/^COPY (?!.*--from=)(.+)$/gm)]
      .flatMap(m => m[1]!.split(/\s+/).slice(0, -1))
      .filter(source => !source.startsWith("--"))
      .map(source => source.replace(/^\.\//, "").replace(/\/$/, ""));
    const ignoreRules = dockerignore
      .split("\n")
      .map(line => line.trim().replace(/\/$/, ""))
      .filter(line => line && !line.startsWith("#"));
    const pruned = [...dockerfile.matchAll(/^RUN\s+rm\s+-rf\s+(.+)$/gm)]
      .flatMap(m => m[1]!.trim().split(/\s+/))
      .map(p => p.replace(/^\.\//, "").replace(/\/$/, ""));

    const copiedFromContext = (file: string) => {
      const parts = file.split("/");
      const paths = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
      const rule = ignoreRules.findLast(pattern => paths.some(path => matchesGlob(path, pattern.replace(/^!/, ""))));
      if (rule && !rule.startsWith("!")) return false;
      return copiedSources.some(source => source === "." || paths.some(path => matchesGlob(path, source)));
    };

    const requiredRuntimeFiles = [
      ...migrations().map(m => relative(repoRoot, m.file).replaceAll("\\", "/")),
      "apps/site/public/fonts/host-grotesk.woff2",
      "packages/engine/src/clef-relay-weights.json",
      "packages/network/service/qualified.json",
    ];
    for (const rel of requiredRuntimeFiles) {
      expect(existsSync(resolve(repoRoot, rel)), `${rel} must exist in repo`).toBe(true);
      expect(copiedFromContext(rel), `${rel} must be copied from the backend build context`).toBe(true);
      expect(pruned.some(dir => rel === dir || rel.startsWith(`${dir}/`)), `${rel} must survive pruning`).toBe(false);
    }

    expect(copiedSources).toContain("packages/scripts/setup-vibestack.ts");
    expect(copiedFromContext("packages/scripts/setup-vibestack.ts")).toBe(true);
    expect(dockerfile).toContain("RUN node packages/scripts/setup-vibestack.ts");
    expect(dockerfile).toContain("rm -rf .vibestack");
    expect(pruned).toContain("packages/test");
    expect(dockerignore).toContain("packages/test/**");
    const rootPackage = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
    expect(rootPackage.devDependencies["@vibestack/thenetwork"]).toBeDefined();
    expect(rootPackage.dependencies?.["@vibestack/thenetwork"]).toBeUndefined();
    for (const rel of [
      "packages/test/emulation/provider",
      "packages/test/emulation/emulators/manifest.json",
      "packages/test/emulation/emulate-stack.ts",
    ]) {
      expect(existsSync(resolve(repoRoot, rel)), `${rel} must exist in repo`).toBe(true);
      expect(copiedFromContext(rel), `${rel} must stay out of the backend build`).toBe(false);
    }
  });

  test("declares every external runtime import in its package's production dependencies (pnpm install --prod)", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const runtimeTrees = [
      "apps/backend",
      "packages/core/src",
      "packages/db",
      "packages/platform/src",
      "packages/network/src",
      "packages/network/service",
      "packages/mcp/src",
      "packages/blooio/src",
      "packages/engine/src",
      "packages/notify/src",
      "apps/observatory/src",
    ];
    const importRe = /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"\n]+)['"]|import\(\s*['"]([^'"\n]+)['"]\s*\)/g;
    const typeOnlyRe = /^\s*(?:import|export)\s+type\b/;
    const pkgCache = new Map<string, { file: string; name?: string; deps: Set<string> }>();
    const readPkg = (dir: string): { file: string; name?: string; deps: Set<string> } => {
      const cached = pkgCache.get(dir);
      if (cached) return cached;
      const candidate = resolve(dir, "package.json");
      if (existsSync(candidate)) {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: string; dependencies?: Record<string, string> };
        const info = { file: relative(repoRoot, candidate).replaceAll("\\", "/"), name: parsed.name, deps: new Set(Object.keys(parsed.dependencies ?? {})) };
        pkgCache.set(dir, info);
        return info;
      }
      if (dir === repoRoot) throw new Error("root package.json missing");
      const parent = readPkg(dirname(dir));
      pkgCache.set(dir, parent);
      return parent;
    };
    const barePkg = (spec: string): string | undefined => {
      if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:") || spec.startsWith("bun:")) return undefined;
      if (spec.startsWith("@")) {
        const parts = spec.split("/");
        return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
      }
      return spec.split("/")[0];
    };
    const missing: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          if (["test", "tests", "fixtures", "node_modules", "dist", "deploy"].includes(entry.name)) continue;
          walk(full);
          continue;
        }
        if (!/\.(?:ts|tsx|js|mjs)$/.test(entry.name)) continue;
        if (/\.(?:test|spec|stories|d)\.(?:ts|tsx|js|mjs)$/.test(entry.name)) continue;
        const pkg = readPkg(dirname(full));
        const lines = readFileSync(full, "utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (typeOnlyRe.test(line)) continue;
          const trimmed = line.trim();
          if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
          for (const m of line.matchAll(importRe)) {
            const spec = m[1] ?? m[2]!;
            const dep = barePkg(spec);
            if (!dep || dep === pkg.name) continue;
            if (!pkg.deps.has(dep)) {
              missing.push(`${relative(repoRoot, full).replaceAll("\\", "/")}:${i + 1} imports "${dep}" (not in ${pkg.file} dependencies)`);
            }
          }
        }
      }
    };
    for (const tree of runtimeTrees) {
      const full = resolve(repoRoot, tree);
      walk(full);
    }
    expect(missing).toEqual([]);
  });
});

describe("serveHttp Host header validation", () => {
  const sendRaw = (port: number, payload: string): Promise<string> =>
    new Promise((resolveResponse, reject) => {
      const chunks: Buffer[] = [];
      const socket = createConnection({ host: "127.0.0.1", port }, () => {
        socket.write(payload);
      });
      socket.on("data", chunk => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
      socket.on("end", () => resolveResponse(Buffer.concat(chunks).toString("utf8")));
      socket.on("error", reject);
    });

  test("rejects injected or malformed Host headers on HTTP and WebSocket upgrades while allowing valid IPv6-mapped hosts", async () => {
    const seen: string[] = [];
    const srv = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seen.push(new URL(req.url).pathname);
        return new Response("ok", { status: 200 });
      },
      websocket: { message() {} },
    });
    try {
      const badCases = [
        "GET /public HTTP/1.1\r\nHost: evil.com/admin?\r\nConnection: close\r\n\r\n",
        "GET /public HTTP/1.1\r\nHost: evil.com/admin\r\nConnection: close\r\n\r\n",
        "GET //evil.com/api HTTP/1.1\r\nHost: \r\nConnection: close\r\n\r\n",
        "GET /public HTTP/1.1\r\nHost: user@evil.com\r\nConnection: close\r\n\r\n",
        "GET /public HTTP/1.1\r\nHost: example.com:99999\r\nConnection: close\r\n\r\n",
        "GET /public HTTP/1.1\r\nHost: evil.com#frag\r\nConnection: close\r\n\r\n",
        "GET /public HTTP/1.1\r\nHost: evil.com?x=1\r\nConnection: close\r\n\r\n",
        "GET /public HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n",
        "GET /public HTTP/1.1\r\nHost: evil.com\\path\r\nConnection: close\r\n\r\n",
      ];
      for (const raw of badCases) {
        const res = await sendRaw(srv.port, raw);
        expect(res.startsWith("HTTP/1.1 400")).toBe(true);
      }
      expect(seen).toEqual([]);

      const upgradeRes = await sendRaw(
        srv.port,
        "GET /ws HTTP/1.1\r\nHost: evil.com/admin?\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
      expect(upgradeRes.startsWith("HTTP/1.1 400")).toBe(true);
      expect(seen).toEqual([]);

      const okRes = await sendRaw(
        srv.port,
        `GET /public HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(okRes.startsWith("HTTP/1.1 200")).toBe(true);

      const ipv6MappedRes = await sendRaw(
        srv.port,
        `GET /ipv6-mapped HTTP/1.1\r\nHost: [::ffff:127.0.0.1]:${srv.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(ipv6MappedRes.startsWith("HTTP/1.1 200")).toBe(true);

      const ipv6ExpandedRes = await sendRaw(
        srv.port,
        `GET /ipv6-expanded HTTP/1.1\r\nHost: [0:0:0:0:0:0:0:1]:${srv.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(ipv6ExpandedRes.startsWith("HTTP/1.1 200")).toBe(true);
      expect(seen).toEqual(["/public", "/ipv6-mapped", "/ipv6-expanded"]);
    } finally {
      await srv.stop(true);
    }
  });
});
