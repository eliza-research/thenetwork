import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-asking-me-out", () => {
  test("report-kept-asking-me-out", () => {
    expect(reportKindOf("He kept asking me out")).toBe("harassment");
    expect(reportKindOf("He kept texting")).toBe("harassment");
  });
});
