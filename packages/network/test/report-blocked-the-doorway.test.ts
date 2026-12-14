import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-blocked-the-doorway", () => {
  test("report-blocked-the-doorway", () => {
    expect(reportKindOf("He blocked the doorway")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
