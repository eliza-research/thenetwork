import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-pitched-his-course", () => {
  test("report-pitched-his-course", () => {
    expect(reportKindOf("He pitched his course")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
