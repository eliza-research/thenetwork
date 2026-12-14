import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-hid-that-he-had-children", () => {
  test("report-he-hid-that-he-had-children", () => {
    expect(reportKindOf("He hid that he had children")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
