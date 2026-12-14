import { describe, expect, test } from "vitest";
import { photoDay } from "../src/photo-relay.ts";

describe("platform-photo-day-invalid", () => {
  test("platform-photo-day-invalid", () => {
    expect(photoDay(NaN)).toBe("");
    expect(photoDay(Date.UTC(2026, 0, 2, 12))).toBe("2026-01-02");
    expect(photoDay(Date.UTC(2026, 0, 2, 12), "Not/AZone")).toBe("");
  });
});
