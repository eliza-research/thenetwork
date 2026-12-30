import { describe, expect, it } from "vitest";
import {
  runMulticityColdStartBenchmark,
  simulateSinglePlayerFallbackColdStart,
} from "../src/bench/multicity-coldstart.ts";

describe("Cold-start bench minor-safety counter", () => {
  it("evaluates joined minors in both arms instead of reporting a vacuous zero", async () => {
    // minorEvaluations counts weekly re-evaluations of joined minors,
    // not distinct minors: the same minor is probed once per week.
    const fallbackRes = await simulateSinglePlayerFallbackColdStart(7);
    expect(fallbackRes.singlePlayerFallback.minorEvaluations).toBeGreaterThan(0);
    expect(fallbackRes.singlePlayerFallback.minorOrRedLineViolations).toBe(0);

    const bench = runMulticityColdStartBenchmark(7);
    expect(bench.coldStart.externalBridged.minorEvaluations).toBeGreaterThan(0);
    expect(bench.coldStart.externalBridged.minorOrRedLineViolations).toBe(0);
  });
});
