import { describe, expect, test } from "vitest";
import { runLongHorizonBenchmark } from "../src/bench/long-horizon.ts";

describe("sim-longhorizon-invalid-input", () => {
  test("sim-longhorizon-invalid-input", async () => {
    { await expect(runLongHorizonBenchmark(0, [1], 140, 140)).rejects.toThrow(); await expect(runLongHorizonBenchmark(26, [], 140, 140)).rejects.toThrow(); await expect(runLongHorizonBenchmark(26, [1], 0, 140)).rejects.toThrow(); }
    { await expect(runLongHorizonBenchmark(Number.NaN, [1], 140, 140)).rejects.toThrow(); }
  });
});
