import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-shorter-than-he-said", () => {
  test("report-shorter-than-he-said", () => {
    expect(reportKindOf("He was shorter than he said")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
