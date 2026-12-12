import { expect, test } from "vitest";
import { startMockServices, TrafficLog } from "../../mock-services/src/index.ts";
import { trackFullAppTraffic } from "../src/fullAppWorldSim.ts";

test("the traffic report retains early providers after query truncation and ring rollover", () => {
  const log = new TrafficLog(2_001);
  const traffic = trackFullAppTraffic(log);
  const request = {
    simTimeMs: 0,
    sessionId: "default",
    method: "POST",
    latencyMs: 1,
    requestSummary: {},
    responseSummary: {},
  };
  log.record({ ...request, service: "llm", path: "/llm/surplus/v1/chat/completions", status: 503 });
  log.record({ ...request, service: "llm", path: "/llm/openai/v1/chat/completions", status: 200 });
  const early = traffic.snapshot(0);
  for (let i = 0; i < 2_001; i += 1) {
    log.record({ ...request, service: "stripe", path: "/ops/stripe/charges", status: 201 });
  }
  expect(log.query({ limit: 10_000 })).toHaveLength(2_000);
  expect(early.byService).toEqual({ llm: 2 });
  expect(early.byStatusBucket).toEqual({ "5xx": 1, "2xx": 1 });
  expect(traffic.snapshot(1)).toEqual({
    totalRequests: 2_003,
    byService: { llm: 2, stripe: 2_001 },
    byStatusBucket: { "5xx": 1, "2xx": 2_002 },
    externalEgressBlocked: 1,
    llmSurplusCalls: 1,
    llmOpenAiFallbackCalls: 1,
    manifestServicesHit: ["openai", "stripe", "surplus"],
    manifestServicesCount: 3,
  });
  traffic.stop();
  expect(log.stats().subscribers).toBe(0);
});

test("the report identifies the age, corporation and discovery services on their mounted routes", async () => {
  const mock = await startMockServices({ hostname: "127.0.0.1", port: 0 });
  const traffic = trackFullAppTraffic(mock.traffic);
  try {
    const routes = [
      "/mock/age-assurance/attestations",
      "/mock/corp/channels/messages",
      "/mock/corp/compute-pool/batches",
      "/mock/corp/demand-exchange/admissions",
      "/mock/corp/evolution/clusters",
      "/mock/corp/github/repos/thenetwork/core/pulls",
      "/mock/corp/gpu/jobs",
      "/mock/corp/missions/campaigns",
      "/mock/corp/sponsorship/cohorts",
      "/mock/corp/treasury/accounts",
      "/mock/corp/video-avatar/sessions",
      "/jobs/hn/api/v1/search",
      "/discovery/opendata/nyc",
    ];
    for (const route of routes) {
      const response = await fetch(mock.url + route);
      expect(response.status, route).toBe(200);
      await response.json();
    }
    const summary = traffic.snapshot(0);
    expect(summary.totalRequests).toBe(routes.length);
    expect(summary.manifestServicesHit).toEqual([
      "age-assurance", "corp-channels", "corp-compute-pool", "corp-demand-exchange", "corp-evolution",
      "corp-gpu-github", "corp-missions", "corp-sponsorship", "corp-treasury", "corp-video-avatar",
      "hn-algolia", "public-events",
    ]);
  } finally {
    traffic.stop();
    await mock.stop(true);
  }
});
