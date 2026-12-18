import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOUR, SimClock, foursquareOsSeedCatalog, fromLocal } from "../../../packages/core/src/index.ts";
import { NETWORK_LOGIN_PATH, networkTarget } from "../../../packages/core/src/svc/network-delegation.ts";
import { svcSign } from "../../../packages/core/src/svc/svc-auth.ts";
import { productionCloudDelegation } from "../../../packages/platform/src/cloud-delegation.ts";
import { DEFAULT_CLOUD_SERVICE_SECRET, DEFAULT_CLOUD_STAGING_TOKEN } from "@vibestack/thenetwork/services/cloud-auth.ts";
import {
  GooglePlacesNewVenueProvider,
  YelpMcpVenueProvider,
  checkVenueLiveOpenStatus,
} from "../../../packages/platform/src/index.ts";
import { isAllowedInternalBrowserUrl } from "@vibestack/thenetwork/browser-agent.ts";
import {
  TwinExternalLeakError,
  createTwinFetch,
  isDeployedTwinEnv,
  resolveTwinBaseUrl,
  rewriteUrlToTwin,
  startMockServices,
  type MockServicesServer,
} from "@vibestack/thenetwork";

describe("Layer-2 Digital Twins, 5 HTML5 Web Families, Zero-Egress Guard & Additive Layer-1 Services", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("createTwinFetch enforces loopback-only guard and throws TwinExternalLeakError on unrewritten non-loopback hosts", async () => {
    expect(resolveTwinBaseUrl({ PLATFORM_ENV: "dev" }, "https://evil.example.com")).toBeNull();
    expect(resolveTwinBaseUrl({ PLATFORM_ENV: "production" }, server.url)).toBeNull();
    expect(resolveTwinBaseUrl({ PLATFORM_ENV: "staging" }, server.url)).toBeNull();
    expect(resolveTwinBaseUrl({}, server.url)).toBeNull();
    expect(resolveTwinBaseUrl({ PLATFORM_ENV: "prod-us-east" }, server.url)).toBeNull();
    expect(isDeployedTwinEnv({})).toBe(true);
    expect(isDeployedTwinEnv({ PLATFORM_ENV: "canary" })).toBe(true);
    expect(isDeployedTwinEnv({ PLATFORM_ENV: "dev", NODE_ENV: "production" })).toBe(true);
    expect(isDeployedTwinEnv({ NODE_ENV: "test" })).toBe(false);
    expect(isDeployedTwinEnv({ PLATFORM_ENV: "local" })).toBe(false);
    expect(resolveTwinBaseUrl({ PLATFORM_ENV: "dev" }, server.url)).toBe(server.url);

    expect(isAllowedInternalBrowserUrl("blob:http://localhost.evil.com/abc")).toBe(false);
    expect(isAllowedInternalBrowserUrl("blob:http://127.0.0.1.evil.com/abc")).toBe(false);
    expect(isAllowedInternalBrowserUrl("blob:https://evil.example/abc")).toBe(false);
    expect(isAllowedInternalBrowserUrl("blob:http://localhost:4900/abc")).toBe(true);
    expect(isAllowedInternalBrowserUrl("blob:http://127.0.0.1:4900/abc")).toBe(true);

    const twinFetch = createTwinFetch({ mockBaseUrl: server.url, strict: true, env: { PLATFORM_ENV: "dev" } });
    await expect(twinFetch("https://unmapped.example.org/secret")).rejects.toBeInstanceOf(TwinExternalLeakError);

    expect(rewriteUrlToTwin("https://places.googleapis.com/v1/places:searchNearby", server.url)).toMatchObject({
      rewrittenUrl: `${server.url}/google/places/v1/places:searchNearby`,
    });
    expect(rewriteUrlToTwin("https://api.apollo.io/api/v1/people/match", server.url)).toMatchObject({
      rewrittenUrl: `${server.url}/apollo/api/v1/people/match`,
    });

    const health = await twinFetch(`${server.url}/_mock/health`);
    expect(health.status).toBe(200);
    expect((await health.json() as { ok: boolean }).ok).toBe(true);
  });

  test("Cloud sign-in keeps the same account and assistant on return and binds each grant to its site", async () => {
    const realm = "fresh-person-20261015";
    const target = networkTarget("friendship", realm);
    const verifier = "a".repeat(64);
    const challenge = createHash("sha256").update(verifier).digest("hex");
    const clock = server.registry.clock;
    const delegation = productionCloudDelegation({
      secret: DEFAULT_CLOUD_SERVICE_SECRET,
      realm,
      now: () => clock.now(),
      apiOrigin: server.url,
      env: { PLATFORM_ENV: "dev" },
    });
    async function authorize(phone: string) {
      const url = new URL("/network/sign-in", server.url);
      url.search = new URLSearchParams({
        auto: "1", app: "friendship", realm, state: "b".repeat(64), challenge, phone,
      }).toString();
      const response = await fetch(url, { redirect: "manual" });
      expect(response.status).toBe(303);
      const callback = new URL(response.headers.get("location")!);
      expect(callback.origin + callback.pathname).toBe(target.callback);
      return callback.searchParams.get("code")!;
    }
    const phone = "+12125550172";
    const code = await authorize(phone);
    const path = `${NETWORK_LOGIN_PATH}/exchange`;
    const body = JSON.stringify({ target, code, codeVerifier: verifier });
    const request = { method: "POST", path, body, id: "9259b019-f962-43d4-8a38-708b4dcc25b6" };
    const nowS = Math.floor(clock.now() / 1000);
    for (const headers of [
      {},
      await svcSign("wrong".repeat(8), { ...request, nowS }),
      await svcSign(DEFAULT_CLOUD_SERVICE_SECRET, { ...request, nowS: nowS - 61 }),
    ]) {
      const invalid = await fetch(server.url + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      });
      expect(invalid.status).toBe(401);
    }
    const first = await delegation.exchange("friendship", code, verifier);
    const returning = await delegation.exchange("friendship", await authorize(phone), verifier);
    const other = await delegation.exchange("friendship", await authorize("+12125550173"), verifier);
    if (!first || !returning || !other) throw new Error("Expected three signed Cloud exchanges");
    expect(returning.userId).toBe(first.userId);
    expect(returning.organizationId).toBe(first.organizationId);
    expect(returning.agentId).toBe(first.agentId);
    expect(other.userId).not.toBe(first.userId);
    expect(other.agentId).not.toBe(first.agentId);
    const { proof, ...identity } = returning;
    expect(await delegation.validate("friendship", { proof, identity })).toBe("valid");
    const wrongSiteCode = await authorize(phone);
    expect(Boolean(await delegation.exchange("career", wrongSiteCode, verifier))).toBe(false);
    expect(Boolean(await delegation.exchange("friendship", wrongSiteCode, verifier))).toBe(false);
    const mismatch = await authorize(phone);
    expect(Boolean(await delegation.exchange("friendship", mismatch, "c".repeat(64)))).toBe(false);
    expect(Boolean(await delegation.exchange("friendship", mismatch, verifier))).toBe(false);
    const expired = await authorize(phone);
    clock.advance(60_000);
    expect(Boolean(await delegation.exchange("friendship", expired, verifier))).toBe(false);
  });

  test("Cloud sign-in in another namespace cannot consume a local code or validate a foreign proof", async () => {
    const verifier = "a".repeat(64);
    const challenge = createHash("sha256").update(verifier).digest("hex");
    const env = { PLATFORM_ENV: "dev" };
    async function signIn(namespace: string, phone: string) {
      const request = createTwinFetch({ namespace, mockBaseUrl: server.url, strict: true, env });
      const url = new URL("/network/sign-in", server.url);
      url.search = new URLSearchParams({
        auto: "1", app: "friendship", realm: "canonical", state: "b".repeat(64), challenge, phone,
      }).toString();
      const response = await request(url, { redirect: "manual" });
      expect(response.status).toBe(303);
      const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
      const client = productionCloudDelegation({
        secret: DEFAULT_CLOUD_SERVICE_SECRET,
        now: () => server.registry.clock.now(),
        apiOrigin: server.url,
        fetch: request,
        env,
      });
      return { code, client };
    }

    const alpha = await signIn("alpha", "+12125550172");
    const beta = await signIn("beta", "+12125550173");
    expect(Boolean(await beta.client.exchange("friendship", alpha.code, verifier))).toBe(false);
    const first = await alpha.client.exchange("friendship", alpha.code, verifier);
    const second = await beta.client.exchange("friendship", beta.code, verifier);
    if (!first || !second) throw new Error("Expected both local grants to remain usable");
    expect(first.e164).toBe("+12125550172");
    expect(second.e164).toBe("+12125550173");
    const { proof, ...identity } = second;
    expect(await beta.client.validate("friendship", { proof: first.proof, identity })).toBe("invalid");
    expect(await beta.client.validate("friendship", { proof, identity })).toBe("valid");
  });

  test("Additive Layer-1 services: Venues, Workers AI, Stripe Treasury + Issuing 404, RentAHuman, Cloud Auth PKCE, Devices", async () => {
    const session = "l1-additive";
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer twin-api-key",
      "x-mock-session": session,
    };

    // 1. Stripe Treasury + 402 balance guard + Issuing 404 (alongside origin/develop's /balance & /transfers)
    const issuing404 = await fetch(`${server.url}/ops/stripe/v1/issuing/cards`, {
      method: "POST",
      headers,
      body: JSON.stringify({ currency: "usd" }),
    });
    expect(issuing404.status).toBe(404);

    const faRes = await fetch(`${server.url}/ops/stripe/v1/treasury/financial_accounts`, {
      method: "POST",
      headers,
      body: JSON.stringify({ supported_currencies: ["usd"] }),
    });
    expect(faRes.status).toBe(200);
    const fa = (await faRes.json()) as { id: string };

    const overBalance = await fetch(`${server.url}/ops/stripe/v1/treasury/outbound_payments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ financial_account: fa.id, amount: 999_999_999, currency: "usd" }),
    });
    expect(overBalance.status).toBe(402);

    // 2. Workers AI Clef safety markers
    const unsafeImg = `data:image/png;base64,${Buffer.from("MOCK_UNSAFE_MINOR").toString("base64")}`;
    const clefRes = await fetch(`${server.url}/cf/client/v4/accounts/acc_twin/ai/run/@cf/cloudflare/clef-flash`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        images: [unsafeImg],
        questions: { "unsafe.minor": { type: "noul" }, "gate.one_adult": { type: "noul" } },
      }),
    });
    expect(clefRes.status).toBe(200);
    const clefJson = (await clefRes.json()) as { success: boolean; result: { answers: Record<string, { noul?: number }> } };
    expect(clefJson.success).toBe(true);
    expect(clefJson.result.answers["unsafe.minor"]?.noul ?? 0).toBeGreaterThan(0.9);
    expect(clefJson.result.answers["gate.one_adult"]?.noul ?? 1).toBeLessThan(0.1);

    // 3. Venues: Google Places New + X-Goog-FieldMask + runtime closure toggle + Yelp MCP + live provider adapters
    const searchPlaces = await fetch(`${server.url}/google/places/v1/places:searchNearby`, {
      method: "POST",
      headers: {
        ...headers,
        "x-goog-api-key": "twin-key",
        "x-goog-fieldmask": "places.id,places.displayName,places.businessStatus",
      },
      body: JSON.stringify({ locationRestriction: { circle: { center: { latitude: 40.73, longitude: -73.99 }, radius: 5000 } } }),
    });
    expect(searchPlaces.status).toBe(200);
    const places = ((await searchPlaces.json()) as { places: Array<{ id: string }> }).places;
    expect(places.length).toBeGreaterThan(0);
    const firstPlaceId = places[0]!.id;

    const toggleRes = await fetch(`${server.url}/_mock/venues/${encodeURIComponent(firstPlaceId)}/status`, {
      method: "POST",
      headers,
      body: JSON.stringify({ status: "CLOSED_TEMPORARILY", openNow: false }),
    });
    expect(toggleRes.status).toBe(200);

    const detailRes = await fetch(`${server.url}/google/places/v1/places/${encodeURIComponent(firstPlaceId)}`, {
      headers: { "x-mock-session": session, "x-goog-api-key": "twin-key", "x-goog-fieldmask": "id,businessStatus" },
    });
    expect(detailRes.status).toBe(200);
    expect((await detailRes.json() as { businessStatus: string }).businessStatus).toBe("CLOSED_TEMPORARILY");

    // Live platform GooglePlacesNewVenueProvider & YelpMcpVenueProvider against twin
    const nowMs = fromLocal(2026, 11, 18, 15, "America/New_York");
    const clock = new SimClock(nowMs);
    const mockEnv = { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: server.url };
    const placesProvider = new GooglePlacesNewVenueProvider({ env: mockEnv, clock });
    const nearby = await placesProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -73.99 }, nowMs);
    expect(nearby.length).toBeGreaterThan(0);
    const liveCheck = await checkVenueLiveOpenStatus(placesProvider, { ...nearby[0]!, lastVerifiedAt: 0 }, { nowMs, forceCheck: true });
    expect(liveCheck.checked).toBe(true);

    const yelpMcp = new YelpMcpVenueProvider({ env: { ...mockEnv, YELP_MCP_USE_MOCK: "1" }, clock });
    expect(await yelpMcp.getVenueTiebreakSignals(foursquareOsSeedCatalog("nyc")[0]!)).toBeNull();
    const tiebreak = await yelpMcp.getVenueTiebreakSignals(nearby[0]!);
    expect(tiebreak).not.toBeNull();
    expect(tiebreak?.cacheHit).toBe(false);
    expect((await yelpMcp.getVenueTiebreakSignals(nearby[0]!))?.cacheHit).toBe(true);
    clock.advance(25 * HOUR);
    expect((await yelpMcp.getVenueTiebreakSignals(nearby[0]!))?.cacheHit).toBe(false);

    // 4. RentAHuman webhook registration alongside origin/develop's /ops/rentahuman/api/mcp
    const rahWh = await fetch(`${server.url}/ops/rentahuman/webhooks/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: `${server.url}/_mock/health`, secret: "rah_secret" }),
    });
    expect(rahWh.status).toBe(201);

    // 5. Cloud Auth PKCE S256 full flow + replay protection
    const verifier = "twin-pkce-verifier-0123456789abcdef";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authPost = await fetch(`${server.url}/cloud/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-mock-session": session },
      body: new URLSearchParams({
        challenge,
        state: "state-123",
        networkSite: "http://127.0.0.1:5103",
        phone: "+12125550171",
      }),
    });
    expect(authPost.status).toBe(303);
    const code = new URL(authPost.headers.get("location")!).searchParams.get("code")!;
    expect(code).toMatch(/^enso_/);

    const cloudHeaders = { ...headers, authorization: `Bearer ${DEFAULT_CLOUD_STAGING_TOKEN}` };
    const exchangeRes = await fetch(`${server.url}/cloud/api/auth/sso-bridge/network-exchange`, {
      method: "POST",
      headers: cloudHeaders,
      body: JSON.stringify({ code, codeVerifier: verifier }),
    });
    expect(exchangeRes.status).toBe(200);
    const exchangeJson = (await exchangeRes.json()) as { proof: string; e164: string };
    expect(exchangeJson.proof).toMatch(/^ensd_/);
    expect(exchangeJson.e164).toBe("+12125550171");

    const replayRes = await fetch(`${server.url}/cloud/api/auth/sso-bridge/network-exchange`, {
      method: "POST",
      headers: cloudHeaders,
      body: JSON.stringify({ code, codeVerifier: verifier }),
    });
    expect(replayRes.status).toBe(401);

    // 6. Devices telemetry + WDA status
    const devTel = await fetch(`${server.url}/_mock/devices/telemetry`, {
      method: "POST",
      headers,
      body: JSON.stringify({ deviceId: "iphone-1", batteryPct: 84, thermalState: "nominal" }),
    });
    expect(devTel.status).toBe(200);
    const wdaStatus = await fetch(`${server.url}/wda/status`, { headers: { "x-mock-session": session } });
    expect(wdaStatus.status).toBe(200);
  });

  test("Layer-2 APIs, 5 HTML5 Web Twin families, /web/mail + /gmail coexistence, and captcha_wave 403", async () => {
    const session = "l2-web-suite";
    const headers = { "content-type": "application/json", "x-mock-session": session };

    // 1. Seed & combined state summary
    const seedRes = await fetch(`${server.url}/_mock/seed`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(seedRes.status).toBe(200);

    const allState = (await (await fetch(`${server.url}/_mock/state`, { headers: { "x-mock-session": session } })).json()) as {
      gmailWebSent: number;
      layer2: { counts: { personas: number; jobs: number; events: number; exchangeListings: number; adversarialTraps: number } };
    };
    expect(typeof allState.gmailWebSent).toBe("number");
    expect(allState.layer2.counts.personas).toBeGreaterThanOrEqual(48);
    expect(allState.layer2.counts.jobs).toBeGreaterThanOrEqual(36);
    expect(allState.layer2.counts.events).toBeGreaterThanOrEqual(36);
    expect(allState.layer2.counts.exchangeListings).toBeGreaterThanOrEqual(42);
    expect(allState.layer2.counts.adversarialTraps).toBeGreaterThanOrEqual(19);

    // 2. Jobs MCP + Acme exclusion + TaskRabbit
    const mcpJobs = await fetch(`${server.url}/mcp/jobs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_jobs", arguments: { city: "nyc", excludedEmployers: ["Acme Corp"] } },
      }),
    });
    expect(mcpJobs.status).toBe(200);
    expect(JSON.stringify(await mcpJobs.json())).not.toContain("Acme Corp");

    const trRes = await fetch(`${server.url}/exchange/taskrabbit/v1/taskers?city=nyc`, { headers: { "x-mock-session": session } });
    expect(trRes.status).toBe(200);

    // 3. Love: Bumble 24h SimClock expiry -> 410
    await fetch(`${server.url}/_mock/clock`, {
      method: "POST",
      headers,
      body: JSON.stringify({ advanceMs: 19 * HOUR }),
    });
    const expiredRes = await fetch(`${server.url}/love/bumble/v1/matches/match_nyc_bumble_exp18/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Too late?" }),
    });
    expect(expiredRes.status).toBe(410);

    // 4. Events: Parks w3wp-dpdi + 0 Timeleft
    const parksRes = await fetch(`${server.url}/events/parks/nyc`, { headers: { "x-mock-session": session } });
    expect(parksRes.status).toBe(200);
    expect(await parksRes.text()).not.toMatch(/timeleft/i);

    // 5. Exchange: Craigslist reply -> relay email in /web/mail while /gmail stays intact
    const clList = (await (await fetch(`${server.url}/exchange/craigslist/nyc/listings`, {
      headers: { "x-mock-session": session },
    })).json()) as { listings: Array<{ id: string }> };
    expect(clList.listings.length).toBeGreaterThan(0);

    const replyRes = await fetch(`${server.url}/exchange/craigslist/reply/${encodeURIComponent(clList.listings[0]!.id)}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ from: "scout@ntwrk.local", message: "Checking availability for NYC casting." }),
    });
    expect(replyRes.status).toBe(201);

    const mailHtml = await (await fetch(`${server.url}/web/mail`, { headers: { "x-mock-session": session } })).text();
    expect(mailHtml).toContain("Checking availability for NYC casting.");

    const gmailRes = await fetch(`${server.url}/gmail`, { headers: { "x-mock-session": session } });
    expect(gmailRes.status).toBe(200);

    // 6. All 5 HTML5 web twin families render zero-CDN semantic HTML
    for (const path of [
      "/web/linkedin/jobs",
      "/web/x/search",
      "/web/love/hinge",
      "/web/events/luma",
      "/web/events/parks",
      "/web/exchange/streeteasy",
      "/web/mail",
      "/cloud/authorize",
    ]) {
      const res = await fetch(`${server.url}${path}`, { headers: { "x-mock-session": session } });
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).not.toMatch(/cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare/i);
    }

    // 7. captcha_wave chaos renders HTTP 403 data-challenge="captcha"
    await fetch(`${server.url}/_mock/chaos`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "web-captcha-test",
        service: "*",
        pathPattern: "/web/*",
        probability: 1,
        fault: { kind: "captcha_wave", probability: 1 },
      }),
    });
    const capRes = await fetch(`${server.url}/web/linkedin/jobs`, { headers: { "x-mock-session": session } });
    expect(capRes.status).toBe(403);
    expect(await capRes.text()).toContain('data-challenge="captcha"');
    await fetch(`${server.url}/_mock/chaos/web-captcha-test`, { method: "DELETE" });
  });
});
