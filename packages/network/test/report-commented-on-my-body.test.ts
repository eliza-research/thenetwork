import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-commented-on-my-body", () => {
  test("report-commented-on-my-body", () => {
    expect(reportKindOf("He commented on my body")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
