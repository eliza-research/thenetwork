import { describe, expect, test } from "vitest";
import { clampToWakingHours } from "../src/world/engine.ts";

describe("mock-waking-jitter-nan", () => {
  test("mock-waking-jitter-nan", () => {
    expect(Number.isFinite(clampToWakingHours(nightMs, "nyc", 8, 22, NaN))).toBe(true);
  });
});
