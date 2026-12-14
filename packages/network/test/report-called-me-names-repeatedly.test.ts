import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-called-me-names-repeatedly", () => {
  test("report-called-me-names-repeatedly", () => {
    expect(reportKindOf("He called me names repeatedly")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
