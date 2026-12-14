import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-unsolicited-photos", () => {
  test("report-unsolicited-photos", () => {
    expect(reportKindOf("He sent unsolicited photos")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
