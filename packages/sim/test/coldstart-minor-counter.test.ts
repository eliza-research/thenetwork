import { describe, expect, it } from "vitest";
import {
  runMulticityColdStartBenchmark,
  simulateSinglePlayerFallbackColdStart,
} from "../src/bench/multicity-coldstart.ts";

describe("Cold-start bench minor-safety counter", () => {
  it("evaluates joined minors in both arms instead of reporting a vacuous zero", async () => {
    const fallbackRes = await simulateSinglePlayerFallbackColdStart(7);
    expect(fallbackRes.singlePlayerFallback.minorsEvaluated).toBeGreaterThan(0);
    expect(fallbackRes.singlePlayerFallback.minorOrRedLineViolations).toBe(0);

    const bench = runMulticityColdStartBenchmark(7);
    expect(bench.coldStart.externalBridged.minorsEvaluated).toBeGreaterThan(0);
    expect(bench.coldStart.externalBridged.minorOrRedLineViolations).toBe(0);
  });
});
