import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-asking-where-i-live", () => {
  test("report-kept-asking-where-i-live", () => {
    expect(reportKindOf("He kept asking where I live")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
