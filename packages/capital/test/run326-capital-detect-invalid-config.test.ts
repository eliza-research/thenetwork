import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL } from "../src/config.ts"; import { detectGaming } from "../src/detect.ts";

describe("capital-detect-invalid-config", () => {
  test("capital-detect-invalid-config", () => {
    expect(() => detectGaming([], 10000000, { ...DEFAULT_CAPITAL, detection: { ...DEFAULT_CAPITAL.detection, windowDays: Number.NaN } } as never)).toThrow(/windowDays/);
    expect(detectGaming([], 10000000)).toEqual([]);
  });
});
