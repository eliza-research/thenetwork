import { afterEach, describe, expect, test, vi } from "vitest";
import { getCaseById } from "./manifest.ts";
import { stagedOpsMetrics } from "./staged-ops-metrics.ts";

const build = "staging-build-1";
const groups = {
  networks: [{ network: "ntwrk", app: "ntwrk" }],
  line: { restricted: [], leakReview: {} },
  turns: { conditions: [] },
  catalog: { lastScanAgeMs: 1000 },
  cost: { day: "2026-12-16", totalUsd: 1.25, byApp: {}, budgets: [] },
  alerts: { open: [], postsLastHour: 2 },
};

function stubMetrics(metrics: Record<string, unknown>) {
  vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
    const headers = { "x-network-build": build, "content-type": "application/json" };
    if (url.pathname === "/healthz") {
      return new Response(JSON.stringify({ ok: true, env: "staging", build }), { status: 200, headers });
    }
    if (!(init?.headers as Record<string, string> | undefined)?.authorization) {
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers });
    }
    return new Response(JSON.stringify({ ok: true, env: "staging", build, ...metrics }), { status: 200, headers });
  });
}

const run = () => stagedOpsMetrics({
  caseDef: getCaseById("LT-DEPLOY-05")!, cwd: ".", remainingBudgetUsd: 0, remainingRequests: 0,
  env: { OPS_METRICS_TOKEN: "synthetic-token", LIVE_TEST_BACKEND_URL: "http://127.0.0.1:8787" },
});

afterEach(() => vi.unstubAllGlobals());

describe("staged ops metrics values", () => {
  test("a negative scan age, cost, or fractional post count is not a readable metrics group", async () => {
    stubMetrics(groups);
    expect((await run()).status).toBe("manual_pending");
    for (const metrics of [
      { ...groups, catalog: { lastScanAgeMs: -1 } },
      { ...groups, cost: { ...groups.cost, totalUsd: -0.01 } },
      { ...groups, alerts: { open: [], postsLastHour: -1 } },
      { ...groups, alerts: { open: [], postsLastHour: 1.5 } },
    ]) {
      stubMetrics(metrics);
      const result = await run();
      expect(result.status).toBe("failed");
      expect(result.summary).toContain("missing readable groups");
    }
  });
});
