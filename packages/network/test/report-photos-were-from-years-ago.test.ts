import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-photos-were-from-years-ago", () => {
  test("report-photos-were-from-years-ago", () => {
    expect(reportKindOf("His photos were from years ago")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
