import { describe, expect, test } from "vitest";
import { countUtcBusinessDays } from "../src/hiring/engine.ts";

describe("corp-business-days-huge-range", () => {
  test("corp-business-days-huge-range", () => {
    const DAY = 86_400_000;
    expect(countUtcBusinessDays(0, 7 * DAY)).toBe(5);
    expect(countUtcBusinessDays(0, 3650 * DAY)).toBeGreaterThan(2600);
    expect(countUtcBusinessDays(0, Number.MAX_SAFE_INTEGER)).toBeGreaterThan(0);
  });
});
