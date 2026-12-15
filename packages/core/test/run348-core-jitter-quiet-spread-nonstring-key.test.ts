import { describe, expect, test } from "vitest";
import { quietHoursSpreadOffsetMs } from "../src/pacing/jitter.ts";

describe("core-jitter-quiet-spread-nonstring-key", () => {
  test("core-jitter-quiet-spread-nonstring-key", () => {
    { expect(quietHoursSpreadOffsetMs(123 as never)).toBe(0); expect(quietHoursSpreadOffsetMs(null as never)).toBe(0); }
    { const offset = quietHoursSpreadOffsetMs("member-1"); expect(offset).toBeGreaterThanOrEqual(0); expect(offset).toBeLessThanOrEqual(75 * 60_000); expect(quietHoursSpreadOffsetMs("member-1", 0)).toBe(0); }
  });
});
