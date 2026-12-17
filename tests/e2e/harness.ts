// The whole platform in one process, wired as in production (docs/runbook-platform.md section 2):
//   four site servers (the built static files, and the production router code, deploy/router.ts, for
//   /api/*, /mcp, /oauth/* and /.well-known/oauth-*)  ->  the shared backend (deploy/backend
//   createBackend, the Network service, the platform API, the MCP server)  ->  Postgres (:54339, a
//   database of its own per test process, every migration applied).
// Nothing is sent: the channel adapter is dry-run and OTP codes come from a fake provider that keeps
// them. One SimClock drives the service, the router signatures, the backend's proxy check and the MCP
// server, so the tests can move time (OTP gaps, the daily engine run) and every signature check agrees.
import { serveHttp, type HttpServer } from "../../packages/core/src/runtime/http.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessVerifier } from "../../apps/observatory/src/staff.ts";
import { BlooioAdapter as ProviderBlooioAdapter, BlooioClient } from "../../packages/blooio/src/index.ts";
import { SimClock } from "../../packages/core/src/clock.ts";
import { judgeLLM, type FallbackInfo } from "../../packages/core/src/llm.ts";
import { createBackend, ipOf, loadConfig, type Logger } from "../../deploy/backend/backend.ts";
import { pkceS256 } from "../../packages/mcp/src/util.ts";
import { type McpHandler } from "../../packages/mcp/src/index.ts";
import { BlooioAdapter, DryRunAdapter } from "../../packages/network/service/channel.ts";
import { CloudChannelAdapter } from "../../packages/network/service/cloud-channel.ts";
import type { ChannelAdapter } from "../../packages/blooio/src/types.ts";
import { createServiceMcp } from "../../packages/network/service/serve.ts";
import { NetworkService, WEBHOOK_PATH } from "../../packages/network/service/service.ts";
import { makeClefRaterFromEnv } from "../../packages/engine/src/packs/dating/clef.ts";
import { clefRelayClassifierFromEnv } from "../../packages/engine/src/relayClef.ts";
import { holdEveryItem, modelReviewJudge, type ReviewJudge } from "../../packages/engine/src/reviewJudge.ts";
import { type AppId, type AppInfo, DEFAULT_HOST_MAP } from "../../packages/platform/src/apps.ts";
import { otpProviderFromEnv, type OtpProvider } from "../../packages/platform/src/otp.ts";
import { photoScreenFromEnv } from "../../packages/platform/src/photo-screen.ts";
import { LocalDiskPhotoStorage, photoStorageFromEnv, type PhotoRater, type PhotoStorage } from "../../packages/platform/src/photos.ts";
import { turnstileFromEnv } from "../../packages/platform/src/turnstile.ts";
import { dropDb, migratedDb, pgAvailable } from "../../packages/platform/test/pg.ts";
import { signBlooioPayload } from "../../packages/blooio/src/blooio/webhook.ts";
import { serveSite } from "../../scripts/sites-dev.ts";
import { buildSite, SITES, type Site } from "../../sites/sites.ts";
import { TwinFleet } from "@vibestack/thenetwork/twins/index.ts";

export { pgAvailable };
if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("tests/e2e needs Postgres (REQUIRE_PG=1)");

export const PROXY_SECRET = "e2e-proxy-secret-0123456789abcdef0123456789abcdef";
export const WEBHOOK_SECRET = "whsec_e2e_shared";
export const ADMIN_TOKEN = "e2e-admin-token-0123456789abcdef";
export const SAFETY_TOKEN = "e2e-slop-safety-token-0123456789abcdef";
/** The Eliza gateway's signing secret (SERVICE_TURN_SECRET): the tests sign /internal/turn and /internal/set-state as the gateway does. */
export const TURN_SECRET = "e2e-service-turn-secret-0123456789abcdef";
/** 9:30 in New York (EDT): inside the daily engine run window. */
export const START = Date.UTC(2026, 9, 8, 13, 30);

let phoneSeq = 0;
/** A fresh fictional number (555-01xx is reserved for fiction). */
export const newPhone = () => `+1212555${String(100 + ++phoneSeq).padStart(4, "0")}`;

