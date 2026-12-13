import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-showing-up", () => {
  test("report-kept-showing-up", () => {
    expect(reportKindOf("He kept showing up")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
