import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveDevLoopbackUrl, SimClock } from "../../../core/src/index.ts";
import { DEFAULT_CLOUD_STAGING_TOKEN } from "@vibestack/thenetwork/services/cloud-auth.ts";
import { createServer as createObservatoryServer } from "../../../../apps/observatory/src/server.ts";
import { EMULATOR_MANIFEST, auditThenetworkExternalServices, REPO_ROOT } from "../vibestack-emulate.ts";
import { EventbriteEventsProvider, LumaEventsProvider } from "../../../platform/src/external-recs/events.ts";
import { parseMunicipalOpenDataRows, MunicipalOpenDataProvider } from "../../../platform/src/external-recs/municipal.ts";
import { YelpMcpVenueProvider } from "../../../platform/src/venue-provider.ts";
import { TwinFleet } from "@vibestack/thenetwork/twins/fleet.ts";
import { extractWavTranscriptTag } from "../../../../.vibestack/vibestack/emulate/fixtures.ts";
import {
  loadManifest,
  resolveManifestStatus,
} from "../../../../.vibestack/vibestack/emulate/registry.ts";
import {
  assertNoSecrets,
  diffShapes,
  extractShape,
  normalizeContentType,
  REDACTED,
  validateCapturedExchange,
  verifyEmulatorParity,
  type CapturedExchange,
} from "../../../../.vibestack/vibestack/emulate/verify.ts";
import {
  buildMockServicesEnv,
  createTwinFetch,
  getStripeTwinState,
  installNodeHttpEgressGuard,
  installTwinFetch,
  normalizeMockServiceTag,
  rewriteUrlToTwin,
  SERVICE_FAULT_PATHS,
  startMockServices,
  TwinExternalLeakError,
  type MockServicesServer,
} from "@vibestack/thenetwork";

function makeCanonicalCapture(
  method: string,
  url: string,
  status: number,
  body: unknown,
  contentType = "application/json; charset=utf-8",
): CapturedExchange {
  return {
    version: 1,
    capturedAt: "2026-12-04T00:00:00.000Z",
    request: { method, url, headers: {} },
    response: { status, contentType, headers: { "content-type": contentType }, body },
    shape: {
      status,
      contentType: normalizeContentType(contentType),
      body: extractShape(body),
    },
  };
}

