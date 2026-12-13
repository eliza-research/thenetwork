import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-waited-outside-building", () => {
  test("report-waited-outside-building", () => {
    expect(reportKindOf("He waited outside my building")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
