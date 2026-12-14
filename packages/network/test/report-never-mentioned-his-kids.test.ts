import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-never-mentioned-his-kids", () => {
  test("report-never-mentioned-his-kids", () => {
    expect(reportKindOf("He never mentioned his kids")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
