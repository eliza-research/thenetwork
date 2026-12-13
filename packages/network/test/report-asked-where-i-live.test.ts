import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-where-i-live", () => {
  test("report-asked-where-i-live", () => {
    expect(reportKindOf("He asked where I live")).toBe("harassment");
    expect(reportKindOf("He was rude")).toBe("harassment");
  });
});
