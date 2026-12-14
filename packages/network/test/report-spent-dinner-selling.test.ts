import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-spent-dinner-selling", () => {
  test("report-spent-dinner-selling", () => {
    expect(reportKindOf("He spent dinner selling his services")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
