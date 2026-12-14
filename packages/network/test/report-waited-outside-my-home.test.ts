import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-waited-outside-my-home", () => {
  test("report-waited-outside-my-home", () => {
    expect(reportKindOf("He waited outside my home")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
