import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-mocked-my-background", () => {
  test("report-he-mocked-my-background", () => {
    expect(reportKindOf("He mocked my background")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
