import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-kept-appearing-everywhere", () => {
  test("report-he-kept-appearing-everywhere", () => {
    expect(reportKindOf("He kept appearing everywhere")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
