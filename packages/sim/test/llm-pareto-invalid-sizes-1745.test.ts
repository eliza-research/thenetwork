import { describe, expect, test } from "vitest";
import { runLlmParetoBenchmark } from "../src/bench/llm-pareto.ts";

describe("llm pareto benchmark inputs", () => {
  test("non-integer or non-positive sizes and seeds are refused before any arm runs", async () => {
    await expect(runLlmParetoBenchmark([0], [1])).rejects.toThrow(/sizes/);
    await expect(runLlmParetoBenchmark([150.5], [1])).rejects.toThrow(/sizes/);
    await expect(runLlmParetoBenchmark([150], [Number.NaN])).rejects.toThrow(/seeds/);
    await expect(runLlmParetoBenchmark([150], [-1])).rejects.toThrow(/seeds/);
  });
  test("an empty grid is an empty report", async () => {
    const report = await runLlmParetoBenchmark([], []);
    expect(report.comparisons).toEqual([]);
    expect(report.meanCallSavingsPct).toBe(0);
  });
});
