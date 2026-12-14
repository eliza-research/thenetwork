import { describe, expect, test } from "vitest";
import { poissonSpacingMs } from "../src/pacing/jitter.ts";

describe("core-jitter-poisson-nan", () => {
  test("core-jitter-poisson-nan", () => {
    expect(Number.isFinite(poissonSpacingMs({ next: () => NaN } as never, 1000))).toBe(true);
    expect(poissonSpacingMs({ next: () => 0.5 } as never, 1000)).toBe(693);
  });
});
