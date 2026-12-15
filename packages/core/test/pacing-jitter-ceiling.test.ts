import { describe, expect, test } from "vitest";
import { decorrelatedJitterDelayMs, fullJitterDelayMs } from "../src/pacing/index.ts";

describe("jitter delay ceilings", () => {
  test("full jitter stays within the ceiling when the base exceeds it", () => {
    for (let seed = 0; seed < 50; seed++) {
      expect(fullJitterDelayMs(seed, 1, 60_000, 30_000)).toBeLessThanOrEqual(30_000);
      expect(fullJitterDelayMs(seed, 4, 60_000, 30_000)).toBeLessThanOrEqual(30_000);
    }
  });

  test("decorrelated jitter stays within the ceiling when the base exceeds it", () => {
    for (let seed = 0; seed < 50; seed++) {
      const delay = decorrelatedJitterDelayMs(seed, 90_000, 60_000, 30_000);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(30_000);
    }
  });

  test("ordinary bases keep their existing ranges", () => {
    for (let seed = 0; seed < 50; seed++) {
      expect(fullJitterDelayMs(seed, 1, 10_000, 30_000)).toBeLessThanOrEqual(10_000);
      const delay = decorrelatedJitterDelayMs(seed, 10_000, 10_000, 30_000);
      expect(delay).toBeGreaterThanOrEqual(10_000);
      expect(delay).toBeLessThanOrEqual(30_000);
    }
  });
});
