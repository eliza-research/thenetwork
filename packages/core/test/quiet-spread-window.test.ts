import { describe, expect, test } from "vitest";
import { quietHoursSpreadOffsetMs } from "../src/pacing/jitter.ts";

describe("quietHoursSpreadOffsetMs stays inside the spread window", () => {
  test("no key is delayed by the whole window or more", () => {
    let max = 0;
    for (let i = 0; i < 20000; i++) {
      const offset = quietHoursSpreadOffsetMs(`member-${i}`, 3_600_000);
      expect(offset).toBeGreaterThanOrEqual(0);
      max = Math.max(max, offset);
    }
    expect(max).toBeLessThan(3_600_000);
    expect(max).toBeGreaterThan(0);
  });

  test("sub-second and invalid windows keep their readings", () => {
    for (let i = 0; i < 200; i++) expect(quietHoursSpreadOffsetMs(`k${i}`, 500)).toBeLessThan(500);
    expect(quietHoursSpreadOffsetMs("k", 0)).toBe(0);
    expect(quietHoursSpreadOffsetMs("k", Number.NaN)).toBe(0);
    expect(quietHoursSpreadOffsetMs("k", -1000)).toBe(0);
  });
});
