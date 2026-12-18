// SD-291: the cost panel's total budget line (admin@*) under an app's own read login. Row-level
// security keeps that login to its app's rows and the shared ones, so the total must come from the
// cross-app login, which reads every app's cost rows. The console in real mode on a running server.
// Skipped without Postgres.
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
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
import { dropTestDb, pgAvailable, testDb } from "../../../packages/db/test/pg.ts";

const T = 300_000;
const TOKEN = "cost-total-admin-token".padEnd(32, "-0123456789abcdef");
const LOVE_LOGIN = `obs_cost_love_${process.pid}`, CROSS_LOGIN = `obs_cost_cross_${process.pid}`;
const ENV = ["OBSERVATORY_DATABASE_URL_LOVE", "OBSERVATORY_PLATFORM_DATABASE_URL", "COST_BUDGET_DAILY_USD", "COST_BUDGET_DAILY_USD_LOVE", "COST_BUDGET_DAILY_USD_SHARED", "NETWORK_DATABASE_URL", "DATABASE_URL"] as const;

describe.skipIf(!pgAvailable)("the cost panel's total budget line (Postgres)", () => {
  let dir: string, url: string, todayMs: number;
  let obs: ObservatoryServer;
  const keep: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of ENV) { keep[k] = process.env[k]; delete process.env[k]; }
    url = await testDb();
    const sql = new SQL(url);
    const [{ day: today }] = await sql`select (now() at time zone 'utc')::date::text as day` as { day: string }[];
    todayMs = Date.parse(`${today}T12:00:00Z`);
    await sql`insert into network.cost_ledger (id, app_id, day, at, kind, provider, cost_usd) values
      ('c1', 'ntwrk', ${today}::date, now(), 'llm', 'surplus', 1.5), ('c2', 'love', ${today}::date, now(), 'photo_rating', 'workers_ai', 2),
      ('c3', 'career', ${today}::date, now(), 'llm', 'surplus', 0.5), ('c4', 'shared', ${today}::date, now(), 'blooio_line', 'blooio', 1)`;
    for (const [login, role] of [[LOVE_LOGIN, "network_observatory_love"], [CROSS_LOGIN, "network_observatory_cross_app"]]) {
      await sql.unsafe(`drop role if exists ${login}`);
      await sql.unsafe(`create role ${login} login in role ${role}`);
    }
    await sql.close();
    const as = (login: string) => url.replace(/\/\/[^@]+@/, `//${login}@`);
    process.env.OBSERVATORY_DATABASE_URL_LOVE = as(LOVE_LOGIN);
    process.env.OBSERVATORY_PLATFORM_DATABASE_URL = as(CROSS_LOGIN);
    process.env.COST_BUDGET_DAILY_USD = "10";
    process.env.COST_BUDGET_DAILY_USD_LOVE = "2.5";
    dir = await mkdtemp(join(tmpdir(), "obs-cost-"));
    obs = await createServer({
      port: 0, development: false, token: TOKEN, mode: "real", audit: { dir: join(dir, "audit") }, lab: { dir: join(dir, "lab") }, peopleUrl: false, staffRolesUrl: false,
      real: { url, pollMs: 3_600_000, pushMs: 3_600_000, service: false },
    });
  }, T);
  afterAll(async () => {
    await obs?.stop(); await dropTestDb();
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (url) { const s = new SQL(url.replace(/\/[^/]+$/, "/postgres")); for (const l of [LOVE_LOGIN, CROSS_LOGIN]) await s.unsafe(`drop role if exists ${l}`).catch(() => {}); await s.close(); }
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const readCost = async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(todayMs);
    try {
      const response = await fetch(obs.url + "/api/ops/cost?app=love&days=14", { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(response.status).toBe(200);
      return await response.json() as CostSummary & { ok: boolean };
    } finally {
      now.mockRestore();
    }
  };

  test("the cost API reports the configured shared-line budget", async () => {
    for (const budget of [undefined, "0", "1.25", "1"]) {
      if (budget === undefined) delete process.env.COST_BUDGET_DAILY_USD_SHARED;
      else process.env.COST_BUDGET_DAILY_USD_SHARED = budget;
      try {
        const cost = await readCost();
        expect(cost.today.shared).toBe(1);
        const shared = cost.budgets.find(line => line.scope === "shared");
        console.info("shared budget result", { configured: budget, spendUsd: cost.today.shared, line: shared ?? null });
        if (budget === undefined || budget === "0") expect(shared).toBeUndefined();
        else expect(shared).toEqual({ scope: "shared", usedUsd: 1, budgetUsd: Number(budget), share: 1 / Number(budget) });
      } finally {
        delete process.env.COST_BUDGET_DAILY_USD_SHARED;
      }
    }
  }, T);

  test("the cost API reports priced attempt latency, OTP, and budget thresholds from the app ledger", async () => {
    const before = await readCost();
    expect(before.today).toMatchObject({ app: 2, shared: 1 });
    expect(before.budgets.find(b => b.scope === "total")).toMatchObject({ usedUsd: 5, budgetUsd: 10 });
    const near = before.budgets.find(b => b.scope === "love");
    expect(near).toMatchObject({ usedUsd: 2, budgetUsd: 2.5, share: 0.8 });
    expect(budgetMark(Math.floor(near!.share * 100))).toBe("BudgetNear");
    expect(before.llm).toMatchObject({ calls: 0, latencyMs: null });

    const sql = new SQL(url);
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
      clock: { now: () => todayMs },
      rates: costRatesFromEnv({ COST_TWILIO_VERIFY_USD: "0.25" }),
    });
    const base: ResponseInfo = {
      model: "gpt-6-luna", baseUrl: "https://model.example.invalid/v1",
      status: 200, ok: true, latencyMs: 300, attempt: 0, regrows: 0, request: {},
      usage: { promptTokens: 256, completionTokens: 10, reasoningTokens: 0 },
      costMicro: 125_000, costKnown: true,
    };
    try {
      const hooks = ledger.llmHooks("love", "love_onboarding");
      hooks.onResponse!(base);
      hooks.onResponse!({
        ...base, latencyMs: 100, attempt: 1, regrows: 1, finishReason: "stop",
        fallback: { from: "model.example.invalid", to: "fallback.example.invalid" },
        usage: { promptTokens: 256, completionTokens: 30, reasoningTokens: 5, cachedPromptTokens: 128 },
      });
      const otp = ledger.meterOtp({ name: "twilio-fixture", async send() { return { ref: "local-otp" }; } });
      await otp.send("+12025550100", APPS.love);
      await Promise.all(pending);

      const after = await readCost();
      expect(after.ok).toBe(true);
      expect(after.today).toMatchObject({ app: 2.5, shared: 1 });
      expect(after.days[0]).toMatchObject({ total: 3.5, byKind: { otp_verify: 0.25, llm: 0.25 } });
      expect(after.quantities).toMatchObject({ otp_verify: 1, llm: 2 });
      expect(after.budgets.find(b => b.scope === "total")).toMatchObject({ usedUsd: 5.5, budgetUsd: 10 });
      const reached = after.budgets.find(b => b.scope === "love");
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

  test("the cost API includes both ends of the last 14 UTC days and excludes adjacent days", async () => {
    const before = await readCost();
    const day = (offset: number) => new Date(todayMs + offset * 86_400_000).toISOString().slice(0, 10);
    const entries = [-14, -13, 0, 1].map(offset => ({ id: `cost-window-${offset}`, day: day(offset) }));
    const sql = new SQL(url);
    try {
      for (const entry of entries) {
        await sql`insert into network.cost_ledger (id, app_id, day, at, kind, provider, cost_usd, estimated, detail)
          values (${entry.id}, 'love', ${entry.day}::date, ${`${entry.day}T12:00:00Z`}::timestamptz,
            'llm', 'surplus', 1, false, ${sql.json({ promptTokens: 100 })})`;
      }
      const after = await readCost();
      expect.soft(after.days.map(row => row.day)).toEqual([day(0), day(-13)]);
      expect.soft(after.days[1]?.byKind.llm).toBe(1);
      expect.soft(after.today.app).toBe(before.today.app + 1);
      expect.soft(after.quantities.llm).toBe((before.quantities.llm ?? 0) + 2);
      expect.soft(after.llm.calls).toBe(before.llm.calls + 2);
      expect(after.llm.promptTokens).toBe(before.llm.promptTokens + 200);
    } finally {
      try {
        for (const entry of entries) await sql`delete from network.cost_ledger where id = ${entry.id}`;
      } finally {
        await sql.close();
      }
    }
  }, T);
});
