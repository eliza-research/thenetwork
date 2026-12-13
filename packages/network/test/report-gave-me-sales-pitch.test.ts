import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-gave-me-sales-pitch", () => {
  test("report-gave-me-sales-pitch", () => {
    expect(reportKindOf("He gave me his sales pitch")).toBe("self_promotion");
    expect(reportKindOf("It was just a sales pitch")).toBe("self_promotion");
  });
});
