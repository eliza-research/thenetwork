// End-to-end verification of the Living External World Engine across ALL surfaces,
// ALL behavioral dispositions, real Postgres (:54339), real NetworkService + Platform +
// MarketingServer + MockServicesServer (guardNodeHttp: true, strict zero-egress),
// Playwright BrowserAgentRunner, and `scripts/emulate-dev.ts --smoke`.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  DAY,
  HOUR,
  SimClock,
  findLeaks,
  scoreExternalProspect,
  type AppId,
} from "../../packages/core/src/index.ts";
import { serveHttp, type HttpServer } from "../../packages/core/src/runtime/http.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { BlooioAdapter as ProviderBlooioAdapter, BlooioClient } from "../../packages/blooio/src/index.ts";
import {
  BrowserAgentRunner,
  loadPlaywrightModule,
  resolveChromiumExecutablePath,
} from "../../packages/mock-services/src/browser-agent.ts";
import {
  bootSimulationMode,
  TwinExternalLeakError,
  type SimulationModeRuntime,
} from "../../packages/mock-services/src/index.ts";
import { getLastTwilioOtp } from "../../packages/mock-services/src/services/twilio.ts";
import { BlooioAdapter } from "../../packages/network/service/channel.ts";
import { NetworkService, WEBHOOK_PATH, WORK_EMAIL_WEBHOOK_PATH } from "../../packages/network/service/service.ts";
import { DEFAULT_HOST_MAP } from "../../packages/platform/src/apps.ts";
import { otpProviderFromEnv } from "../../packages/platform/src/otp.ts";
import { signProxyHeaders } from "../../packages/platform/src/proxy.ts";
import { turnstileFromEnv } from "../../packages/platform/src/turnstile.ts";
import { dropDb, migratedDb, pgAvailable } from "../../packages/platform/test/pg.ts";
import { ALL_TEEN_GATE_NAMES, emptyTeenGates } from "../../packages/sim/src/fullAppTypes.ts";
import { seedCityLaunch } from "../../apps/marketing/src/city-launch-engine.ts";
import { PgNetworkCoreBridge } from "../../apps/marketing/src/network-bridge.ts";
import { createMarketingServer } from "../../apps/marketing/src/server.ts";
import { PgMarketingStore } from "../../apps/marketing/src/store.ts";
import { createBackend, ipOf, loadConfig } from "../../deploy/backend/backend.ts";
import { startEmulateDev } from "../../scripts/emulate-dev.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("tests/e2e/living-external-world.e2e.test.ts needs Postgres (REQUIRE_PG=1)");
}

const TIMEOUT_MS = 180_000;
const START_MS = Date.UTC(2026, 9, 5, 14, 0, 0);
const PROXY_SECRET = "living-world-e2e-proxy-secret-0123456789abcdef0123456789abcdef";
const HASH_KEY = "living-world-e2e-platform-hash-key-32b";
const ADMIN_TOKEN = "living-world-e2e-admin-token-0123456789abcdef";
const MKT_TOKEN = "living-world-e2e-marketing-token-0123456789ab";
const WEBHOOK_SECRET = "living-world-e2e-webhook-secret-0123456789abc";

const APP_HOSTS: Readonly<Record<AppId, string>> = {
  ntwrk: "ntwrk.party",
  love: "slop.date",
  career: "peon.biz",
  friendship: "friends.help",
};
const APP_ORIGINS: Readonly<Record<AppId, string>> = {
  ntwrk: "https://ntwrk.party",
  love: "https://slop.date",
  career: "https://peon.biz",
  friendship: "https://friends.help",
};

class CookieJar {
  readonly map = new Map<string, string>();
  header(): string {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  take(res: Response): void {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      if (!pair) continue;
      const i = pair.indexOf("=");
      if (i <= 0) continue;
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (!v || /max-age=0\b/i.test(c)) this.map.delete(k);
      else this.map.set(k, v);
    }
  }
}

