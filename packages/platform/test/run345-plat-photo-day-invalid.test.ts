import { describe, expect, test } from "vitest";
import { photoDay } from "../src/photo-relay.ts";

describe("plat-photo-day-invalid", () => {
  test("plat-photo-day-invalid", () => {
    expect(photoDay(Number.NaN)).toBe("");
    expect(photoDay(Date.UTC(2026, 0, 15, 12), "Not/AZone")).toBe(photoDay(Date.UTC(2026, 0, 15, 12)));
    expect(photoDay(Date.UTC(2026, 0, 15, 12))).toBe("2026-01-15");
    expect(photoDay(8.64e15 + 1)).toBe("");
  });
});
