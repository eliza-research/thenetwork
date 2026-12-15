import { describe, expect, test } from "vitest";
import { describeBookingStart } from "../src/rescheduling.ts";

describe("net-booking-start-corrupt", () => {
  test("net-booking-start-corrupt", () => {
    expect(describeBookingStart(Number.NaN)).toBe("");
    expect(describeBookingStart(Date.UTC(2026, 0, 5, 17, 0), "Not/AZone")).toBe("");
    expect(describeBookingStart(1e16)).toBe("");
    expect(describeBookingStart(Date.UTC(2026, 0, 5, 17, 0), "America/New_York")).toContain("2026");
  });
});