/** Keeps every code it would have texted. */
export class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly sent: Array<{ e164: string; app: string; code: string }> = [];
  async send(e164: string, app: AppInfo) {
    const code = String(100000 + ((this.sent.length * 7919) % 900000));
    this.sent.push({ e164, app: app.id, code });
    return { code };
  }
  last(e164: string) { return [...this.sent].reverse().find(s => s.e164 === e164)?.code; }
}

/** A browser: one cookie jar for every 127.0.0.1 site (cookies are not port-scoped, as in a real browser). */
export class Browser {
  readonly jar = new Map<string, string>();
  header() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "); }
  take(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      const k = pair!.slice(0, i).trim(), v = pair!.slice(i + 1).trim();
      if (!v || /max-age=0\b/i.test(c)) this.jar.delete(k); else this.jar.set(k, v);
    }
  }
}

export interface SiteHandle { site: Site; origin: string; port: number }

export interface Stack {
  url: string;
  clock: SimClock;
  svc: NetworkService;
  mcp: McpHandler;
  otp: FakeOtp;
  fleet?: TwinFleet;
  accessVerifier?: AccessVerifier;
  backendOrigin: string;
  sites: Record<AppId, SiteHandle>;
  site(app: AppId, path: string, init?: RequestInit & { browser?: Browser; json?: unknown; form?: Record<string, string> | URLSearchParams }): Promise<Response>;
  text(from: string, body: string): Promise<string>;
  staff(path: string, body: unknown): Promise<Response>;
  setPrivateOpenAiApps(apps: readonly AppId[]): Promise<void>;
  close(): Promise<void>;
}

export type TwinStack = Omit<Stack, "otp" | "fleet"> & {
  fleet: TwinFleet;
  twinEnv: Record<string, string | undefined>;
};

export interface StartStackOptions {
  privateOpenAiApps?: readonly AppId[];
  slopCity?: "sf";
  extraNetwork?: "ntwrk:sf";
  allFiveCities?: boolean;
  simulatedOutbound?: { provider: ChannelAdapter & { kind: "sim" }; line: string };
  reviewJudge?: ReviewJudge;
  relayClassifier?: Parameters<typeof NetworkService.fromDatabase>[0]["relayClassifier"];
  staffTokens?: string;
  slopPhotoReviewer?: boolean;
  photoStorage?: PhotoStorage;
  photoRater?: PhotoRater;
  log?: Logger;
  twins?: boolean;
  twinOtp?: "twilio" | "blooio";
  twinChannel?: "blooio" | "eliza_cloud";
  twinCloudAuthApp?: AppId;
  twinFallbackCollector?: (info: FallbackInfo) => void;
  twinEnv?: Record<string, string | undefined>;
}

