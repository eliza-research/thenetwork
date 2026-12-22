import { describe, expect, it } from "vitest";
import { parseLlmParetoCliArgs } from "../src/bench/llm-pareto.ts";

describe("llm-pareto CLI argument parsing", () => {
  it("parses defaults and deduplicates repeated sizes and seeds", () => {
    expect(parseLlmParetoCliArgs([])).toEqual({
      sizes: [150, 300],
      seeds: [1, 2],
      json: false,
    });
    expect(
      parseLlmParetoCliArgs(["--sizes", "150, 300, 150", "--seeds", "2,1,2", "--json"]),
    ).toEqual({
      sizes: [150, 300],
      seeds: [2, 1],
      json: true,
    });
  });

  it("rejects empty, fractional, negative, zero, or non-numeric sizes and seeds", () => {
    expect(() => parseLlmParetoCliArgs(["--sizes", ""])).toThrow(RangeError);
    expect(() => parseLlmParetoCliArgs(["--sizes", "150,abc"])).toThrow(RangeError);
    expect(() => parseLlmParetoCliArgs(["--sizes", "1.5"])).toThrow(RangeError);
    expect(() => parseLlmParetoCliArgs(["--sizes", "0"])).toThrow(RangeError);
    expect(() => parseLlmParetoCliArgs(["--sizes=-10"])).toThrow(RangeError);
    expect(() => parseLlmParetoCliArgs(["--sizes", "150,-10"])).toThrow(RangeError);
    expect(() => parseLlmParetoCliArgs(["--seeds", " , "])).toThrow(RangeError);
    expect(() => parseLlmParetoCliArgs(["--seeds", "1,2.5"])).toThrow(RangeError);
  });
});
