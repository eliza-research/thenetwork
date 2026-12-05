import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { auditThenetworkExternalServices, REPO_ROOT } from "../../../scripts/vibestack-emulate.ts";
import { TwinFleet } from "../../../test/twins/fleet.ts";
import { extractWavTranscriptTag } from "../../../tools/vibestack/vibestack/emulate/fixtures.ts";
import {
  DEFAULT_MANIFEST_PATH,
  loadManifest,
  resolveManifestStatus,
} from "../../../tools/vibestack/vibestack/emulate/registry.ts";
import {
  assertNoSecrets,
  diffShapes,
  extractShape,
  normalizeContentType,
  REDACTED,
  verifyEmulatorParity,
  type CapturedExchange,
} from "../../../tools/vibestack/vibestack/emulate/verify.ts";
import {
  createTwinFetch,
  getStripeTwinState,
  startMockServices,
  type MockServicesServer,
} from "../src/index.ts";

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

describe("vibestack/emulate control plane, namespace isolation, bug fixes, and parity contracts", () => {
  let mock: MockServicesServer;
  let clock: SimClock;

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 11, 1, 12, 0, 0));
    mock = await startMockServices({ port: 0, clock, seed: 42 });
  });

  afterAll(async () => {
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
    const verifyRes = await fetch(`${mock.url}/twilio/verify/v2/Services/VA_STATE_1/Verifications`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from("AC123:tok123").toString("base64")}`,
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
            model: "@cf/cloudflare/clef-flash",
            answers: { "gate.one_adult": { type: "noul", noul: 0.95, confidence: 0.91 } },
            usage: { input_tokens: 444, output_tokens: 76 },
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
              hours: [{ is_open_now: true, open: [{ day: 0, start: "0800", end: "2100", is_overnight: false }] }],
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

  it("supports additive /__control/* HTTP plane and composite clearTraffic aliases in test/twins", async () => {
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

  it("loads emulators/manifest.json with zero stale/missing entries and catches genuinely uncovered services in audit", () => {
    const manifest = loadManifest(REPO_ROOT, DEFAULT_MANIFEST_PATH);
    expect(manifest.version).toBe(1);
    expect(manifest.entries.length).toBeGreaterThanOrEqual(50);

    const status = resolveManifestStatus(REPO_ROOT, manifest, DEFAULT_MANIFEST_PATH);
    expect(status.exists).toBe(true);
    expect(status.summary.stale).toBe(0);
    expect(status.entries.filter((e) => e.missingFiles.length > 0)).toEqual([]);

    const repoAudit = auditThenetworkExternalServices(REPO_ROOT);
    expect(repoAudit.ok).toBe(true);
    expect(repoAudit.uncovered).toEqual([]);
    expect(repoAudit.covered.length).toBeGreaterThanOrEqual(45);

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
    expect(cloudValidate.status).toBe(200);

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
    expect(stripeTooMuch.status).toBe(402);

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
});
