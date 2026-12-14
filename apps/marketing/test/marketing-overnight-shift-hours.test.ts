import { describe, expect, test } from "vitest";
import { parseShiftEstimatedHours } from "../src/crowdsourcing.ts";

describe("overnight shift hours", () => {
  test("wraps an explicit overnight range by 24 hours", () => {
    expect(parseShiftEstimatedHours("10pm-6am")).toBe(8);
    expect(parseShiftEstimatedHours("11pm-1am")).toBe(2);
  });

  test("keeps implicit and same-day ranges as before", () => {
    expect(parseShiftEstimatedHours("10-6")).toBe(8);
    expect(parseShiftEstimatedHours("9am-5pm")).toBe(8);
  });

  test("falls back when no range is present", () => {
    expect(parseShiftEstimatedHours("flexible hours")).toBeNaN();
  });
});