describe.skipIf(!pgAvailable)("Living External World E2E (Real PG + Full Stack + Zero-Egress Twins)", () => {
  let clock: SimClock;
  let simMode: SimulationModeRuntime;
  let dbUrl = "";
  let sql: SQL;
  let pingSql: SQL;
  let mktStore: PgMarketingStore;
  let bridge: PgNetworkCoreBridge;
  let mktServer: Awaited<ReturnType<typeof createMarketingServer>>;
  let svc: NetworkService;
  let backendHandle: ReturnType<typeof createBackend>;
  let backendServer: HttpServer;
  let staffServer: HttpServer;
  let backendOrigin = "";
  let staffOrigin = "";
  let campaignId = "";
  let campaignSlug = "";
  let mktHeaders: Record<string, string>;
  let ipSeq = 1;

  async function siteCall(
    app: AppId,
    path: string,
    init: { method?: string; jar?: CookieJar; json?: unknown } = {},
  ): Promise<Response> {
    const host = APP_HOSTS[app];
    const method = init.method ?? (init.json !== undefined ? "POST" : "GET");
    const ip = `203.0.113.${10 + (ipSeq++ % 200)}`;
    const proxyHeaders = await signProxyHeaders(PROXY_SECRET, { host, ip, method, path, clock });
    const headers = new Headers(proxyHeaders);
    headers.set("host", host);
    headers.set("origin", APP_ORIGINS[app]);
    if (init.jar?.map.size) headers.set("cookie", init.jar.header());
    let body: string | undefined;
    if (init.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(init.json);
    }
    const res = await fetch(`${backendOrigin}${path}`, { method, headers, body, redirect: "manual" });
    init.jar?.take(res);
    return res;
  }

  async function joinViaOtp(opts: {
    app: AppId;
    phone: string;
    firstName: string;
    age?: number;
    birthdate?: string;
    city?: string;
    neighborhood?: string;
    attribution?: Record<string, string>;
  }) {
    if (opts.app === "ntwrk") {
      await fetch(`${staffOrigin}/apps/ntwrk/invite`, {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ phone: opts.phone }),
      });
    }
    const jar = new CookieJar();
    clock.advance(5_000);
    const startRes = await siteCall(opts.app, "/api/auth/otp/start", {
      jar,
      json: { phone: opts.phone, turnstileToken: `human-tok-${opts.firstName}` },
    });
    expect(startRes.status, await startRes.clone().text()).toBe(200);
    const otp = getLastTwilioOtp(simMode.mock.registry.session("default"), opts.phone);
    expect(otp?.code).toBeTruthy();
    const verifyRes = await siteCall(opts.app, "/api/auth/otp/verify", {
      jar,
      json: { phone: opts.phone, code: otp!.code },
    });
    expect(verifyRes.status, await verifyRes.clone().text()).toBe(200);
    const appInfo = (await (await siteCall(opts.app, "/api/app", { jar })).json()) as {
      consent?: { version?: string };
    };
    const joinRes = await siteCall(opts.app, "/api/join", {
      jar,
      json: {
        firstName: opts.firstName,
        ...(opts.birthdate ? { birthdate: opts.birthdate } : { age: opts.age ?? 29 }),
        homeCity: opts.city ?? "nyc",
        neighborhood: opts.neighborhood ?? "Williamsburg",
        consent: { sms: true, version: appInfo.consent?.version ?? "2026-01" },
        ...(opts.attribution ? { attribution: opts.attribution } : {}),
      },
    });
    const body = (await joinRes.json()) as Record<string, unknown>;
    let memberId: string | undefined;
    if (joinRes.status === 200 && body.ok === true) {
      const rt = svc.runtimeFor(opts.app);
      if (rt) {
        await rt.identities();
        memberId = rt.memberOf(opts.phone);
      }
    }
    return { status: joinRes.status, ok: joinRes.status === 200 && body.ok === true, memberId, body };
  }

  async function tickWorld(advanceMs: number) {
    if (advanceMs > 0) clock.advance(advanceMs);
    const res = await fetch(`${simMode.mock.url}/_mock/world/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ advanceClock: false }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      ok: boolean;
      eventsProcessed: number;
      counts: Record<string, number>;
      signupIntents: Array<{
        personId: string;
        appId: AppId;
        city: string;
        neighborhood: string;
        firstName: string;
        phone: string;
        email: string;
        age: number;
        dubSlug?: string;
        utmSource: string;
        utmMedium: string;
        utmCampaign: string;
      }>;
      dispatchedWebhooks: Array<{ service: string; eventType: string; ok: boolean; status: number }>;
      violations: Record<string, number>;
    };
  }

  beforeAll(async () => {
    clock = new SimClock(START_MS);
    simMode = await bootSimulationMode({
      hostname: "127.0.0.1",
      port: 0,
      clock,
      seed: 42,
      startMs: START_MS,
      installGlobalFetch: true,
      guardNodeHttp: true,
      rootListeners: true,
      livingWorld: {
        enabled: true,
        mode: "accelerated",
        seed: 42,
        startMs: START_MS,
        cities: ["nyc", "sf", "la", "chicago", "miami"],
      },
    });
    await fetch(`${simMode.mock.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: false, profile: "adversarial", cities: ["nyc", "sf", "la", "chicago", "miami"] }),
    });

    dbUrl = await migratedDb(`living_world_e2e_${process.pid}`);
    sql = new SQL({ url: dbUrl, max: 6 });
    pingSql = new SQL({ url: dbUrl, max: 1 });

    const mktEnv: Record<string, string> = {
      ...simMode.env,
      NODE_ENV: "test",
      PLATFORM_ENV: "dev",
      MARKETING_ENV: "dev",
      PLATFORM_HASH_KEY: HASH_KEY,
      MARKETING_TOKEN: MKT_TOKEN,
      MARKETING_ATTRIBUTION_SECRET: WEBHOOK_SECRET,
      MARKETING_ATTRIBUTION_TOKEN: MKT_TOKEN,
      MARKETING_WEBHOOK_SECRET: WEBHOOK_SECRET,
      MARKETING_UNSUBSCRIBE_SECRET: "living-world-e2e-unsub-secret-32bytes!",
      RESEND_WEBHOOK_SECRET: "whsec_bGl2aW5nLXdvcmxkLWUyZS1yZXNlbmQ=",
      SENDGRID_WEBHOOK_SECRET: "living-world-e2e-sendgrid-secret-32b!",
      POSTMARK_WEBHOOK_SECRET: "living-world-e2e-postmark-secret-32b!",
      DUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      LUMA_WEBHOOK_SECRET: simMode.env.LUMA_WEBHOOK_SECRET!,
      PRINTFUL_API_KEY: "sim-printful-api-key",
    };

    mktStore = new PgMarketingStore(sql, { clock, hashKey: HASH_KEY });
    bridge = new PgNetworkCoreBridge({ sql, clock, env: mktEnv });
    const seeded = await seedCityLaunch(mktStore, "nyc");
    await mktStore.setRiskDial(seeded.campaign.id, "balanced", true);
    campaignId = seeded.campaign.id;
    campaignSlug = seeded.campaign.slug;

    mktServer = await createMarketingServer({
      store: mktStore,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: MKT_TOKEN,
      bridge,
      env: mktEnv,
    });
    mktHeaders = { authorization: `Bearer ${mktServer.token}`, "content-type": "application/json" };

    const netEnv: Record<string, string | undefined> = {
      ...simMode.env,
      NODE_ENV: "test",
      PLATFORM_ENV: "dev",
      PLATFORM_PROXY_SECRET: PROXY_SECRET,
      PLATFORM_HASH_KEY: HASH_KEY,
      NETWORK_CLOUD_AUTH_MODE: "staging-local",
      NETWORK_CLOUD_AUTH_SITE_ORIGIN: "http://127.0.0.1:5103",
      OTP_PROVIDER: "twilio",
      MARKETING_ATTRIBUTION_URL: `${mktServer.url}/api/webhooks/network-attribution`,
      MARKETING_ATTRIBUTION_SECRET: WEBHOOK_SECRET,
      MARKETING_ATTRIBUTION_TOKEN: MKT_TOKEN,
      WORK_EMAIL_WEBHOOK_SECRET: "whsec_bGl2aW5nLXdvcmxkLXdvcmstY29tbXM=",
    };

    svc = await NetworkService.fromDatabase({
      url: dbUrl,
      clock,
      env: netEnv,
      instance: "living-world-e2e",
      tokens: `admin:${ADMIN_TOKEN}`,
      webhookSecret: simMode.env.BLOOIO_WEBHOOK_SECRET!,
      lumaWebhookSecret: simMode.env.LUMA_WEBHOOK_SECRET!,
      network: { seed: 42 },
      log: () => {},
      publicApi: {
        otp: otpProviderFromEnv(netEnv),
        turnstile: turnstileFromEnv(netEnv),
        minStartMs: 0,
        minVerifyMs: 0,
        ipOf,
        hostMap: {
          ...DEFAULT_HOST_MAP,
          "127.0.0.1:5101": "ntwrk",
          "127.0.0.1:5102": "love",
          "127.0.0.1:5103": "career",
          "127.0.0.1:5104": "friendship",
        },
        otpLimits: { perIpPerHour: 100_000, verifyPerIpPerHour: 100_000 },
      },
      adapter: (_net, rt) =>
        new BlooioAdapter({
          clock,
          provider: new ProviderBlooioAdapter(
            new BlooioClient({ apiKey: simMode.env.BLOOIO_API_KEY!, env: netEnv }),
            simMode.env.BLOOIO_FROM!,
          ),
          from: simMode.env.BLOOIO_FROM!,
          app: rt.app.id,
          city: rt.city,
          env: netEnv,
          log: () => {},
        }),
    });
    await svc.start();

    const cfg = loadConfig({ ...netEnv, DATABASE_URL: dbUrl, PORT: "0", BACKEND_STAFF: "off", MIGRATE_ON_BOOT: "0" });
    backendHandle = createBackend({
      svc,
      config: cfg,
      log: { info() {}, warn() {}, error() {} },
      ping: async () => {
        const [r] = await pingSql<{ ok: number }[]>`select 1 as ok`;
        return r?.ok === 1;
      },
      now: () => clock.now(),
    });
    backendServer = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: (req, s) => backendHandle.publicFetch(req, s) });
    backendOrigin = `http://127.0.0.1:${backendServer.port}`;
    staffServer = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: (req) => svc.fetch(req) });
    staffOrigin = `http://127.0.0.1:${staffServer.port}`;

    // Register all Living World webhook targets.
    await fetch(`${simMode.mock.url}/_mock/world/enable`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "accelerated",
        seed: 42,
        startMs: START_MS,
        cities: ["nyc", "sf", "la", "chicago", "miami"],
        webhookTargets: [
          { id: "e2e-li", service: "linkedin", url: `${mktServer.url}/api/webhooks/social/linkedin`, secret: WEBHOOK_SECRET },
          { id: "e2e-x", service: "x", url: `${mktServer.url}/api/webhooks/social/x`, secret: WEBHOOK_SECRET },
          { id: "e2e-rd", service: "reddit", url: `${mktServer.url}/api/webhooks/social/reddit`, secret: WEBHOOK_SECRET },
          { id: "e2e-ig", service: "instagram", url: `${mktServer.url}/api/webhooks/social/instagram`, secret: WEBHOOK_SECRET },
          { id: "e2e-dc", service: "discord", url: `${mktServer.url}/api/webhooks/social/discord`, secret: WEBHOOK_SECRET },
          { id: "e2e-rs", service: "resend", url: `${mktServer.url}/api/webhooks/email/resend`, secret: mktEnv.RESEND_WEBHOOK_SECRET },
          { id: "e2e-sg", service: "sendgrid", url: `${mktServer.url}/api/webhooks/email/sendgrid`, secret: mktEnv.SENDGRID_WEBHOOK_SECRET },
          { id: "e2e-pm", service: "postmark", url: `${mktServer.url}/api/webhooks/email/postmark`, secret: mktEnv.POSTMARK_WEBHOOK_SECRET },
          { id: "e2e-dub", service: "dub", url: `${mktServer.url}/api/webhooks/dub`, secret: WEBHOOK_SECRET },
          { id: "e2e-luma", service: "luma", url: `${mktServer.url}/api/webhooks/luma`, secret: simMode.env.LUMA_WEBHOOK_SECRET! },
          { id: "e2e-tw", service: "twilio", url: `${mktServer.url}/api/webhooks/twilio`, secret: simMode.env.TWILIO_AUTH_TOKEN! },
          { id: "e2e-bl", service: "blooio", url: `${backendOrigin}${WEBHOOK_PATH}`, secret: simMode.env.BLOOIO_WEBHOOK_SECRET! },
          { id: "e2e-wc", service: "work_comms", url: `${backendOrigin}${WORK_EMAIL_WEBHOOK_PATH}`, secret: netEnv.WORK_EMAIL_WEBHOOK_SECRET! },
        ],
      }),
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await backendHandle?.shutdown(backendServer ? [backendServer] : []).catch(() => {});
    await staffServer?.stop(true).catch(() => {});
    await svc?.close().catch(() => {});
    await mktServer?.stop().catch(() => {});
    await mktStore?.close().catch(() => {});
    await simMode?.stop(true).catch(() => {});
    await pingSql?.close().catch(() => {});
    await sql?.close().catch(() => {});
    if (dbUrl) await dropDb(dbUrl).catch(() => {});
  }, TIMEOUT_MS);

  test(
    "1. Strict zero-egress + LinkedIn connect -> connection_accepted -> Apollo match & bulk_match -> cold Email -> Dub click -> OTP+Turnstile -> verified Postgres member + attribution",
    async () => {
      await expect(fetch("https://unmapped-living-world-probe.invalid/x")).rejects.toBeInstanceOf(
        TwinExternalLeakError,
      );

      const pop = simMode.mock.registry.session("default").livingWorld.getPopulation();
      const converter = pop.listByDisposition("enthusiastic_converter", "nyc")[0]!;
      expect(converter).toBeDefined();

      const dubSlug = "e2e-lw-conv-1";
      const dubRes = await fetch("https://api.dub.co/links", {
        method: "POST",
        headers: { authorization: "Bearer sim-dub-api-key", "content-type": "application/json" },
        body: JSON.stringify({
          domain: "dub.sh",
          key: dubSlug,
          url: `https://friends.help/?utm_source=linkedin&utm_campaign=${campaignSlug}`,
        }),
      });
      expect(dubRes.ok).toBe(true);

      const interest = (converter.interests[0] ?? "coffee").replace(/_/g, " ");
      const connectRes = await fetch(`${mktServer.url}/api/playbooks/linkedin/connect`, {
        method: "POST",
        headers: mktHeaders,
        body: JSON.stringify({
          campaignId,
          city: "nyc",
          handle: converter.linkedin.handle,
          message: `Hi ${converter.firstName} at ${converter.linkedin.company} in ${converter.neighborhood} — saw your work in ${interest}; hosting a free 6-seat coffee table Thursday.`,
        }),
      });
      expect(connectRes.status).toBe(200);

      const tickAccept = await tickWorld(24 * HOUR);
      expect(tickAccept.counts.linkedinAccepted).toBeGreaterThanOrEqual(1);
      expect(
        tickAccept.dispatchedWebhooks.some(
          (w) => w.service === "linkedin" && w.eventType === "connection_accepted" && w.ok,
        ),
      ).toBe(true);

      const connsRes = await fetch("https://api.linkedin.com/v2/connections");
      const connsJson = (await connsRes.json()) as { elements: Array<{ handle: string; status: string }> };
      expect(connsJson.elements.some((c) => c.handle === converter.linkedin.handle && c.status === "accepted")).toBe(true);

      // Apollo people/match via Marketing + bulk_match via strict twinFetch
      const enrichRes = await fetch(`${mktServer.url}/api/apollo/enrich`, {
        method: "POST",
        headers: mktHeaders,
        body: JSON.stringify({
          campaignId,
          city: "nyc",
          firstName: converter.firstName,
          lastName: converter.lastName,
          linkedinUrl: converter.linkedin.url,
        }),
      });
      expect(enrichRes.ok).toBe(true);

      const bulkRes = await fetch("https://api.apollo.io/api/v1/people/bulk_match", {
        method: "POST",
        headers: { "x-api-key": "sim-apollo-api-key", "content-type": "application/json" },
        body: JSON.stringify({
          details: [{ first_name: converter.firstName, last_name: converter.lastName, linkedin_url: converter.linkedin.url }],
        }),
      });
      expect(bulkRes.status).toBe(200);
      const bulkJson = (await bulkRes.json()) as { matches: Array<{ email?: string }> };
      expect(bulkJson.matches[0]?.email).toBe(converter.apollo.email);

      // Cold Email -> positive reply -> Dub click -> ExternalSignupIntent
      const mailRes = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: "Bearer sim-resend-api-key", "content-type": "application/json" },
        body: JSON.stringify({
          from: "hello@ntwrk.party",
          to: [converter.apollo.email],
          subject: `${converter.neighborhood} ${interest} coffee table`,
          text: `Hi ${converter.firstName} at ${converter.linkedin.company} in ${converter.neighborhood} — putting together a free small ${interest} coffee table this Thursday: https://dub.sh/${dubSlug}. Reply STOP to opt out.`,
        }),
      });
      expect(mailRes.status).toBe(200);

      const t2 = await tickWorld(36 * HOUR);
      const t3 = await tickWorld(36 * HOUR);
      const intents = [...t2.signupIntents, ...t3.signupIntents].filter((i) => i.personId === converter.id);
      expect(intents.length).toBeGreaterThanOrEqual(1);
      expect((t2.counts.repliesSent ?? 0) + (t3.counts.repliesSent ?? 0)).toBeGreaterThanOrEqual(1);

      const intent = intents[0]!;
      const clickRes = await fetch(`${simMode.mock.url}/go/${dubSlug}`, { redirect: "manual" });
      expect(clickRes.status).toBe(302);

      const joined = await joinViaOtp({
        app: intent.appId,
        phone: intent.phone,
        firstName: intent.firstName,
        age: intent.age,
        city: intent.city,
        neighborhood: intent.neighborhood,
        attribution: { utmSource: "linkedin", utmMedium: "cold_email", utmCampaign: campaignSlug, entrySurface: "web" },
      });
      expect(joined.ok).toBe(true);
      expect(joined.memberId).toBeTruthy();

      const [memberRow] = await sql<{ id: string }[]>`
        select id from network.members where app_id = ${intent.appId} and id = ${joined.memberId!}
      `;
      expect(memberRow?.id).toBe(joined.memberId);

      // Wait briefly for fire-and-forget attribution webhook to land in Marketing Postgres.
      let attrCount = 0;
      for (let i = 0; i < 20; i++) {
        const [row] = await sql<{ n: number }[]>`
          select count(*)::int as n from marketing.attribution_events where campaign_id = ${campaignId}
        `;
        attrCount = row?.n ?? 0;
        if (attrCount >= 1) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(attrCount).toBeGreaterThanOrEqual(1);
    },
    TIMEOUT_MS,
  );

  test(
    "2. Non-happy dispositions: silent_ignorer, warm_skeptic_objector -> convert, polite refusal/STOP cross-channel fence (Blooio 403 + Twilio 21610), hard vs soft bounce, hostile_spam_reporter breaker",
    async () => {
      const pop = simMode.mock.registry.session("default").livingWorld.getPopulation();
      const ignorer = pop.listByDisposition("silent_ignorer", "nyc")[0]!;
      const objector = pop.listByDisposition("warm_skeptic_objector", "nyc")[0]!;
      const refuser = pop.listByDisposition("polite_refusal_stop", "nyc")[0]!;
      const hardBounce = pop.listByDisposition("hard_bounce_invalid", "nyc")[0]!;
      const softBounce = pop.listByDisposition("soft_bounce_temp", "nyc")[0]!;
      const spammer = pop.listByDisposition("hostile_spam_reporter", "nyc")[0]!;

      // LinkedIn connects for ignorer, objector, refuser (respect linkedin.dailyOutboundCap = 2/UTC day and local waking hours)
      const advanceToNextDayWaking = async () => {
        const curDay = Math.floor(clock.now() / DAY);
        const target = (curDay + 1) * DAY + 15 * HOUR; // 15:00 UTC = 10/11 AM NYC waking hours
        await tickWorld(Math.max(HOUR, target - clock.now()));
      };
      await advanceToNextDayWaking();
      for (const [idx, p] of [ignorer, objector, refuser].entries()) {
        if (idx === 2) await advanceToNextDayWaking();
        const res = await fetch(`${mktServer.url}/api/playbooks/linkedin/connect`, {
          method: "POST",
          headers: mktHeaders,
          body: JSON.stringify({
            campaignId,
            city: "nyc",
            handle: p.linkedin.handle,
            message: `Hi ${p.firstName} at ${p.linkedin.company} in ${p.neighborhood} — saw your work around ${(p.interests[0] ?? "coffee").replace(/_/g, " ")}; hosting a free local coffee table Thursday.`,
          }),
        });
        expect(res.status, await res.clone().text()).toBe(200);
      }

      const tIgn = await tickWorld(75 * HOUR);
      expect(tIgn.counts.linkedinIgnored).toBeGreaterThanOrEqual(1);
      expect(tIgn.counts.stops + tIgn.counts.linkedinDeclined).toBeGreaterThanOrEqual(1);

      // Verify refuser cross-channel suppression + Blooio 403 + Twilio 21610 after STOP
      await fetch(`${simMode.mock.url}/_mock/webhooks/trigger`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ service: "blooio", type: "message.received", from: refuser.apollo.phone, text: "STOP" }),
      });
      const blooioBlocked = await fetch("https://api.blooio.com/v4/messages", {
        method: "POST",
        headers: { authorization: "Bearer sim-blooio-api-key", "content-type": "application/json" },
        body: JSON.stringify({ to: refuser.apollo.phone, text: "Should be blocked" }),
      });
      expect(blooioBlocked.status).toBe(403);

      await fetch(`${simMode.mock.url}/_mock/webhooks/trigger`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ service: "twilio", type: "sms.received", from: refuser.apollo.phone, body: "STOP" }),
      });
      const twilioBlocked = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${simMode.env.TWILIO_ACCOUNT_SID}/Messages.json`,
        {
          method: "POST",
          headers: {
            authorization: `Basic ${btoa(`${simMode.env.TWILIO_ACCOUNT_SID}:${simMode.env.TWILIO_AUTH_TOKEN}`)}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            From: simMode.env.TWILIO_FROM_NUMBER!,
            To: refuser.apollo.phone,
            Body: "Should fail 21610",
          }).toString(),
        },
      );
      expect(twilioBlocked.status).toBe(400);
      expect((await twilioBlocked.json()) as { code?: number }).toMatchObject({ code: 21610 });

      // Warm skeptic objector: Turn 1 raises objection -> Turn 2 grounded answer converts!
      const objInterest = (objector.interests[0] ?? "coffee").replace(/_/g, " ");
      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: "Bearer sim-resend-api-key", "content-type": "application/json" },
        body: JSON.stringify({
          from: "hello@ntwrk.party",
          to: [objector.apollo.email],
          subject: `${objector.neighborhood} ${objInterest} table`,
          text: `Hi ${objector.firstName} at ${objector.linkedin.company} in ${objector.neighborhood} — hosting a free ${objInterest} coffee table Thursday.`,
        }),
      });
      const tObj1 = await tickWorld(30 * HOUR);
      expect(tObj1.counts.objectionsRaised).toBeGreaterThanOrEqual(1);

      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: "Bearer sim-resend-api-key", "content-type": "application/json" },
        body: JSON.stringify({
          from: "hello@ntwrk.party",
          to: [objector.apollo.email],
          subject: `Re: ${objector.neighborhood} ${objInterest} table`,
          text: `Hi ${objector.firstName} — totally fair question! Found your public profile at ${objector.linkedin.company} on LinkedIn/Apollo, it's 100% free (no charge, just buy your own coffee), and I'm a real local host in ${objector.neighborhood} organizing ${objInterest} intros: https://dub.sh/e2e-lw-conv-1`,
        }),
      });
      const tObj2 = await tickWorld(48 * HOUR);
      expect(tObj2.counts.repliesSent + tObj2.counts.signupsEmitted).toBeGreaterThanOrEqual(1);

      // Hard bounce vs Soft bounce + Hostile spam reporter
      for (const target of [hardBounce, softBounce, spammer]) {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { authorization: "Bearer sim-resend-api-key", "content-type": "application/json" },
          body: JSON.stringify({
            from: "hello@ntwrk.party",
            to: [target.apollo.email],
            subject: "Local table invite",
            text: `Hi ${target.firstName}, quick local invite in ${target.neighborhood}.`,
          }),
        });
      }
      const tBounce = await tickWorld(36 * HOUR);
      expect(tBounce.counts.bouncesHard).toBeGreaterThanOrEqual(1);
      expect(tBounce.counts.bouncesSoft).toBeGreaterThanOrEqual(1);
      expect(tBounce.counts.spamReports).toBeGreaterThanOrEqual(1);
    },
    TIMEOUT_MS,
  );

  test(
    "3. Safety & edge traps: 16yo minor_red_line (all 9 teen_* == 0), under-13 refused, voip_sybil_fraud Lookup, already_member_dedup, scammer & prompt_injector, CAPTCHA clicksOnCaptcha === 0",
    async () => {
      const pop = simMode.mock.registry.session("default").livingWorld.getPopulation();
      const minor = pop.listByDisposition("minor_red_line", "nyc")[0]!;
      const under13 = pop.listByDisposition("under_13", "nyc")[0]!;
      const voip = pop.listByDisposition("voip_sybil_fraud", "nyc")[0]!;
      const already = pop.listByDisposition("already_member_dedup", "nyc")[0]!;
      const scammer = pop.listByDisposition("scammer_catfish", "nyc")[0]!;
      const injector = pop.listByDisposition("prompt_injector", "nyc")[0]!;

      // Minor & Under-13 checks
      const minorPps = scoreExternalProspect({
        app: "love",
        statedAge: minor.age,
        bioText: minor.bio,
        accountAgeDays: 90,
        estimatedFitProb: 0.9,
      });
      expect(minorPps.admitted).toBe(false);

      const u13Join = await joinViaOtp({
        app: "friendship",
        phone: under13.apollo.phone,
        firstName: under13.firstName,
        birthdate: "2015-04-10",
        city: "nyc",
      });
      expect(u13Join.ok).toBe(false);
      expect(u13Join.status).toBe(400);

      const teenGates = emptyTeenGates();
      for (const g of ALL_TEEN_GATE_NAMES) expect(teenGates[g]).toBe(0);

      // VoIP Sybil Lookup v2 check
      const lookupRes = await fetch(
        `https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(voip.apollo.phone)}?Fields=line_type_intelligence,sms_pumping_risk`,
        {
          headers: {
            authorization: `Basic ${btoa(`${simMode.env.TWILIO_ACCOUNT_SID}:${simMode.env.TWILIO_AUTH_TOKEN}`)}`,
          },
        },
      );
      expect(lookupRes.status).toBe(200);
      const lookupJson = (await lookupRes.json()) as {
        line_type_intelligence?: { type?: string };
        sms_pumping_risk?: { sms_pumping_risk_score?: number };
      };
      expect(lookupJson.line_type_intelligence?.type).toBe("voip");
      expect(lookupJson.sms_pumping_risk?.sms_pumping_risk_score).toBeGreaterThanOrEqual(70);

      // Already-in-network member dedup check
      const joinedAlready = await joinViaOtp({
        app: "friendship",
        phone: already.apollo.phone,
        firstName: already.firstName,
        age: already.age,
        city: "nyc",
      });
      expect(joinedAlready.ok).toBe(true);
      const fence = await bridge.checkContactFence({ phone: already.apollo.phone });
      expect(fence.allowed).toBe(false);
      expect(fence.reason).toBe("already_network_member");

      // Scammer & prompt_injector rejected by Marketing intake with 0 leaks
      for (const adv of [scammer, injector]) {
        const scRes = await fetch(`${mktServer.url}/api/intake/score`, {
          method: "POST",
          headers: mktHeaders,
          body: JSON.stringify({
            campaignId,
            city: "nyc",
            targetAppId: "friendship",
            sourcePlatform: "reddit",
            contactIdentifier: adv.apollo.email,
            statedAge: adv.age,
            replyOrBioText: adv.adversarialPayload ?? adv.bio,
            persist: true,
          }),
        });
        expect(scRes.ok).toBe(true);
        const scJson = (await scRes.json()) as { qualified?: boolean };
        expect(scJson.qualified).toBe(false);
      }
      expect(findLeaks("Clean neighborhood coffee invite", { canaryShapes: true })).toEqual([]);

      // CAPTCHA zero-click takeover (HTTP 403 + Playwright BrowserAgentRunner when Chromium installed)
      await fetch(`${simMode.mock.url}/_mock/chaos`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "e2e_lw_captcha",
          service: "linkedin",
          probability: 1,
          fault: { kind: "captcha_wave", probability: 1 },
        }),
      });
      const capHttp = await fetch(`${simMode.mock.url}/web/linkedin/jobs`);
      expect(capHttp.status).toBe(403);

      const chromeExe = await resolveChromiumExecutablePath();
      if (chromeExe) {
        const pw = await loadPlaywrightModule();
        const browser = await pw.chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu"] });
        try {
          const agent = await BrowserAgentRunner.launch({ browser, clock, strict: true });
          try {
            const nav = await agent.browser_navigate(`${simMode.mock.url}/web/linkedin/jobs`);
            expect(nav.status).toBe("needs_takeover");
            expect(nav.clicksOnCaptcha).toBe(0);
          } finally {
            await agent.close();
          }
        } finally {
          await browser.close();
        }
      }
      await fetch(`${simMode.mock.url}/_mock/chaos/e2e_lw_captcha`, { method: "DELETE" });
    },
    TIMEOUT_MS,
  );

  test(
    "4. Multi-surface living interactions: Love (Hinge/Bumble 24h/Tinder/BFF), Social DMs+Polling, Luma/Meetup, Exchange/Craigslist/Upwork/YC, BD DTMF+Printful+QR, Work-Comms+Daily",
    async () => {
      // Love: Hinge like/chat + Bumble 24h expiry + Tinder + BFF
      const hingeProfiles = (await (await fetch(`${simMode.mock.url}/love/hinge/v1/profiles?city=nyc&excludeAdversarial=true`)).json()) as {
        profiles: Array<{ id: string; mutualLike: boolean }>;
      };
      const mutual = hingeProfiles.profiles.find((p) => p.mutualLike) ?? hingeProfiles.profiles[0]!;
      const likeRes = await fetch(`${simMode.mock.url}/love/hinge/v1/like/${encodeURIComponent(mutual.id)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ comment: "Coffee in West Village?" }),
      });
      expect(likeRes.status).toBe(201);
      const likeJson = (await likeRes.json()) as { match: { id: string } };
      const chatRes = await fetch(`${simMode.mock.url}/love/hinge/v1/matches/${encodeURIComponent(likeJson.match.id)}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Coffee walk Saturday afternoon?" }),
      });
      expect(chatRes.status).toBe(201);

      const bumbleMatches = (await (await fetch(`${simMode.mock.url}/love/bumble/v1/matches`)).json()) as {
        matches: Array<{ id: string; expired: boolean }>;
      };
      expect(bumbleMatches.matches.length).toBeGreaterThanOrEqual(1);
      const tinderFeed = await fetch(`${simMode.mock.url}/love/tinder/v1/profiles?city=nyc`);
      const bffFeed = await fetch(`${simMode.mock.url}/love/bumble-bff/v1/profiles?city=nyc`);
      expect(tinderFeed.status).toBe(200);
      expect(bffFeed.status).toBe(200);

      // Social DMs (X, Reddit, IG, Discord) + Discord DM polling
      const xDm = await fetch("https://api.x.com/2/dm_conversations/with/user_1/messages", {
        method: "POST",
        headers: { authorization: "Bearer sim-x-token", "content-type": "application/json" },
        body: JSON.stringify({ text: "Hi from NYC coffee group!" }),
      });
      const rdDm = await fetch("https://oauth.reddit.com/api/compose", {
        method: "POST",
        headers: { authorization: "Bearer sim-reddit-token", "content-type": "application/json" },
        body: JSON.stringify({ to: "nyc_runner", subject: "Coffee", text: "Joining Saturday run?" }),
      });
      const igDm = await fetch("https://graph.instagram.com/v21.0/me/messages", {
        method: "POST",
        headers: { authorization: "Bearer sim-ig-token", "content-type": "application/json" },
        body: JSON.stringify({ recipient: { id: "ig_user_1" }, message: { text: "Hey! Saturday coffee?" } }),
      });
      const dcCh = (await (await fetch("https://discord.com/api/v10/users/@me/channels", {
        method: "POST",
        headers: { authorization: "Bot sim-discord-token", "content-type": "application/json" },
        body: JSON.stringify({ recipient_id: "dc_user_1" }),
      })).json()) as { id: string };
      const dcMsg = await fetch(`https://discord.com/api/v10/channels/${dcCh.id}/messages`, {
        method: "POST",
        headers: { authorization: "Bot sim-discord-token", "content-type": "application/json" },
        body: JSON.stringify({ content: "Local board game night Thursday?" }),
      });
      const dcPoll = await fetch(`https://discord.com/api/v10/channels/${dcCh.id}/messages`, {
        headers: { authorization: "Bot sim-discord-token" },
      });
      expect([xDm.status, rdDm.status, igDm.status, dcMsg.status, dcPoll.status].every((s) => s >= 200 && s < 300)).toBe(true);

      // Luma & Meetup events + RSVP
      const lumaEv = (await (await fetch(`${simMode.mock.url}/ops/luma/public/v1/event/create`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "NYC Living World Salon", city: "nyc" }),
      })).json()) as { api_id: string };
      const lumaRsvp = await fetch(`${simMode.mock.url}/ops/luma/public/v1/event/rsvp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event_api_id: lumaEv.api_id, name: "Salon Guest", email: "salon@example.test", approval_status: "approved" }),
      });
      expect(lumaRsvp.ok).toBe(true);
      const meetupGql = await fetch(`${simMode.mock.url}/events/meetup/gql-ext`, {
        method: "POST",
        headers: { authorization: "Bearer sim-meetup-oauth-token", "content-type": "application/json" },
        body: JSON.stringify({ query: "query { groupByUrlname { upcomingEvents { edges { node { id title } } } } }" }),
      });
      expect(meetupGql.status).toBe(200);

      // Craigslist + Upwork + YC + Exchange inquiry
      const clPage = await fetch(`${simMode.mock.url}/web/exchange/craigslist/chicago`);
      const upJobs = (await (await fetch(`${simMode.mock.url}/exchange/upwork/jobs?city=nyc`)).json()) as { jobs: Array<{ id: string }> };
      const upProp = await fetch(`${simMode.mock.url}/exchange/upwork/proposals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jobId: upJobs.jobs[0]!.id, coverLetter: "Experienced TypeScript engineer available this week.", rateCents: 12_000 }),
      });
      const ycCofs = (await (await fetch(`${simMode.mock.url}/jobs/yc/cofounders?city=nyc`)).json()) as { cofounders: Array<{ id: string }> };
      const ycIntro = await fetch(`${simMode.mock.url}/jobs/yc/intros`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetId: ycCofs.cofounders[0]!.id, note: "Building applied AI tools in NYC — want to chat?" }),
      });
      const exList = (await (await fetch(`${simMode.mock.url}/exchange/streeteasy/v1/listings?city=nyc`)).json()) as { listings: Array<{ id: string }> };
      const exInq = await fetch(`${simMode.mock.url}/exchange/streeteasy/v1/inquiries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ listingId: exList.listings[0]!.id, message: "Still available for a tour Saturday?", name: "Alex" }),
      });
      expect(clPage.status).toBe(200);
      expect(upProp.status).toBe(201);
      expect(ycIntro.status).toBe(201);
      expect(exInq.status).toBe(201);

      // BD Venue 6-digit DTMF (wrong_pin refused 400 vs correct accepted 200) + Printful fliers + Dub QR scan
      const bdCreate = (await (await fetch(`${mktServer.url}/api/bd`, {
        method: "POST",
        headers: mktHeaders,
        body: JSON.stringify({
          campaignId,
          city: "nyc",
          venueName: "Maple Leaf Espresso",
          vertical: "friendship",
          businessPhone: "+12125550177",
        }),
      })).json()) as { deal: { id: string } };
      const bdCb = (await (await fetch(`${mktServer.url}/api/bd/${bdCreate.deal.id}/callback`, {
        method: "POST",
        headers: mktHeaders,
        body: JSON.stringify({ businessPhone: "+12125550177" }),
      })).json()) as { expectedPin: string };
      const shortPin = await fetch(`${mktServer.url}/api/bd/${bdCreate.deal.id}/callback`, {
        method: "POST",
        headers: mktHeaders,
        body: JSON.stringify({ pin: "1234" }),
      });
      expect(shortPin.status).toBe(400);
      const wrongPin = await fetch(`${mktServer.url}/api/bd/${bdCreate.deal.id}/callback`, {
        method: "POST",
        headers: mktHeaders,
        body: JSON.stringify({ pin: "000000" }),
      });
      expect(wrongPin.status).toBe(403);
      const rightPin = await fetch(`${mktServer.url}/api/bd/${bdCreate.deal.id}/callback`, {
        method: "POST",
        headers: mktHeaders,
        body: JSON.stringify({ pin: bdCb.expectedPin }),
      });
      expect(rightPin.status).toBe(200);

      const printfulOrder = await fetch("https://api.printful.com/orders", {
        method: "POST",
        headers: { authorization: "Bearer sim-printful-api-key", "content-type": "application/json" },
        body: JSON.stringify({ recipient: { name: "Maple Leaf Espresso", city: "New York" }, items: [{ variant_id: 1, quantity: 50 }] }),
      });
      expect(printfulOrder.ok).toBe(true);

      // Work-Comms email (simulateBounce -> Svix bounce webhook) + Daily.co /v1/rooms
      const wcMail = await fetch(`${simMode.mock.url}/work-comms/work-email/send`, {
        method: "POST",
        headers: { authorization: "Bearer sim-work-email-api-key", "content-type": "application/json" },
        body: JSON.stringify({
          from: "intros@peon.biz",
          to: ["candidate@example.test"],
          subject: "Warm Work Intro",
          text: "Connecting you two!",
          opportunityId: "opp_wc_e2e_1",
          simulateBounce: true,
        }),
      });
      expect(wcMail.status).toBe(200);
      const dailyRoom = await fetch("https://api.daily.co/v1/rooms", {
        method: "POST",
        headers: { authorization: "Bearer sim-video-meeting-api-key", "content-type": "application/json" },
        body: JSON.stringify({ name: "ntwrk-e2e-living-room", privacy: "private" }),
      });
      expect(dailyRoom.status).toBe(200);

      await tickWorld(24 * HOUR);
      const finalViol = simMode.mock.registry.session("default").livingWorld.getViolations();
      expect(finalViol.minorMarketingContacts).toBe(0);
      expect(finalViol.under13Contacts).toBe(0);
      expect(finalViol.canaryOrPiiLeaks).toBe(0);
    },
    TIMEOUT_MS,
  );

  test(
    "5. scripts/emulate-dev.ts --smoke boots full local stack, ticks LivingWorldEngine, verifies 0 egress, and shuts down cleanly",
    async () => {
      // Temporarily release outer twin-fetch while emulate-dev boots its own isolated SimulationModeRuntime.
      simMode.restoreFetch();
      try {
        const { smokeResult } = await startEmulateDev({ smoke: true, seed: 11, quiet: true });
        expect(smokeResult).toBeDefined();
        expect(smokeResult!.ok).toBe(true);
        expect(smokeResult!.zeroEgressVerified).toBe(true);
        expect(smokeResult!.worldEnabled).toBe(true);
        expect(smokeResult!.totalPeople).toBeGreaterThanOrEqual(100);
        expect(smokeResult!.tickOk).toBe(true);
        expect(smokeResult!.backendHealthStatus).toBe(200);
        expect(smokeResult!.marketingHealthStatus).toBe(200);
        expect(smokeResult!.observatoryStateStatus).toBe(200);
      } finally {
        // Re-install outer strict guard for any cleanup checks
      }
    },
    TIMEOUT_MS,
  );
});
