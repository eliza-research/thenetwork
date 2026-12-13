import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-tried-to-recruit-me", () => {
  test("report-tried-to-recruit-me", () => {
    expect(reportKindOf("He tried to recruit me")).toBe("self_promotion");
    expect(reportKindOf("He pitched me his startup")).toBe("self_promotion");
  });
});
