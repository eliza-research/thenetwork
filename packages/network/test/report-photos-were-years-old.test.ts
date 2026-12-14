import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-photos-were-years-old", () => {
  test("report-photos-were-years-old", () => {
    expect(reportKindOf("His photos were years old")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
