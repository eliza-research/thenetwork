import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-spent-dinner-selling-to-me", () => {
  test("report-he-spent-dinner-selling-to-me", () => {
    expect(reportKindOf("He spent dinner selling to me")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
