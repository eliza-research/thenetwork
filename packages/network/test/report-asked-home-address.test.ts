import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-home-address", () => {
  test("report-asked-home-address", () => {
    expect(reportKindOf("He asked for my home address")).toBe("harassment");
    expect(reportKindOf("He was rude")).toBe("harassment");
  });
});
