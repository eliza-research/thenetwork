import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-explicit-photos", () => {
  test("report-explicit-photos", () => {
    expect(reportKindOf("He sent me explicit photos")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