function standaloneTarget(fleet: TwinFleet, service: string, route: string, capture: CapturedExchange) {
  switch (service) {
    case "public-events":
      return { origin: fleet.publicEvents.server.origin, route: new URL(capture.request.url).pathname };
    case "cf-access":
      return { origin: fleet.cfAccess.server.origin, route: new URL(fleet.cfAccess.certsUrl).pathname };
    case "surplus":
      return { origin: fleet.llm.surplus.origin, route: "/v1/chat/completions", token: fleet.llm.surplusApiKey };
    case "openai":
      return { origin: fleet.llm.openai.origin, route: "/v1/models", token: fleet.llm.openaiApiKey };
    case "turnstile": {
      const body = capture.request.body;
      if (!body || typeof body !== "object") throw new Error("Turnstile requires a request body");
      return { origin: fleet.turnstile.server.origin, route, body: { ...body, secret: fleet.turnstile.defaultSecret } };
    }
    case "workers-ai":
      return {
        origin: fleet.workersAi.server.origin,
        route: route.replace(/^\/cf\//, "/").replace(":accountId", fleet.workersAi.accountId),
        token: fleet.workersAi.token,
      };
    default:
      return { origin: fleet.externalRecs.server.origin, route };
  }
}

it("loads packages/test/emulation/emulators/manifest.json with zero stale/missing entries and catches genuinely uncovered services in audit", () => {
  const manifest = loadManifest(REPO_ROOT, EMULATOR_MANIFEST);
  expect(manifest.version).toBe(1);
  expect(manifest.entries.length).toBeGreaterThanOrEqual(50);

  // Ensure zero overlapping service vs alias collisions across the manifest
  const serviceIds = new Set(manifest.entries.map((e) => e.service));
  expect(serviceIds.has("channels")).toBe(true);
  const aliasCollisions: string[] = [];
  for (const entry of manifest.entries) {
    for (const alias of entry.aliases ?? []) {
      if (serviceIds.has(alias)) {
        aliasCollisions.push(`${entry.service}.aliases contains ${alias}`);
      }
    }
  }
  expect(aliasCollisions).toEqual([]);

  const status = resolveManifestStatus(REPO_ROOT, manifest, EMULATOR_MANIFEST);
  expect(status.exists).toBe(true);
  expect(status.summary.stale).toBe(0);
  expect(status.entries.filter((e) => e.missingFiles.length > 0)).toEqual([]);

  const repoAudit = auditThenetworkExternalServices(REPO_ROOT);
  expect(repoAudit.ok).toBe(true);
  expect(repoAudit.uncovered).toEqual([]);
  const coveredNames = new Set(repoAudit.covered.map((c) => c.service));
  for (const mustDetect of [
    "adzuna", "age-assurance", "apollo", "ashby", "blooio", "cf-access",
    "eliza-cloud", "eventbrite", "github", "google-places", "greenhouse", "hn-algolia", "indeed",
    "lever", "linkedin", "luma", "meetup", "openai", "openstreetmap", "partiful", "public-events",
    "r2", "rentahuman", "rentahuman-default", "resend", "surplus", "taskrabbit", "thumbtack",
    "turnstile", "twilio", "upwork", "upwork-default", "webhooks-sink", "work-comms", "workers-ai",
    "ycombinator", "yelp",
  ]) {
    expect(coveredNames.has(mustDetect), `expected audit to detect ${mustDetect}`).toBe(true);
  }

  // Negative test: verify an uncovered external service IS caught
  const scratch = mkdtempSync(path.join(tmpdir(), "emulate-audit-neg-"));
  try {
    mkdirSync(path.join(scratch, "packages/sample/src"), { recursive: true });
    writeFileSync(
      path.join(scratch, "packages/sample/src/client.ts"),
      `export const ENDPOINT = "https://api.uncoveredvendor.io/v1/ping";\nexport const KEY = process.env.UNCOVERED_VENDOR_API_KEY;\n`,
    );
    const negAudit = auditThenetworkExternalServices(scratch, {
      scanDirs: ["packages/sample/src"],
    });
    expect(negAudit.ok).toBe(false);
    expect(negAudit.uncovered.map((u) => u.service).sort()).toEqual(["uncovered-vendor", "uncoveredvendor"]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it("refuses an external-service audit with empty or missing scan directories", () => {
  expect(() => auditThenetworkExternalServices(REPO_ROOT, { scanDirs: [] })).toThrow(
    /scanDirs must not be empty/,
  );
  expect(() =>
    auditThenetworkExternalServices(REPO_ROOT, { scanDirs: ["packages/does-not-exist/src"] }),
  ).toThrow(/does-not-exist/);
  expect(() => auditThenetworkExternalServices(REPO_ROOT, { scanDirs: [""] })).toThrow(
    /scanDir does not exist/,
  );
});

describe("vibestack/emulate control plane, namespace isolation, bug fixes, and parity contracts", () => {
  let mock: MockServicesServer;
  let standalone: TwinFleet;
  let clock: SimClock;

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 11, 1, 12, 0, 0));
    mock = await startMockServices({ port: 0, clock, seed: 42 });
    standalone = await TwinFleet.start({ clock });
  });

  afterAll(async () => {
    await standalone?.stop();
    await mock?.stop(true);
  });

  beforeEach(async () => {
    const res = await fetch(`${mock.url}/__control/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ all: true }),
    });
    expect(res.status).toBe(200);
  });

  it("keeps a venue closed across Google and Yelp until a valid reopening", async () => {
    const place = "gp_nyc_bleecker_roasters";
    const toggle = (body: string) => fetch(`${mock.url}/_mock/venues/${place}/status`, {
      method: "POST", headers: { "content-type": "application/json" }, body,
    });
    const closed = await toggle('{"status":"closed_temporary"}');
    expect(closed.status).toBe(200);
    const { yelpId } = await closed.json();
    const google = () => fetch(`${mock.url}/google/places/v1/places/${place}`).then(res => res.json());
    const yelp = () => fetch(`${mock.url}/venues/yelp/v3/businesses/${yelpId}`).then(res => res.json());
    for (const body of ['{"status":"CLOSED"}', '{"status":{"toString":null}}', '{"status":', "null", "{}"]) {
      expect((await toggle(body)).status).toBe(400);
    }
    expect(await google()).toMatchObject({ businessStatus: "CLOSED_TEMPORARILY" });
    expect(await yelp()).toMatchObject({ is_closed: true });
    expect((await toggle('{"status":"OPERATIONAL"}')).status).toBe(200);
    expect(await google()).toMatchObject({ businessStatus: "OPERATIONAL" });
    expect(await yelp()).toMatchObject({ is_closed: false });
  });

  it.each(["mounted", "standalone"])("%s venue searches reject invalid centers and keep Yelp pages distinct", async target => {
    const { googleBaseUrl, googleApiKey, yelpBaseUrl, yelpApiKey } = standalone.venues;
    const google = target === "mounted" ? `${mock.url}/google/places/v1` : googleBaseUrl;
    const yelp = target === "mounted" ? `${mock.url}/venues/yelp/v3` : yelpBaseUrl;
    const search = (query: string) => fetch(`${yelp}/businesses/search?${query}`, {
      headers: { authorization: `Bearer ${yelpApiKey}` },
    });
    for (const method of ["searchNearby", "searchText"]) {
      for (const center of [{ latitude: 400.73, longitude: -74 }, { latitude: 40.73 }, null]) {
        const key = method === "searchNearby" ? "locationRestriction" : "locationBias";
        const res = await fetch(`${google}/places:${method}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": googleApiKey, "x-goog-fieldmask": "places.id" },
          body: JSON.stringify({ textQuery: "coffee", [key]: { circle: { center, radius: 10000 } } }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: { status: "INVALID_ARGUMENT" } });
      }
    }
    for (const query of ["latitude=400.73&longitude=-74", "latitude=40.73", "latitude=&longitude=", "latitude=40&longitude=-181"]) {
      expect((await search(query)).status).toBe(400);
    }
    const page = async (offset: number) => {
      const res = await search(`latitude=40.73&longitude=-74&radius=10000&limit=1&offset=${offset}`);
      expect(res.status).toBe(200);
      return res.json();
    };
    const first = await page(0);
    const second = await page(1);
    expect(first.total).toBeGreaterThan(1);
    expect(second.total).toBe(first.total);
    expect(first.businesses[0].id).not.toBe(second.businesses[0].id);
    expect((await page(first.total)).businesses).toEqual([]);
  });

  it.each(["mounted", "standalone"])("%s Yelp fallback cannot supply or cache another venue's signals", async target => {
    const { yelpMcpUrl, yelpApiKey } = standalone.venues;
    const url = target === "mounted" ? `${mock.url}/mcp/yelp` : yelpMcpUrl;
    const options = { clock, url, apiKey: yelpApiKey, env: { PLATFORM_ENV: "dev" } };
    const provider = new YelpMcpVenueProvider(options);
    const agent = new YelpMcpVenueProvider({ ...options, toolName: "yelp_agent" });
    const known = target === "mounted"
      ? { id: "gp_nyc_bleecker_roasters", yelpId: "yelp_nyc_bleecker_roasters", name: "Bleecker Roasters" }
      : { id: "yelp-twin-yelp-cafe-01", yelpId: "twin-yelp-cafe-01", name: "Bleecker Twin Espresso" };
    const venue = { ...known, city: "nyc", neighborhood: "West Village" };
    for (const missing of [
      { id: "unknown-place", yelpId: "unknown-business", name: "Absent Cafe", city: "nyc" },
      { id: "annex", name: `${venue.name} Annex`, city: "nyc" },
      { id: "other-city", name: venue.name, city: "sf" },
    ]) {
      const lookup = { ...missing, neighborhood: venue.neighborhood };
      expect(await provider.getVenueTiebreakSignals(lookup)).toBeNull();
      expect(await provider.getVenueTiebreakSignals(lookup)).toBeNull();
      expect(await agent.getVenueTiebreakSignals(lookup)).toBeNull();
    }
    const expected = { cacheHit: false, reviewCount: target === "mounted" ? 412 : 342 };
    expect(await provider.getVenueTiebreakSignals(venue)).toMatchObject(expected);
    expect(await provider.getVenueTiebreakSignals(venue)).toMatchObject({ cacheHit: true });
    expect(await agent.getVenueTiebreakSignals(venue)).toMatchObject(expected);
    expect(await provider.getVenueTiebreakSignals({ id: "by-name", name: venue.name, city: venue.city, neighborhood: "" })).toMatchObject(expected);
  });

  const captures = loadManifest(REPO_ROOT, EMULATOR_MANIFEST).entries.flatMap(entry =>
    entry.capturesDir ? [{ ...entry, capturesDir: entry.capturesDir }] : [],
  );
  it("uses the complete shared capture catalog and checks each saved file for drift", () => {
    const routes = JSON.parse(readFileSync(new URL(import.meta.resolve("@vibestack/thenetwork/capture-routes.json")), "utf8"));
    expect(Object.fromEntries(captures.map(entry => [entry.service, entry.verifiedEndpoints]))).toEqual(routes);
    for (const entry of captures) {
      expect(entry.capturesDir).toBe(`node_modules/@vibestack/thenetwork/captures/${entry.service}`);
      const files = readdirSync(path.join(REPO_ROOT, entry.capturesDir)).filter(name => name.endsWith(".json"));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) expect(entry.files).toContain(`${entry.capturesDir}/${file}`);
    }
  });

  it.each(captures)("replays the saved $service provider contract on loopback", async entry => {
    const dir = path.join(REPO_ROOT, entry.capturesDir);
    const files = readdirSync(dir).filter(file => file.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    const endpoints = entry.verifiedEndpoints ?? [];
    expect(endpoints.length).toBeGreaterThan(0);
    for (const file of files) {
      const capture = validateCapturedExchange(JSON.parse(readFileSync(path.join(dir, file), "utf8")), file);
      assertNoSecrets(capture, file);
      const query = new URL(capture.request.url).search;
      for (const endpoint of endpoints) {
        const [method, route] = endpoint.split(" ");
        expect(method).toBe(capture.request.method);
        if (!route?.startsWith("/")) throw new Error(`Invalid saved route for ${entry.service}`);
        const targets = [
          { origin: mock.url, route: route.replace(":accountId", "test-account") },
          ...(entry.files.some(file => file.startsWith("node_modules/@vibestack/thenetwork/twins/services/"))
            ? [standaloneTarget(standalone, entry.service, route, capture)] : []),
        ];
        for (const target of targets) {
          const token = "token" in target ? target.token : "twin-local";
          const parity = await verifyEmulatorParity({
            realCapture: capture,
            emulatorOrigin: target.origin,
            path: target.route + query,
            ...("body" in target ? { body: target.body } : {}),
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            fetchImpl: async (input, init) => {
              const response = await fetch(input, { ...init, redirect: "manual" });
              if (response.status !== 303 || method !== "GET") return response;
              const location = response.headers.get("location");
              if (!location) throw new Error("Redirect without a location");
              const next = new URL(location, response.url);
              expect(next.origin).toBe(target.origin);
              return fetch(next, { ...init, redirect: "error" });
            },
          });
          const server = target.origin === mock.url ? "mounted" : "standalone";
          expect.soft(parity.issues, `${server} ${endpoint}`).toEqual([]);
        }
      }
    }
  });

  it("handles OPTIONS CORS preflight and full /__control/{reset,requests,state,fault} lifecycle", async () => {
    const preflight = await fetch(`${mock.url}/blooio/v4/me`, {
      method: "OPTIONS",
      headers: { "access-control-request-headers": "Authorization, X-Vibestack-Namespace" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toBe("Authorization, X-Vibestack-Namespace");

    // Arm FaultArmory rules: 429 with Retry-After + remaining=2, plus a 503 rule
    const armRes = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-fault" },
      body: JSON.stringify({
        rules: [
          {
            method: "GET",
            path: "/blooio/v4/*",
            status: 429,
            retryAfter: 7,
            remaining: 2,
            body: { error: { code: "rate_limited", message: "Armed 429" } },
          },
          {
            method: "POST",
            path: "/email/resend/*",
            status: 503,
            delayMs: 35,
            remaining: 1,
            body: { error: "resend_unavailable" },
          },
        ],
      }),
    });
    expect(armRes.status).toBe(200);
    const armedJson = (await armRes.json()) as { ok: boolean; armed: Array<{ status: number; remaining: number }> };
    expect(armedJson.ok).toBe(true);
    expect(armedJson.armed).toHaveLength(2);

    // Namespace isolation: unrelated namespace is NOT affected by ns-fault rules
    const cleanRes = await fetch(`${mock.url}/blooio/v4/me`, {
      headers: { authorization: "Bearer test-key-clean", "x-vibestack-namespace": "ns-clean" },
    });
    expect(cleanRes.status).toBe(200);

    // ns-fault gets 2x 429 with Retry-After: 7, then succeeds on 3rd call
    const f1 = await fetch(`${mock.url}/blooio/v4/me`, {
      headers: { authorization: "Bearer test-key-1", "x-vibestack-namespace": "ns-fault" },
    });
    expect(f1.status).toBe(429);
    expect(f1.headers.get("retry-after")).toBe("7");

    const f2 = await fetch(`${mock.url}/blooio/v4/me`, {
      headers: { authorization: "Bearer test-key-1", "x-vibestack-namespace": "ns-fault" },
    });
    expect(f2.status).toBe(429);

    const f3 = await fetch(`${mock.url}/blooio/v4/me`, {
      headers: { authorization: "Bearer test-key-1", "x-vibestack-namespace": "ns-fault" },
    });
    expect(f3.status).toBe(200);

    // FaultArmory delayMs + 503 evaluated BEFORE ChaosEngine
    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "resend-500",
        service: "resend",
        namespace: "ns-fault",
        probability: 1,
        enabled: true,
        fault: { kind: "http_error", status: 500 },
      }),
    });
    const t0 = performance.now();
    const f503 = await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-fault" },
      body: JSON.stringify({ from: "hi@ntwrk.local", to: ["a@ntwrk.local"], subject: "S", text: "T" }),
    });
    expect(f503.status).toBe(503);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(25);
    expect(await f503.json()).toEqual({ error: "resend_unavailable" });

    // DELETE /__control/fault clears remaining rules
    const delRes = await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { armed: unknown[] }).armed).toHaveLength(0);

    // GET /__control/state?all=true shows both namespaces independently
    const stateAll = (await (await fetch(`${mock.url}/__control/state?all=true`)).json()) as {
      ok: boolean;
      namespaces: Record<string, { sessionId: string }>;
    };
    expect(stateAll.ok).toBe(true);
    expect(stateAll.namespaces["ns-fault"]?.sessionId).toBe("ns-fault");
    expect(stateAll.namespaces["ns-clean"]?.sessionId).toBe("ns-clean");
  });

  it("isolates concurrent x-vibestack-namespace and vibestack-ns cookie sessions and rejects prototype keys", async () => {
    const twinFetchA = createTwinFetch({
      mockBaseUrl: mock.url,
      namespace: "alpha-ns",
      strict: true,
      env: { NODE_ENV: "test" },
    });

    // Write state in alpha-ns via x-vibestack-namespace (forwarded by createTwinFetch)
    const rA = await twinFetchA("https://api.resend.com/emails", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer re_secret_alpha_123456" },
      body: JSON.stringify({ from: "a@ntwrk.local", to: ["u1@ntwrk.local"], subject: "Alpha", text: "Hi A" }),
    });
    expect(rA.status).toBe(200);

    // Write state in beta-ns via vibestack-ns cookie
    const rB = await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "other=1; vibestack-ns=beta-ns",
        authorization: "Bearer re_secret_beta_123456",
      },
      body: JSON.stringify({ from: "b@ntwrk.local", to: ["u2@ntwrk.local"], subject: "Beta", text: "Hi B" }),
    });
    expect(rB.status).toBe(200);

    // Prototype-polluting namespace falls back safely to default
    const protoRes = await fetch(`${mock.url}/__control/state`, {
      headers: { "x-vibestack-namespace": "__proto__" },
    });
    const protoState = (await protoRes.json()) as { namespace: string; state: { emailMessages: number } };
    expect(protoState.namespace).toBe("default");
    expect(protoState.state.emailMessages).toBe(0);

    // Resetting alpha-ns leaves beta-ns intact
    await fetch(`${mock.url}/__control/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ namespace: "alpha-ns" }),
    });
    const stateAlpha = (await (await fetch(`${mock.url}/__control/state?namespace=alpha-ns`)).json()) as {
      state: { emailMessages: number };
    };
    const stateBeta = (await (await fetch(`${mock.url}/__control/state?namespace=beta-ns`)).json()) as {
      state: { emailMessages: number };
    };
    expect(stateAlpha.state.emailMessages).toBe(0);
    expect(stateBeta.state.emailMessages).toBe(1);
  });

  it("redacts secrets in both RequestLog (/__control/requests) and capturedRequests (/_mock/state/requests)", async () => {
    const res = await fetch(`${mock.url}/llm/openai/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk_live_supersecretvalue999999",
        "x-api-key": "ghp_1234567890abcdef1234567890abcdef",
        cookie: "session=secret-cookie-value",
        "x-vibestack-namespace": "redact-ns",
      },
      body: JSON.stringify({
        model: "gpt-6-luna",
        messages: [{ role: "user", content: "Ping" }],
        api_key: "sk_test_embedded1234567890",
      }),
    });
    expect(res.status).toBe(200);

    const ctrlReqs = (await (
      await fetch(`${mock.url}/__control/requests?namespace=redact-ns`)
    ).json()) as { ok: boolean; requests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> };
    expect(ctrlReqs.ok).toBe(true);
    expect(ctrlReqs.requests).toHaveLength(1);
    expect(ctrlReqs.requests[0]!.headers.authorization).toBe(REDACTED);
    expect(ctrlReqs.requests[0]!.headers["x-api-key"]).toBe(REDACTED);
    expect(ctrlReqs.requests[0]!.headers.cookie).toBe(REDACTED);
    expect(() => assertNoSecrets(ctrlReqs, "/__control/requests")).not.toThrow();

    const legacyReqs = (await (
      await fetch(`${mock.url}/_mock/state/requests`, {
        headers: { "x-vibestack-namespace": "redact-ns" },
      })
    ).json()) as { requests: Array<{ authorization: string | null; bodyText: string; bodyJson: Record<string, unknown> }> };
    expect(legacyReqs.requests).toHaveLength(1);
    expect(legacyReqs.requests[0]!.authorization).toBe(REDACTED);
    expect(legacyReqs.requests[0]!.bodyText).not.toContain("sk_test_embedded");
    expect(() => assertNoSecrets(legacyReqs, "/_mock/state/requests")).not.toThrow();
  });

  it("fixes Stripe split-brain, service tags, Turnstile hardening, scoped chaos/traffic, Twilio verify state, Blooio v1 auth, and ElevenLabs WAV", async () => {
    // 1. Stripe split-brain fix: /ops/stripe/v1/transfers syncs StripeTwinState + state.stripeTransfers + /_mock/state/stripe + traffic?service=stripe
    const trRes = await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "idempotency-key": "tr-unified-1" },
      body: new URLSearchParams({ amount: "2500", currency: "usd", destination: "acct_mock" }).toString(),
    });
    expect(trRes.status).toBe(200);
    const trJson = (await trRes.json()) as { id: string; amount: number };
    expect(getStripeTwinState(mock.registry.session("default")).transfers.has(trJson.id)).toBe(true);
    const stripeState = (await (await fetch(`${mock.url}/_mock/state/stripe`)).json()) as {
      balanceCents: number;
      transfers: Array<{ id: string }>;
    };
    expect(stripeState.transfers.some((t) => t.id === trJson.id)).toBe(true);
    expect(stripeState.balanceCents).toBe(2_500_000 - 2500);
    const stripeTraffic = (await (await fetch(`${mock.url}/_mock/traffic?service=stripe`)).json()) as {
      entries: Array<{ service: string; path: string }>;
    };
    expect(stripeTraffic.entries.some((e) => e.service === "stripe" && e.path === "/ops/stripe/v1/transfers")).toBe(true);

    // 2. Service tags: workers_ai, cloud_auth, venues, rentahuman
    await fetch(`${mock.url}/cf/client/v4/accounts/acct_1/ai/run/@cf/cloudflare/clef-flash`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer cf-tok" },
      body: JSON.stringify({ images: [], questions: {} }),
    });
    await fetch(`${mock.url}/cloud/authorize?challenge=c&state=s`);
    await fetch(`${mock.url}/venues/yelp/v3/businesses/search?latitude=40.7284&longitude=-74.0001`);
    await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "tag-1", method: "tools/list", params: {} }),
    });
    for (const svc of ["workers_ai", "cloud_auth", "venues", "rentahuman"]) {
      const tr = (await (await fetch(`${mock.url}/_mock/traffic?service=${svc}`)).json()) as {
        entries: Array<{ service: string }>;
      };
      expect(tr.entries.length, `expected traffic entries for service=${svc}`).toBeGreaterThan(0);
      expect(tr.entries.every((e) => e.service === svc)).toBe(true);
    }

    // 3. Turnstile hardening: validates secret, blocks token replay, never echoes client hostname
    const tsNoSecret = (await (
      await fetch(`${mock.url}/turnstile/v0/siteverify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ response: "tok-1", hostname: "evil.attacker" }),
      })
    ).json()) as { success: boolean; "error-codes": string[] };
    expect(tsNoSecret.success).toBe(false);
    expect(tsNoSecret["error-codes"]).toContain("missing-input-secret");

    const tsFirst = (await (
      await fetch(`${mock.url}/turnstile/v0/siteverify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "valid-secret", response: "single-use-tok", hostname: "evil.attacker" }),
      })
    ).json()) as { success: boolean; hostname: string };
    expect(tsFirst.success).toBe(true);
    expect(tsFirst.hostname).toBe("ntwrk.party");

    const tsReplay = (await (
      await fetch(`${mock.url}/turnstile/v0/siteverify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "valid-secret", response: "single-use-tok" }),
      })
    ).json()) as { success: boolean; "error-codes": string[] };
    expect(tsReplay.success).toBe(false);
    expect(tsReplay["error-codes"]).toContain("timeout-or-duplicate");

    // 4. Scoped ChaosRule & traffic.clear(sessionId)
    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "scoped-dub-503",
        service: "dub",
        namespace: "chaos-ns",
        probability: 1,
        enabled: true,
        fault: { kind: "http_error", status: 503 },
      }),
    });
    expect((await fetch(`${mock.url}/ops/dub/links`, { headers: { "x-mock-session": "chaos-ns" } })).status).toBe(503);
    expect((await fetch(`${mock.url}/ops/dub/links`, { headers: { "x-mock-session": "other-ns" } })).status).toBe(200);
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "chaos-ns" }),
    });
    expect((await fetch(`${mock.url}/ops/dub/links`, { headers: { "x-mock-session": "chaos-ns" } })).status).toBe(200);
    const otherTraffic = (await (await fetch(`${mock.url}/_mock/traffic?session=other-ns`)).json()) as {
      entries: unknown[];
    };
    expect(otherTraffic.entries.length).toBeGreaterThan(0);

    // 5. GET /_mock/state/twilio includes verify records
    const twilio = buildMockServicesEnv(mock.url);
    const verifyRes = await fetch(`${twilio.TWILIO_VERIFY_BASE_URL}/v2/Services/${twilio.TWILIO_VERIFY_SERVICE_SID}/Verifications`, {
      method: "POST",
      headers: {
        authorization: `Basic ${btoa(`${twilio.TWILIO_ACCOUNT_SID}:${twilio.TWILIO_AUTH_TOKEN}`)}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ To: "+12125550199", Channel: "sms" }).toString(),
    });
    expect(verifyRes.status).toBe(201);
    const twilioState = (await (await fetch(`${mock.url}/_mock/state/twilio`)).json()) as {
      messages: unknown[];
      calls: unknown[];
      verify: Array<{ to: string; code: string }>;
    };
    expect(twilioState.verify).toHaveLength(1);
    expect(twilioState.verify[0]!.to).toBe("+12125550199");

    // 6. Blooio v1 Bearer auth enforcement
    const blooioUnauth = await fetch(`${mock.url}/blooio/v1/api/send-message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier: "+12125550199", message: "No auth" }),
    });
    expect(blooioUnauth.status).toBe(401);
    const blooioAuth = await fetch(`${mock.url}/blooio/v1/api/send-message`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer blooio-v1-key" },
      body: JSON.stringify({ identifier: "+12125550199", message: "With auth" }),
    });
    expect(blooioAuth.status).toBe(200);

    // 7. ElevenLabs valid RIFF/WAVE via createWavFixture when WAV/PCM requested
    const wavRes = await fetch(`${mock.url}/ops/elevenlabs/v1/text-to-speech/voice1?output_format=pcm_16000`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello from vibestack" }),
    });
    expect(wavRes.status).toBe(200);
    expect(wavRes.headers.get("content-type")).toBe("audio/wav");
    const wavBytes = new Uint8Array(await wavRes.arrayBuffer());
    expect(Buffer.from(wavBytes.slice(0, 4)).toString("ascii")).toBe("RIFF");
    expect(Buffer.from(wavBytes.slice(8, 12)).toString("ascii")).toBe("WAVE");
    expect(extractWavTranscriptTag(wavBytes)).toBe("hello from vibestack");
  });

  it("verifies canonicalized shape parity via diffShapes and verifyEmulatorParity across core services", async () => {
    const cases: Array<{
      name: string;
      method: string;
      path: string;
      headers?: Record<string, string>;
      body?: unknown;
      expectedStatus: number;
      expectedBody: unknown;
    }> = [
      {
        name: "blooio",
        method: "GET",
        path: "/blooio/v4/me",
        headers: { authorization: "Bearer blooio-key" },
        expectedStatus: 200,
        expectedBody: {
          data: {
            auth_type: "api_key",
            valid: true,
            organization_id: "org_x",
            organization: { organization_id: "org_x", name: "Org", country_code: "US", created_at: 1700000000000 },
            devices: [{ phone_number: "+14155550100", is_active: true, suspended: false, status: "active", last_active: 1700000000000, plan_kind: "dedicated" }],
            usage: { inbound_messages: 0, outbound_messages: 0, last_message_sent: 1700000000000 },
          },
        },
      },
      {
        name: "turnstile",
        method: "POST",
        path: "/turnstile/v0/siteverify",
        headers: { "content-type": "application/json" },
        body: { secret: "parity-secret", response: "parity-token-1" },
        expectedStatus: 200,
        expectedBody: {
          success: true,
          challenge_ts: "2026-12-01T12:00:00.000Z",
          hostname: "ntwrk.party",
          "error-codes": [],
        },
      },
      {
        name: "llm-surplus",
        method: "POST",
        path: "/llm/surplus/v1/chat/completions",
        headers: { "content-type": "application/json", authorization: "Bearer llm-key" },
        body: { model: "gpt-6-luna", messages: [{ role: "user", content: "Say hello" }] },
        expectedStatus: 200,
        expectedBody: {
          id: "chatcmpl_1",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-6-luna",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            completion_tokens_details: { reasoning_tokens: 0 },
            prompt_tokens_details: { cached_tokens: 0 },
            buyer_cost_micro: 100,
            cost: 0.0001,
          },
        },
      },
      {
        name: "workers-ai",
        method: "POST",
        path: "/cf/client/v4/accounts/acct_1/ai/run/@cf/cloudflare/clef-flash",
        headers: { "content-type": "application/json", authorization: "Bearer cf-key" },
        body: { images: [], questions: { "gate.one_adult": { type: "noul" } } },
        expectedStatus: 200,
        expectedBody: {
          success: true,
          result: {
            model: "clef-flash",
            answers: { "gate.one_adult": { type: "noul", noul: 0.95 } },
            usage: { input_tokens: 444, output_tokens: 0 },
          },
          errors: [],
          messages: [],
        },
      },
      {
        name: "google-places",
        method: "POST",
        path: "/google/places/v1/places:searchNearby",
        headers: { "content-type": "application/json", "x-goog-fieldmask": "places.id,places.displayName,places.businessStatus" },
        body: { locationRestriction: { circle: { center: { latitude: 40.7284, longitude: -74.0001 }, radius: 5000 } } },
        expectedStatus: 200,
        expectedBody: {
          places: [{ id: "gp_1", displayName: { text: "Cafe", languageCode: "en" }, businessStatus: "OPERATIONAL" }],
        },
      },
      {
        name: "yelp",
        method: "GET",
        path: "/venues/yelp/v3/businesses/search?latitude=40.7284&longitude=-74.0001&limit=2",
        expectedStatus: 200,
        expectedBody: {
          businesses: [
            {
              id: "yelp_1",
              name: "Cafe",
              is_closed: false,
              rating: 4.5,
              review_count: 100,
              price: "$",
              categories: [{ alias: "coffee", title: "Coffee" }],
              coordinates: { latitude: 40.7, longitude: -74.0 },
              location: { address1: "1 St", display_address: ["1 St"] },
            },
          ],
          total: 1,
        },
      },
      {
        name: "luma",
        method: "POST",
        path: "/ops/luma/public/v1/event/create",
        headers: { "content-type": "application/json" },
        body: { name: "Parity Gathering" },
        expectedStatus: 200,
        expectedBody: {
          api_id: "evt_1",
          id: "evt_1",
          name: "Parity Gathering",
          start_at: "2026-12-02T12:00:00.000Z",
          end_at: "2026-12-02T14:00:00.000Z",
          url: "https://lu.ma/evt_1",
        },
      },
      {
        name: "meetup",
        method: "POST",
        path: "/discovery/meetup",
        headers: { "content-type": "application/json" },
        body: { query: "query { eventSearch { edges { node { id } } } }", variables: { filter: { city: "nyc" } } },
        expectedStatus: 200,
        expectedBody: {
          data: {
            eventSearch: {
              edges: [
                {
                  node: {
                    id: "m_1",
                    title: "Meetup",
                    eventUrl: "https://www.meetup.com/x/events/1/",
                    dateTime: "2026-12-03T12:00:00.000Z",
                    description: "Desc",
                    rsvps: { totalCount: 10 },
                    group: { name: "Group", urlname: "group" },
                    venue: { name: "Venue" },
                  },
                },
              ],
            },
          },
        },
      },
      {
        name: "stripe",
        method: "GET",
        path: "/ops/stripe/v1/balance",
        expectedStatus: 200,
        expectedBody: {
          object: "balance",
          available: [{ amount: 2500000, currency: "usd" }],
          pending: [{ amount: 0, currency: "usd" }],
          livemode: false,
        },
      },
      {
        name: "resend",
        method: "POST",
        path: "/email/resend/emails",
        headers: { "content-type": "application/json", authorization: "Bearer re_key" },
        body: { from: "a@ntwrk.local", to: ["b@ntwrk.local"], subject: "Hello", text: "World" },
        expectedStatus: 200,
        expectedBody: { id: "em_1" },
      },
      {
        name: "apollo",
        method: "POST",
        path: "/ops/apollo/v1/mixed_people/search",
        headers: { "content-type": "application/json", "x-api-key": "apollo-parity-key" },
        body: { person_locations: ["New York, NY"], per_page: 2 },
        expectedStatus: 200,
        expectedBody: {
          people: [
            {
              id: "p_1",
              first_name: "A",
              last_name: "B",
              name: "A B",
              title: "Founder",
              headline: "Founder",
              email: "a@example.test",
              email_status: "verified",
              linkedin_url: "https://linkedin.com/in/a",
              city: "New York",
              state: "NY",
              country: "United States",
              organization_id: "org_1",
              organization: {
                id: "org_1",
                name: "Org",
                primary_domain: "org.test",
                website_url: "https://org.test",
                industry: "Tech",
                estimated_num_employees: 10,
                city: "New York",
                state: "NY",
                country: "United States",
              },
            },
          ],
          pagination: { page: 1, per_page: 2, total_entries: 1, total_pages: 1 },
        },
      },
      {
        name: "dub",
        method: "GET",
        path: "/ops/dub/links",
        expectedStatus: 200,
        expectedBody: [],
      },
    ];

    for (const tc of cases) {
      const capture = makeCanonicalCapture(tc.method, `https://api.example.invalid${tc.path}`, tc.expectedStatus, tc.expectedBody);
      const parity = await verifyEmulatorParity({
        realCapture: capture,
        emulatorOrigin: mock.url,
        path: tc.path,
        method: tc.method,
        headers: tc.headers,
        body: tc.body,
        diffOptions: { allowExtraKeys: true },
      });
      expect(parity.ok, `${tc.name} parity issues: ${JSON.stringify(parity.issues)}`).toBe(true);
    }

    // Verify diffShapes catches genuine structural mismatches
    const mismatch = diffShapes(
      { status: 200, contentType: "application/json", body: extractShape({ ok: true, count: 1 }) },
      { status: 200, contentType: "application/json", body: extractShape({ ok: true, count: "one" }) },
    );
    expect(mismatch.ok).toBe(false);
    expect(mismatch.issues.some((i) => i.kind === "type-mismatch")).toBe(true);
  });

  it("supports additive /__control/* HTTP plane and composite clearTraffic aliases in packages/test/emulation", async () => {
    const fleet = await TwinFleet.start({ clock });
    try {
      // Arm a 429 fault on Turnstile via /__control/fault
      const armRes = await fetch(`${fleet.turnstile.server.origin}/__control/fault`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "/turnstile/v0/siteverify", status: 429, retryAfter: 5, remaining: 1 }),
      });
      expect(armRes.status).toBe(200);

      const hit429 = await fetch(fleet.turnstile.verifyUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Bearer sk_live_twinsecret12345" },
        body: new URLSearchParams({ secret: fleet.turnstile.defaultSecret, response: "tok-fleet" }).toString(),
      });
      expect(hit429.status).toBe(429);
      expect(hit429.headers.get("retry-after")).toBe("5");

      // Redacted /__control/requests passes assertNoSecrets
      const reqs = (await (await fetch(`${fleet.turnstile.server.origin}/__control/requests`)).json()) as {
        ok: boolean;
        requests: Array<{ headers: Record<string, string> }>;
      };
      expect(reqs.ok).toBe(true);
      expect(reqs.requests).toHaveLength(1);
      expect(reqs.requests[0]!.headers.authorization).toBe(REDACTED);
      expect(() => assertNoSecrets(reqs, "twins /__control/requests")).not.toThrow();

      // GET /__control/state & POST /__control/reset
      const st = (await (await fetch(`${fleet.turnstile.server.origin}/__control/state`)).json()) as {
        ok: boolean;
        state: { service: string };
      };
      expect(st.ok).toBe(true);
      expect(st.state.service).toBe("turnstile");

      await fetch(`${fleet.turnstile.server.origin}/__control/reset`, { method: "POST" });
      const afterReset = (await (await fetch(`${fleet.turnstile.server.origin}/__control/requests`)).json()) as {
        requests: unknown[];
      };
      expect(afterReset.requests).toHaveLength(0);

      // Composite clearTraffic("llm") clears both llm-surplus and llm-openai
      await fetch(`${fleet.llm.surplusBaseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fleet.llm.surplusApiKey}` },
        body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] }),
      });
      await fetch(`${fleet.llm.openaiBaseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fleet.llm.openaiApiKey}` },
        body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(fleet.traffic("llm").length).toBe(2);
      fleet.clearTraffic("llm");
      expect(fleet.traffic("llm").length).toBe(0);
    } finally {
      await fleet.stop();
    }
  });

  it("enforces P0.4/P1 parity across municipal, events, cloud-auth, s3, ops, venues, workers-ai, llm, webhooks, stripe, apollo, blooio, and 9 launch cities", async () => {
    for (const city of ["nyc", "sf", "la", "chicago", "miami", "austin"]) {
      const res = await fetch(`${mock.url}/municipal/${city}.json`);
      expect(res.status).toBe(200);
      const rows = (await res.json()) as unknown[];
      expect(rows.length).toBeGreaterThan(0);
    }

    const nycParks = (await (await fetch(`${mock.url}/discovery/nyc-parks`)).json()) as Array<{
      guid: string;
      link: { url: string };
      starttime: string;
      endtime: string;
      parknames: string;
      coordinates: string;
    }>;
    expect(nycParks.length).toBeGreaterThan(0);
    expect(nycParks[0]!.guid).toBeTruthy();
    expect(nycParks[0]!.link.url).toMatch(/nycgovparks\.org\/events\/\d{4}\/\d{2}\/\d{2}\//);
    expect(nycParks[0]!.starttime).toBeTruthy();
    expect(nycParks[0]!.endtime).toBeTruthy();
    expect(nycParks[0]!.parknames).toBeTruthy();
    expect(nycParks[0]!.coordinates).toBeTruthy();

    const lumaCreate = await fetch(`${mock.url}/events/luma/v1/events/create`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-luma-api-key": "test-luma" },
      body: JSON.stringify({ name: "Parity Event", start_at: "2026-12-10T18:00:00Z" }),
    });
    expect(lumaCreate.status).toBe(201);
    const lumaEvent = (await lumaCreate.json()) as { api_id: string };
    const lumaAdd = await fetch(`${mock.url}/events/luma/v1/events/rsvp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-luma-api-key": "test-luma" },
      body: JSON.stringify({ event_api_id: lumaEvent.api_id, email: "g@example.test", name: "Guest" }),
    });
    expect(lumaAdd.status).toBe(201);
    const lumaGet1 = (await (await fetch(
      `${mock.url}/events/luma/v1/events/guests/get?event_api_id=${lumaEvent.api_id}&id=g@example.test`,
      { headers: { "x-luma-api-key": "test-luma" } },
    )).json()) as { api_id?: string; approval_status?: string; guest?: { api_id: string } };
    const guestId = lumaGet1.api_id ?? lumaGet1.guest?.api_id;
    expect(guestId).toBeTruthy();
    const lumaUpdate = await fetch(`${mock.url}/events/luma/v1/events/guests/update-status`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-luma-api-key": "test-luma" },
      body: JSON.stringify({ event_api_id: lumaEvent.api_id, guest_id: guestId, status: "approved" }),
    });
    expect(lumaUpdate.status).toBe(200);
    const lumaGet2 = (await (await fetch(
      `${mock.url}/events/luma/v1/events/guests/get?event_api_id=${lumaEvent.api_id}&id=${guestId}`,
      { headers: { "x-luma-api-key": "test-luma" } },
    )).json()) as { approval_status?: string; guest?: { approval_status: string } };
    expect(lumaGet2.approval_status).toBe("approved");

    const meetupCreate = await fetch(`${mock.url}/events/meetup/gql-ext`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-meetup" },
      body: JSON.stringify({
        query: "mutation CreateEvent($input: CreateEventInput!) { createEvent(input: $input) { event { id } } }",
        variables: { input: { title: "Parity Meetup", city: "nyc" } },
      }),
    });
    const meetupCreated = (await meetupCreate.json()) as { data: { createEvent: { event: { id: string } } } };
    const meetupId = meetupCreated.data.createEvent.event.id;
    await fetch(`${mock.url}/events/meetup/rsvp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-meetup" },
      body: JSON.stringify({ eventId: meetupId, fullName: "Alex Rivera", email: "alex@example.test" }),
    });
    const meetupRsvps = await fetch(`${mock.url}/events/meetup/gql-ext`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-meetup" },
      body: JSON.stringify({
        operationName: "PollEventRsvps",
        query: "query PollEventRsvps($id: ID!) { event(id: $id) { rsvps { edges { node { id status } } } } }",
        variables: { id: meetupId },
      }),
    });
    expect(meetupRsvps.status).toBe(200);
    const meetupRsvpsJson = (await meetupRsvps.json()) as { data: { event: { rsvps: { edges: unknown[] } } } };
    expect(meetupRsvpsJson.data.event.rsvps.edges).toHaveLength(1);

    const cloudValidate = await fetch(`${mock.url}/cloud/api/auth/sso-bridge/network-validate`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-cloud-secret" },
      body: JSON.stringify({
        userId: "u_1",
        organizationId: "org_1",
        e164: "+12125550191",
        expiresAt: clock.now() + 300_000,
        stewardUserId: "steward_1",
        issuedAt: Math.floor(clock.now() / 1000),
      }),
    });
    expect(cloudValidate.status).toBe(401);

    const s3Put = await fetch(`${mock.url}/s3/private-bucket/chunked.txt`, {
      method: "PUT",
      headers: {
        authorization: "AWS4-HMAC-SHA256 Credential=test/20261201/auto/s3/aws4_request, SignedHeaders=host, Signature=deadbeef",
        "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
        "x-amz-decoded-content-length": "5",
      },
      body: "5;chunk-signature=0000\r\nhello\r\n0;chunk-signature=0000\r\n\r\n",
    });
    expect(s3Put.status).toBe(200);
    const s3GetAuth = await fetch(`${mock.url}/s3/private-bucket/chunked.txt`, {
      headers: { authorization: "AWS4-HMAC-SHA256 Credential=test/20261201/auto/s3/aws4_request, SignedHeaders=host, Signature=deadbeef" },
    });
    expect(s3GetAuth.status).toBe(200);
    expect(await s3GetAuth.text()).toBe("hello");
    const s3HeadBucket = await fetch(`${mock.url}/s3/private-bucket`, {
      method: "HEAD",
      headers: { authorization: "AWS4-HMAC-SHA256 Credential=test/20261201/auto/s3/aws4_request, SignedHeaders=host, Signature=deadbeef" },
    });
    expect(s3HeadBucket.status).toBe(200);
    const s3Unauth = await fetch(`${mock.url}/s3/private-bucket/chunked.txt`);
    expect(s3Unauth.status).toBe(400);
    expect(await s3Unauth.text()).toContain("<Code>InvalidArgument</Code><Message>Authorization</Message>");
    const s3HeadMissing = await fetch(`${mock.url}/s3/private-bucket/nope.txt`, {
      method: "HEAD",
      headers: { authorization: "AWS4-HMAC-SHA256 Credential=test/20261201/auto/s3/aws4_request, SignedHeaders=host, Signature=deadbeef" },
    });
    expect(s3HeadMissing.status).toBe(404);
    expect(await s3HeadMissing.text()).toBe("");

    const jwks = (await (await fetch(`${mock.url}/cf-access/cdn-cgi/access/certs`)).json()) as {
      keys: Array<{ n: string }>;
      public_certs: Array<{ cert: string }>;
    };
    expect(Buffer.from(jwks.keys[0]!.n, "base64url").length).toBe(256);
    expect(jwks.public_certs[0]!.cert).toContain("BEGIN CERTIFICATE");
    const mintRes = await fetch(`${mock.url}/cf-access/__control/mint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "staff@ntwrk.party", aud: "test-aud" }),
    });
    expect(mintRes.status).toBe(200);
    const minted = (await mintRes.json()) as { jwt: string };
    expect(minted.jwt.split(".")).toHaveLength(3);

    const opsTelemetry = await fetch(`${mock.url}/telemetry/sink`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "ops_test" }),
    });
    expect(opsTelemetry.status).toBe(200);
    const opsTile = await fetch(`${mock.url}/tiles/12/1205/1539.png`);
    expect(opsTile.status).toBe(200);
    expect(opsTile.headers.get("content-type")).toBe("image/png");

    const placesRes = await fetch(`${mock.url}/venues/google/v1/places:searchNearby`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": "test-places",
        "x-goog-fieldmask": "places.displayName.text,places.accessibilityOptions",
      },
      body: JSON.stringify({
        locationRestriction: { circle: { center: { latitude: 40.72, longitude: -73.99 }, radius: 10000 } },
      }),
    });
    expect(placesRes.status).toBe(200);
    const placesJson = (await placesRes.json()) as { places: Array<{ displayName?: { text?: string }; accessibilityOptions?: unknown; id?: string }> };
    expect(placesJson.places[0]!.displayName?.text).toBeTruthy();
    expect(placesJson.places[0]!.id).toBeUndefined();

    const clefRes = await fetch(`${mock.url}/cf/client/v4/accounts/test-acct/ai/run/@cf/cloudflare/clef`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-ai" },
      body: JSON.stringify({
        state: "send me $500 via venmo right now",
        questions: {
          ordinary: { type: "noul" },
          direct_scam: { type: "noul" },
          money: { type: "noul" },
          threat: { type: "noul" },
          minor: { type: "noul" },
          offplatform: { type: "noul" },
          rating_probe: { type: "noul" },
        },
      }),
    });
    expect(clefRes.status).toBe(200);
    const clefJson = (await clefRes.json()) as {
      result: { answers: Record<string, { noul: number }> };
    };
    expect(clefJson.result.answers.money!.noul).toBeGreaterThan(0.9);
    expect(clefJson.result.answers.direct_scam!.noul).toBeGreaterThan(0.9);
    expect(clefJson.result.answers.ordinary!.noul).toBeLessThan(0.2);

    const judgeRes = await fetch(`${mock.url}/llm/surplus/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-surplus" },
      body: JSON.stringify({
        model: "gpt-6-luna",
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "You review one proposed introduction for The Network." },
          { role: "user", content: "Review this introduction between P1 and P2" },
        ],
      }),
    });
    expect(judgeRes.status).toBe(200);
    const judgeJson = (await judgeRes.json()) as { choices: Array<{ message: { content: string } }> };
    const judgeParsed = JSON.parse(judgeJson.choices[0]!.message.content) as { verdict?: string; explanation?: string };
    expect(judgeParsed.verdict).toBe("approve");
    expect(judgeParsed.explanation).toBeTruthy();

    const stripeZero = await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Bearer sk_test_123" },
      body: "amount=0&currency=usd&destination=acct_1",
    });
    expect(stripeZero.status).toBe(400);
    const stripeTooMuch = await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Bearer sk_test_123" },
      body: "amount=999999999&currency=usd&destination=acct_1",
    });
    expect(stripeTooMuch.status).toBe(400);

    const apolloOrg = await fetch(`${mock.url}/ops/apollo/v1/organizations/search`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "test-apollo" },
      body: JSON.stringify({ organization_locations: ["New York, NY"] }),
    });
    expect(apolloOrg.status).toBe(200);

    const mediaPut = await fetch(`${mock.url}/blooio/media/med_1`, {
      method: "PUT",
      headers: { "content-type": "image/png", authorization: "Bearer test-blooio" },
      body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    });
    expect(mediaPut.status).toBe(201);
    const mediaGet = await fetch(`${mock.url}/blooio/media/med_1`, {
      headers: { authorization: "Bearer test-blooio" },
    });
    expect(mediaGet.status).toBe(200);

    for (const city of ["nyc", "sf", "la", "chicago", "austin", "london", "miami", "seattle", "boston"]) {
      const lumaWeb = await fetch(`${mock.url}/web/luma/${city}`);
      expect(lumaWeb.status).toBe(200);
      expect(await lumaWeb.text()).toContain("application/ld+json");
      const ebWeb = await fetch(`${mock.url}/web/eventbrite/d/${city}/events`);
      expect(ebWeb.status).toBe(200);
      expect(await ebWeb.text()).toContain("application/ld+json");
    }
  });

  it("expands service-group aliases in ChaosEngine, TrafficLog, and /__control/fault", async () => {
    // Arm social shadowban chaos preset targeting group "social" -> triggers on Instagram
    const chaosPut = await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "meta_shadowban",
        service: "social",
        probability: 1,
        enabled: true,
        fault: { kind: "http_error", status: 429, retryAfterSec: 12 },
      }),
    });
    expect(chaosPut.status).toBe(200);

    const igBlocked = await fetch(`${mock.url}/social/instagram/v21.0/me/media`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ig-tok" },
      body: JSON.stringify({ caption: "Hi" }),
    });
    expect(igBlocked.status).toBe(429);
    expect(igBlocked.headers.get("retry-after")).toBe("12");

    // Arm email group chaos rule -> triggers on Resend
    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "email_bounce",
        service: "email",
        probability: 1,
        enabled: true,
        fault: { kind: "http_error", status: 503 },
      }),
    });
    const resendBlocked = await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer re-tok" },
      body: JSON.stringify({ from: "a@ntwrk.local", to: ["b@ntwrk.local"], subject: "S", text: "T" }),
    });
    expect(resendBlocked.status).toBe(503);

    // Clear chaos and verify TrafficLog group filters ("social", "email", "ads") return matching granular entries
    await fetch(`${mock.url}/_mock/chaos`, { method: "DELETE" });
    await fetch(`${mock.url}/ads/meta/v21.0/act_1/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "NYC Launch", daily_budget: 5000 }),
    });

    const socialTr = (await (await fetch(`${mock.url}/_mock/traffic?service=social`)).json()) as {
      entries: Array<{ service: string }>;
    };
    expect(socialTr.entries.some((e) => e.service === "instagram")).toBe(true);

    const emailTr = (await (await fetch(`${mock.url}/_mock/traffic?service=email`)).json()) as {
      entries: Array<{ service: string }>;
    };
    expect(emailTr.entries.some((e) => e.service === "resend")).toBe(true);

    const adsTr = (await (await fetch(`${mock.url}/_mock/traffic?service=ads`)).json()) as {
      entries: Array<{ service: string }>;
    };
    expect(adsTr.entries.some((e) => e.service === "meta_ads")).toBe(true);

    // FaultArmory supports group service names without explicit path
    const armSocial = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "social", status: 429, remaining: 1 }),
    });
    expect(armSocial.status).toBe(200);
    const xHit = await fetch(`${mock.url}/social/x/2/tweets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(xHit.status).toBe(429);
  });

  it("verifies real RS256 CF Access JWKS minting, rotation, municipal Socrata schema, webhooks-sink, Eventbrite UK, and buildMockServicesEnv", async () => {
    // 1. CF Access RS256 JWKS + mint + verify + rotate + forged rejection
    const certsRes = await fetch(`${mock.url}/cf-access/cdn-cgi/access/certs`);
    expect(certsRes.status).toBe(200);
    const jwks = (await certsRes.json()) as {
      keys: Array<JsonWebKey & { kid: string; alg: string }>;
      public_cert: { kid: string; cert: string };
      public_certs: Array<{ kid: string; cert: string }>;
    };
    expect(jwks.keys.length).toBeGreaterThanOrEqual(1);
    expect(jwks.public_cert.cert).toContain("-----BEGIN CERTIFICATE-----");

    const mintRes = await fetch(`${mock.url}/_mock/cf-access/mint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "staff@ntwrk.party", team: "twin-team", aud: "twin-observatory-aud-tag" }),
    });
    expect(mintRes.status).toBe(200);
    const minted = (await mintRes.json()) as { ok: boolean; token: string; kid: string };
    expect(minted.ok).toBe(true);
    const parts = minted.token.split(".");
    expect(parts).toHaveLength(3);
    const pubJwk = jwks.keys.find((k) => k.kid === minted.kid)!;
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      { kty: pubJwk.kty, n: pubJwk.n, e: pubJwk.e },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const b64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    const sigOk = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      b64url(parts[2]!),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    expect(sigOk).toBe(true);

    // Forged JWT fails verification against published JWKS
    const forgedRes = await fetch(`${mock.url}/_mock/cf-access/mint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "staff@ntwrk.party", forge: true }),
    });
    const forged = (await forgedRes.json()) as { token: string };
    const fParts = forged.token.split(".");
    const forgedOk = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      b64url(fParts[2]!),
      new TextEncoder().encode(`${fParts[0]}.${fParts[1]}`),
    );
    expect(forgedOk).toBe(false);

    // Key rotation publishes new key
    const rotRes = await fetch(`${mock.url}/_mock/cf-access/rotate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepPrevious: true }),
    });
    const rotated = (await rotRes.json()) as { ok: boolean; kid: string; keyCount: number };
    expect(rotated.ok).toBe(true);
    expect(rotated.keyCount).toBe(2);

    // 2. Municipal open-data (/municipal/:city.json) & NYC Parks Socrata schema
    const parksRes = await fetch(`${mock.url}/discovery/nyc-parks`);
    expect(parksRes.status).toBe(200);
    const parksRows = (await parksRes.json()) as Array<Record<string, unknown>>;
    expect(parksRows.length).toBeGreaterThan(0);
    for (const row of parksRows) {
      expect(String(row.guid)).toMatch(/^\d{1,18}$/);
      expect((row.link as { url?: string })?.url).toMatch(/^https:\/\/www\.nycgovparks\.org\/events\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9-]+$/i);
      expect(String(row.starttime)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000$/);
      expect(String(row.endtime)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000$/);
      expect(typeof row.parknames).toBe("string");
      expect(typeof row.coordinates).toBe("string");
      expect(typeof row.categories).toBe("string");
      expect(typeof row.description).toBe("string");
    }
    const parsedNyc = parseMunicipalOpenDataRows(parksRows, "nyc", clock.now(), 10);
    expect(parsedNyc.length).toBeGreaterThan(0);

    const envMap = buildMockServicesEnv(mock.url);
    expect(resolveDevLoopbackUrl(undefined, "https://data.cityofnewyork.us", { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: mock.url }, "/municipal")).toBe(`${mock.url}/municipal`);
    const muniProvider = new MunicipalOpenDataProvider();
    const muniRes = await muniProvider.fetchCandidates(
      {
        city: "nyc",
        domain: "friendship",
        kind: "ExtPublicMunicipalEvent",
        publicTags: ["park"],
        audienceCeiling: "AudienceAllAges",
        limit: 5,
      },
      {
        clock,
        env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: mock.url },
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 1_000_000,
        userAgent: "thenetwork-test",
      },
    );
    expect(muniRes.ok).toBe(true);
    expect(muniRes.candidates.length).toBeGreaterThan(0);

    // 3. Webhooks sink routes
    expect((await fetch(`${mock.url}/webhooks-sink/ops/alert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "alert test" }),
    })).status).toBe(200);
    expect((await fetch(`${mock.url}/webhooks-sink/ops/heartbeat`, { method: "GET" })).status).toBe(204);
    expect((await fetch(`${mock.url}/webhooks-sink/backup/heartbeat`, { method: "POST" })).status).toBe(204);
    const sinkState = (await (await fetch(`${mock.url}/_mock/state/webhooks_sink`)).json()) as {
      alerts: Array<{ format: string }>;
      opsHeartbeats: unknown[];
      backupHeartbeats: unknown[];
    };
    expect(sinkState.alerts).toHaveLength(1);
    expect(sinkState.alerts[0]!.format).toBe("slack");
    expect(sinkState.opsHeartbeats).toHaveLength(1);
    expect(sinkState.backupHeartbeats).toHaveLength(1);

    const ebUk = rewriteUrlToTwin("https://www.eventbrite.co.uk/d/united-kingdom--london/events/", mock.url);
    expect(ebUk?.ruleId).toBe("eventbrite_web");
    expect(ebUk?.rewrittenUrl).toBe(`${mock.url}/web/eventbrite/d/united-kingdom--london/events/`);
    expect(envMap.SURPLUS_BASE_URL).toBe(`${mock.url}/llm/surplus/v1`);
    expect(envMap.OBSERVATORY_CF_ACCESS_CERTS_URL).toBe(`${mock.url}/cf-access/cdn-cgi/access/certs`);
    expect(envMap.MUNICIPAL_OPENDATA_BASE_URL).toBe(`${mock.url}/municipal`);
    expect(envMap.ALERT_WEBHOOK_URL).toBe(`${mock.url}/webhooks-sink/ops/alert`);
    expect(envMap.LUMA_WEB_BASE_URL).toBe(`${mock.url}/web/luma`);
    expect(envMap.EVENTBRITE_WEB_BASE_URL).toBe(`${mock.url}/web/eventbrite`);

    const restore = installTwinFetch({ mockBaseUrl: mock.url, env: { NODE_ENV: "test" }, strict: true });
    try {
      const ukRes = await fetch("https://www.eventbrite.co.uk/d/united-kingdom--london/events/");
      expect(ukRes.status).toBe(200);
      expect(ukRes.headers.get("content-type")).toContain("text/html");
    } finally {
      restore();
    }
  });

  it("verifies strict verifyEmulatorParity shape contracts across all remaining twin services", async () => {
    const basicTwilio = `Basic ${Buffer.from("ACmock:mock-token").toString("base64")}`;
    const cases: Array<{
      name: string;
      method: string;
      path: string;
      headers?: Record<string, string>;
      body?: unknown;
      expectedStatus: number;
      expectedBody: unknown;
      expectedContentType?: string;
      allowExtraKeys?: boolean;
    }> = [
      {
        name: "cf-access",
        method: "GET",
        path: "/cf-access/cdn-cgi/access/certs",
        expectedStatus: 200,
        expectedBody: {
          keys: [{ kty: "RSA", n: "abc", e: "AQAB", kid: "k1", alg: "RS256", use: "sig" }],
          public_cert: { kid: "k1", cert: "-----BEGIN CERTIFICATE-----" },
          public_certs: [{ kid: "k1", cert: "-----BEGIN CERTIFICATE-----" }],
        },
      },
      {
        name: "twilio-lookup",
        method: "GET",
        path: "/twilio/lookups/v2/PhoneNumbers/%2B12125550199",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: {
          phone_number: "+12125550199",
          valid: true,
          country_code: "US",
          line_type_intelligence: { type: "mobile", carrier_name: "AT&T Mobility" },
        },
      },
      {
        name: "twilio-rest",
        method: "POST",
        path: "/twilio/2010-04-01/Accounts/ACmock/Messages.json",
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: basicTwilio },
        body: new URLSearchParams({ To: "+12125550199", From: "+14155550100", Body: "Parity" }).toString(),
        expectedStatus: 201,
        allowExtraKeys: true,
        expectedBody: { sid: "SM_1", account_sid: "ACmock", to: "+12125550199", from: "+14155550100", body: "Parity", status: "queued" },
      },
      {
        name: "sendgrid",
        method: "POST",
        path: "/email/sendgrid/v3/mail/send",
        headers: { "content-type": "application/json", authorization: "Bearer sg" },
        body: { from: { email: "a@ntwrk.local" }, personalizations: [{ to: [{ email: "b@ntwrk.local" }] }], subject: "Hi", content: [{ type: "text/plain", value: "Ok" }] },
        expectedStatus: 202,
        expectedBody: null,
        expectedContentType: "",
      },
      {
        name: "postmark",
        method: "POST",
        path: "/email/postmark/email",
        headers: { "content-type": "application/json" },
        body: { From: "a@ntwrk.local", To: "b@ntwrk.local", Subject: "Hi", TextBody: "Ok" },
        expectedStatus: 200,
        expectedBody: { To: "b@ntwrk.local", SubmittedAt: "2026-12-01T12:00:00.000Z", MessageID: "po_1", ErrorCode: 0, Message: "OK" },
      },
      {
        name: "agentmail",
        method: "POST",
        path: "/email/agentmail/v0/inboxes/inb_1/messages/send",
        headers: { "content-type": "application/json" },
        body: { to: ["b@ntwrk.local"], subject: "Hi", text: "Ok" },
        expectedStatus: 200,
        expectedBody: { message_id: "ag_1", id: "ag_1", thread_id: "thr_1", inbox_id: "inb_1", status: "delivered" },
      },
      {
        name: "smtp",
        method: "POST",
        path: "/email/smtp/send",
        headers: { "content-type": "application/json" },
        body: { from: "a@ntwrk.local", to: ["b@ntwrk.local"], subject: "Hi", text: "Ok" },
        expectedStatus: 200,
        expectedBody: { messageId: "sm_1", id: "sm_1", accepted: ["b@ntwrk.local"] },
      },
      {
        name: "meta-ads",
        method: "POST",
        path: "/ads/meta/v21.0/act_1/campaigns",
        headers: { "content-type": "application/json" },
        body: { name: "NYC", daily_budget: 5000 },
        expectedStatus: 200,
        expectedBody: { id: "meta_1", success: true, special_ad_categories: [] },
      },
      {
        name: "google-ads",
        method: "POST",
        path: "/ads/google/v18/customers/123/campaigns:mutate",
        headers: { "content-type": "application/json" },
        body: { operations: [{ create: { name: "NYC" } }] },
        expectedStatus: 200,
        expectedBody: { results: [{ resourceName: "customers/123/campaigns/gads_1" }] },
      },
      {
        name: "tiktok-ads",
        method: "POST",
        path: "/ads/tiktok/open_api/v1.3/campaign/create/",
        headers: { "content-type": "application/json" },
        body: { campaign_name: "NYC", budget: 50 },
        expectedStatus: 200,
        expectedBody: { code: 0, message: "OK", data: { campaign_id: "ttads_1" } },
      },
      {
        name: "reddit-ads",
        method: "POST",
        path: "/ads/reddit/api/v3/ad_accounts/a1/campaigns",
        headers: { "content-type": "application/json" },
        body: { name: "NYC" },
        expectedStatus: 201,
        allowExtraKeys: true,
        expectedBody: { data: { id: "rads_1", name: "NYC" } },
      },
      {
        name: "x-ads",
        method: "POST",
        path: "/ads/x/12/accounts/a1/campaigns",
        headers: { "content-type": "application/json" },
        body: { name: "NYC" },
        expectedStatus: 201,
        expectedBody: { data: { id: "xads_1", name: "NYC", entity_status: "ACTIVE" } },
      },
      {
        name: "social-x",
        method: "POST",
        path: "/social/x/2/tweets",
        headers: { "content-type": "application/json" },
        body: { text: "Hello" },
        expectedStatus: 201,
        expectedBody: { data: { id: "x_1", text: "Hello" } },
      },
      {
        name: "social-instagram",
        method: "POST",
        path: "/social/instagram/v21.0/me/media",
        headers: { "content-type": "application/json" },
        body: { caption: "Hello" },
        expectedStatus: 200,
        expectedBody: { id: "ig_1" },
      },
      {
        name: "social-tiktok",
        method: "POST",
        path: "/social/tiktok/v2/post/publish/video/init/",
        headers: { "content-type": "application/json" },
        body: { post_info: { title: "Hello" } },
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { data: { publish_id: "tt_1", upload_url: "http://127.0.0.1/up" }, error: { code: "ok" } },
      },
      {
        name: "social-reddit",
        method: "POST",
        path: "/social/reddit/api/submit",
        headers: { "content-type": "application/json" },
        body: { sr: "nyc", title: "Hello", text: "Body" },
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { json: { errors: [], data: { id: "rd_1", name: "t3_rd_1", url: "https://www.reddit.com/r/nyc/1" } } },
      },
      {
        name: "social-linkedin",
        method: "POST",
        path: "/social/linkedin/rest/posts",
        headers: { "content-type": "application/json" },
        body: { commentary: "Hello" },
        expectedStatus: 201,
        expectedBody: { id: "urn:li:share:1" },
      },
      {
        name: "social-discord",
        method: "POST",
        path: "/social/discord/api/v10/channels/c1/messages",
        headers: { "content-type": "application/json" },
        body: { content: "Hello" },
        expectedStatus: 200,
        expectedBody: { id: "dc_1", channel_id: "c1", content: "Hello", timestamp: "2026-12-01T12:00:00.000Z" },
      },
      {
        name: "printful",
        method: "POST",
        path: "/ops/printful/orders",
        headers: { "content-type": "application/json" },
        body: { external_id: "pf1" },
        expectedStatus: 200,
        expectedBody: { code: 200, result: { id: "pf_1", status: "draft", external_id: "pf1" } },
      },
      {
        name: "fourover",
        method: "POST",
        path: "/ops/fourover/orders",
        headers: { "content-type": "application/json" },
        body: { quantity: 100 },
        expectedStatus: 200,
        expectedBody: { order_id: "fo_1", id: "fo_1", status: "queued" },
      },
      {
        name: "lob",
        method: "POST",
        path: "/ops/lob/v1/postcards",
        headers: { "content-type": "application/json" },
        body: { to: "123 Main" },
        expectedStatus: 200,
        expectedBody: {
          id: "psc_1",
          object: "postcard",
          size: "4x6",
          mail_type: "usps_first_class",
          use_type: "marketing",
          carrier: "USPS",
          send_date: "2026-12-01T12:00:00.000Z",
          expected_delivery_date: "2026-12-05",
          url: "http://127.0.0.1/s3/sim-media/psc_1.pdf",
          tracking_events: [],
        },
      },
      {
        name: "elevenlabs",
        method: "GET",
        path: "/ops/elevenlabs/v1/voices",
        expectedStatus: 200,
        expectedBody: { voices: [{ voice_id: "v1", name: "Rachel", category: "premade" }] },
      },
      {
        name: "hedra",
        method: "POST",
        path: "/ops/hedra/web-app/public/generations",
        headers: { "content-type": "application/json" },
        body: { text_prompt: "hi" },
        expectedStatus: 200,
        expectedBody: { id: "h_1", status: "queued", asset_url: "http://127.0.0.1/s3/h_1.mp4" },
      },
      {
        name: "kling",
        method: "POST",
        path: "/ops/kling/v1/videos/text2video",
        headers: { "content-type": "application/json" },
        body: { prompt: "hi" },
        expectedStatus: 200,
        expectedBody: { code: 0, message: "SUCCEED", data: { task_id: "k_1", task_status: "submitted" } },
      },
      {
        name: "tremendous",
        method: "POST",
        path: "/ops/tremendous/api/v2/orders",
        headers: { "content-type": "application/json" },
        body: { external_id: "trm1" },
        expectedStatus: 200,
        expectedBody: {
          order: {
            id: "trm_1",
            external_id: "trm1",
            status: "EXECUTED",
            amount_cents: 2500,
            rewards: [
              {
                id: "trm_rwd_1",
                order_id: "trm_1",
                external_id: "trm1",
                created_at: "2026-12-01T12:00:00.000Z",
                value: { denomination: 25, currency_code: "USD" },
                delivery: { method: "EMAIL", status: "SUCCEEDED" },
                recipient: {},
                status: "EXECUTED",
              },
            ],
          },
        },
      },
      {
        name: "rentahuman",
        method: "POST",
        path: "/ops/rentahuman/api/mcp",
        headers: { "content-type": "application/json" },
        body: { jsonrpc: "2.0", id: "1", method: "tools/list", params: {} },
        expectedStatus: 200,
        expectedBody: { jsonrpc: "2.0", id: "1", result: { tools: [{ name: "create_bounty", description: "Desc" }] } },
      },
      {
        name: "greenhouse",
        method: "GET",
        path: "/ats/greenhouse/v1/boards/demo/jobs",
        expectedStatus: 200,
        expectedBody: { jobs: [], meta: { total: 0 } },
      },
      {
        name: "lever",
        method: "GET",
        path: "/ats/lever/v0/postings/demo",
        expectedStatus: 200,
        expectedBody: [],
      },
      {
        name: "ashby",
        method: "GET",
        path: "/ats/ashby/posting-api/job-board/demo",
        expectedStatus: 200,
        expectedBody: { apiVersion: "1", jobs: [] },
      },
      {
        name: "adzuna",
        method: "GET",
        path: "/jobs/adzuna/v1/api/jobs/us/search/1",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { count: 1, results: [{ id: "j1", title: "Eng", company: { display_name: "Co" } }] },
      },
      {
        name: "indeed-mcp",
        method: "POST",
        path: "/mcp/jobs",
        headers: { "content-type": "application/json" },
        body: { jsonrpc: "2.0", id: "1", method: "tools/list", params: {} },
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { jsonrpc: "2.0", id: "1", result: { tools: [{ name: "search_jobs", description: "Desc" }] } },
      },
      {
        name: "taskrabbit",
        method: "GET",
        path: "/exchange/taskrabbit/v1/taskers",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { taskers: [{ id: "g1", title: "Assembly", summary: "Desc" }] },
      },
      {
        name: "thumbtack",
        method: "GET",
        path: "/exchange/thumbtack/v1/pros",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { pros: [{ id: "g1", businessName: "Co", title: "Electric", summary: "Desc" }] },
      },
      {
        name: "eventbrite",
        method: "GET",
        path: "/events/eventbrite/v3/organizations/org1/events",
        expectedStatus: 200,
        expectedBody: { pagination: { object_count: 0, page_number: 1, page_size: 50, page_count: 1, has_more_items: false }, events: [] },
      },
      {
        name: "partiful",
        method: "GET",
        path: "/events/partiful/v1/events",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { events: [{ id: "e1", site: "partiful", city: "nyc", title: "Supper" }] },
      },
      {
        name: "love",
        method: "GET",
        path: "/love/hinge/v1/feed",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { app: "hinge", total: 1, standalonePlatonic: false, profiles: [{ id: "d1", app: "hinge", city: "nyc" }] },
      },
      {
        name: "exchange",
        method: "GET",
        path: "/exchange/streeteasy/v1/listings",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { site: "streeteasy", listings: [{ id: "ex1", site: "streeteasy", city: "nyc", title: "Apt" }] },
      },
      {
        name: "devices-adb",
        method: "GET",
        path: "/wda/adb/devices",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { devices: [{ serial: "S1", platform: "android", model: "Pixel_9", batteryPct: 80, tempC: 30, charging: true, online: true }] },
      },
      {
        name: "wda",
        method: "GET",
        path: "/wda/status",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { sessionId: null, value: { state: "success", ready: true, os: { name: "iOS", version: "18.4", sdkVersion: "18.4" } } },
      },
      {
        name: "webhooks-sink",
        method: "POST",
        path: "/webhooks-sink/ops/alert",
        headers: { "content-type": "application/json" },
        body: { text: "parity alert" },
        expectedStatus: 200,
        expectedContentType: "text/plain",
        expectedBody: "ok",
      },
      {
        name: "hn-algolia",
        method: "GET",
        path: "/discovery/hn?query=nyc",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: {
          hits: [
            {
              objectID: "43001901",
              story_id: 43001000,
              title: "T",
              author: "a",
              comment_text: "Meridian Labs | Staff Engineer | NYC",
              url: "https://news.ycombinator.com/item?id=1",
              points: 10,
              created_at_i: 1700000000,
              created_at: "2026-12-01T12:00:00.000Z",
            },
          ],
        },
      },
      {
        name: "github",
        method: "GET",
        path: "/discovery/github?q=NYC",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { total_count: 1, incomplete_results: false, items: [{ id: 1, login: "u", html_url: "https://github.com/u", type: "User", site_admin: false, score: 1 }] },
      },
      {
        name: "openalex",
        method: "GET",
        path: "/discovery/openalex",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { results: [{ id: "https://openalex.org/A1", display_name: "Prof", works_count: 10, cited_by_count: 100 }] },
      },
      {
        name: "sec",
        method: "GET",
        path: "/discovery/sec",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { hits: { hits: [{ _id: "f1", _source: { display_names: ["Acme (CIK 0000000001)"], form: "D" } }] } },
      },
      {
        name: "propublica",
        method: "GET",
        path: "/discovery/propublica",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { organizations: [{ ein: 120000000, name: "Org", city: "New York", state: "NY" }] },
      },
      {
        name: "clinicaltrials",
        method: "GET",
        path: "/discovery/clinicaltrials",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: { studies: [{ protocolSection: { identificationModule: { nctId: "NCT1", briefTitle: "Study" } } }] },
      },
      {
        name: "municipal-nyc",
        method: "GET",
        path: "/municipal/nyc.json",
        expectedStatus: 200,
        allowExtraKeys: true,
        expectedBody: [{ guid: "900101", link: { url: "https://www.nycgovparks.org/events/2026/11/03/x" }, title: "T", location: "Park", parknames: "Park", starttime: "2026-11-03T14:00:00.000", endtime: "2026-11-03T16:00:00.000", categories: "Free", coordinates: "40.7308, -73.9973", description: "Open to all ages." }],
      },
    ];

    for (const tc of cases) {
      const capture = makeCanonicalCapture(
        tc.method,
        `https://api.example.invalid${tc.path}`,
        tc.expectedStatus,
        tc.expectedBody,
        tc.expectedContentType,
      );
      const parity = await verifyEmulatorParity({
        realCapture: capture,
        emulatorOrigin: mock.url,
        path: tc.path,
        method: tc.method,
        headers: tc.headers,
        body: tc.body,
        diffOptions: { allowExtraKeys: tc.allowExtraKeys ?? false },
      });
      expect(parity.ok, `${tc.name} parity issues: ${JSON.stringify(parity.issues)}`).toBe(true);
    }

    const s3Put = await fetch(`${mock.url}/s3/parity-bucket/hello.txt`, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "hello-r2",
    });
    expect(s3Put.status).toBe(200);
    const s3Get = await fetch(`${mock.url}/s3/parity-bucket/hello.txt`);
    expect(s3Get.status).toBe(200);
    expect(await s3Get.text()).toBe("hello-r2");

    const openaiParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture(
        "POST",
        "https://api.openai.com/v1/chat/completions",
        200,
        {
          id: "chatcmpl_1",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-6-luna",
          service_tier: "default",
          system_fingerprint: null,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop", logprobs: null }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            completion_tokens_details: {
              reasoning_tokens: 0,
              audio_tokens: 0,
              accepted_prediction_tokens: 0,
              rejected_prediction_tokens: 0,
            },
            prompt_tokens_details: {
              cached_tokens: 0,
              audio_tokens: 0,
            },
          },
        },
      ),
      emulatorOrigin: mock.url,
      path: "/llm/openai/v1/chat/completions",
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sk-openai-parity" },
      body: { model: "gpt-6-luna", messages: [{ role: "user", content: "Say hello" }] },
    });
    expect(openaiParity.ok, `openai parity issues: ${JSON.stringify(openaiParity.issues)}`).toBe(true);

    const r2ListParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture(
        "GET",
        "https://acct.r2.cloudflarestorage.com/parity-bucket?list-type=2",
        200,
        "<ListBucketResult></ListBucketResult>",
        "application/xml; charset=utf-8",
      ),
      emulatorOrigin: mock.url,
      path: "/s3/parity-bucket?list-type=2",
      method: "GET",
    });
    expect(r2ListParity.ok, `r2 list parity issues: ${JSON.stringify(r2ListParity.issues)}`).toBe(true);
    const r2ListXml = await (await fetch(`${mock.url}/s3/parity-bucket?list-type=2`)).text();
    expect(r2ListXml).toContain("<ListBucketResult");
    expect(r2ListXml).toContain("<Key>hello.txt</Key>");

    const r2MissingParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture(
        "GET",
        "https://acct.r2.cloudflarestorage.com/parity-bucket/missing.txt",
        404,
        "<Error><Code>NoSuchKey</Code></Error>",
        "application/xml; charset=utf-8",
      ),
      emulatorOrigin: mock.url,
      path: "/s3/parity-bucket/missing.txt",
      method: "GET",
    });
    expect(r2MissingParity.ok, `r2 missing parity issues: ${JSON.stringify(r2MissingParity.issues)}`).toBe(true);
    const r2ErrXml = await (await fetch(`${mock.url}/s3/parity-bucket/missing.txt`)).text();
    expect(r2ErrXml).toContain("<Code>NoSuchKey</Code>");

    const verifier = "parity-pkce-verifier-0123456789abcdef";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const cloudAuthPost = await fetch(`${mock.url}/cloud/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        challenge,
        state: "parity-state-1",
        networkSite: "http://127.0.0.1:5103",
        phone: "+12125550171",
      }).toString(),
      redirect: "manual",
    });
    expect(cloudAuthPost.status).toBe(303);
    const cloudCode = new URL(cloudAuthPost.headers.get("location")!).searchParams.get("code")!;
    expect(cloudCode).toMatch(/^enso_[a-f0-9]{64}$/);

    const cloudExchangeBody: Record<string, unknown> = {
      ok: true,
      userId: "u1",
      organizationId: "org_1",
      stewardUserId: "st_1",
      e164: "+12125550171",
      issuedAt: 1700000000,
      expiresAt: 1700000300000,
      identity: {
        userId: "u1",
        organizationId: "org_1",
        stewardUserId: "st_1",
        e164: "+12125550171",
        issuedAt: 1700000000,
        expiresAt: 1700000300000,
      },
      proof: "ensd_1",
    };
    let issuedProof = "";
    const cloudExchangeParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture("POST", "https://api.eliza.app/api/auth/sso-bridge/network-exchange", 200, cloudExchangeBody),
      emulatorOrigin: mock.url,
      path: "/cloud/api/auth/sso-bridge/network-exchange",
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DEFAULT_CLOUD_STAGING_TOKEN}` },
      body: { code: cloudCode, codeVerifier: verifier },
      fetchImpl: async (input, init) => {
        const res = await fetch(input, init);
        const clone = (await res.clone().json()) as { proof?: string };
        issuedProof = clone.proof ?? "";
        return res;
      },
    });
    expect(cloudExchangeParity.ok, `eliza-cloud exchange parity issues: ${JSON.stringify(cloudExchangeParity.issues)}`).toBe(true);
    expect(issuedProof).toMatch(/^ensd_[a-f0-9]{64}$/);

    const cloudValidateParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture("POST", "https://api.eliza.app/api/auth/sso-bridge/network-validate", 200, {
        ok: true,
        identity: cloudExchangeBody.identity,
      }),
      emulatorOrigin: mock.url,
      path: "/cloud/api/auth/sso-bridge/network-validate",
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DEFAULT_CLOUD_STAGING_TOKEN}` },
      body: { proof: issuedProof },
    });
    expect(cloudValidateParity.ok, `eliza-cloud validate parity issues: ${JSON.stringify(cloudValidateParity.issues)}`).toBe(true);

    const gmailSentParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture("POST", "https://mail.google.com/gmail/api/mock-sent", 200, {
        ok: true,
        threadId: "thr_1",
        record: {
          slot: "1",
          account: "operator@ntwrk.local",
          threadId: "thr_1",
          to: ["prospect@example.test"],
          subject: "Parity",
          bodyText: "Hello",
          bodyHtml: "<p>Hello</p>",
          attachments: [],
          sentAtMs: 1700000000000,
        },
      }),
      emulatorOrigin: mock.url,
      path: "/gmail/api/mock-sent",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        slot: "1",
        account: "operator@ntwrk.local",
        to: ["prospect@example.test"],
        subject: "Parity",
        bodyText: "Hello",
        bodyHtml: "<p>Hello</p>",
      },
    });
    expect(gmailSentParity.ok, `gmail-web sent parity issues: ${JSON.stringify(gmailSentParity.issues)}`).toBe(true);

    const gmailInboxParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture(
        "GET",
        "https://mail.google.com/mail/u/1/",
        200,
        "<!doctype html><html></html>",
        "text/html; charset=utf-8",
      ),
      emulatorOrigin: mock.url,
      path: "/gmail/mail/u/1/",
      method: "GET",
    });
    expect(gmailInboxParity.ok, `gmail-web inbox parity issues: ${JSON.stringify(gmailInboxParity.issues)}`).toBe(true);

    const arxivParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture(
        "GET",
        "https://export.arxiv.org/api/query?search_query=cs.AI",
        200,
        "<feed></feed>",
        "application/atom+xml; charset=utf-8",
      ),
      emulatorOrigin: mock.url,
      path: "/discovery/arxiv?search_query=cs.AI",
      method: "GET",
    });
    expect(arxivParity.ok, `arxiv parity issues: ${JSON.stringify(arxivParity.issues)}`).toBe(true);
    const arxivXml = await (await fetch(`${mock.url}/discovery/arxiv?search_query=cs.AI`)).text();
    expect(arxivXml).toContain("<updated>");
    expect(arxivXml).toContain("<published>");
    expect(arxivXml).toContain('rel="alternate"');

    const youtubeParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture(
        "GET",
        "https://www.youtube.com/feeds/videos.xml?channel_id=UCmockstreet01",
        200,
        "<feed></feed>",
        "text/xml; charset=utf-8",
      ),
      emulatorOrigin: mock.url,
      path: "/discovery/youtube-rss?channel_id=UCmockstreet01",
      method: "GET",
    });
    expect(youtubeParity.ok, `youtube parity issues: ${JSON.stringify(youtubeParity.issues)}`).toBe(true);
    const ytXml = await (await fetch(`${mock.url}/discovery/youtube-rss?channel_id=UCmockstreet01`)).text();
    expect(ytXml).toContain("<yt:videoId>");

    const obsDir = mkdtempSync(path.join(tmpdir(), "emulate-osm-parity-"));
    const obsServer = await createObservatoryServer({ port: 0, audit: { dir: obsDir }, mode: "game" });
    try {
      const osmParity = await verifyEmulatorParity({
        realCapture: makeCanonicalCapture(
          "GET",
          "https://tile.openstreetmap.org/12/1205/1539.svg",
          200,
          "<svg></svg>",
          "image/svg+xml; charset=utf-8",
        ),
        emulatorOrigin: obsServer.url,
        path: "/api/tiles/12/1205/1539.svg",
        method: "GET",
      });
      expect(osmParity.ok, `openstreetmap parity issues: ${JSON.stringify(osmParity.issues)}`).toBe(true);
      const tileSvg = await (await fetch(`${obsServer.url}/api/tiles/12/1205/1539.svg`)).text();
      expect(tileSvg).toContain("<svg");
    } finally {
      await obsServer.stop();
      rmSync(obsDir, { recursive: true, force: true });
    }
  });

  it("maps all manifest services in SERVICE_FAULT_PATHS without wildcard fallback, supports Adzuna /gb/, Socrata /events/parks/:city, HTML JSON-LD Luma/Eventbrite discovery, and stateful work-comms/tiles/telemetry/hn fault parity", async () => {
    const manifest = loadManifest(REPO_ROOT, EMULATOR_MANIFEST);
    expect(manifest.entries).toHaveLength(67);
    const missingFaultMappings = manifest.entries
      .map((e) => e.service)
      .filter((svc) => {
        const paths = SERVICE_FAULT_PATHS[normalizeMockServiceTag(svc)];
        return !paths || paths.length === 0 || paths.includes("*");
      });
    expect(missingFaultMappings).toEqual([]);

    const armPrintful = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "fault-iso" },
      body: JSON.stringify({ service: "printful", status: 503, remaining: 1 }),
    });
    expect(armPrintful.status).toBe(200);
    const lobRes = await fetch(`${mock.url}/ops/lob/v1/postcards`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "fault-iso" },
      body: JSON.stringify({ to: "123 Main" }),
    });
    expect(lobRes.status).toBe(200);
    const pfRes = await fetch(`${mock.url}/ops/printful/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "fault-iso" },
      body: JSON.stringify({ external_id: "pf-fault-1" }),
    });
    expect(pfRes.status).toBe(503);

    const adzunaGb = await fetch(`${mock.url}/jobs/adzuna/v1/api/jobs/gb/search/1?what=engineer`);
    expect(adzunaGb.status).toBe(200);
    const adzunaGbJson = (await adzunaGb.json()) as { count: number; results: unknown[] };
    expect(Array.isArray(adzunaGbJson.results)).toBe(true);

    const parksRes = await fetch(`${mock.url}/events/parks/nyc`);
    expect(parksRes.status).toBe(200);
    const parksRows = (await parksRes.json()) as Array<Record<string, unknown>>;
    expect(parksRows.length).toBeGreaterThan(0);
    expect(String(parksRows[0]!.guid)).toMatch(/^\d+$/);
    expect((parksRows[0]!.link as { url?: string })?.url).toContain("nycgovparks.org/events/");
    expect(typeof parksRows[0]!.starttime).toBe("string");
    expect(typeof parksRows[0]!.parknames).toBe("string");
    expect(typeof parksRows[0]!.coordinates).toBe("string");
    expect(parseMunicipalOpenDataRows(parksRows, "nyc", clock.now(), 10).length).toBeGreaterThan(0);

    const envMap = buildMockServicesEnv(mock.url);
    const fetchCtx = {
      clock,
      env: envMap,
      allowLiveNetwork: true,
      timeoutMs: 5_000,
      maxResponseBytes: 1_000_000,
      userAgent: "thenetwork-parity-test",
    };
    const lumaRes = await new LumaEventsProvider().fetchCandidates(
      {
        city: "nyc",
        domain: "friendship",
        kind: "ExtPublicEvent",
        publicTags: ["coffee"],
        audienceCeiling: "AudienceAdult18",
        limit: 5,
      },
      fetchCtx,
    );
    expect(lumaRes.ok).toBe(true);
    expect(lumaRes.candidates.length).toBeGreaterThan(0);

    const ebRes = await new EventbriteEventsProvider().fetchCandidates(
      {
        city: "nyc",
        domain: "friendship",
        kind: "ExtPublicEvent",
        publicTags: ["music"],
        audienceCeiling: "AudienceAdult18",
        limit: 5,
      },
      fetchCtx,
    );
    expect(ebRes.ok).toBe(true);
    expect(ebRes.candidates.length).toBeGreaterThan(0);

    const wcSend1 = await fetch(`${envMap.WORK_EMAIL_API_URL}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${envMap.WORK_EMAIL_API_KEY}`,
        "idempotency-key": "mock-wc-idem-1",
        "x-vibestack-namespace": "wc-ns-a",
      },
      body: JSON.stringify({ to: "alice@example.test", subject: "Intro", text: "Hello" }),
    });
    expect(wcSend1.status).toBe(200);
    const wcSend1Json = (await wcSend1.json()) as { ok: boolean; id: string };
    expect(wcSend1Json.ok).toBe(true);

    const wcSend2 = await fetch(`${envMap.WORK_EMAIL_API_URL}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${envMap.WORK_EMAIL_API_KEY}`,
        "idempotency-key": "mock-wc-idem-1",
        "x-vibestack-namespace": "wc-ns-a",
      },
      body: JSON.stringify({ to: "alice@example.test", subject: "Intro", text: "Dup" }),
    });
    expect(((await wcSend2.json()) as { id: string }).id).toBe(wcSend1Json.id);

    const wcBounce = await fetch(`${envMap.WORK_EMAIL_API_URL}/bounce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${envMap.WORK_EMAIL_API_KEY}`,
        "x-vibestack-namespace": "wc-ns-a",
      },
      body: JSON.stringify({ email: "bounced@example.test", reason: "invalid_mailbox" }),
    });
    expect(wcBounce.status).toBe(200);

    const wcBouncedRes = await fetch(`${envMap.WORK_EMAIL_API_URL}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${envMap.WORK_EMAIL_API_KEY}`,
        "x-vibestack-namespace": "wc-ns-a",
      },
      body: JSON.stringify({ to: "bounced@example.test", subject: "Bounce check" }),
    });
    expect(((await wcBouncedRes.json()) as { ok: boolean; bounced: boolean }).bounced).toBe(true);

    const wcMeetingRes = await fetch(`${envMap.VIDEO_MEETING_API_URL}/meetings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${envMap.VIDEO_MEETING_API_KEY}`,
        "x-vibestack-namespace": "wc-ns-b",
      },
      body: JSON.stringify({ title: "Work intro sync", durationMinutes: 30 }),
    });
    expect(wcMeetingRes.status).toBe(201);
    const wcMeeting = (await wcMeetingRes.json()) as { id: string; url: string };
    expect(wcMeeting.url).toMatch(/^https:\/\/meet\.ntwrk\.party\/room\//);

    const wcPatch = await fetch(`${envMap.VIDEO_MEETING_API_URL}/meetings/${wcMeeting.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${envMap.VIDEO_MEETING_API_KEY}`,
        "x-vibestack-namespace": "wc-ns-b",
      },
      body: JSON.stringify({ title: "Work intro rescheduled", startAt: clock.now() + 7_200_000 }),
    });
    expect(wcPatch.status).toBe(200);
    expect(((await wcPatch.json()) as { status: string }).status).toBe("rescheduled");

    const wcAlphaMeetings = (await (await fetch(`${envMap.VIDEO_MEETING_API_URL}/meetings`, {
      headers: {
        authorization: `Bearer ${envMap.VIDEO_MEETING_API_KEY}`,
        "x-vibestack-namespace": "wc-ns-a",
      },
    })).json()) as { meetings: unknown[] };
    expect(wcAlphaMeetings.meetings).toHaveLength(0);

    for (const [svc, reqUrl, reqInit] of [
      [
        "work-comms",
        `${envMap.WORK_EMAIL_API_URL}/sent`,
        { headers: { authorization: `Bearer ${envMap.WORK_EMAIL_API_KEY}`, "x-vibestack-namespace": "fault-svc-check" } },
      ],
      [
        "openstreetmap",
        `${mock.url}/tiles/12/1205/1539.png`,
        { headers: { "x-vibestack-namespace": "fault-svc-check" } },
      ],
      [
        "webhooks-sink",
        `${mock.url}/telemetry-sink`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-vibestack-namespace": "fault-svc-check" },
          body: JSON.stringify({ event: "fault_probe" }),
        },
      ],
      [
        "hn-algolia",
        `${mock.url}/jobs/hn/api/v1/search_by_date?query=rust`,
        { headers: { "x-vibestack-namespace": "fault-svc-check" } },
      ],
    ] as const) {
      const armed = await fetch(`${mock.url}/__control/fault`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-vibestack-namespace": "fault-svc-check" },
        body: JSON.stringify({ service: svc, status: 503, remaining: 1 }),
      });
      expect(armed.status, `arm fault for ${svc}`).toBe(200);
      const hit = await fetch(reqUrl, reqInit);
      expect(hit.status, `fault intercepted for ${svc}`).toBe(503);
    }
  });

  it("blocks non-loopback Node http.request and https.request when installNodeHttpEgressGuard is enabled", async () => {
    const guard = installNodeHttpEgressGuard({ env: { NODE_ENV: "test" } });
    try {
      expect(() => http.request("http://example.invalid/ping")).toThrow(TwinExternalLeakError);
      expect(() => http.get("http://api.openai.com/v1/models")).toThrow(TwinExternalLeakError);
      expect(() => https.request("https://example.invalid/v1/ping")).toThrow(TwinExternalLeakError);
      expect(() => https.get(new URL("https://api.resend.com/emails"))).toThrow(TwinExternalLeakError);
      expect(() => http.request({ hostname: "evil.example", port: 80, path: "/" })).toThrow(TwinExternalLeakError);
      expect(() => https.request({ host: "api.daily.co:443", path: "/v1/rooms" })).toThrow(TwinExternalLeakError);

      // Loopback Node http.request to the running mock server still succeeds
      const statusCode = await new Promise<number>((resolve, reject) => {
        const req = http.request(`${mock.url}/__control/state`, { method: "GET" }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        req.end();
      });
      expect(statusCode).toBe(200);
    } finally {
      guard.restore();
    }

    // Opt-in guardNodeHttp via installTwinFetch also fails closed on raw https.request and restores cleanly
    const restoreTwin = installTwinFetch({
      mockBaseUrl: mock.url,
      env: { NODE_ENV: "test" },
      guardNodeHttp: true,
    });
    try {
      expect(() => https.request("https://api.example.invalid/blocked")).toThrow(TwinExternalLeakError);
    } finally {
      restoreTwin.restore();
    }

    // work-comms mirror endpoints (/emails, /v1/rooms, /meetings) with namespace isolation
    const emailRes = await fetch(`${mock.url}/work-comms/emails`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "wc-ns-a" },
      body: JSON.stringify({ to: ["eng@example.test"], subject: "Intro", text: "Hello" }),
    });
    expect(emailRes.status).toBe(200);

    const roomRes = await fetch(`${mock.url}/work-comms/v1/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "wc-ns-a" },
      body: JSON.stringify({ name: "intro-room-1", privacy: "private" }),
    });
    expect(roomRes.status).toBe(200);
    expect(((await roomRes.json()) as { name: string }).name).toBe("intro-room-1");

    const meetingRes = await fetch(`${mock.url}/work-comms/meetings`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "wc-ns-a" },
      body: JSON.stringify({ title: "Hiring sync", participants: ["u1", "u2"] }),
    });
    expect(meetingRes.status).toBe(201);

    const nsBState = (await (
      await fetch(`${mock.url}/__control/state?namespace=wc-ns-b`)
    ).json()) as {
      state: { workComms: { emails: number; bouncedRecipients: string[]; meetings: number; dailyRooms: number } };
    };
    expect(nsBState.state.workComms).toEqual({ emails: 0, bouncedRecipients: [], meetings: 0, dailyRooms: 0 });
  });

  it("verifies Wave 2 Track 4 parity: upwork, ycombinator, hn_algolia comment_text, love/exchange/work_comms webhooks, 5-city seeds, youtube_shorts", async () => {
    const upworkParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture("GET", "https://api.upwork.com/exchange/upwork/jobs?city=nyc", 200, {
        platform: "upwork",
        jobs: [{ id: "upw_1", city: "nyc", title: "Sprint", budgetCents: 65000, status: "open" }],
        total: 1,
      }),
      emulatorOrigin: mock.url,
      path: "/exchange/upwork/jobs?city=nyc",
      method: "GET",
      diffOptions: { allowExtraKeys: true },
    });
    expect(upworkParity.ok, JSON.stringify(upworkParity.issues)).toBe(true);

    const ycParity = await verifyEmulatorParity({
      realCapture: makeCanonicalCapture("GET", "https://api.ycombinator.com/jobs/yc/cofounders?city=chicago", 200, {
        platform: "ycombinator",
        cofounders: [{ id: "yc_1", city: "chicago", name: "Founder", role: "gtm" }],
        total: 1,
      }),
      emulatorOrigin: mock.url,
      path: "/jobs/yc/cofounders?city=chicago",
      method: "GET",
      diffOptions: { allowExtraKeys: true },
    });
    expect(ycParity.ok, JSON.stringify(ycParity.issues)).toBe(true);

    const hnSeeking = (await (await fetch(`${mock.url}/discovery/hn?query=${encodeURIComponent("Who wants to be hired nyc")}`)).json()) as {
      hits: Array<{ comment_text: string; story_id: number; created_at_i: number }>;
    };
    expect(hnSeeking.hits.length).toBeGreaterThan(0);
    expect(hnSeeking.hits[0]!.comment_text.length).toBeGreaterThan(20);
    expect(hnSeeking.hits[0]!.story_id).toBe(43001001);
    expect(hnSeeking.hits[0]!.created_at_i).toBeGreaterThan(0);

    const hingeProfiles = (await (await fetch(`${mock.url}/love/hinge/v1/profiles?city=chicago`)).json()) as {
      profiles: Array<{ id: string; city: string }>;
    };
    expect(hingeProfiles.profiles.length).toBeGreaterThan(0);
    expect(hingeProfiles.profiles[0]!.city).toBe("chicago");

    const webLoveHit = await fetch(`${mock.url}/web/love/hinge/discover`);
    expect(webLoveHit.status).toBe(200);
    const webExHit = await fetch(`${mock.url}/web/exchange/craigslist/miami`);
    expect(webExHit.status).toBe(200);
    const loveTraffic = (await (await fetch(`${mock.url}/_mock/traffic?service=love`)).json()) as {
      entries: Array<{ path: string }>;
    };
    expect(loveTraffic.entries.some((e) => e.path === "/web/love/hinge/discover")).toBe(true);
    const exchangeTraffic = (await (await fetch(`${mock.url}/_mock/traffic?service=exchange`)).json()) as {
      entries: Array<{ path: string }>;
    };
    expect(exchangeTraffic.entries.some((e) => e.path === "/web/exchange/craigslist/miami")).toBe(true);

    const sinkUrl = `${mock.url}/webhooks-sink/ops/alert`;
    for (const svc of ["work_comms", "love", "exchange", "upwork", "yc", "jobs"] as const) {
      await fetch(`${mock.url}/_mock/webhooks/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: `wh_${svc}`, service: svc, url: sinkUrl, secret: `sec_${svc}`, events: ["*"] }),
      });
    }

    const wcSend = (await (
      await fetch(`${mock.url}/work-comms/work-email/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: ["bounce@example.test"], subject: "Intro" }),
      })
    ).json()) as { id: string };
    const wcBounce = (await (
      await fetch(`${mock.url}/work-comms/work-email/bounce`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: wcSend.id, email: "bounce@example.test", reason: "hard_bounce" }),
      })
    ).json()) as { ok: boolean; deliveries: number };
    expect(wcBounce.ok).toBe(true);
    expect(wcBounce.deliveries).toBeGreaterThan(0);

    const upwProp = (await (
      await fetch(`${mock.url}/exchange/upwork/proposals`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jobId: "upw_nyc_01", freelancerName: "Alex", bidCents: 60000 }),
      })
    ).json()) as { ok: boolean; proposal: { id: string } };
    expect(upwProp.ok).toBe(true);
    const upwAward = await fetch(`${mock.url}/exchange/upwork/proposals/${upwProp.proposal.id}/award`, { method: "POST" });
    expect(upwAward.status).toBe(200);

    const ycIntro = (await (
      await fetch(`${mock.url}/jobs/yc/intros`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetKind: "cofounder", targetId: "yc_cof_nyc_01", senderName: "Sam" }),
      })
    ).json()) as { ok: boolean; intro: { id: string } };
    expect(ycIntro.ok).toBe(true);
    const ycAccept = await fetch(`${mock.url}/jobs/yc/intros/${ycIntro.intro.id}/accept`, { method: "POST" });
    expect(ycAccept.status).toBe(200);

    const ytRes = await fetch(`${mock.url}/social/youtube_shorts/v3/videos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "NYC Street Interview #1", description: "Meet locals offline" }),
    });
    expect(ytRes.status).toBe(201);

    const lumaCreate = (await (
      await fetch(`${mock.url}/ops/luma/public/v1/event/create`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Chicago Builders Salon", city: "chicago" }),
      })
    ).json()) as { api_id: string; city: string };
    expect(lumaCreate.city).toBe("chicago");
    const lumaRsvp = (await (
      await fetch(`${mock.url}/ops/luma/public/v1/event/rsvp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event_api_id: lumaCreate.api_id, name: "Jordan", email: "jordan@example.test" }),
      })
    ).json()) as { ok: boolean; persisted: boolean };
    expect(lumaRsvp.ok).toBe(true);
    expect(lumaRsvp.persisted).toBe(true);

    const sinkState = (await (await fetch(`${mock.url}/_mock/state/webhooks_sink`)).json()) as {
      alerts: unknown[];
    };
    expect(sinkState.alerts.length).toBeGreaterThanOrEqual(3);

    const env = buildMockServicesEnv(mock.url);
    expect(env.UPWORK_API_BASE_URL).toBe(`${mock.url}/exchange/upwork`);
    expect(env.YC_API_BASE_URL).toBe(`${mock.url}/jobs/yc`);
    expect(env.APOLLO_API_KEY).toBeTruthy();
    expect(env.RESEND_API_KEY).toBeTruthy();
    expect(env.STRIPE_SECRET_KEY).toBeTruthy();
  });
});
