import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-called-me-slurs", () => {
  test("report-he-called-me-slurs", () => {
    expect(reportKindOf("He called me slurs")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
