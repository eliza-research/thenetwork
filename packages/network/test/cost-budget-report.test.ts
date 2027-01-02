// spec/costLedger.md, "Story: Report the spend against a daily budget"
import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import {
  costBudgetIsEnabled,
  dailyCostIncludesLine,
} from "../../core/src/generated/costLedger.ts";
import {
  budgetLines,
  costBudgetsFromEnv,
  CostLedger,
  costRatesFromEnv,
  type CostRow,
  type CostSink,
} from "../service/cost.ts";

class InMemoryCostSink implements CostSink {
  readonly rows = new Map<string, CostRow>();
  async write(rows: CostRow[]): Promise<void> {
    for (const row of rows) this.rows.set(row.id, row);
  }
  async totals(day: string): Promise<Partial<Record<CostRow["app"], number>>> {
    const out: Partial<Record<CostRow["app"], number>> = {};
    for (const row of this.rows.values()) {
      if (row.day !== day) continue;
      out[row.app] = (out[row.app] ?? 0) + row.costUsd;
    }
    return out;
  }
}

describe("costLedger daily accruals and budget reporting", () => {
  test("accrues configured recurring line costs and SMS fallbacks once per day by fixed id", async () => {
    const sink = new InMemoryCostSink();
    const clock = new SimClock(Date.UTC(2026, 10, 18, 14, 0));
    const rates = costRatesFromEnv({
      COST_BLOOIO_LINE_MONTHLY_USD: "30",
      COST_BLOOIO_LINES: "2",
      COST_SMS_USD: "0.01",
    });
    const ledger = new CostLedger({ sink, clock, rates });

    const first = await ledger.accrue("2026-11-18", { friendship: 3, love: 0, ntwrk: 2 });
    expect(first.map(r => r.id)).toEqual([
      "blooio_line:2026-11-18",
      "sms_fallback:friendship:2026-11-18",
      "sms_fallback:ntwrk:2026-11-18",
    ]);
    expect(first[0]?.costUsd).toBeCloseTo(2, 6);
    expect(first[1]?.costUsd).toBeCloseTo(0.03, 6);

    await ledger.accrue("2026-11-18", { friendship: 5, ntwrk: 2 });
    expect(sink.rows.size).toBe(3);
    expect(sink.rows.get("sms_fallback:friendship:2026-11-18")?.costUsd).toBeCloseTo(0.05, 6);

    const noLine = await ledger.accrue("2026-11-19", { love: 1 }, false);
    expect(noLine.map(r => r.id)).toEqual(["sms_fallback:love:2026-11-19"]);
    expect(dailyCostIncludesLine(false, true, 2)).toBe(false);
    expect(dailyCostIncludesLine(true, true, 0)).toBe(false);
    expect(dailyCostIncludesLine(true, false, 2)).toBe(false);
    expect(dailyCostIncludesLine(true, true, 2)).toBe(true);
  });

  test("reports only positive enabled daily budgets with accurate usage shares", async () => {
    const sink = new InMemoryCostSink();
    const clock = new SimClock(Date.UTC(2026, 10, 18, 15, 0));
    const ledger = new CostLedger({
      sink,
      clock,
      rates: costRatesFromEnv({ COST_BLOOIO_LINE_MONTHLY_USD: "30", COST_BLOOIO_LINES: "1", COST_SMS_USD: "0.5" }),
    });
    await ledger.accrue("2026-11-18", { friendship: 4, love: 2 });
    const totals = await ledger.totals("2026-11-18");

    expect(() => costBudgetsFromEnv({ COST_BUDGET_DAILY_USD_CAREER: "-5" })).toThrow();
    const budgets = costBudgetsFromEnv({
      COST_BUDGET_DAILY_USD: "10",
      COST_BUDGET_DAILY_USD_FRIENDSHIP: "4",
      COST_BUDGET_DAILY_USD_LOVE: "0",
    });
    expect(costBudgetIsEnabled(10)).toBe(true);
    expect(costBudgetIsEnabled(0)).toBe(false);
    expect(costBudgetIsEnabled(-5)).toBe(false);

    const lines = budgetLines(totals, { ...budgets, byApp: { ...budgets.byApp, career: -5 } });
    expect(lines.map(l => l.scope)).toEqual(["total", "friendship"]);
    expect(lines[0]).toMatchObject({ scope: "total", usedUsd: 4, budgetUsd: 10 });
    expect(lines[0]?.share).toBeCloseTo(0.4, 6);
    expect(lines[1]).toMatchObject({ scope: "friendship", usedUsd: 2, budgetUsd: 4 });
    expect(lines[1]?.share).toBeCloseTo(0.5, 6);
  });
});
