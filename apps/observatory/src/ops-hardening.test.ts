import { describe, expect, test } from "vitest";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { dropTestDb, pgAvailable, testDb } from "../../../packages/db/test/pg.ts";
import { aggregateCostRows, CostView } from "./ops.ts";

describe("observatory ops CostView hardening", () => {
  test("aggregateCostRows handles prototype-named kinds and non-finite DB values safely", () => {
    const res = aggregateCostRows(
      [
        { day: "2026-12-21", app_id: "love", kind: "toString", usd: 1.25, qty: 2, est: 0.5 },
        { day: "2026-12-21", app_id: "love", kind: "__proto__", usd: 0.75, qty: 1, est: 0.25 },
        { day: "2026-12-21", app_id: "love", kind: "llm", usd: Number.NaN, qty: Number.POSITIVE_INFINITY, est: Number.NaN },
      ],
      "2026-12-21",
    );
    const day = res.byDay.get("2026-12-21")!;
    expect(day.total).toBeCloseTo(2.0);
    expect(Object.hasOwn(day.byKind, "toString")).toBe(true);
    expect(day.byKind.toString).toBeCloseTo(1.25);
    expect(Object.hasOwn(day.byKind, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(day.byKind, "__proto__")?.value).toBeCloseTo(0.75);
    expect(Object.getPrototypeOf(day.byKind)).toBe(Object.prototype);
    expect(res.quantities.toString).toBe(2);
    expect(res.quantities.llm).toBe(0);
    expect(res.todayUse.app).toBeCloseTo(2.0);
  });

  test.skipIf(!pgAvailable)("CostView.summary against Postgres clamps cacheHitRate and guards NaN numeric rows", async () => {
    const url = await testDb();
    const sql = new SQL({ url, max: 2 });
    const view = new CostView(() => url, () => url);
    try {
      const now = Date.UTC(2026, 11, 21, 15, 0, 0);
      const day = "2026-12-21";
      await sql`
        insert into network.cost_ledger (id, app_id, day, at, kind, provider, quantity, cost_usd, estimated, detail)
        values
          ('r1', 'love', ${day}::date, ${new Date(now)}, 'llm', 'openai', 1, 2.5, false, '{"promptTokens":"100","cachedPromptTokens":"250","latencyMs":"120"}'::jsonb),
          ('r2', 'love', ${day}::date, ${new Date(now)}, 'other', 'test', 1, 'NaN'::numeric, true, '{}'::jsonb)
      `;
      const summary = await view.summary("love", now, {
        days: 7,
        everyApp: true,
        env: { COST_BUDGET_DAILY_USD: "10", COST_BUDGET_DAILY_USD_LOVE: "5" },
      });
      expect(summary).toBeDefined();
      expect(Number.isFinite(summary!.today.app)).toBe(true);
      expect(summary!.today.app).toBe(2.5);
      expect(summary!.llm.cacheHitRate).toBe(1);
      expect(summary!.llm.latencyMs?.avg).toBe(120);
      expect(summary!.budgets.every(b => Number.isFinite(b.usedUsd) && Number.isFinite(b.share))).toBe(true);
    } finally {
      await view.close();
      await sql.close();
      await dropTestDb();
    }
  });
});
