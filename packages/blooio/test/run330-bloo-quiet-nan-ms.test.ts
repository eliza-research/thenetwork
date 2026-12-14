import { describe, expect, test } from "vitest";
import { isQuietAt, nextAllowedAt } from "../src/quiet-hours.ts";

describe("bloo-quiet-nan-ms", () => {
  test("bloo-quiet-nan-ms", () => {
    expect(isQuietAt(Number.NaN, "America/New_York")).toBe(true); expect(nextAllowedAt(Number.NaN, "America/New_York")).toBe(Infinity);
    expect(isQuietAt(Date.UTC(2026, 0, 1, 17, 0), "America/New_York")).toBe(false);
  });
});
