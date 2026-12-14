import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-never-mentioned-his-wife", () => {
  test("report-never-mentioned-his-wife", () => {
    expect(reportKindOf("He never mentioned his wife")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
