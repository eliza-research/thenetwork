import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-waited-outside-the-venue", () => {
  test("report-he-waited-outside-the-venue", () => {
    expect(reportKindOf("He waited outside the venue")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
