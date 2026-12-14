import { describe, expect, test } from "vitest";
import { ianaUtcOffsetHours } from "../src/packs/business/rules.ts";

describe("ianaUtcOffsetHours impossible offsets", () => {
  test("offsets past the real extremes are refused", () => {
    expect(ianaUtcOffsetHours("UTC+14:01")).toBeUndefined();
    expect(ianaUtcOffsetHours("UTC+14:59")).toBeUndefined();
    expect(ianaUtcOffsetHours("UTC-12:01")).toBeUndefined();
    expect(ianaUtcOffsetHours("GMT-13")).toBeUndefined();
  });

  test("real offsets still resolve", () => {
    expect(ianaUtcOffsetHours("UTC+14")).toBe(14);
    expect(ianaUtcOffsetHours("UTC-12")).toBe(-12);
    expect(ianaUtcOffsetHours("UTC+5:30")).toBe(5.5);
    expect(ianaUtcOffsetHours("America/New_York")).toBe(-5);
  });
});
