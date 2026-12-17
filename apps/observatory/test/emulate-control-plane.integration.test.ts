import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HOUR } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "@thenetwork/mock-services";
import { createServer, MODE_HEADER, type ObservatoryServer } from "../src/server.ts";
import { validateReadOnlyAnalyticsSql } from "../src/analytics.ts";
import { RealSource } from "../src/sources/real.ts";

const ADMIN_TOKEN = "obs-emulate-control-admin-token-0123456789";
const ENGINEER_TOKEN = "obs-emulate-control-engineer-tok-0123456789";
const REVIEWER_TOKEN = "obs-emulate-control-reviewer-tok-0123456789";
const ANALYST_TOKEN = "obs-emulate-control-analyst-tok-0123456789";

function authHeaders(extra: Record<string, string> = {}, token = ADMIN_TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra };
}

describe("Observatory Vibestack 0.3.4 emulate control plane, offline LLM, tiles & scoping", () => {
  const dirs: string[] = [];
  const servers: ObservatoryServer[] = [];
  const mocks: MockServicesServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop().catch(() => {});
    for (const m of mocks.splice(0)) await m.stop(true).catch(() => {});
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeDir(): string {
    const d = mkdtempSync(join(tmpdir(), "obs-emulate-test-"));
    dirs.push(d);
    return d;
  }

  it("exposes /api/tiles, /api/config tileUrl, /api/mocks/manifest, /api/mocks/control/*, normalized traffic, and offline LLM in game mode", async () => {
    const savedSurplus = process.env.SURPLUS_API_KEY;
    const savedOpenAi = process.env.OPENAI_API_KEY;
    const savedLive = process.env.OBSERVATORY_LIVE_LLM;
    delete process.env.SURPLUS_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OBSERVATORY_LIVE_LLM;

    try {
      const dir = makeDir();
      const srv = await createServer({
        port: 0,
        mode: "game",
        platformEnv: "dev",
        tokens: `${ADMIN_TOKEN}:admin@*`,
        audit: { dir },
        game: { seed: 7, personas: 16, days: 5, tickMs: 3_600_000, pushMs: 3_600_000, responseMode: "llm" },
        real: { url: undefined },
      });
      servers.push(srv);

      const tileRes = await fetch(`${srv.url}/api/tiles/12/1205/1539.svg`);
      expect(tileRes.status).toBe(200);
      expect(tileRes.headers.get("content-type")).toContain("image/svg+xml");
      const svg = await tileRes.text();
      expect(svg).toContain("<svg");
      expect(svg).toContain("12/1205/1539");

      const badTile = await fetch(`${srv.url}/api/tiles/99/1/2.svg`);
      expect(badTile.status).toBe(400);
      const badExt = await fetch(`${srv.url}/api/tiles/12/1/2.png`);
      expect(badExt.status).toBe(400);

      const cfgRes = await fetch(`${srv.url}/api/config`, { headers: authHeaders() });
      expect(cfgRes.status).toBe(200);
      const cfg = await cfgRes.json() as { tileUrl?: string };
      expect(cfg.tileUrl).toBe("/api/tiles/{z}/{x}/{y}.svg");

      const stateRes = await fetch(`${srv.url}/api/state`, { headers: authHeaders() });
      expect(stateRes.status).toBe(200);
      const state = await stateRes.json() as {
        env: { tileUrl?: string };
        game?: { unified?: { mockBaseUrl?: string; responseStats?: { llmAvailable?: boolean; configuredMode?: string } } };
      };
      expect(state.env.tileUrl).toBe("/api/tiles/{z}/{x}/{y}.svg");
      expect(state.game?.unified?.mockBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(state.game?.unified?.responseStats?.llmAvailable).toBe(true);
      expect(state.game?.unified?.responseStats?.configuredMode).toBe("llm");

      const manifestRes = await fetch(`${srv.url}/api/mocks/manifest`, { headers: authHeaders() });
      expect(manifestRes.status).toBe(200);
      const manifest = await manifestRes.json() as { ok: boolean; healthy: boolean; baseUrl: string | null; summary: { total: number }; services: { service: string }[] };
      expect(manifest.ok).toBe(true);
      expect(manifest.healthy).toBe(true);
      expect(manifest.baseUrl).toBe(state.game?.unified?.mockBaseUrl);
      expect(manifest.summary.total).toBeGreaterThan(20);
      expect(manifest.services.some(s => s.service === "blooio")).toBe(true);

      const mockUrl = state.game!.unified!.mockBaseUrl!;
      const directLlm = await fetch(`${mockUrl}/llm/surplus/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer mock-surplus-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "hi offline" }] }),
      });
      expect(directLlm.status).toBe(200);

      const stepRes = await fetch(`${srv.url}/api/control`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }),
        body: JSON.stringify({ type: "step", ms: 2 * HOUR }),
      });
      expect(stepRes.status).toBe(200);

      const trafficRes = await fetch(`${srv.url}/api/mocks/traffic`, { headers: authHeaders() });
      expect(trafficRes.status).toBe(200);
      const traffic = await trafficRes.json() as {
        entries: { id: string; seq: number; ts: number; service: string; method: string; path: string; status: number; latencyMs: number; webhook: boolean }[];
        baseUrl: string;
      };
      expect(traffic.entries.length).toBeGreaterThanOrEqual(1);
      const first = traffic.entries[0]!;
      expect(typeof first.id).toBe("string");
      expect(Number.isFinite(first.ts) && first.ts > 0).toBe(true);
      expect(typeof first.webhook).toBe("boolean");

      const reqsRes = await fetch(`${srv.url}/api/mocks/control/requests?limit=20`, { headers: authHeaders() });
      expect(reqsRes.status).toBe(200);
      const reqsJson = await reqsRes.json() as { ok: boolean; requests: { path: string; status: number }[] };
      expect(reqsJson.ok).toBe(true);
      expect(reqsJson.requests.some(r => r.path.includes("/llm/surplus/v1/chat/completions"))).toBe(true);

      const stateCtrlRes = await fetch(`${srv.url}/api/mocks/control/state?service=all`, { headers: authHeaders() });
      expect(stateCtrlRes.status).toBe(200);
      const stateCtrl = await stateCtrlRes.json() as { ok: boolean; state?: Record<string, unknown> };
      expect(stateCtrl.ok).toBe(true);
      expect(stateCtrl.state).toBeDefined();

      const armRes = await fetch(`${srv.url}/api/mocks/control/fault`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }),
        body: JSON.stringify({ path: "/llm/surplus/v1/chat/completions", status: 429, retryAfter: 3, remaining: 1 }),
      });
      expect(armRes.status).toBe(200);
      const armed = await armRes.json() as { ok: boolean; armed: { status?: number }[] };
      expect(armed.ok).toBe(true);
      expect(armed.armed.some(f => f.status === 429)).toBe(true);

      const faultedLlm = await fetch(`${mockUrl}/llm/surplus/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer mock-surplus-key", "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "trigger fault" }] }),
      });
      expect(faultedLlm.status).toBe(429);

      const clearFaultRes = await fetch(`${srv.url}/api/mocks/control/fault`, {
        method: "DELETE",
        headers: authHeaders({ [MODE_HEADER]: "game" }),
      });
      expect(clearFaultRes.status).toBe(200);

      const resetCtrlRes = await fetch(`${srv.url}/api/mocks/control/reset`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }),
        body: JSON.stringify({ all: true }),
      });
      expect(resetCtrlRes.status).toBe(200);
      const resetJson = await resetCtrlRes.json() as { ok: boolean; reset: boolean };
      expect(resetJson.ok).toBe(true);
      expect(resetJson.reset).toBe(true);

      const badJudgeRes = await fetch(`${srv.url}/api/control`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }),
        body: JSON.stringify({ type: "reset", personas: 12, seed: 3, judge: true }),
      });
      expect(badJudgeRes.status).toBe(400);
      expect((await badJudgeRes.json() as { code: string }).code).toBe("invalid_judge");

      const okJudgeRes = await fetch(`${srv.url}/api/control`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }),
        body: JSON.stringify({ type: "reset", personas: 12, seed: 3, judge: "hold-every-item" }),
      });
      expect(okJudgeRes.status).toBe(200);
    } finally {
      if (savedSurplus !== undefined) process.env.SURPLUS_API_KEY = savedSurplus;
      if (savedOpenAi !== undefined) process.env.OPENAI_API_KEY = savedOpenAi;
      if (savedLive !== undefined) process.env.OBSERVATORY_LIVE_LLM = savedLive;
    }
  });

  it("allows /api/mocks/* in real mode only with PLATFORM_ENV=dev and loopback MOCK_SERVICES_URL, refusing non-dev or remote URLs", async () => {
    const mock = await startMockServices({ port: 0, hostname: "127.0.0.1", seed: 11 });
    mocks.push(mock);

    const devReal = await createServer({
      port: 0,
      mode: "real",
      realOnly: true,
      platformEnv: "dev",
      mockServicesUrl: mock.url,
      tokens: `${ADMIN_TOKEN}:admin@*`,
      audit: { dir: makeDir() },
      real: { url: undefined },
    });
    servers.push(devReal);

    const manifestOk = await fetch(`${devReal.url}/api/mocks/manifest`, { headers: authHeaders() });
    expect(manifestOk.status).toBe(200);
    const manifestBody = await manifestOk.json() as { ok: boolean; healthy: boolean; mode: string; baseUrl: string };
    expect(manifestBody.ok).toBe(true);
    expect(manifestBody.healthy).toBe(true);
    expect(manifestBody.mode).toBe("real");
    expect(manifestBody.baseUrl).toBe(mock.url);

    const stateOk = await fetch(`${devReal.url}/api/mocks/control/state`, { headers: authHeaders() });
    expect(stateOk.status).toBe(200);

    const remoteRejected = await createServer({
      port: 0,
      mode: "real",
      realOnly: true,
      platformEnv: "dev",
      mockServicesUrl: "https://evil.example.com",
      tokens: `${ADMIN_TOKEN}:admin@*`,
      audit: { dir: makeDir() },
      real: { url: undefined },
    });
    servers.push(remoteRejected);

    const remoteRes = await fetch(`${remoteRejected.url}/api/mocks/manifest`, { headers: authHeaders() });
    expect(remoteRes.status).toBe(403);
    expect((await remoteRes.json() as { code: string }).code).toBe("real_only");

    const nonDevRejected = await createServer({
      port: 0,
      mode: "real",
      realOnly: false,
      platformEnv: "staging",
      mockServicesUrl: mock.url,
      tokens: `${ADMIN_TOKEN}:admin@*`,
      audit: { dir: makeDir() },
      real: { url: undefined },
    });
    servers.push(nonDevRejected);

    const stagingRes = await fetch(`${nonDevRejected.url}/api/mocks/control/requests`, { headers: authHeaders() });
    expect(stagingRes.status).toBe(403);
    expect((await stagingRes.json() as { code: string }).code).toBe("real_only");
  });

  it("enforces scopeAnalyticsSqlToApp in RealSource.analyticsSql and reflects persisted teen_intros_switch in RealSource.config", async () => {
    const executedSql: string[] = [];
    let teenOn = false;

    const fakeSql = Object.assign(
      async (strings: TemplateStringsArray) => {
        const text = strings.join(" ");
        if (text.includes("teen_intros_switch")) {
          return [{ payload: { on: teenOn } }];
        }
        return [];
      },
      {
        begin: async <T>(fn: (tx: {
          (strings: TemplateStringsArray): Promise<unknown[]>;
          unsafe: <R>(query: string) => Promise<R>;
        }) => Promise<T>) => {
          const tx = Object.assign(
            async () => [],
            {
              unsafe: async <R>(query: string) => {
                executedSql.push(query);
                if (query.startsWith("SELECT")) {
                  return [{ day: "2026-12-01", actors: 12 }] as unknown as R;
                }
                return [] as unknown as R;
              },
            },
          );
          return fn(tx);
        },
      },
    );

    const src = new RealSource({ app: "friendship", url: "postgres://unused@127.0.0.1:54339/unused", service: false });
    (src as unknown as { sql: unknown }).sql = fakeSql;

    const cfgStopped = await src.config();
    expect(cfgStopped.teenIntrosStopped).toBe(true);

    teenOn = true;
    const cfgActive = await src.config();
    expect(cfgActive.teenIntrosStopped).toBe(false);

    const sqlResult = await src.analyticsSql("SELECT day, actors FROM analytics.funnel_daily");
    expect(sqlResult.rows).toHaveLength(1);
    const selectQuery = executedSql.find(q => q.startsWith("SELECT * FROM ("));
    expect(selectQuery).toBeDefined();
    expect(selectQuery).toContain("WHERE app_id = 'friendship'");

    const tableBypass = validateReadOnlyAnalyticsSql("SELECT * FROM (TABLE funnel_daily) t");
    expect(tableBypass.ok).toBe(false);
    await expect(src.analyticsSql("SELECT * FROM (TABLE funnel_daily) t")).rejects.toThrow();
  });

  it("enforces role auth on mock mutations, validates tile bounds & CSP, rejects protocol-relative tileUrl, and supports infinite faults + request fields", async () => {
    const dir = makeDir();
    const srv = await createServer({
      port: 0,
      mode: "game",
      platformEnv: "dev",
      tileUrl: "//evil.example/{z}/{x}/{y}.png",
      tokens: `${ADMIN_TOKEN}:admin@*,${ENGINEER_TOKEN}:engineer@*,${REVIEWER_TOKEN}:reviewer@*,${ANALYST_TOKEN}:analyst@*`,
      audit: { dir },
      game: { seed: 9, personas: 12, days: 3, tickMs: 3_600_000, pushMs: 3_600_000 },
      real: { url: undefined },
    });
    servers.push(srv);

    const cfgRes = await fetch(`${srv.url}/api/config`, { headers: authHeaders() });
    expect(cfgRes.status).toBe(200);
    expect((await cfgRes.json() as { tileUrl?: string }).tileUrl).toBe("/api/tiles/{z}/{x}/{y}.svg");

    const oobTile = await fetch(`${srv.url}/api/tiles/1/5/0.svg`);
    expect(oobTile.status).toBe(400);

    const okTile = await fetch(`${srv.url}/api/tiles/1/1/1.svg`);
    expect(okTile.status).toBe(200);
    expect(okTile.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");

    const reviewerRead = await fetch(`${srv.url}/api/mocks/manifest`, { headers: authHeaders({}, REVIEWER_TOKEN) });
    expect(reviewerRead.status).toBe(200);

    const reviewerFault = await fetch(`${srv.url}/api/mocks/control/fault`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }, REVIEWER_TOKEN),
      body: JSON.stringify({ path: "/blooio/*", status: 500, remaining: 1 }),
    });
    expect(reviewerFault.status).toBe(403);

    const analystChaos = await fetch(`${srv.url}/api/mocks/chaos`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }, ANALYST_TOKEN),
      body: JSON.stringify({ id: "bad", service: "blooio", fault: { kind: "http_error", status: 500 } }),
    });
    expect(analystChaos.status).toBe(403);

    const reviewerReset = await fetch(`${srv.url}/api/mocks/control/reset`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }, REVIEWER_TOKEN),
      body: JSON.stringify({ all: true }),
    });
    expect(reviewerReset.status).toBe(403);

    const badStatusFault = await fetch(`${srv.url}/api/mocks/control/fault`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }, ENGINEER_TOKEN),
      body: JSON.stringify({ path: "/blooio/*", status: 999, remaining: 1 }),
    });
    expect(badStatusFault.status).toBe(400);

    const badChaosId = await fetch(`${srv.url}/api/mocks/chaos`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }, ENGINEER_TOKEN),
      body: JSON.stringify({ id: "..", service: "blooio", fault: { kind: "http_error", status: 500 } }),
    });
    expect(badChaosId.status).toBe(400);

    const state = await (await fetch(`${srv.url}/api/state`, { headers: authHeaders({}, ENGINEER_TOKEN) })).json() as {
      game?: { unified?: { mockBaseUrl?: string } };
    };
    const mockUrl = state.game!.unified!.mockBaseUrl!;

    const infFaultRes = await fetch(`${srv.url}/api/mocks/control/fault`, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json", [MODE_HEADER]: "game" }, ENGINEER_TOKEN),
      body: JSON.stringify({ service: "blooio", status: 429, remaining: 0, infinite: true }),
    });
    expect(infFaultRes.status).toBe(200);
    const infJson = await infFaultRes.json() as { armed: { id?: string; infinite?: boolean; remaining?: number }[] };
    expect(infJson.armed[0]?.infinite).toBe(true);
    expect(infJson.armed[0]?.id).toBeTruthy();

    for (let i = 0; i < 3; i += 1) {
      const hit = await fetch(`${mockUrl}/blooio/v4/me`, { headers: { authorization: "Bearer test-key" } });
      expect(hit.status).toBe(429);
    }

    const reqsRes = await fetch(`${srv.url}/api/mocks/control/requests?limit=2`, { headers: authHeaders({}, ENGINEER_TOKEN) });
    expect(reqsRes.status).toBe(200);
    const reqsJson = await reqsRes.json() as {
      ok: boolean;
      total: number;
      requests: { ts?: number; status?: number; durationMs?: number }[];
    };
    expect(reqsJson.total).toBeGreaterThanOrEqual(3);
    expect(reqsJson.requests).toHaveLength(2);
    expect(typeof reqsJson.requests[0]?.ts).toBe("number");
    expect(typeof reqsJson.requests[0]?.status).toBe("number");
    expect(typeof reqsJson.requests[0]?.durationMs).toBe("number");

    const delById = await fetch(`${srv.url}/api/mocks/control/fault?id=${encodeURIComponent(infJson.armed[0]!.id!)}`, {
      method: "DELETE",
      headers: authHeaders({ [MODE_HEADER]: "game" }, ENGINEER_TOKEN),
    });
    expect(delById.status).toBe(200);
    const afterDel = await fetch(`${mockUrl}/blooio/v4/me`, { headers: { authorization: "Bearer test-key" } });
    expect(afterDel.status).toBe(200);
  });
});
