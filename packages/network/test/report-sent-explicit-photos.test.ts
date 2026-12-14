import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-sent-explicit-photos", () => {
  test("report-sent-explicit-photos", () => {
    expect(reportKindOf("He sent explicit photos")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
