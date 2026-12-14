import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-gave-me-a-sales-pitch", () => {
  test("report-gave-me-a-sales-pitch", () => {
    expect(reportKindOf("He gave me a sales pitch")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
