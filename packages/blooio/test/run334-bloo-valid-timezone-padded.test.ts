import { describe, expect, test } from "vitest";
import { isValidTimeZone } from "../src/quiet-hours.ts";

describe("bloo-valid-timezone-padded", () => {
  test("bloo-valid-timezone-padded", () => {
    expect(isValidTimeZone("  America/New_York  ")).toBe(true); expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("   ")).toBe(false); expect(isValidTimeZone("Not/AZone")).toBe(false); expect(isValidTimeZone(undefined)).toBe(false);
  });
});
