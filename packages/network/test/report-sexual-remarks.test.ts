import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-sexual-remarks", () => {
  test("report-sexual-remarks", () => {
    expect(reportKindOf("He made sexual remarks")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
