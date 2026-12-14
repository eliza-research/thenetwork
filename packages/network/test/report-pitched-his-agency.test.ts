import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-pitched-his-agency", () => {
  test("report-pitched-his-agency", () => {
    expect(reportKindOf("He pitched his agency")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
