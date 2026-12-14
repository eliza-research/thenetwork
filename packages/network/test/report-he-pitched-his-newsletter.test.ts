import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-pitched-his-newsletter", () => {
  test("report-he-pitched-his-newsletter", () => {
    expect(reportKindOf("He pitched his newsletter")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
