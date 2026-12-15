import { describe, expect, test } from "vitest";
import { runLlmParetoBenchmark } from "../src/bench/llm-pareto.ts";

describe("sim-pareto-empty-benchmark", () => {
  test("sim-pareto-empty-benchmark", async () => {
    { await expect(runLlmParetoBenchmark([], [1])).rejects.toThrow(); await expect(runLlmParetoBenchmark([150], [])).rejects.toThrow(); }
    { const report = await runLlmParetoBenchmark([], []).catch((e) => e); expect(report).toBeInstanceOf(Error); }
  });
});