function buildTwinJudgeLLM(env: Record<string, string | undefined>, onFallback?: (info: FallbackInfo) => void) {
  const keys = ["SURPLUS_BASE_URL", "SURPLUS_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_KEY", "JUDGE_PROVIDER", "JUDGE_MODEL"] as const;
  const prev = new Map<string, string | undefined>();
  for (const k of keys) {
    prev.set(k, process.env[k]);
    const v = env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return judgeLLM({ retryBaseMs: 5, maxRetries: 1, ...(onFallback ? { onFallback } : {}) });
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

let stackSequence = 0;

export async function startStack(o: StartStackOptions & { twins: true }): Promise<TwinStack>;
export async function startStack(o?: StartStackOptions & { twins?: false }): Promise<Stack>;
export async function startStack(o: StartStackOptions = {}): Promise<Stack | TwinStack> {
  const url = await migratedDb(`e2e_${++stackSequence}`);
  if (!o.allFiveCities || o.slopCity || o.extraNetwork) {
    const setup = new SQL({ url, max: 1 });
    if (!o.allFiveCities) {
      await setup`delete from platform.networks where city <> 'nyc' and matching_enabled = false`;
    }
    if (o.slopCity) {
      await setup`update platform.networks set id='slop:sf', city='sf' where app_id='slop'`;
    }
    if (o.extraNetwork) {
      await setup`insert into platform.networks (id,app_id,city,matching_enabled) values (${o.extraNetwork},'ntwrk','sf',false) on conflict (id) do nothing`;
    }
    await setup.close();
  }
  const clock = new SimClock(START);
  const log = o.log ?? { info() {}, warn() {}, error() {} };
  const write = (message: string) => log.info(message);
  const hostMap: Record<string, AppId> = { ...DEFAULT_HOST_MAP };

  if (o.twins) {
    const fleet = await TwinFleet.start({ clock });
    const {
      NETWORK_CLOUD_AUTH_MODE: _cloudAuthMode,
      NETWORK_CLOUD_AUTH_LOGIN_ORIGIN: _cloudAuthLoginOrigin,
      NETWORK_CLOUD_AUTH_API_ORIGIN: _cloudAuthApiOrigin,
      NETWORK_CLOUD_AUTH_SITE_ORIGIN: _cloudAuthSiteOrigin,
      NETWORK_CLOUD_AUTH_SERVER_TOKEN: _cloudAuthToken,
      ...fleetEnv
    } = fleet.env();
    const env: Record<string, string | undefined> = {
      ...fleetEnv,
      PLATFORM_ENV: "dev",
      PLATFORM_PROXY_SECRET: PROXY_SECRET,
      SERVICE_TURN_SECRET: fleet.elizaCloud.serviceSecret,
      OTP_PROVIDER: o.twinOtp ?? "twilio",
      PHOTO_STORAGE: "r2",
      NETWORK_CALENDAR_FREE_BUSY_SECRET: fleet.elizaCloud.calendarSecret,
      NETWORK_CLOUD_DELIVERY_ORIGIN: fleet.elizaCloud.httpsOrigin,
      JUDGE_PROVIDER: "surplus",
      JUDGE_MODEL: "gpt-6-luna",
      ...o.twinEnv,
    };
    const twinWebhookSecret = fleet.blooio.webhookSecret;
    const twinJudge = o.reviewJudge ?? modelReviewJudge(buildTwinJudgeLLM(env, o.twinFallbackCollector), "gpt-6-luna");
    const twinPhotoStorage = photoStorageFromEnv(env);
    if (!twinPhotoStorage) throw new Error("R2PhotoStorage failed to initialize from TwinFleet env");
    const twinPhotoRater = makeClefRaterFromEnv(env);
    const twinPhotoScreen = photoScreenFromEnv(env);
    const twinRelayClassifier = clefRelayClassifierFromEnv(env);
    const twinTurnstile = turnstileFromEnv(env);
    const twinOtpProvider = otpProviderFromEnv(env);
    const twinChannel = o.twinChannel ?? "blooio";
    const svc = await NetworkService.fromDatabase({
      url,
      clock,
      env,
      instance: "e2e-twins",
      tokens: [`admin:${ADMIN_TOKEN},safety@slop:${SAFETY_TOKEN}`, ...(o.staffTokens ? [o.staffTokens] : [])].join(","),
      webhookSecret: twinWebhookSecret,
      lumaWebhookSecret: fleet.luma.webhookSecret,
      network: { seed: 1 },
      log: write,
      reviewJudge: twinJudge,
      photoStorage: twinPhotoStorage,
      photoRater: twinPhotoRater,
      photoScreen: twinPhotoScreen,
      relayClassifier: twinRelayClassifier,
      calendarFreeBusyFetch: fleet.tls.fetch,
      publicApi: {
        otp: twinOtpProvider,
        turnstile: twinTurnstile,
        minStartMs: 0,
        minVerifyMs: 0,
        ipOf,
        hostMap,
        otpLimits: { perIpPerHour: 10_000, verifyPerIpPerHour: 10_000 },
        cloudValidationTtlMs: 0,
      },
      adapter: (_net, rt) => twinChannel === "eliza_cloud"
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
            provider: new ProviderBlooioAdapter(new BlooioClient({ apiKey: fleet.blooio.apiKey, env }), fleet.blooio.defaultLine),
            from: fleet.blooio.defaultLine,
            app: rt.app.id,
            city: rt.city,
            env,
            log: write,
          }),
    });
    await svc.start();

    const config = loadConfig({ ...env, DATABASE_URL: url, PORT: "0", BACKEND_STAFF: "off", MIGRATE_ON_BOOT: "0" });
    const pingSql = new SQL({ url, max: 1 });
    let mcp: McpHandler | undefined;
    const backend = createBackend({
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
      mcp: async req => (mcp ? mcp.fetch(req) : undefined),
    });
    const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: (req, s) => backend.publicFetch(req, s) });
    const backendOrigin = `http://127.0.0.1:${server.port}`;

    const dist = mkdtempSync(join(tmpdir(), "e2e-sites-"));
    const sites = {} as Record<AppId, SiteHandle>;
    const siteServers: HttpServer[] = [];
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
      const r = await buildSite(s, outdir, siteBuildEnv);
      if (!r.ok) throw new Error(`build failed for ${s.domain}: ${r.logs.join("\n")}`);
      const up = await serveSite(s, { port: 0, apiOrigin: backendOrigin, outdir, proxySecret: PROXY_SECRET, now: () => clock.now(), env: siteBuildEnv });
      siteServers.push(up);
      sites[s.app] = { site: s, port: up.port!, origin: `http://127.0.0.1:${up.port}` };
      hostMap[`127.0.0.1:${up.port}`] = s.app;
    }
    if (o.twinCloudAuthApp) {
      env.NETWORK_CLOUD_AUTH_MODE = "staging-local";
      env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN = fleet.elizaCloud.origin;
      env.NETWORK_CLOUD_AUTH_API_ORIGIN = fleet.elizaCloud.origin;
      env.NETWORK_CLOUD_AUTH_SITE_ORIGIN = sites[o.twinCloudAuthApp].origin;
      env.NETWORK_CLOUD_AUTH_SERVER_TOKEN = fleet.elizaCloud.stagingServerToken;
    }
    const devOrigins = Object.fromEntries(Object.values(sites).map(h => [h.site.app, h.origin]));
    mcp = await createServiceMcp(svc, { env, databaseUrl: url, proxySecret: PROXY_SECRET, devOrigins, privateOpenAiApps: o.privateOpenAiApps, log: write });
    if (!mcp) throw new Error("the MCP server did not start");

    const accessVerifier = new AccessVerifier({
      team: fleet.cfAccess.team,
      aud: fleet.cfAccess.aud,
      certsUrl: fleet.cfAccess.certsUrl,
      now: () => clock.now(),
      cacheMs: 60_000,
    });
    let evt = 0;
    return {
      url,
      clock,
      svc,
      get mcp() { return mcp!; },
      fleet,
      twinEnv: env,
      accessVerifier,
      backendOrigin,
      sites,
      async setPrivateOpenAiApps(apps) {
        const old = mcp;
        mcp = await createServiceMcp(svc, { env, databaseUrl: url, proxySecret: PROXY_SECRET, devOrigins, privateOpenAiApps: apps, migrate: false, log: write });
        if (!mcp) throw new Error("the MCP server did not restart");
        await (old!.store as unknown as { close?(): Promise<void> }).close?.();
      },
      async site(app, path, init = {}) {
        const { browser, json, form, ...rest } = init;
        const h = sites[app];
        const headers = new Headers(rest.headers);
        if (browser?.jar.size) headers.set("cookie", browser.header());
        let body = rest.body;
        if (json !== undefined) { headers.set("content-type", "application/json"); body = JSON.stringify(json); }
        if (form) { headers.set("content-type", "application/x-www-form-urlencoded"); body = new URLSearchParams(form).toString(); }
        const method = rest.method ?? (body !== undefined ? "POST" : "GET");
        if (method === "POST" && !headers.has("origin")) {
          if (form) { headers.set("origin", "null"); headers.set("sec-fetch-site", "same-origin"); }
          else headers.set("origin", h.origin);
        }
        const res = await fetch(`${h.origin}${path}`, { ...rest, method, headers, body, redirect: "manual" });
        browser?.take(res);
        return res;
      },
      async text(from, body) {
        const n = ++evt;
        const built = fleet.blooio.buildWebhook({
          version: "2026-10-01",
          type: "message.received",
          data: { message_id: `msg_e2e_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" },
        });
        const res = await fetch(`${backendOrigin}${WEBHOOK_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...built.headers },
          body: built.rawBody,
        });
        if (res.status !== 200) throw new Error(`webhook answered ${res.status}: ${await res.text()}`);
        clock.advance(60_000);
        return ((await res.json()) as { result: string }).result;
      },
      staff(path, body) {
        return svc.fetch(new Request(`http://127.0.0.1${path}`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
      },
      async close() {
        for (const s of siteServers) await s.stop(true);
        await backend.shutdown([server]);
        await (mcp as unknown as { store: { close?(): Promise<void> } }).store.close?.().catch(() => {});
        await pingSql.close().catch(() => {});
        await fleet.stop();
        rmSync(dist, { recursive: true, force: true });
        await dropDb(url);
      },
    };
  }

  const photoDir = mkdtempSync(join(tmpdir(), "e2e-photos-"));
  const env = { PLATFORM_ENV: "dev", PLATFORM_PROXY_SECRET: PROXY_SECRET, SERVICE_TURN_SECRET: TURN_SECRET };
  const otp = new FakeOtp();
  const outbound = o.simulatedOutbound;
  const svc = await NetworkService.fromDatabase({
    url, clock, env, instance: "e2e", tokens: [`admin:${ADMIN_TOKEN},safety@slop:${SAFETY_TOKEN}`, ...(o.staffTokens ? [o.staffTokens] : [])].join(","), webhookSecret: WEBHOOK_SECRET,
    network: { seed: 1 }, log: write, reviewJudge: o.reviewJudge ?? holdEveryItem.judge,
    ...(o.relayClassifier ? { relayClassifier: o.relayClassifier } : {}),
    // Every test browser is 127.0.0.1: the per-IP OTP limits (unit-tested in packages/platform) would stop the suite.
    publicApi: { otp, minStartMs: 0, minVerifyMs: 0, ipOf, hostMap, otpLimits: { perIpPerHour: 10_000, verifyPerIpPerHour: 10_000 } },
    adapter: (_net, rt) => outbound ? new BlooioAdapter({ clock, provider: outbound.provider, from: outbound.line,
      app: rt.app.id, city: rt.city, env, log: write }) : new DryRunAdapter(write),
    // Photos on (a local folder): the age gate is tested end to end, with an adult control.
    photoStorage: o.photoStorage ?? new LocalDiskPhotoStorage(photoDir), photoRater: o.photoRater,
  });
  await svc.start();

  const config = loadConfig({ ...env, DATABASE_URL: url, PORT: "0", BACKEND_STAFF: "off", MIGRATE_ON_BOOT: "0" });
  let mcp: McpHandler | undefined;
  const backend = createBackend({
    svc, config, log, ping: async () => true, now: () => clock.now(),
    mcp: async req => (mcp ? mcp.fetch(req) : undefined),
  });
  const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: (req, s) => backend.publicFetch(req, s) });
  const backendOrigin = `http://127.0.0.1:${server.port}`;

  const dist = mkdtempSync(join(tmpdir(), "e2e-sites-"));
  const sites = {} as Record<AppId, SiteHandle>;
  const siteServers: HttpServer[] = [];
  for (const s of SITES) {
    const outdir = join(dist, s.domain);
    const r = await buildSite(s, outdir, { ...process.env, BACKEND_ORIGIN: "", MCP_URL: "", TURNSTILE_SITE_KEY: "", DEPLOY_TARGET: "" });
    if (!r.ok) throw new Error(`build failed for ${s.domain}: ${r.logs.join("\n")}`);
    const up = await serveSite(s, { port: 0, apiOrigin: backendOrigin, outdir, proxySecret: PROXY_SECRET, now: () => clock.now() });
    siteServers.push(up);
    sites[s.app] = { site: s, port: up.port!, origin: `http://127.0.0.1:${up.port}` };
    hostMap[`127.0.0.1:${up.port}`] = s.app;
  }
  const devOrigins = Object.fromEntries(Object.values(sites).map(h => [h.site.app, h.origin]));
  mcp = await createServiceMcp(svc, { env, databaseUrl: url, proxySecret: PROXY_SECRET, devOrigins, privateOpenAiApps: o.privateOpenAiApps, log: write });
  if (!mcp) throw new Error("the MCP server did not start");

  let evt = 0;
  return {
    url, clock, svc, get mcp() { return mcp!; }, otp, backendOrigin, sites,
    async setPrivateOpenAiApps(apps) {
      const old = mcp;
      mcp = await createServiceMcp(svc, { env, databaseUrl: url, proxySecret: PROXY_SECRET, devOrigins, privateOpenAiApps: apps, migrate: false, log: write });
      if (!mcp) throw new Error("the MCP server did not restart");
      await (old!.store as unknown as { close?(): Promise<void> }).close?.();
    },
    async site(app, path, init = {}) {
      const { browser, json, form, ...rest } = init;
      const h = sites[app];
      const headers = new Headers(rest.headers);
      if (browser?.jar.size) headers.set("cookie", browser.header());
      let body = rest.body;
      if (json !== undefined) { headers.set("content-type", "application/json"); body = JSON.stringify(json); }
      if (form) { headers.set("content-type", "application/x-www-form-urlencoded"); body = new URLSearchParams(form).toString(); }
      const method = rest.method ?? (body !== undefined ? "POST" : "GET");
      // As a browser sends them: fetch() from the page carries the site's Origin; an HTML form POST from a
      // page with Referrer-Policy: no-referrer (the MCP pages) carries "Origin: null" and Sec-Fetch-Site.
      if (method === "POST" && !headers.has("origin")) {
        if (form) { headers.set("origin", "null"); headers.set("sec-fetch-site", "same-origin"); }
        else headers.set("origin", h.origin);
      }
      const res = await fetch(`${h.origin}${path}`, { ...rest, method, headers, body, redirect: "manual" });
      browser?.take(res);
      return res;
    },
    async text(from, body) {
      const n = ++evt;
      const raw = JSON.stringify({ id: `evt_e2e_${n}`, type: "message.received", api_version: "2026-10-01", created_at: clock.now(), organization_id: "org_e2e",
        data: { message_id: `msg_e2e_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" } });
      const res = await fetch(`${backendOrigin}${WEBHOOK_PATH}`, {
        method: "POST", headers: { "content-type": "application/json", "x-blooio-signature": signBlooioPayload(WEBHOOK_SECRET, raw, Math.floor(clock.now() / 1000)) }, body: raw,
      });
      if (res.status !== 200) throw new Error(`webhook answered ${res.status}: ${await res.text()}`);
      clock.advance(60_000);
      return ((await res.json()) as { result: string }).result;
    },
    staff(path, body) {
      return svc.fetch(new Request(`http://127.0.0.1${path}`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
    },
    async close() {
      for (const s of siteServers) await s.stop(true);
      await backend.shutdown([server]);
      await (mcp as unknown as { store: { close?(): Promise<void> } }).store.close?.().catch(() => {});
      rmSync(dist, { recursive: true, force: true });
      rmSync(photoDir, { recursive: true, force: true });
      await dropDb(url);
    },
  };
}

// ------------------------------------------------------------------ flows

/** Sign in on a site with a texted code (the fake provider's), as join.html does. Returns the session cookie name. */
export async function signIn(st: Stack, app: AppId, phone: string, b: Browser) {
  st.clock.advance(31_000); // the platform's 30 s gap between codes to one number
  const start = await st.site(app, "/api/auth/otp/start", { browser: b, json: { phone } });
  if (start.status !== 200) throw new Error(`otp/start on ${app}: ${start.status} ${await start.text()}`);
  const code = st.otp.last(phone);
  const verify = await st.site(app, "/api/auth/otp/verify", { browser: b, json: { phone, code } });
  if (verify.status !== 200) throw new Error(`otp/verify on ${app}: ${verify.status} ${await verify.text()}`);
  return `sid_${app}`;
}

/** The web join: sign in, then POST /api/join with the app's canonical opt-in version. */
export async function webJoin(st: Stack, app: AppId, phone: string, o: { age: number; firstName?: string; interests?: string[]; browser?: Browser } & Partial<Record<"about" | "neighborhood" | "homeCity" | "zip", string>>) {
  const b = o.browser ?? new Browser();
  await signIn(st, app, phone, b);
  const info = (await (await st.site(app, "/api/app")).json()) as { consent: { version: string } };
  // The fields an agent signup skill sends (sites/skills/*/SKILL.md "Join in this conversation").
  const profile = Object.fromEntries((["about", "neighborhood", "homeCity", "zip"] as const).filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  const res = await st.site(app, "/api/join", {
    browser: b,
    json: { firstName: o.firstName ?? "Rae", age: o.age, consent: { sms: true, version: info.consent.version }, ...(o.interests ? { interests: o.interests } : {}), ...profile },
  });
  return { b, res, body: (await res.json()) as Record<string, any> };
}

export const VERIFIER = "e2e-verifier-" + "A1b2C3d4e5F6g7H8i9J0k-._~".repeat(2);
export const REDIRECT = "https://client.example/callback";

/** An MCP client's OAuth dance on one site, through the site router: register, authorize, sign in, approve, token. */
export async function connectMcp(st: Stack, app: AppId, phone: string, o: { browser?: Browser; path?: string; redirect?: string; scope?: string } = {}) {
  const b = o.browser ?? new Browser();
  const redirect = o.redirect ?? REDIRECT;
  const reg = await st.site(app, "/oauth/register", { json: { client_name: "E2E Assistant", redirect_uris: [redirect], token_endpoint_auth_method: "none" } });
  const client = (await reg.json()) as Record<string, any>;
  if (reg.status !== 201 && reg.status !== 200) return { reg, client, token: undefined, html: "" };
  const resource = `${st.sites[app].origin}${o.path ?? "/mcp"}`;
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirect, code_challenge: pkceS256(VERIFIER), code_challenge_method: "S256", state: "e2e", resource, ...(o.scope ? { scope: o.scope } : {}) });
  const page = await st.site(app, `/oauth/authorize?${q}`, { browser: b });
  let html = await page.text();
  let done = page;
  if (!page.headers.has("location")) {
    const rid = /name="rid" value="([^"]+)"/.exec(html)?.[1];
    if (!rid) return { reg, client, token: undefined, html };
    if (!html.includes('action="/oauth/authorize/consent"')) {
      st.clock.advance(31_000);
      await st.site(app, "/oauth/authorize/phone", { browser: b, form: { rid, phone } });
      done = await st.site(app, "/oauth/authorize/code", { browser: b, form: { rid, code: st.otp.last(phone) ?? "000000" } });
      html = await done.clone().text();
    }
    if (done.status === 200 && html.includes('action="/oauth/authorize/consent"')) {
      done = await st.site(app, "/oauth/authorize/consent", { browser: b, form: { rid, decision: "approve" } });
    }
  }
  const loc = done.headers.get("location");
  const code = loc ? new URL(loc).searchParams.get("code") : null;
  if (!code) return { reg, client, token: undefined, html };
  const tok = await st.site(app, "/oauth/token", { form: { grant_type: "authorization_code", code, redirect_uri: redirect, client_id: client.client_id, code_verifier: VERIFIER, resource } });
  return { reg, client, location: loc!, token: (await tok.json()) as Record<string, any>, html };
}

export const MCP_VERSION = "2026-07-28";

/** One MCP JSON-RPC call (2026-07-28 headers and _meta) on a site's /mcp or /mcp/openai. */
export async function rpc(st: Stack, app: AppId, path: string, method: string, params: Record<string, unknown> = {}, token?: string) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": MCP_VERSION, "mcp-method": method };
  if (method === "tools/call") headers["mcp-name"] = String(params.name);
  if (token) headers.authorization = `Bearer ${token}`;
  const meta = { "io.modelcontextprotocol/protocolVersion": MCP_VERSION, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1" } };
  const res = await st.site(app, path, { headers, json: { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } } });
  const text = await res.text();
  return { res, body: text ? (JSON.parse(text) as Record<string, any>) : null };
}

/** The structured result of a tool call, or the error text. */
export function toolData(r: { body: Record<string, any> | null }): any {
  const result = r.body?.result;
  if (!result) return undefined;
  if (result.isError) return { error: result.content?.[0]?.text ?? "error" };
  return result.structuredContent;
}
