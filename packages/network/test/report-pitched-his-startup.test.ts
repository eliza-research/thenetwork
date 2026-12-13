import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-pitched-his-startup", () => {
  test("report-pitched-his-startup", () => {
    expect(reportKindOf("He pitched his startup all night")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
