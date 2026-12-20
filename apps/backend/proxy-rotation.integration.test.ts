// LT-DEPLOY-02 and the boot_config sitesRotationTest. The real site router and loopback backend
// exercise the rotation. The local API and MCP handlers check the same proxy envelope as their
// serving counterparts, without requiring an account, a provider, or deployed credentials.
import { expect, test } from "vitest";
import { serveHttp } from "../../packages/core/src/runtime/http.ts";
import { verifyProxyHeaders } from "../../packages/platform/src/proxy.ts";
import { handle } from "../site/deploy/router.ts";
import { createBackend, jsonLogger, loadConfig, type ServiceLike } from "./backend.ts";

const OLD = "o".repeat(40), NEW = "n".repeat(40), OTHER = "x".repeat(40);
const NOW = 1_800_000_000_000;
const DEPLOYED = {
  PLATFORM_ENV: "staging", DATABASE_URL: "postgres://svc@db.invalid/x", MIGRATION_DATABASE_URL: "postgres://owner@db.invalid/x", PLATFORM_HASH_KEY: "h".repeat(40), PLATFORM_SESSION_SECRET: "e".repeat(40), LEAK_LABEL_KEY: "l".repeat(40),
  TURNSTILE_SECRET_KEY: "fake", TURNSTILE_SITE_KEY: "fake-site", OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "ACfake", TWILIO_AUTH_TOKEN: "fake", TWILIO_VERIFY_SERVICE_SID: "VAfake",
  SERVICE_TURN_SECRET: "t".repeat(40), NETWORK_SERVICE_TOKENS: `admin@*:${"a".repeat(40)}`, NETWORK_PUBLIC_EVENTS_DATABASE_URL: "postgres://events@db.invalid/x",
  PHOTO_STORAGE: "r2", CLOUDFLARE_AI_TOKEN: "synthetic-ai-token", CLOUDFLARE_ACCOUNT_ID: "synthetic-account", SURPLUS_API_KEY: "synthetic-surplus-key",
};

const SITES = [
  { APP_ID: "ntwrk", SITE_HOST: "ntwrk.party" },
  { APP_ID: "slop", SITE_HOST: "slop.date" },
  { APP_ID: "peon", SITE_HOST: "peon.biz" },
  { APP_ID: "friends", SITE_HOST: "friends.help" },
] as const;
const PATHS = ["/api/app?fixture=rotation", "/mcp"] as const;

async function backend(current: string, previous?: string) {
  const inner = async (req: Request) => {
    const verified = await verifyProxyHeaders(req, current, Math.floor(NOW / 1000));
    return verified
      ? Response.json({ ok: true, host: verified.host })
      : Response.json({ ok: false, error: "unknown_app" }, { status: 404 });
  };
  const svc: ServiceLike = { fetch: async () => new Response(null, { status: 404 }), publicFetch: inner, runtimes: new Map(), inboxTick: async () => {}, purge: async () => ({}), close: async () => {} };
  const config = loadConfig({ ...DEPLOYED, PLATFORM_PROXY_SECRET: current, PLATFORM_PROXY_SECRET_PREVIOUS: previous });
  const b = createBackend({ svc, config: { ...config, build: "test-build" }, log: jsonLogger(() => {}), ping: async () => true, mcp: inner, now: () => NOW });
  return serveHttp({ hostname: "127.0.0.1", port: 0, fetch: b.publicFetch });
}

async function send(origin: URL, site: typeof SITES[number], siteSecret: string, path: string) {
  const visitor = new Request(`https://${site.SITE_HOST}${path}`, { headers: { "cf-connecting-ip": "203.0.113.20" } });
  const response = await handle(visitor, {
    ...site,
    ASSETS: { fetch: async () => new Response("asset") },
    BACKEND_ORIGIN: origin.origin,
    PLATFORM_PROXY_SECRET: siteSecret,
  }, fetch, () => NOW);
  return { status: response.status, body: await response.json() };
}

test("proxy rotation preserves all four local sites through overlap and retirement", async () => {
  const deployment = async (current: string, previous: string | undefined, siteKeys: readonly string[]) => {
    const running = await backend(current, previous);
    try {
      const replies = await Promise.all(SITES.flatMap((site, i) => PATHS.map(path => send(running.url, site, siteKeys[i]!, path))));
      expect(replies).toEqual(SITES.flatMap(site => PATHS.map(() => ({ status: 200, body: { ok: true, host: site.SITE_HOST } }))));
      for (const path of PATHS) {
        const unaccepted = previous ? OTHER : current === NEW ? OLD : OTHER;
        expect((await send(running.url, SITES[0], unaccepted, path)).status).toBe(421);
      }
    } finally {
      await running.stop();
    }
  };

  await deployment(OLD, undefined, [OLD, OLD, OLD, OLD]);
  await deployment(NEW, OLD, [OLD, NEW, OLD, NEW]);
  await deployment(NEW, OLD, [NEW, NEW, NEW, NEW]);
  await deployment(NEW, undefined, [NEW, NEW, NEW, NEW]);
});
