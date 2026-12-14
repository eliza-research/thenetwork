import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-pitched-his-book", () => {
  test("report-he-pitched-his-book", () => {
    expect(reportKindOf("He pitched his book")).toBe("self_promotion");
    expect(reportKindOf("He kept pitching")).toBe("self_promotion");
  });
});
