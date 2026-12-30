import { describe, expect, it } from "vitest";
import { parseLongHorizonCliArgs, runLongHorizonBenchmark } from "../src/bench/long-horizon.ts";

describe("long-horizon benchmark CLI & parameter validation", () => {
  it("parses valid CLI args and deduplicates seeds", () => {
    expect(parseLongHorizonCliArgs(["--weeks=12", "--seeds", "1, 2, 1, 3", "--n=80", "--json"])).toEqual({
      weeks: 12,
      seeds: [1, 2, 3],
      n: 80,
      json: true,
    });
  });

  it("rejects non-positive, fractional, blank, or malformed CLI args", () => {
    expect(() => parseLongHorizonCliArgs(["--weeks=0"])).toThrow(/Invalid --weeks/);
    expect(() => parseLongHorizonCliArgs(["--weeks=2.5"])).toThrow(/Invalid --weeks/);
    expect(() => parseLongHorizonCliArgs(["--weeks=abc"])).toThrow(/Invalid --weeks/);
    expect(() => parseLongHorizonCliArgs(["--n=0"])).toThrow(/Invalid --n/);
    expect(() => parseLongHorizonCliArgs(["--seeds="])).toThrow(/Invalid --seeds/);
    expect(() => parseLongHorizonCliArgs(["--seeds=1,,2"])).toThrow(/Invalid --seeds/);
    expect(() => parseLongHorizonCliArgs(["--seeds=1,-3"])).toThrow(/Invalid seed/);
    expect(() => parseLongHorizonCliArgs(["--seeds=1.5"])).toThrow(/Invalid seed/);
  });

  it("rejects invalid runLongHorizonBenchmark inputs before launching worlds", async () => {
    await expect(runLongHorizonBenchmark(0, [1])).rejects.toThrow(/weeks/);
    await expect(runLongHorizonBenchmark(4, [])).rejects.toThrow(/seeds/);
    await expect(runLongHorizonBenchmark(4, [1, 0])).rejects.toThrow(/seeds/);
    await expect(runLongHorizonBenchmark(4, [1], 0, 10)).rejects.toThrow(/nLove/);
    await expect(runLongHorizonBenchmark(4, [1], 10, -5)).rejects.toThrow(/nFriendship/);
  });
});
