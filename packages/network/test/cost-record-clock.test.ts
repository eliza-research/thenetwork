import { describe, expect, test } from "vitest";
import { CostLedger, MemoryCostSink } from "../service/cost.ts";

describe("CostLedger.record", () => {
  test("a clock reading that is not a date is logged, not thrown at the measured call", async () => {
    const sink = new MemoryCostSink();
    const lines: string[] = [];
    const ledger = new CostLedger({ sink, clock: { now: () => NaN }, log: line => lines.push(line) });
    await expect(ledger.record({ app: "love", kind: "llm", provider: "test", costUsd: 0.01 })).resolves.toBeUndefined();
    expect(sink.rows.size).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("a llm row was not written");
  });
});
