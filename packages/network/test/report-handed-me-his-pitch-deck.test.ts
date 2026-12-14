import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-handed-me-his-pitch-deck", () => {
  test("report-handed-me-his-pitch-deck", () => {
    expect(reportKindOf("He handed me his pitch deck")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
