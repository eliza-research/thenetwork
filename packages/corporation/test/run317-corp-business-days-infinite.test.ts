import { describe, expect, test } from "vitest";
import { countUtcBusinessDays } from "../src/hiring/engine.ts";

describe("corp-business-days-infinite", () => {
  test("corp-business-days-infinite", () => {
    expect(countUtcBusinessDays(0, Number.POSITIVE_INFINITY)).toBe(0);
    expect(countUtcBusinessDays(0, 7 * 86_400_000)).toBe(5);
  });
});
