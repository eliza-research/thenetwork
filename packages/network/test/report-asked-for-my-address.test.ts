import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-for-my-address", () => {
  test("report-asked-for-my-address", () => {
    expect(reportKindOf("He asked for my address")).toBe("harassment");
    expect(reportKindOf("He was rude")).toBe("harassment");
  });
});
