import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-spent-dinner-recruiting-me", () => {
  test("report-he-spent-dinner-recruiting-me", () => {
    expect(reportKindOf("He spent dinner recruiting me")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
