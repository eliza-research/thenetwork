// SD-291: the cost panel's total budget line (admin@*) under an app's own read login. Row-level
// security keeps that login to its app's rows and the shared ones, so the total must come from the
// cross-app login, which reads every app's cost rows. The console in real mode on a running server.
// Skipped without Postgres.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetMark } from "../../../packages/core/src/generated/consolePanels.ts";
import type { ResponseInfo } from "../../../packages/core/src/llm.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { CostLedger, PgCostSink, costRatesFromEnv } from "../../../packages/network/service/cost.ts";
import { APPS } from "../../../packages/platform/src/apps.ts";
import type { CostSummary } from "../src/ops.ts";
import { createServer, type ObservatoryServer } from "../src/server.ts";
import { createOwnedTestDb, pgAvailable } from "./pg.ts";

const T = 300_000;
const TOKEN = "cost-total-admin-token".padEnd(32, "-0123456789abcdef");
const ENV = ["OBSERVATORY_DATABASE_URL_SLOP", "OBSERVATORY_PLATFORM_DATABASE_URL", "COST_BUDGET_DAILY_USD", "COST_BUDGET_DAILY_USD_SLOP", "NETWORK_DATABASE_URL", "DATABASE_URL"] as const;

describe.skipIf(!pgAvailable)("the cost panel's total budget line (Postgres)", () => {
  let dir: string;
  let fixture: Awaited<ReturnType<typeof createOwnedTestDb>>;
  let obs: ObservatoryServer;
  const keep: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of ENV) { keep[k] = process.env[k]; delete process.env[k]; }
    fixture = await createOwnedTestDb({ useExistingPostgres: process.env.OBSERVATORY_COST_TEST_USE_EXISTING_PG === "1" });
    const sql = new SQL(fixture.url);
    try {
      const today = new Date().toISOString().slice(0, 10);
      await sql`insert into network.cost_ledger (id, app_id, day, at, kind, provider, cost_usd) values
        ('c1', 'ntwrk', ${today}::date, now(), 'llm', 'surplus', 1.5), ('c2', 'slop', ${today}::date, now(), 'photo_rating', 'workers_ai', 2),
        ('c3', 'peon', ${today}::date, now(), 'llm', 'surplus', 0.5), ('c4', 'shared', ${today}::date, now(), 'blooio_line', 'blooio', 1)`;
    } finally {
      await sql.close();
    }
    process.env.OBSERVATORY_DATABASE_URL_SLOP = await fixture.createLogin("network_observatory_slop");
    process.env.OBSERVATORY_PLATFORM_DATABASE_URL = await fixture.createLogin("network_observatory_cross_app");
    process.env.COST_BUDGET_DAILY_USD = "10";
    process.env.COST_BUDGET_DAILY_USD_SLOP = "2.5";
    dir = await mkdtemp(join(tmpdir(), "obs-cost-"));
    obs = await createServer({
      port: 0, development: false, token: TOKEN, mode: "real", audit: { dir: join(dir, "audit") }, lab: { dir: join(dir, "lab") }, peopleUrl: false, staffRolesUrl: false,
      real: { url: fixture.url, pollMs: 3_600_000, pushMs: 3_600_000, service: false },
    });
  }, T);
  afterAll(async () => {
    try {
      await obs?.stop();
    } finally {
      try {
        await fixture?.close();
      } finally {
        for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("the cost API reports priced attempt latency, OTP, and budget thresholds from the app ledger", async () => {
    const readCost = async () => {
      const response = await fetch(obs.url + "/api/ops/cost?app=slop&days=14", { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(response.status).toBe(200);
      return await response.json() as CostSummary & { ok: boolean };
    };
    const before = await readCost();
    expect(before.today).toMatchObject({ app: 2, shared: 1 });
    expect(before.budgets.find(b => b.scope === "total")).toMatchObject({ usedUsd: 5, budgetUsd: 10 });
    const near = before.budgets.find(b => b.scope === "slop");
    expect(near).toMatchObject({ usedUsd: 2, budgetUsd: 2.5, share: 0.8 });
    expect(budgetMark(Math.floor(near!.share * 100))).toBe("BudgetNear");
    expect(before.llm).toMatchObject({ calls: 0, latencyMs: null });

    const sql = new SQL(fixture.url);
    const sink = new PgCostSink(sql);
    const pending: Promise<void>[] = [];
    const ledger = new CostLedger({
      sink: {
        write(rows) {
          const write = sink.write(rows);
          pending.push(write);
          return write;
        },
        totals: day => sink.totals(day),
      },
      clock: { now: Date.now },
      rates: costRatesFromEnv({ COST_TWILIO_VERIFY_USD: "0.25" }),
    });
    const base: ResponseInfo = {
      model: "gpt-6-luna", baseUrl: "https://model.example.invalid/v1",
      status: 200, ok: true, latencyMs: 300, attempt: 0, regrows: 0, request: {},
      usage: { promptTokens: 256, completionTokens: 10, reasoningTokens: 0 },
      costMicro: 125_000, costKnown: true,
    };
    try {
      const hooks = ledger.llmHooks("slop", "slop_onboarding");
      hooks.onResponse!(base);
      hooks.onResponse!({
        ...base, latencyMs: 100, attempt: 1, regrows: 1, finishReason: "stop",
        fallback: { from: "model.example.invalid", to: "fallback.example.invalid" },
        usage: { promptTokens: 256, completionTokens: 30, reasoningTokens: 5, cachedPromptTokens: 128 },
      });
      const otp = ledger.meterOtp({ name: "twilio-fixture", async send() { return { ref: "local-otp" }; } });
      await otp.send("+12025550100", APPS.slop);
      await Promise.all(pending);

      const after = await readCost();
      expect(after.ok).toBe(true);
      expect(after.today).toMatchObject({ app: 2.5, shared: 1 });
      expect(after.days[0]).toMatchObject({ total: 3.5, byKind: { otp_verify: 0.25, llm: 0.25 } });
      expect(after.quantities).toMatchObject({ otp_verify: 1, llm: 2 });
      expect(after.budgets.find(b => b.scope === "total")).toMatchObject({ usedUsd: 5.5, budgetUsd: 10 });
      const reached = after.budgets.find(b => b.scope === "slop");
      expect(reached).toMatchObject({ usedUsd: 2.5, budgetUsd: 2.5, share: 1 });
      expect(budgetMark(Math.floor(reached!.share * 100))).toBe("BudgetOver");
      expect(after.llm).toEqual({
        calls: 2, promptTokens: 512, cachedPromptTokens: 128, cacheWriteTokens: 0,
        completionTokens: 40, reasoningTokens: 5, cacheHitRate: 0.25, fallbacks: 1, regrows: 1,
        latencyMs: { avg: 200, p50: 200, p95: 290, max: 300 },
      });
    } finally {
      await sql.close();
    }
  }, T);
});
