import { describe, expect, test } from "vitest";
import { attributable, type Metrics } from "../experiments/run.ts";

const row = (v14Ratio: number) => ({ v14Ratio, v14Top: 1, v14Bottom: v14Ratio }) as Metrics;

describe("attributable paired seeds", () => {
  test("arms of different lengths pair only the seeds both ran", () => {
    const on = Array.from({ length: 40 }, () => row(0.9));
    const off = Array.from({ length: 32 }, () => row(0.9));
    const result = attributable(on, off);
    expect(result.seeds).toBe(32);
    expect(result.diff).toBe(0);
  });

  test("equal arms keep every pair", () => {
    const on = Array.from({ length: 32 }, () => row(0.9));
    const off = Array.from({ length: 32 }, () => row(0.9));
    expect(attributable(on, off).seeds).toBe(32);
  });
});
