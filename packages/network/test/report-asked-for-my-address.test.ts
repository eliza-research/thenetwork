import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-for-my-address", () => {
  test("report-asked-for-my-address", () => {
    expect(reportKindOf("He asked for my address")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
