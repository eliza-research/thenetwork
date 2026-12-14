import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-blocked-my-way", () => {
  test("report-blocked-my-way", () => {
    expect(reportKindOf("He blocked my way")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
