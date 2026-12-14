import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-waited-outside-for-me", () => {
  test("report-waited-outside-for-me", () => {
    expect(reportKindOf("He waited outside for me")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
