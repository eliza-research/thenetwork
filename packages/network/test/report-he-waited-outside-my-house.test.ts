import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-waited-outside-my-house", () => {
  test("report-he-waited-outside-my-house", () => {
    expect(reportKindOf("He waited outside my house")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
