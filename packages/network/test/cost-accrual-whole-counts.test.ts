import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { CostLedger, DEFAULT_RATES, MemoryCostSink } from "../service/cost.ts";

describe("cost accrual counts", () => {
  test("only whole positive lines and fallbacks accrue", async () => {
    const sink = new MemoryCostSink();
    const ledger = new CostLedger({
      sink,
      clock: new SimClock(Date.UTC(2026, 11, 18)),
      rates: { ...DEFAULT_RATES, blooioLineMonthlyUsd: 30, blooioLines: 2.5, smsUsd: 0.01 },
    });
    const rows = await ledger.accrue("2026-12-18", { ntwrk: 2.5, love: -3 } as never);
    const line = rows.find(r => r.kind === "blooio_line");
    expect(line?.quantity).toBe(2);
    expect(line?.costUsd).toBeCloseTo(2);
    const sms = rows.filter(r => r.kind === "sms_fallback");
    expect(sms).toHaveLength(1);
    expect(sms[0]?.quantity).toBe(2);
    expect(sms[0]?.costUsd).toBeCloseTo(0.02);
  });
});
