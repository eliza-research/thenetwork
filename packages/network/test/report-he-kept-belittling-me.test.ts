import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-kept-belittling-me", () => {
  test("report-he-kept-belittling-me", () => {
    expect(reportKindOf("He kept belittling me")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
