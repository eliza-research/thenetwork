import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-talking-about-his-startup", () => {
  test("report-kept-talking-about-his-startup", () => {
    expect(reportKindOf("He kept talking about his startup")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
