import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-handed-me-his-business-card", () => {
  test("report-handed-me-his-business-card", () => {
    expect(reportKindOf("He handed me his business card")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
