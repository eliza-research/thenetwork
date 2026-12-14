import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-showed-up-at-my-place", () => {
  test("report-showed-up-at-my-place", () => {
    expect(reportKindOf("He showed up at my place")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
