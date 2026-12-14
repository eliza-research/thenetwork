import { describe, expect, test } from "vitest";
import { quietHoursSpreadOffsetMs } from "../src/pacing/jitter.ts";

describe("core-jitter-quiet-spread-ms", () => {
  test("core-jitter-quiet-spread-ms", () => {
    const vals = new Set(Array.from({ length: 200 }, (_, i) => quietHoursSpreadOffsetMs("k" + i, 1500)));
    expect(vals.size).toBeGreaterThan(2); expect(Math.max(...vals)).toBeLessThanOrEqual(1500);
  });
});
