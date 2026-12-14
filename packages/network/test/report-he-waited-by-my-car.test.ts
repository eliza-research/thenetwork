import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-waited-by-my-car", () => {
  test("report-he-waited-by-my-car", () => {
    expect(reportKindOf("He waited by my car")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
