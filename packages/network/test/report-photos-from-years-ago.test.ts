import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-photos-from-years-ago", () => {
  test("report-photos-from-years-ago", () => {
    expect(reportKindOf("His photos are from ten years ago")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
