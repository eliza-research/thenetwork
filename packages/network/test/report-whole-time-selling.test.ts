import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-whole-time-selling", () => {
  test("report-whole-time-selling", () => {
    expect(reportKindOf("He spent the whole time selling")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
