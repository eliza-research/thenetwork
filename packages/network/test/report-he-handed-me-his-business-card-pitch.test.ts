import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-handed-me-his-business-card-pitch", () => {
  test("report-he-handed-me-his-business-card-pitch", () => {
    expect(reportKindOf("He handed me his business card pitch")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
