import { describe, expect, test } from "vitest";
import { SimClock, type MemberId } from "@thenetwork/core";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { createTwinFetch } from "../../mock-services/src/twin-fetch.ts";
import {
  DatingTwinAdapter,
  ExchangeTwinAdapter,
  LinkedInTwinAdapter,
  UpworkTwinAdapter,
  YCombinatorTwinAdapter,
  type ExternalAdapterContext,
  type SparseMemberSourcingRequest,
} from "../service/external-matchmaker-runner.ts";

const START_MS = Date.UTC(2026, 11, 6, 16, 0, 0);

const request: SparseMemberSourcingRequest = {
  ticketId: "tkt-base-url",
  appId: "peon",
  city: "nyc",
  memberId: "m-base-url" as MemberId,
  memberAge: 31,
  channels: ["upwork"],
};

function recordingFetch(calls: Array<{ url: string; headers: Record<string, string> }>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
    });
    return new Response(
      JSON.stringify({
        jobs: [{ id: "job-1", clientName: "Sam Client" }],
        cofounders: [{ id: "cof-1", name: "Sam Founder" }],
        profiles: [],
        listings: [],
        people: [],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
}

function ctx(env: Record<string, string | undefined>, calls: Array<{ url: string; headers: Record<string, string> }>): ExternalAdapterContext {
  return {
    clock: new SimClock(START_MS),
    env,
    fetchImpl: recordingFetch(calls),
    persona: {
      id: "mm-nyc-f",
      city: "nyc",
      gender: "female",
      firstName: "Alex",
      tz: "America/New_York",
      hubs: [],
      verticals: ["slop"],
      humanOperated: false,
      operatorMode: "autonomous_ai",
      bioDisclosure: "AI matchmaker",
      status: "active",
      dailyOutboundCap: 10,
      dailyOutboundCount: 0,
      rollingChatsCount: 0,
      rollingUnmatchesCount: 0,
    },
  };
}

describe("external matchmaker adapter base URL guard", () => {
  test.each([
    { adapter: new UpworkTwinAdapter(), path: "/exchange/upwork/v1/jobs" },
    { adapter: new UpworkTwinAdapter(), path: "/exchange/upwork/v1/proposals" },
    { adapter: new YCombinatorTwinAdapter(), path: "/jobs/yc/v1/cofounders" },
    { adapter: new YCombinatorTwinAdapter(), path: "/jobs/yc/v1/intros" },
    { adapter: new LinkedInTwinAdapter(), path: "/apollo/api/v1/mixed_people/search" },
  ])("authenticated requests stop at $path on redirect", async ({ adapter, path }) => {
    let authenticated = false;
    let secondHop = false;
    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const current = new URL(req.url).pathname;
        if (current === path) {
          authenticated = req.headers.has(adapter.channel === "linkedin" ? "x-api-key" : "authorization");
          return new Response(null, { status: 307, headers: { location: "/second-hop" } });
        }
        if (current === "/second-hop") secondHop = true;
        if (current === "/exchange/upwork/v1/jobs") return Response.json({ jobs: [{ id: "job-1" }] });
        if (current === "/jobs/yc/v1/cofounders") return Response.json({ cofounders: [{ id: "cof-1" }] });
        return Response.json({});
      },
    });
    try {
      const env = {
        PLATFORM_ENV: "dev", MOCK_SERVICES_URL: server.url.origin,
        UPWORK_API_TOKEN: "sim-upwork", YC_API_TOKEN: "sim-yc", APOLLO_API_KEY: "sim-apollo",
      };
      const fetchImpl = createTwinFetch({ mockBaseUrl: server.url.origin, strict: true, env });
      const context = { ...ctx(env, []), fetchImpl };
      const run = async () => {
        const [candidate] = await adapter.scout(request, context);
        if (candidate) await adapter.sendOutreach(candidate, "Loopback test", request, context);
      };
      const [result] = await Promise.allSettled([run()]);
      expect(authenticated).toBe(true);
      expect(secondHop).toBe(false);
      expect(result.status).toBe("rejected");
    } finally {
      await server.stop(true);
    }
  });

  test.each([
    "http://api.upwork.com",
    "https://169.254.169.254/latest",
    "https://user:pass@evil.example.com",
    "https://evil.example.com/upwork?next=/steal",
    "http://127.0.0.1:4999/exchange/upwork",
    "not a url",
  ])("Upwork refuses override %s in production and uses the canonical API", async (override) => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const env = {
      PLATFORM_ENV: "production",
      UPWORK_API_BASE_URL: override,
      UPWORK_API_TOKEN: "upwork-secret-token",
    };
    const found = await new UpworkTwinAdapter().scout(request, ctx(env, calls));
    expect(found).toHaveLength(1);
    expect(calls.map((c) => c.url)).toEqual(["https://api.upwork.com/api/v1/jobs?city=nyc"]);
    expect(calls[0]?.headers.authorization).toBe("Bearer upwork-secret-token");
  });

  test.each([
    "http://api.ycombinator.com",
    "https://10.0.0.5/yc",
    "https://evil.example.com/yc#fragment",
    "http://127.0.0.1:4999/jobs/yc",
  ])("YC refuses override %s in production and uses the canonical API", async (override) => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const env = {
      PLATFORM_ENV: "production",
      YC_API_BASE_URL: override,
      YC_API_TOKEN: "yc-secret-token",
    };
    const found = await new YCombinatorTwinAdapter().scout(request, ctx(env, calls));
    expect(found).toHaveLength(1);
    expect(calls.map((c) => c.url)).toEqual(["https://api.ycombinator.com/v1/cofounders?city=nyc"]);
    expect(calls[0]?.headers.authorization).toBe("Bearer yc-secret-token");
  });

  test("a public HTTPS override and a dev loopback twin override still work", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    await new UpworkTwinAdapter().scout(request, ctx({ PLATFORM_ENV: "production", UPWORK_API_BASE_URL: "https://gateway.example.com/upwork/", UPWORK_API_TOKEN: "upwork-secret-token" }, calls));
    await new UpworkTwinAdapter().scout(request, ctx({ PLATFORM_ENV: "dev", UPWORK_API_BASE_URL: "http://127.0.0.1:4999/exchange/upwork", UPWORK_API_TOKEN: "sim-upwork-token" }, calls));
    await new YCombinatorTwinAdapter().scout(request, ctx({ PLATFORM_ENV: "dev", SIMULATION_MODE: "1", YC_API_BASE_URL: "http://127.0.0.1:4999/jobs/yc", YC_API_TOKEN: "sim-yc-token" }, calls));
    expect(calls.map((c) => c.url)).toEqual([
      "https://gateway.example.com/upwork/v1/jobs?city=nyc",
      "http://127.0.0.1:4999/exchange/upwork/v1/jobs?city=nyc",
      "http://127.0.0.1:4999/jobs/yc/v1/cofounders?city=nyc",
    ]);
  });

  test("a non-loopback mock root in production never receives adapter traffic or keys", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const env = {
      PLATFORM_ENV: "production",
      MOCK_SERVICES_URL: "https://evil.example.com",
      MARKETING_MOCK_BASE_URL: "https://evil.example.com",
      UPWORK_API_TOKEN: "upwork-secret-token",
      APOLLO_API_KEY: "apollo-secret-key",
    };
    expect(await new DatingTwinAdapter("hinge").scout(request, ctx(env, calls))).toEqual([]);
    expect(await new ExchangeTwinAdapter("craigslist").scout(request, ctx(env, calls))).toEqual([]);
    await new UpworkTwinAdapter().scout(request, ctx(env, calls));
    await new LinkedInTwinAdapter().scout(request, ctx(env, calls));
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.upwork.com/api/v1/jobs?city=nyc",
      "https://api.linkedin.com/v2/me",
      "https://api.apollo.io/api/v1/mixed_people/search",
    ]);
    expect(calls[2]?.headers["x-api-key"]).toBe("apollo-secret-key");
  });

  test("a loopback mock root is a dev/test affordance only", async () => {
    const prodCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const prodEnv = { PLATFORM_ENV: "production", MOCK_SERVICES_URL: "http://127.0.0.1:4999" };
    expect(await new DatingTwinAdapter("hinge").scout(request, ctx(prodEnv, prodCalls))).toEqual([]);
    expect(prodCalls).toEqual([]);
    const devCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const devEnv = { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4999" };
    await new DatingTwinAdapter("hinge").scout(request, ctx(devEnv, devCalls));
    await new ExchangeTwinAdapter("craigslist").scout(request, ctx(devEnv, devCalls));
    expect(devCalls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:4999/dating/hinge/v1/profiles?city=nyc",
      "http://127.0.0.1:4999/exchange/craigslist/nyc",
    ]);
  });
});
